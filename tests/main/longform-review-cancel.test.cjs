'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

function makeReviewHarness(options = {}) {
  const { dir, cleanup } = tempDir('bridgeclip-review-cancel-')
  const { electron } = fakeElectron(dir)
  let viewsCreated = 0
  let stopCalls = 0
  let spawnCalls = 0
  let lastWebPreferences = null
  let webrtcPolicy = null
  let willDownloadHandler = null
  let beforeRequestHandler = null
  const videos = new Map([
    ['vid-a', { id: 'vid-a', folder: dir, title: 'A', createdAt: '2026-01-01T00:00:00.000Z' }],
    ['vid-b', { id: 'vid-b', folder: dir, title: 'B', createdAt: '2026-01-01T00:00:00.000Z' }]
  ])
  const win = {
    isDestroyed: () => false,
    once: () => {},
    removeListener: () => {},
    contentView: { addChildView: () => {}, removeChildView: () => {} },
    webContents: { on: () => {}, removeListener: () => {}, getZoomFactor: () => 1, focus: () => {} },
    getContentSize: () => [1280, 720]
  }
  electron.WebContentsView = class {
    constructor(opts) {
      viewsCreated++
      lastWebPreferences = opts?.webPreferences ?? null
      this.webContents = {
        id: viewsCreated,
        setWindowOpenHandler: () => {}, on: () => {}, send: () => {}, close: () => {},
        loadURL: async () => {}, focus: () => {},
        setWebRTCIPHandlingPolicy: (policy) => { webrtcPolicy = policy }
      }
    }
    setBackgroundColor() {}
    setVisible() {}
    setBounds() {}
  }
  electron.session = {
    fromPartition: () => ({
      setPermissionRequestHandler: () => {},
      setPermissionCheckHandler: () => {},
      on: (event, handler) => { if (event === 'will-download') willDownloadHandler = handler },
      webRequest: { onBeforeRequest: (handler) => { beforeRequestHandler = handler } }
    })
  }

  const exitedResolvers = []
  const mocks = {
    electron,
    './events': { longformWindow: () => win, sendToWindow: () => {} },
    './videos': {
      findVideo: (id) => {
        const v = videos.get(id)
        if (!v) throw new Error('Video not found')
        return v
      },
      tryReadProject: () => null
    },
    './runner': { storageOf: () => dir },
    './hyperframes-cli': {
      chapterSource: () => dir,
      outputTail: (s) => s,
      startHyperframes: () => {
        spawnCalls++
        let resolveExited
        const exited = new Promise((r) => { resolveExited = r })
        exitedResolvers.push(resolveExited)
        return {
          child: { stdout: new EventEmitter(), stderr: new EventEmitter() },
          exited,
          stop: () => {
            stopCalls++
            resolveExited({ code: 0, signal: null })
          }
        }
      }
    }
  }
  if (options.netMock) mocks.net = options.netMock
  const app = loadMain(`export * as review from './src/main/longform/review-preview'`, mocks)
  return {
    app,
    videos,
    stats: () => ({ viewsCreated, stopCalls, spawnCalls, lastWebPreferences, webrtcPolicy, willDownloadHandler, beforeRequestHandler }),
    cleanup
  }
}

test('stopReviewForQuit cancels an in-flight openReview immediately and blocks queued opens', async () => {
  const prevFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, body: null })
  const { app, stats, cleanup } = makeReviewHarness()
  try {
    const opening = app.review.openReview('vid-a', 'ch01')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(stats().spawnCalls, 1)
    assert.equal(stats().viewsCreated, 0)

    app.review.stopReviewForQuit()
    await assert.rejects(opening)
    assert.equal(stats().stopCalls, 1)
    assert.equal(stats().viewsCreated, 0)

    await assert.rejects(app.review.openReview('vid-b', 'ch01'), /quitting/i)
    assert.equal(stats().spawnCalls, 1)
  } finally {
    globalThis.fetch = prevFetch
    cleanup()
  }
})

