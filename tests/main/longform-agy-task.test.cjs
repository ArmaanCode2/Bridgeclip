'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// BUG-022: an agy research or fact-check run that finished its work is not turned into a limit pause
// because its transcript holds a 429 agy got past; a limit still pauses a run that didn't finish.

const CONVERSATION = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeee22'
const HOUR = 60 * 60 * 1000

/**
 * A fake agy first on PATH, with the home folder pointed at the test. `--log-file <f> models` signs in as
 * test@example.com. A `-p` run prints a successful result and leaves a transcript holding a 429 with a
 * reset time; in mode `done` it also writes logs/<task>.json as done, in mode `nolog` it doesn't.
 */
function agyWorkspace(resetAt) {
  const { dir, cleanup } = tempDir('bridgeclip-agy-task-')
  const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, PATH: process.env.PATH }
  process.env.HOME = dir
  process.env.USERPROFILE = dir
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude')
  const skill = path.join(dir, 'claude', 'skills', 'armaan-longform')
  fs.mkdirSync(skill, { recursive: true })
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# armaan-longform (test)\n')
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'mode.txt'), 'done')
  const transcript = path.join(dir, '.gemini', 'antigravity-cli', 'brain', CONVERSATION, '.system_generated', 'logs', 'transcript.jsonl')
  fs.writeFileSync(path.join(bin, 'fake-agy.js'), `
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2)
fs.appendFileSync(path.join(__dirname, 'runs.jsonl'), JSON.stringify(args) + '\\n')
if (args[0] === '--version') { console.log('agy 1.4.0'); process.exit(0) }
const log = args.indexOf('--log-file')
if (log >= 0) fs.writeFileSync(args[log + 1], 'Authenticated successfully as test@example.com\\n')
if (args.includes('models')) { console.log('gemini-test-high'); process.exit(0) }
if (!args.includes('-p')) process.exit(2)
const mode = fs.readFileSync(path.join(__dirname, 'mode.txt'), 'utf8').trim()
fs.mkdirSync(path.dirname(${JSON.stringify(transcript)}), { recursive: true })
fs.writeFileSync(${JSON.stringify(transcript)}, JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ metadata: { quotaResetTimeStamp: '${resetAt}' } }] } }) + '\\n')
if (mode === 'done') {
  fs.mkdirSync(path.join(process.cwd(), 'logs'), { recursive: true })
  fs.writeFileSync(path.join(process.cwd(), 'logs', 'research.json'), JSON.stringify({ status: 'done' }))
}
if (fs.existsSync(path.join(__dirname, 'noisy'))) for (let i = 0; i < 50; i++) console.log(JSON.stringify({ progress: i, note: 'x'.repeat(100000) }))
console.log(JSON.stringify({ conversation_id: '${CONVERSATION}', status: 'SUCCESS', usage: { total_tokens: 1200 } }))
`)
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'agy.cmd'), '@echo off\r\nnode "%~dp0\\fake-agy.js" %*\r\n')
  else {
    fs.writeFileSync(path.join(bin, 'agy'), `#!/usr/bin/env node\nrequire(${JSON.stringify(path.join(bin, 'fake-agy.js'))})\n`)
    fs.chmodSync(path.join(bin, 'agy'), 0o755)
  }
  process.env.PATH = `${bin}${path.delimiter}${before.PATH}`
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const app = loadMain(`
    export * as task from './src/main/longform/agy-task'
    export { longformDataFolder } from './src/main/longform/settings'
    export { resolveCli } from './src/main/assistant/cli-process'
  `, { electron })
  const folder = path.join(dir, 'storage', 'projects', 'video')
  fs.mkdirSync(folder, { recursive: true })
  const reports = []
  const context = {
    videoId: '00000000-0000-4000-8000-000000000022', videoFolder: folder, storageFolder: path.join(dir, 'storage'), phaseId: 'research',
    task: 'research', chapter: null, choice: { provider: 'antigravity', model: 'gemini-test-high', effort: 'high' }, resumeSession: null,
    signal: new AbortController().signal, quitting: () => false,
    onSession: () => {}, onTokens: () => {}, onConversation: () => {}, onAccount: () => {}, onAgyRun: (run, kind) => reports.push({ ...run, kind })
  }
  const gate = () => JSON.parse(fs.readFileSync(path.join(app.longformDataFolder(), 'agy-runs.json'), 'utf8'))
  return {
    app, bin, context, reports, gate,
    mode: (next) => fs.writeFileSync(path.join(bin, 'mode.txt'), next),
    taskRuns: () => fs.readFileSync(path.join(bin, 'runs.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((args) => args.includes('-p')).length,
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

test('the limit in an agy run’s transcript decides the run only when the run didn’t finish', () => {
  const { app, cleanup } = agyWorkspace(new Date(Date.now() + HOUR).toISOString())
  try {
    const now = Date.parse('2026-12-03T10:00:00.000Z')
    const later = '2026-12-03T12:00:00.000Z'
    const limit = (resetAt) => ({ limited: true, resetAt, message: 'You have exhausted your capacity' })
    const none = { limited: false, resetAt: null, message: null }
    const verdict = (run) => app.task.agyRunVerdict(run, now)
    // Finished and logged done: a 429 agy got past is not a limit.
    assert.deepEqual(verdict({ failed: false, finished: true, limit: limit(later) }), { kind: 'ok', recovered: true })
    assert.deepEqual(verdict({ failed: false, finished: true, limit: none }), { kind: 'ok', recovered: false })
    // Its own log says done, though agy's last turn failed: the work is done, nothing runs again.
    assert.deepEqual(verdict({ failed: true, finished: true, limit: limit(later) }), { kind: 'ok', recovered: true })
    assert.deepEqual(verdict({ failed: true, finished: true, limit: none }), { kind: 'ok', recovered: false })
    // Failed, or no finished log: the limit pauses until its reset, or an hour when agy gave none.
    assert.deepEqual(verdict({ failed: true, finished: false, limit: limit(later) }), { kind: 'limit', resumeAfter: later, reason: 'You have exhausted your capacity' })
    assert.deepEqual(verdict({ failed: false, finished: false, limit: limit(later) }), { kind: 'limit', resumeAfter: later, reason: 'You have exhausted your capacity' })
    assert.equal(verdict({ failed: true, finished: false, limit: limit(null) }).resumeAfter, new Date(now + HOUR).toISOString())
    // That hour is a guess, and says so, so a run of guesses can be limited (BUG-090).
    assert.equal(verdict({ failed: true, finished: false, limit: limit(null) }).guessed, true)
    // A reset time already past is no reason to pause: the run counts as it ended.
    assert.deepEqual(verdict({ failed: true, finished: false, limit: limit('2026-12-03T09:00:00.000Z') }), { kind: 'error' })
    assert.deepEqual(verdict({ failed: false, finished: false, limit: limit('2026-12-03T09:00:00.000Z') }), { kind: 'ok', recovered: false })
    assert.deepEqual(verdict({ failed: true, finished: false, limit: none }), { kind: 'error' })
  } finally { cleanup() }
})

test('a research run that finished with a 429 in its transcript is done, and the agy gate is not blocked', async () => {
  const resetAt = new Date(Date.now() + 3 * HOUR).toISOString()
  const { app, bin, context, reports, gate, taskRuns, cleanup } = agyWorkspace(resetAt)
  try {
    await assertFakeAgy(app, bin)
    const outcome = await app.task.runAgyTask(context)
    assert.equal(outcome.status, 'done', outcome.reason)
    assert.equal(taskRuns(), 1)
    assert.equal(gate().blockedUntil, null)
    assert.deepEqual(reports.map((report) => report.result), ['ok'])
    assert.match(reports[0].detail, /limit/i, 'Activity says agy got past a limit')
  } finally { cleanup() }
})

test('a run that prints more than BridgeClip keeps still has its result read from the end (BUG-062)', async () => {
  const { app, bin, context, reports, cleanup } = agyWorkspace(new Date(Date.now() + 2 * HOUR).toISOString())
  try {
    await assertFakeAgy(app, bin)
    fs.writeFileSync(path.join(bin, 'noisy'), '')
    const conversations = []
    const tokens = []
    const outcome = await app.task.runAgyTask({ ...context, onConversation: (id) => conversations.push(id), onTokens: (count) => tokens.push(count) })
    assert.equal(outcome.status, 'done')
    assert.deepEqual(conversations, [CONVERSATION])
    assert.deepEqual(tokens, [1200])
    assert.equal(reports.at(-1).result, 'ok')
  } finally { cleanup() }
})

test('a research run that left no finished log with a 429 in its transcript pauses until the reset', async () => {
  const resetAt = new Date(Date.now() + 3 * HOUR).toISOString()
  const { app, bin, context, reports, gate, mode, cleanup } = agyWorkspace(resetAt)
  try {
    await assertFakeAgy(app, bin)
    mode('nolog')
    const outcome = await app.task.runAgyTask(context)
    assert.equal(outcome.status, 'paused')
    assert.equal(outcome.resumeAfter, resetAt)
    assert.equal(gate().blockedUntil, resetAt)
    assert.deepEqual(reports.map((report) => report.result), ['limit'])
  } finally { cleanup() }
})
