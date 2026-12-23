'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// BUG-026: an agy run that never ends no longer holds Stop, quitting and every other agy run forever.
// It is ended after a time limit, and the quit dialog can end it.

/** A fake agy first on PATH, with the home folder pointed at the test: signed in, and a `-p` run never exits. */
function hangingAgy() {
  const { dir, cleanup } = tempDir('bridgeclip-agy-limit-')
  const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, PATH: process.env.PATH }
  process.env.HOME = dir
  process.env.USERPROFILE = dir
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude')
  const skill = path.join(dir, 'claude', 'skills', 'armaan-longform')
  fs.mkdirSync(skill, { recursive: true })
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# armaan-longform (test)\n')
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'fake-agy.js'), `
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('agy 1.4.0'); process.exit(0) }
const log = args.indexOf('--log-file')
if (log >= 0) fs.writeFileSync(args[log + 1], 'Authenticated successfully as test@example.com\\n')
if (args.includes('models')) { console.log('gemini-test-high'); process.exit(0) }
fs.writeFileSync(path.join(__dirname, 'started.txt'), String(process.pid))
let mode = 'hang'
try { mode = fs.readFileSync(path.join(__dirname, 'mode.txt'), 'utf8').trim() } catch {}
if (mode === 'done-hang') {
  fs.mkdirSync(path.join(process.cwd(), 'logs'), { recursive: true })
  fs.writeFileSync(path.join(process.cwd(), 'logs', 'research.json'), JSON.stringify({ status: 'done' }))
}
setInterval(() => {}, 1000)
`)
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'agy.cmd'), '@echo off\r\nnode "%~dp0\\fake-agy.js" %*\r\n')
  else {
    fs.writeFileSync(path.join(bin, 'agy'), `#!/usr/bin/env node\nrequire(${JSON.stringify(path.join(bin, 'fake-agy.js'))})\n`)
    fs.chmodSync(path.join(bin, 'agy'), 0o755)
  }
  process.env.PATH = `${bin}${path.delimiter}${before.PATH}`
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const quits = []
  const dialogs = []
  electron.app.quit = () => quits.push(Date.now())
  const answers = []
  electron.dialog = { showMessageBox: async (...args) => {
    const options = args[args.length - 1]
    dialogs.push(options)
    return { response: options.buttons.indexOf(answers.shift() ?? 'End the agy run and quit') }
  } }
  const app = loadMain(`
    export * as task from './src/main/longform/agy-task'
    export * as images from './src/main/longform/agy-images'
    export * as gate from './src/main/longform/agy-gate'
    export { callOffQuitAfterAgy, guardQuit, quittingAfterAgy } from './src/main/longform/runner'
    export { longformDataFolder } from './src/main/longform/settings'
    export { resolveCli } from './src/main/assistant/cli-process'
  `, { electron })
  const folder = path.join(dir, 'storage', 'projects', 'video')
  fs.mkdirSync(folder, { recursive: true })
  const context = (fields = {}) => ({
    videoId: '00000000-0000-4000-8000-000000000026', videoFolder: folder, storageFolder: path.join(dir, 'storage'), phaseId: 'research',
    task: 'research', chapter: null, choice: { provider: 'antigravity', model: 'gemini-test-high', effort: 'high' }, resumeSession: null,
    signal: new AbortController().signal, quitting: () => false,
    onSession: () => {}, onTokens: () => {}, onConversation: () => {}, onAccount: () => {}, onAgyRun: () => {},
    ...fields
  })
  const gateRuns = () => JSON.parse(fs.readFileSync(path.join(app.longformDataFolder(), 'agy-runs.json'), 'utf8')).runs
  return {
    app, bin, folder, context, quits, dialogs, answers, gateRuns,
    mode: (next) => fs.writeFileSync(path.join(bin, 'mode.txt'), next),
    started: () => fs.existsSync(path.join(bin, 'started.txt')),
    cleanup: () => {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      cleanup()
    }
  }
}

async function assertFakeAgy(app, bin) {
  const cli = await app.resolveCli('agy')
  assert.ok(cli && [cli.command, ...cli.prefixArgs].some((part) => path.resolve(part).startsWith(path.resolve(bin))), 'the agy found must be the test’s fake')
}

