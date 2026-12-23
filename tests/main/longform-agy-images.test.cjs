'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

function makeImageHarness(opts = {}) {
  const { dir, cleanup } = tempDir('bridgeclip-agy-images-')
  const { electron } = fakeElectron(dir)
  const gateCalls = []
  const finishes = []
  const cancels = []
  const spawned = []
  const runReports = []
  const videoFolder = path.join(dir, 'video')
  fs.mkdirSync(videoFolder, { recursive: true })
  const imgFile = path.join(dir, 'fake.png')
  fs.writeFileSync(imgFile, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(2500, 1)]))

  electron.nativeImage = {
    createFromPath: () => ({ isEmpty: () => false, toPNG: () => fs.readFileSync(imgFile), getSize: () => ({ width: 100, height: 100 }) }),
    createFromBuffer: () => ({ isEmpty: () => false, toPNG: () => fs.readFileSync(imgFile), getSize: () => ({ width: 100, height: 100 }) })
  }

  let runIndex = 0
  const mod = loadMain("export * from './src/main/longform/agy-images'", {
    electron,
    './skill': { skillFolder: () => videoFolder },
    './agy': {
      checkAgy: async () => ({ installed: true, email: 'u@example.com', label: 'User', detail: null }),
      lastAgyStatus: () => null,
      parseAgyEmail: () => 'u@example.com'
    },
    './agy-gate': {
      AGY_RUN_LIMIT_MS: 60_000,
      acquireAgyRun: async (input) => {
        gateCalls.push(input)
        if (opts.pauseOnCall === gateCalls.length) {
          return { ok: false, reason: 'Paused by gate.', resumeAfter: '2026-12-22T00:00:00.000Z' }
        }
        if (opts.onAcquire) opts.onAcquire(gateCalls.length, input)
        return {
          ok: true,
          ticket: {
            finish: (outcome) => finishes.push(outcome),
            cancel: () => cancels.push(gateCalls.length)
          }
        }
      },
      waitForAgyRun: async (run, limitMs) => {
        if (opts.onWait) opts.onWait(limitMs)
        const info = await run.exited
        return { code: info.code, ended: null }
      }
    },
    './agy-transcript': {
      agySubConversations: () => [],
      agyConversationFolder: (id) => (opts.conversationFolder ? opts.conversationFolder(id, dir) : null),
      parseAgyOutput: (stdout) => JSON.parse(stdout),
      readAgyLimit: () => ({ limited: false, resetAt: null, message: null }),
      findAgyLimit: () => ({ limited: false, resetAt: null, message: null })
    },
    '../assistant/cli-process': {
      resolveCli: async () => ({ command: 'C:\\Program Files\\agy\\agy.exe', prefixArgs: [], pathValue: '' }),
      cliEnvironment: () => ({}),
      spawnCli: (_cli, args) => {
        const idx = ++runIndex
        const child = new EventEmitter()
        child.stdout = new EventEmitter()
        child.stderr = new EventEmitter()
        child.stdin = Object.assign(new EventEmitter(), { end: () => {} })
        spawned.push({ idx, args })
        const conv = `conv-${idx}`
        const result = opts.onRun ? opts.onRun(idx, args, conv) : { conversationId: conv, status: 'done', tokens: 1, error: null }
        let exitedResolve
        const exited = new Promise((r) => { exitedResolve = r })
        queueMicrotask(() => {
          if (result.throwError) {
            exitedResolve({ code: 1, signal: null })
            return
          }
          child.stdout.emit('data', Buffer.from(JSON.stringify(result)))
          exitedResolve({ code: 0, signal: null })
        })
        return { child, exited, stop: () => {} }
      }
    }
  })
  const context = {
    videoId: 'vid-1',
    videoFolder,
    agyRunLimitMs: 60_000,
    onAgyRun: (entry) => runReports.push(entry)
  }
  return { mod, context, videoFolder, gateCalls, finishes, cancels, spawned, runReports, cleanup }
}

function makeRequests(videoFolder, count, promptLen = 4000, quoteHeavy = false) {
  const unit = quoteHeavy ? '"a"\\' : 'a'
  const prompt = unit.repeat(Math.ceil(promptLen / unit.length)).slice(0, promptLen)
  return Array.from({ length: count }, (_, i) => ({
    id: `img-${i + 1}`,
    aspect: '16:9',
    refs: [
      path.join(videoFolder, `ref-${i}-1.png`),
      path.join(videoFolder, `ref-${i}-2.png`),
      path.join(videoFolder, `ref-${i}-3.png`)
    ],
    prompt,
    out: `images/img-${i + 1}.png`,
    outFile: path.join(videoFolder, 'images', `img-${i + 1}.png`)
  }))
}

