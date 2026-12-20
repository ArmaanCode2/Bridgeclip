'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')
const { fileLinksAvailable, directoryLinkType } = require('../support/symlinks.cjs')

function styleToolsWorkspace() {
  const { dir, cleanup } = tempDir('bridgeclip-mcp-style-')
  const styleFolder = path.join(dir, 'storage', 'styles', 'warm')
  const workFolder = path.join(dir, 'work')
  fs.mkdirSync(path.join(styleFolder, 'refs', 'inputs'), { recursive: true })
  fs.mkdirSync(path.join(styleFolder, '.chat'), { recursive: true })
  fs.mkdirSync(path.join(styleFolder, '.versions'), { recursive: true })
  fs.mkdirSync(workFolder, { recursive: true })
  const beforePath = process.env.PATH
  process.env.PATH = path.join(dir, 'empty-bin')
  fs.mkdirSync(process.env.PATH, { recursive: true })
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const app = loadMain(`
    export { openStyleTools, stopTaskTools } from './src/main/longform/mcp-tools'
    export { parseImageRequests } from './src/main/longform/agy-images'
  `, { electron })
  return {
    app, dir, styleFolder, workFolder,
    cleanup: async () => {
      await app.stopTaskTools()
      process.env.PATH = beforePath
      cleanup()
    }
  }
}

async function callMcpTool(session, name, args) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${session.token}`
  }
  const init = await fetch(session.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }
    })
  })
  assert.equal(init.status, 200)
  const res = await fetch(session.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })
  })
  assert.equal(res.status, 200)
  const payload = await res.json()
  return payload.result
}

test('style chat make_images rejects unnormalized and Windows-aliased STYLE_OWN paths', async () => {
  const { app, styleFolder, workFolder, cleanup } = styleToolsWorkspace()
  let agyCalled = false
  try {
    const session = await app.openStyleTools({
      styleName: 'warm',
      styleFolder,
      workFolder,
      onNote: () => {},
      onAgyRun: () => { agyCalled = true }
    })
    const badOuts = [
      'refs/../.chat/a.png',
      '././.versions/a.png',
      'refs/./inputs/a.png',
      'refs//inputs/a.png',
      'refs/inputs./a.png',
      '.chat./a.png',
      'runner /a.png',
      '. /.chat/a.png',
      'refs/. /inputs/a.png',
      'refs/.. /.chat/a.png',
      'refs/..\\.chat\\a.png'
    ]
    for (const out of badOuts) {
      const result = await callMcpTool(session, 'make_images', {
        images: [
          { id: 'img-a', prompt: 'draw a tree', aspect: '16:9', out },
          { id: 'img-b', prompt: 'draw a rock', aspect: '16:9', out: 'refs/safe.png' }
        ]
      })
      assert.equal(result.isError, true, `expected ${out} to be rejected`)
      const text = result.content.map((c) => c.text).join(' ')
      assert.match(text, /BridgeClip's own folders|outside the video folder/, `unexpected message for ${out}: ${text}`)
    }
    assert.equal(agyCalled, false)
    session.close()
  } finally {
    await cleanup()
  }
})

test('parseImageRequests rejects dangling directory link and intra-style link into .chat', { skip: !directoryLinkType && 'directory links unavailable' }, async () => {
  const { app, dir, styleFolder, cleanup } = styleToolsWorkspace()
  try {
    const missingOutside = path.join(dir, 'does-not-exist-outside')
    fs.symlinkSync(missingOutside, path.join(styleFolder, 'dangling'), directoryLinkType)
    assert.throws(() => app.parseImageRequests(styleFolder, [
      { id: 'a', prompt: 'p', aspect: '16:9', out: 'dangling/sub/x.png' },
      { id: 'b', prompt: 'p', aspect: '16:9', out: 'refs/ok.png' }
    ]), /outside|link/i)

    fs.symlinkSync(path.join(styleFolder, '.chat'), path.join(styleFolder, 'refs', 'alias'), directoryLinkType)
    assert.throws(() => app.parseImageRequests(styleFolder, [
      { id: 'a', prompt: 'p', aspect: '16:9', out: 'refs/alias/x.png' },
      { id: 'b', prompt: 'p', aspect: '16:9', out: 'refs/ok.png' }
    ]), /outside|link/i)

    if (fileLinksAvailable) {
      fs.symlinkSync(path.join(dir, 'missing-target.png'), path.join(styleFolder, 'refs', 'dangling.png'), 'file')
      assert.throws(() => app.parseImageRequests(styleFolder, [
        { id: 'a', prompt: 'p', aspect: '16:9', out: 'refs/dangling.png' },
        { id: 'b', prompt: 'p', aspect: '16:9', out: 'refs/ok.png' }
      ]), /outside|link/i)
    }

    // Windows '.. ' alias with a non-existent prefix must be rejected before mkdirSync.
    assert.throws(() => app.parseImageRequests(styleFolder, [
      { id: 'a', prompt: 'p', aspect: '16:9', out: 'newdir/.. /.. /evil_dir/x.png' },
      { id: 'b', prompt: 'p', aspect: '16:9', out: 'refs/ok.png' }
    ]), /outside/i)
  } finally {
    await cleanup()
  }
})

test('make_images rejects ... and .. . traversal inside STYLE_OWN folders', async () => {
  const { app, styleFolder, workFolder, cleanup } = styleToolsWorkspace()
  try {
    const session = await app.openStyleTools({
      styleName: 'warm',
      styleFolder,
      workFolder,
      onNote: () => {},
      onAgyRun: () => {}
    })
    for (const bad of ['.chat/.../a.png', '.chat/... /a.png', '.chat/.. ./a.png', 'refs/inputs/.../a.png', '.versions/..../a.png']) {
      const result = await callMcpTool(session, 'make_images', {
        images: [
          { id: 'a', prompt: 'p', aspect: '16:9', out: bad },
          { id: 'b', prompt: 'p', aspect: '16:9', out: 'refs/ok.png' }
        ]
      })
      assert.equal(result.isError, true, `expected ${bad} to be rejected`)
      const text = result.content.map((c) => c.text).join(' ')
      assert.match(text, /BridgeClip's own folders|outside the video folder/, `unexpected message for ${bad}: ${text}`)
    }
    session.close()
  } finally {
    await cleanup()
  }
})
