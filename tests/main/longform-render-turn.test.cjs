'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// HyperFrames lets one render at a time run on the computer, and the others wait. BridgeClip stops a render
// after 90 minutes: the time it waited for its turn must not count.

const LIMIT = 90 * 60 * 1000
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** A render whose output the test writes, with the 90 minutes shortened to `limit` ms. */
async function render(limit, play) {
  // "Go easy on this PC", as pc-limit.ts keeps it.
  const easy = { on: false, listeners: new Set(), set(on) { easy.on = on; for (const listener of easy.listeners) listener() } }
  const lines = []
  const { dir, cleanup } = tempDir('bridgeclip-render-turn-')
  const before = process.env.PATH
  const real = global.setTimeout
  global.setTimeout = (run, ms, ...rest) => real(run, ms === LIMIT ? limit : ms, ...rest)
  try {
    const { electron } = fakeElectron(dir)
    const node = path.join(dir, 'nodejs')
    fs.mkdirSync(path.join(node, 'node_modules', 'npm', 'bin'), { recursive: true })
    for (const file of ['node.exe', 'npx', path.join('node_modules', 'npm', 'bin', 'npx-cli.js')]) fs.writeFileSync(path.join(node, file), '')
    process.env.PATH = node
    const [stdout, stderr] = [new EventEmitter(), new EventEmitter()]
    let end
    const exited = new Promise((resolve) => { end = resolve })
    const app = loadMain("export * from './src/main/longform/hyperframes-cli'", {
      electron,
      './pc-limit': { easeOn() {}, easyOnPc: () => easy.on, onEasyChange: (listener) => { easy.listeners.add(listener); return () => easy.listeners.delete(listener) } },
      '../assistant/cli-process': {
        cliEnvironment: (pathValue, extra) => ({ PATH: pathValue, ...extra }),
        spawnCli: () => ({ child: { stdin: Object.assign(new EventEmitter(), { end: () => {} }), stdout, stderr }, exited, stop: () => end({ code: null }) }),
        runEnd: (run) => run.exited.then(({ code }) => code)
      }
    })
    const videoFolder = path.join(dir, 'video')
    const chapter = path.join(videoFolder, 'video', 'ch00')
    fs.mkdirSync(chapter, { recursive: true })
    fs.writeFileSync(path.join(chapter, 'index.html'), '<!doctype html>')
    fs.writeFileSync(path.join(chapter, 'package.json'), JSON.stringify({ scripts: { render: 'npx --yes hyperframes@0.10.60 render' } }))
    const output = path.join(dir, 'out.mp4')
    const result = app.renderChapterVideo({ videoFolder, storageFolder: path.join(dir, 'storage'), chapter: 'ch00', quality: 'draft', output, workers: null, signal: new AbortController().signal, onLine: (line) => lines.push(line) })
    await play({ easy, say: (text) => stdout.emit('data', Buffer.from(text)), warn: (text) => stderr.emit('data', Buffer.from(text)), lines, finish: () => { fs.writeFileSync(output, 'mp4'); end({ code: 0 }) } })
    return { result: await result, lines, listening: easy.listeners.size }
  } finally {
    global.setTimeout = real
    process.env.PATH = before
    cleanup()
  }
}

test('the wait for another render doesn’t count against the 90 minutes', async () => {
  const { result, lines } = await render(600, async ({ say, warn, finish }) => {
    say('Checking browser...\n')
    // As HyperFrames does: the wait on one stream, the progress on the other.
    warn('  Waiting for another render to finish (pid 1, project X, running 0s). Renders run one at a time per user account; pass --no-wait to stop instead.\n  Lock: C:\\locks\\render.lock\n')
    await wait(400)
    say('@hf-progress {"code":"capture","done":1,"total":180,"pct":1}\n')
    // Past the first 600 ms, and inside the 600 ms of its own turn.
    await wait(400)
    finish()
  })
  assert.deepEqual(result, { ok: true, detail: '' })
  assert.ok(lines.includes('waiting for another render to finish'), 'the page says what it waits for')
})

test('a wait longer than the limit isn’t a failure, and a line that arrives in pieces is still read', async () => {
  const { result, lines } = await render(300, async ({ say, warn, lines, finish }) => {
    warn('  Waiting for another ren')
    // Printed before the wait and read after it, and a warning during it: neither means the turn has come.
    say('Browser: cache\n')
    warn('der to finish (pid 1, project X, running 0s).\r\n  Lock: C:\\locks\\render.lock\n')
    warn('(node:1) Warning: something is deprecated\n')
    say('Late line\n')
    await wait(700)
    assert.equal(lines.at(-1), 'waiting for another render to finish')
    say('@hf-progress {"done":1}\n')
    await wait(150)
    // The same words later (a title in the video, say) are not a second wait.
    say('Waiting for another render to finish\n')
    finish()
  })
  assert.deepEqual(result, { ok: true, detail: '' })
  assert.equal(lines.filter((line) => line === 'waiting for another render to finish').length, 1)
  assert.ok(lines.includes('Browser: cache'))
  assert.ok(!lines.includes('Late line'))
})

test('a render that hangs is still stopped, with or without a wait before it', async () => {
  for (const waited of [false, true]) {
    const { result } = await render(200, async ({ say }) => {
      if (waited) {
        say('Waiting for another render to finish (pid 1)\n')
        // Longer than a line of the other stream can be late.
        await wait(600)
      }
      say('Capturing frame 1/180 (2 workers)\n')
    })
    assert.equal(result.ok, false)
    assert.match(result.detail, /longer than 90 minutes/)
  }
})

test('a render slowed down by "Go easy on this PC" gets that setting’s time, and keeps it (BUG-239)', async () => {
  const slowed = await render(200, async ({ easy, say, finish }) => {
    say('Capturing frame 1/180 (2 workers)\n')
    easy.set(true)
    easy.set(false)
    await wait(500)
    finish()
  })
  assert.deepEqual(slowed.result, { ok: true, detail: '' })
  assert.equal(slowed.listening, 0, 'nothing listens once the render has ended')
})