test('windowsArgvLength accurately counts quotes, trailing backslashes, and UTF-16 surrogate pairs', () => {
  const { mod, cleanup } = makeImageHarness()
  try {
    const plain = mod.windowsArgvLength('agy.exe', ['-p', 'hello'])
    assert.equal(plain, 'agy.exe -p hello'.length)
    const quoted = mod.windowsArgvLength('C:\\My Dir\\agy.exe', ['a"b\\'])
    // "C:\My Dir\agy.exe" "a\"b\\"
    assert.equal(quoted, '"C:\\My Dir\\agy.exe" "a\\"b\\\\"'.length)
    const emoji = mod.windowsArgvLength('agy', ['😀'])
    assert.equal(emoji, 'agy 😀'.length)
    assert.equal(mod.windowsArgvLength('agy', ['']), 'agy ""'.length)
    assert.equal(mod.windowsArgvLength('agy', ['a\tb']), 'agy "a\tb"'.length)
  } finally { cleanup() }
})

test('splitImageBatches splits quote-heavy 6x4000 batches under 28000 on win32 and keeps 1 batch on darwin', () => {
  const { mod, videoFolder, cleanup } = makeImageHarness()
  try {
    const reqs = makeRequests(videoFolder, 6, 4000, true)
    const makeArgs = (batch) => ['-p', mod.buildImagesPrompt(batch), '--output-format', 'json']
    assert.deepEqual(mod.splitImageBatches('agy', [], [], makeArgs, { platform: 'win32', maxChars: 28000 }), [])
    const winBatches = mod.splitImageBatches('C:\\Program Files\\agy\\agy.exe', [], reqs, makeArgs, { platform: 'win32', maxChars: 28000 })
    assert.ok(winBatches.length >= 2)
    assert.deepEqual(winBatches.flat().map((r) => r.id), reqs.map((r) => r.id))
    for (const batch of winBatches) {
      assert.ok(mod.windowsArgvLength('C:\\Program Files\\agy\\agy.exe', makeArgs(batch)) <= 28000)
    }
    const macBatches = mod.splitImageBatches('agy', [], reqs, makeArgs, { platform: 'darwin', maxChars: 28000 })
    assert.equal(macBatches.length, 1)
    assert.throws(() => mod.splitImageBatches('agy', [], makeRequests(videoFolder, 1, 30000, false), makeArgs, { platform: 'win32', maxChars: 28000 }), /command-line limit/)
  } finally { cleanup() }
})

test('makeImages runs split sub-batches with unique files, per-batch gate tickets, and partial preservation', async () => {
  const harness = makeImageHarness({
    pauseOnCall: 2,
    conversationFolder: (id, baseDir) => {
      if (id !== 'conv-1') return null
      const folder = path.join(baseDir, 'conv-1')
      fs.mkdirSync(folder, { recursive: true })
      const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(2500, 1)])
      for (const name of ['img-1.png', 'img-2.png', 'img-3.png']) fs.writeFileSync(path.join(folder, name), png)
      return folder
    }
  })
  try {
    const reqs = makeRequests(harness.videoFolder, 6, 4000, true)
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32' })
    let result
    try {
      result = await harness.mod.makeImages(harness.context, reqs)
    } finally {
      Object.defineProperty(process, 'platform', origPlatform)
    }
    assert.equal(harness.gateCalls.length, 2, 'each sub-batch acquires its own agy-gate ticket (A2)')
    assert.equal(harness.finishes.length, 1)
    assert.equal(harness.finishes[0].images, 3)
    assert.equal(harness.runReports.length, 1)
    assert.equal(result.status, 'paused')
    assert.equal(result.images.filter((i) => i.status === 'done').length, 3)
    assert.equal(result.images.filter((i) => i.status === 'missing').length, 3)
  } finally {
    harness.cleanup()
  }
})

test('makeImages completes multi-sub-batch done runs with distinct settings and log files and per-batch onAgyRun', async () => {
  const harness = makeImageHarness({
    conversationFolder: (id, baseDir) => {
      const folder = path.join(baseDir, id)
      fs.mkdirSync(folder, { recursive: true })
      const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(2500, 1)])
      const ids = id === 'conv-1' ? ['img-1', 'img-2', 'img-3'] : ['img-4', 'img-5', 'img-6']
      for (const name of ids) fs.writeFileSync(path.join(folder, `${name}.png`), png)
      return folder
    }
  })
  try {
    const reqs = makeRequests(harness.videoFolder, 6, 4000, true)
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
    Object.defineProperty(process, 'platform', { value: 'win32' })
    let result
    try {
      result = await harness.mod.makeImages(harness.context, reqs)
    } finally {
      Object.defineProperty(process, 'platform', origPlatform)
    }
    assert.equal(result.status, 'done')
    assert.equal(result.images.filter((i) => i.status === 'done').length, 6)
    assert.ok(harness.spawned.length >= 2)
    assert.equal(harness.runReports.length, harness.spawned.length)
    const settingsArgs = new Set(harness.spawned.map((s) => s.args[s.args.indexOf('--settings') + 1]))
    const logArgs = new Set(harness.spawned.map((s) => s.args[s.args.indexOf('--log-file') + 1]))
    assert.equal(settingsArgs.size, harness.spawned.length)
    assert.equal(logArgs.size, harness.spawned.length)
  } finally {
    harness.cleanup()
  }
})