async function until(what, check, timeout = 20000) {
  const end = Date.now() + timeout
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

test('an agy run that goes past its time limit is ended, recorded as an error, and frees the gate', { timeout: 30000 }, async () => {
  const { app, bin, context, gateRuns, cleanup } = hangingAgy()
  try {
    await assertFakeAgy(app, bin)
    const outcome = await app.task.runAgyTask(context({ agyRunLimitMs: 1500 }))
    assert.equal(outcome.status, 'blocked')
    assert.match(outcome.reason, /time limit/)
    assert.equal(app.gate.agyRunActive(), false)
    assert.deepEqual(gateRuns().map((run) => run.result), ['error'], 'ended once, not retried')
  } finally { cleanup() }
})

test('the running agy can be ended, and its phase is recorded as interrupted', { timeout: 30000 }, async () => {
  const { app, bin, context, started, cleanup } = hangingAgy()
  try {
    await assertFakeAgy(app, bin)
    assert.equal(app.gate.endAgyRun(), false, 'nothing to end yet')
    const running = app.task.runAgyTask(context())
    await until('agy to start', () => started() && app.gate.agyRunActive())
    assert.equal(app.gate.endAgyRun(), true)
    const outcome = await running
    assert.equal(outcome.status, 'interrupted')
    assert.equal(app.gate.agyRunActive(), false)
  } finally { cleanup() }
})

test('the quit dialog can end a running agy run, and BridgeClip then quits', { timeout: 30000 }, async () => {
  const { app, bin, context, started, quits, dialogs, cleanup } = hangingAgy()
  try {
    await assertFakeAgy(app, bin)
    const running = app.task.runAgyTask(context())
    await until('agy to start', () => started() && app.gate.agyRunActive())
    let prevented = false
    app.guardQuit({ preventDefault: () => { prevented = true } }, () => {})
    assert.equal(prevented, true)
    assert.equal((await running).status, 'interrupted')
    await until('the quit', () => quits.length > 0)
    assert.deepEqual(dialogs[0].buttons, ['Quit when this agy run finishes', 'End the agy run and quit', 'Keep BridgeClip open'])
  } finally { cleanup() }
})

test('the gate frees after the time limit even when the ended agy never reports its exit', { timeout: 10000 }, async () => {
  const { app, cleanup } = hangingAgy()
  try {
    // A grandchild holding agy's output open, or a kill Windows refused: the exit never arrives.
    const stuck = { exited: new Promise(() => {}), stop: () => {} }
    const started = Date.now()
    const result = await app.gate.waitForAgyRun(stuck, 200, 300)
    assert.equal(result.ended, 'limit')
    assert.equal(result.code, null)
    assert.ok(Date.now() - started < 5000)
  } finally { cleanup() }
})

test('after choosing to quit when the run finishes, the next quit can still end the run', { timeout: 30000 }, async () => {
  const { app, bin, context, started, quits, dialogs, answers, cleanup } = hangingAgy()
  try {
    await assertFakeAgy(app, bin)
    const running = app.task.runAgyTask(context())
    await until('agy to start', () => started() && app.gate.agyRunActive())
    answers.push('Quit when this agy run finishes')
    app.guardQuit({ preventDefault: () => {} }, () => {})
    await until('the first answer', () => dialogs.length === 1)
    await new Promise((resolve) => setTimeout(resolve, 200))
    // The run seems stuck: closing the window again asks again, and this time ends it.
    answers.push('End the agy run and quit')
    app.guardQuit({ preventDefault: () => {} }, () => {})
    await until('the second dialog', () => dialogs.length === 2)
    assert.equal((await running).status, 'interrupted')
    await until('the quit', () => quits.length > 0)
  } finally { cleanup() }
})

test('a run that wrote its log as done and then never exits counts as done at the time limit', { timeout: 30000 }, async () => {
  const { app, bin, context, mode, cleanup } = hangingAgy()
  try {
    await assertFakeAgy(app, bin)
    mode('done-hang')
    const outcome = await app.task.runAgyTask(context({ agyRunLimitMs: 2000 }))
    assert.equal(outcome.status, 'done', outcome.reason)
  } finally { cleanup() }
})

test('a run stopped by the person and then ended by the time limit says it was stopped', { timeout: 30000 }, async () => {
  const { app, bin, context, started, cleanup } = hangingAgy()
  try {
    await assertFakeAgy(app, bin)
    const stop = new AbortController()
    const running = app.task.runAgyTask(context({ agyRunLimitMs: 2500, signal: stop.signal }))
    await until('agy to start', () => started() && app.gate.agyRunActive())
    stop.abort()
    const outcome = await running
    assert.equal(outcome.status, 'interrupted')
    assert.equal(outcome.reason, 'Stopped by you.')
  } finally { cleanup() }
})

test('an image run with a damaged agy pacing record says how to fix it instead of waiting forever (BUG-087)', { timeout: 30000 }, async () => {
  const { app, bin, folder, cleanup } = hangingAgy()
  try {
    await assertFakeAgy(app, bin)
    fs.writeFileSync(path.join(app.longformDataFolder(), 'agy-runs.json'), '{ not json')
    const request = { id: 'a1', prompt: 'A red circle on white.', aspect: '16:9', refs: [], out: 'assets/a1.png', outFile: path.join(folder, 'assets', 'a1.png') }
    let timer
    const result = await Promise.race([
      app.images.makeImages({ videoId: '00000000-0000-4000-8000-000000000026', videoFolder: folder, onAgyRun: () => {}, agyRunLimitMs: 1500 }, [request], new AbortController().signal),
      new Promise((resolve) => { timer = setTimeout(() => resolve('still waiting'), 8000) })
    ]).finally(() => clearTimeout(timer))
    assert.notEqual(result, 'still waiting')
    assert.equal(result.status, 'error')
    assert.match(result.reason, /damaged\. Delete .*agy-runs\.json/)
  } finally { cleanup() }
})

test('an image run past its time limit is ended, says why, and frees the gate', { timeout: 30000 }, async () => {
  const { app, bin, folder, cleanup } = hangingAgy()
  try {
    await assertFakeAgy(app, bin)
    const reports = []
    const request = { id: 'a1', prompt: 'A red circle on white.', aspect: '16:9', refs: [], out: 'assets/a1.png', outFile: path.join(folder, 'assets', 'a1.png') }
    const result = await app.images.makeImages({ videoId: '00000000-0000-4000-8000-000000000026', videoFolder: folder, onAgyRun: (run) => reports.push(run), agyRunLimitMs: 1500 }, [request])
    assert.equal(result.status, 'error')
    assert.match(result.reason, /time limit/)
    assert.equal(app.gate.agyRunActive(), false)
    assert.deepEqual(reports.map((run) => run.result), ['error'])
  } finally { cleanup() }
})

test('opening BridgeClip again calls off the quit that waits for the run (BUG-237)', { timeout: 30000 }, async () => {
  const { app, bin, context, started, quits, dialogs, answers, cleanup } = hangingAgy()
  try {
    await assertFakeAgy(app, bin)
    const stop = new AbortController()
    // Stop never ends a run that is going (only its time limit does), so it needs a short one here.
    const running = app.task.runAgyTask(context({ agyRunLimitMs: 2500, signal: stop.signal }))
    await until('agy to start', () => started() && app.gate.agyRunActive())
    answers.push('Quit when this agy run finishes')
    app.guardQuit({ preventDefault: () => {} }, () => {})
    await until('the answer', () => app.quittingAfterAgy())
    app.callOffQuitAfterAgy()
    assert.equal(app.quittingAfterAgy(), false)
    stop.abort()
    await running
    await new Promise((resolve) => setTimeout(resolve, 1200))
    assert.equal(quits.length, 0)
    assert.equal(dialogs.length, 1)
  } finally { cleanup() }
})

test('a step whose agy gives no answer stops with the check’s own reason (BUG-319)', async () => {
  const w = hangingAgy()
  try {
    // agy as it is without the internet: no sign-in line, no models.
    fs.writeFileSync(path.join(w.bin, 'fake-agy.js'), "if (process.argv[2] === '--version') console.log('agy 1.4.0')\n")
    const outcome = await w.app.task.runAgyTask(w.context({ agyCheckWaitsMs: [1] }))
    assert.equal(outcome.status, 'blocked')
    assert.match(outcome.reason, /may be signed out or offline.*internet connection/)
    assert.doesNotMatch(outcome.reason, /not signed in/)
    const images = await w.app.images.makeImages({ videoId: 'v', videoFolder: w.folder, onAgyRun: () => {}, agyCheckWaitsMs: [1] }, [])
    assert.equal(images.status, 'error')
    assert.match(images.reason, /may be signed out or offline/)
    assert.equal(fs.existsSync(path.join(w.app.longformDataFolder(), 'agy-runs.json')), false, 'no run was counted')
  } finally { w.cleanup() }
})