test('forgetReviewVideo cancels pending open only for the matching videoId', async () => {
  const prevFetch = globalThis.fetch
  let allowReady = false
  globalThis.fetch = async () => ({ ok: allowReady, body: null })
  const { app, stats, cleanup } = makeReviewHarness()
  try {
    const openingA = app.review.openReview('vid-a', 'ch01')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(stats().spawnCalls, 1)

    // Deleting unrelated video B must not cancel A.
    app.review.forgetReviewVideo('vid-b')
    assert.equal(stats().stopCalls, 0)

    // Deleting A must immediately abort & stop the pending server.
    app.review.forgetReviewVideo('vid-a')
    await assert.rejects(openingA)
    assert.equal(stats().stopCalls, 1)
    assert.equal(stats().viewsCreated, 0)

    allowReady = true
    await app.review.openReview('vid-b', 'ch01')
    assert.equal(stats().spawnCalls, 2)
    assert.equal(stats().viewsCreated, 1)
    app.review.stopReviewForQuit()
  } finally {
    globalThis.fetch = prevFetch
    cleanup()
  }
})

test('cancelling while freePort is pending never spawns hyperframes', async () => {
  let finishListen
  const netMock = {
    createServer: () => {
      const server = new EventEmitter()
      server.listen = (_port, _host, cb) => { finishListen = cb }
      server.address = () => ({ port: 43210 })
      server.close = (cb) => cb()
      return server
    }
  }
  const { app, stats, cleanup } = makeReviewHarness({ netMock })
  try {
    const opening = app.review.openReview('vid-a', 'ch01')
    await new Promise((r) => setTimeout(r, 20))
    app.review.forgetReviewVideo('vid-a')
    finishListen()
    await assert.rejects(opening)
    assert.equal(stats().spawnCalls, 0)
    assert.equal(stats().viewsCreated, 0)
  } finally {
    cleanup()
  }
})

test('closeReview cancels both an in-flight openReview and another queued behind it', async () => {
  const prevFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, body: null })
  const { app, stats, cleanup } = makeReviewHarness()
  try {
    const pA = app.review.openReview('vid-a', 'ch01')
    const pB = app.review.openReview('vid-b', 'ch01')
    await new Promise((r) => setTimeout(r, 60))
    const pClose = app.review.closeReview()
    await assert.rejects(pA, /closed/)
    await assert.rejects(pB, /closed/)
    await pClose
    assert.equal(stats().spawnCalls, 1)
    assert.equal(stats().stopCalls, 1)
    assert.equal(stats().viewsCreated, 0)
  } finally {
    globalThis.fetch = prevFetch
    cleanup()
  }
})