test('makeImages cancels ticket instead of recording an error when deadline expires during sub-batch gate wait and keeps output.error on partial failure', async () => {
  const realNow = Date.now
  let fakeNow = realNow()
  const harness = makeImageHarness({
    onAcquire: (callNum) => {
      if (callNum === 2) fakeNow += 120_000
    },
    conversationFolder: (id, baseDir) => {
      if (id !== 'conv-1') return null
      const folder = path.join(baseDir, 'conv-1')
      fs.mkdirSync(folder, { recursive: true })
      const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(2500, 1)])
      for (const name of ['img-1.png', 'img-2.png', 'img-3.png']) fs.writeFileSync(path.join(folder, name), png)
      return folder
    }
  })
  Date.now = () => fakeNow
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try {
    const reqs = makeRequests(harness.videoFolder, 6, 4000, true)
    const result = await harness.mod.makeImages(harness.context, reqs)
    assert.equal(result.status, 'partial')
    assert.equal(harness.gateCalls.length, 2)
    assert.ok(harness.gateCalls[1].maxWaitMs <= 60_000)
    assert.equal(harness.finishes.length, 1, 'sub-batch 2 must cancel instead of calling finish(error)')
    assert.deepEqual(harness.cancels, [2])
  } finally {
    Date.now = realNow
    Object.defineProperty(process, 'platform', origPlatform)
    harness.cleanup()
  }

  const partial = makeImageHarness({
    onRun: (idx, _args, conv) => idx === 1
      ? { conversationId: conv, status: 'done', tokens: 1, error: null }
      : { conversationId: conv, status: 'error', tokens: 1, error: 'upstream backend crashed' },
    conversationFolder: (id, baseDir) => {
      if (id !== 'conv-1') return null
      const folder = path.join(baseDir, 'conv-1')
      fs.mkdirSync(folder, { recursive: true })
      const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(2500, 1)])
      for (const name of ['img-1.png', 'img-2.png', 'img-3.png']) fs.writeFileSync(path.join(folder, name), png)
      return folder
    }
  })
  Object.defineProperty(process, 'platform', { value: 'win32' })
  try {
    const result = await partial.mod.makeImages(partial.context, makeRequests(partial.videoFolder, 6, 4000, true))
    assert.equal(result.status, 'partial')
    assert.match(result.reason, /upstream backend crashed/)
  } finally {
    Object.defineProperty(process, 'platform', origPlatform)
    partial.cleanup()
  }
})

test('an agy that gives no answer is tried again, and is never called "not signed in" (BUG-319)', async () => {
  const answers = []
  let asked = 0
  let known = null
  const check = { lastAgyStatus: () => known, checkAgy: async () => { asked += 1; return answers.length > 1 ? answers.shift() : answers[0] }, parseAgyEmail: () => null }
  const { ready, waits } = (() => {
    const waited = []
    return {
      waits: waited,
      ready: loadMain("export * from './src/main/longform/agy-ready'", { './agy': check, './agy-gate': { sleep: async (ms, signal) => { waited.push(ms); return !signal?.aborted } } })
    }
  })()
  const silent = { installed: true, version: '1', signedIn: null, email: null, label: null, models: [], detail: 'agy did not list its models, so its sign-in could not be read. It may be signed out or offline.' }
  const fine = { ...silent, signedIn: true, email: 'u@example.com', detail: null }

  answers.push(silent, fine)
  assert.equal((await ready.agyReady()).email, 'u@example.com')
  assert.deepEqual([asked, waits.length], [2, 1], 'the internet was back in a moment')

  asked = 0; answers.splice(0, answers.length, silent)
  const still = await ready.agyReady()
  assert.equal(asked, 1 + ready.AGY_CHECK_WAITS_MS.length)
  assert.equal(ready.agyNotReady(still), silent.detail, 'the check’s own words')

  // Logged out in BridgeClip: a second check could only open the sign-in page again.
  asked = 0; known = { ...silent, signedIn: false }
  await ready.agyReady()
  assert.equal(asked, 1)
  known = null

  // Stop ends the wait; busy and "not installed" are answers already.
  asked = 0
  await ready.agyReady(AbortSignal.abort())
  assert.equal(asked, 1)
  for (const answer of [{ ...silent, detail: 'agy is busy with a task. Check again when it finishes.' }, { ...silent, installed: false, detail: 'Not installed.' }]) {
    asked = 0; answers.splice(0, answers.length, answer)
    await ready.agyReady()
    assert.equal(asked, 1)
  }
  assert.equal(ready.agyIsBusy({ ...silent, detail: 'agy is busy with a task. Check again when it finishes.' }), true)
  // Models but no account: signed in, so it says something else again.
  for (const status of [silent, { ...silent, signedIn: true, detail: null }, { ...silent, detail: null }]) assert.doesNotMatch(ready.agyNotReady(status), /not signed in/i)
  assert.match(ready.agyNotReady({ ...silent, signedIn: true, detail: null }), /which account/)
})