test('openReview uses 127.0.0.1 and locks down downloads, WebRTC, dialogs, and subresources (BUG-051)', async () => {
  const prevFetch = globalThis.fetch
  const fetched = []
  globalThis.fetch = async (url) => { fetched.push(String(url)); return { ok: true, body: null } }
  const { app, stats, cleanup } = makeReviewHarness()
  try {
    const session = await app.review.openReview('vid-a', 'ch01')
    assert.match(session.url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
    assert.ok(fetched.every((url) => url.startsWith('http://127.0.0.1:')))
    const { lastWebPreferences, webrtcPolicy, willDownloadHandler, beforeRequestHandler } = stats()
    assert.equal(lastWebPreferences.disableDialogs, true)
    assert.equal(webrtcPolicy, 'disable_non_proxied_udp')
    assert.equal(typeof willDownloadHandler, 'function')
    let prevented = false
    willDownloadHandler({ preventDefault: () => { prevented = true } })
    assert.equal(prevented, true)
    assert.equal(typeof beforeRequestHandler, 'function')
    const origin = new URL(session.url).origin
    const port = new URL(session.url).port
    const check = (url, resourceType = 'other', webContentsId = 1) => {
      let result
      beforeRequestHandler({ url, resourceType, webContentsId }, (res) => { result = res })
      return !result.cancel
    }
    assert.equal(check(`${origin}/assets/app.js`, 'script'), true)
    assert.equal(check(`${origin}/composition/index.html`, 'subFrame'), true)
    assert.equal(check(`${origin}/assets/app.js`, 'script', 99), false)
    assert.equal(check(`ws://127.0.0.1:${port}/ws`, 'webSocket'), true)
    assert.equal(check(`blob:${origin}/1234`, 'media'), true)
    assert.equal(check('https://evil.example/script.js', 'script'), false)
    assert.equal(check(`http://user:pass@127.0.0.1:${port}/`), false)
    assert.equal(check('http://127.0.0.1:1/other'), false)
    assert.equal(check('blob:https://evil.example/1234'), false)

    // The scripts chapters load (docs/LONGFORM_3D_RECIPE.md): without them Review shows a chapter that never moves.
    const cdn = 'https://cdn.jsdelivr.net/npm'
    for (const url of [`${cdn}/gsap@3.15.0/dist/gsap.min.js`, `${cdn}/three@0.181.2/+esm`, `${cdn}/three@0.181.2/examples/jsm/loaders/GLTFLoader.js/+esm`]) {
      assert.equal(check(url, 'script'), true, url)
      for (const type of ['image', 'xhr', 'subFrame', 'stylesheet', 'ping', undefined]) {
        let result
        beforeRequestHandler({ url, resourceType: type, webContentsId: 1 }, (res) => { result = res })
        assert.equal(result.cancel, true, `${type} ${url}`)
      }
      assert.equal(check(url, 'script', 99), false, 'only for the open review')
    }
    for (const url of [
      `${cdn}/gsap/dist/gsap.min.js`, `${cdn}/gsap@3/dist/gsap.min.js`, `${cdn}/gsap@latest/dist/gsap.min.js`,
      `${cdn}/gsap@3.15.0/dist/gsap.min.js?leak=1`, `${cdn}/gsap@3.15.0/dist/%67sap.min.js`, `${cdn}/gsap@3.15.0/../evil@1.0.0/x.js`,
      `${cdn}/gsap-evil@3.15.0/x.js`, `${cdn}/evil@1.0.0/x.js`, 'https://cdn.jsdelivr.net/gh/user/repo@1.0.0/x.js',
      'https://cdn.jsdelivr.net/combine/npm/gsap@3.15.0,npm/evil@1.0.0', 'https://cdn.jsdelivr.net:8443/npm/gsap@3.15.0/x.js',
      'http://cdn.jsdelivr.net/npm/gsap@3.15.0/x.js', 'https://u:p@cdn.jsdelivr.net/npm/gsap@3.15.0/x.js',
      'https://cdn.jsdelivr.net.evil.example/npm/gsap@3.15.0/x.js', 'https://unpkg.com/gsap@3.15.0/dist/gsap.min.js'
    ]) assert.equal(check(url, 'script'), false, url)

    // data: never reaches the network. It is refused only where it would become a page of its own.
    for (const [url, type] of [
      ['data:image/png;base64,AA==', 'image'], ['data:image/svg+xml,<svg/>', 'image'], ['data:font/woff2;base64,AA==', 'font'],
      ['data:audio/mpeg;base64,AA==', 'media'], ['data:text/css;charset=utf-8,body{}', 'stylesheet'],
      // The player's own audio worklet.
      ['data:text/javascript;base64,AA==', 'script']
    ]) assert.equal(check(url, type), true, `${type} ${url}`)
    for (const type of ['mainFrame', 'subFrame', 'object']) {
      for (const url of ['data:text/html,<script>alert(1)</script>', 'data: text/html,x', 'DATA:image/svg+xml,<svg/>', 'data:application/xml,<x/>', 'data:image/png;base64,AA==']) {
        assert.equal(check(url, type), false, `${type} ${url}`)
      }
    }
    assert.equal(check('data:image/png;base64,AA==', 'image', 99), false)
    let untyped
    beforeRequestHandler({ url: 'data:image/png;base64,AA==', webContentsId: 1 }, (res) => { untyped = res })
    assert.equal(untyped.cancel, true, 'a request of unknown type is refused')

    await app.review.closeReview()
    assert.equal(check(`${origin}/assets/app.js`), false)
    assert.equal(check('data:image/png;base64,AA==', 'image'), false)
    assert.equal(check(`${cdn}/gsap@3.15.0/dist/gsap.min.js`, 'script'), false)
  } finally {
    await app.review.closeReview()
    globalThis.fetch = prevFetch
    cleanup()
  }
})
