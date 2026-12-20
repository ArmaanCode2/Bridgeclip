'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { loadMain, tempDir, fakeElectron, ROOT } = require('../zernio/support/load-main.cjs')

const CID = '11111111-2222-4333-8444-555555555555'

test('BUG-020: agy-task with no reset timestamp saves blockedGuessed=true in agy-runs.json', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-bug020-')
  const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, PATH: process.env.PATH }
  try {
    process.env.HOME = dir
    process.env.USERPROFILE = dir
    process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude')
    const skill = path.join(dir, 'claude', 'skills', 'armaan-longform')
    fs.mkdirSync(skill, { recursive: true })
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '# armaan-longform\n')
    const bin = path.join(dir, 'bin')
    fs.mkdirSync(bin, { recursive: true })
    const transcript = path.join(dir, '.gemini', 'antigravity-cli', 'brain', CID, '.system_generated', 'logs', 'transcript.jsonl')
    fs.writeFileSync(path.join(bin, 'fake-agy.js'), `
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('agy 1.4.0'); process.exit(0) }
const log = args.indexOf('--log-file')
if (log >= 0) fs.writeFileSync(args[log + 1], 'Authenticated successfully as test@example.com\\n')
if (args.includes('models')) { console.log('gemini-test-high'); process.exit(0) }
fs.mkdirSync(path.dirname(${JSON.stringify(transcript)}), { recursive: true })
fs.writeFileSync(${JSON.stringify(transcript)}, JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You have exhausted your capacity' } }) + '\\n')
console.log(JSON.stringify({ conversation_id: '${CID}', status: 'ERROR', error: 'quota' }))
`)
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'agy.cmd'), '@echo off\r\nnode "%~dp0\\fake-agy.js" %*\r\n')
    else {
      fs.writeFileSync(path.join(bin, 'agy'), `#!/usr/bin/env node\nrequire(${JSON.stringify(path.join(bin, 'fake-agy.js'))})\n`)
      fs.chmodSync(path.join(bin, 'agy'), 0o755)
    }
    process.env.PATH = `${bin}${path.delimiter}${before.PATH}`
    const { electron } = fakeElectron(dir)
    const app = loadMain(`
      export * as task from './src/main/longform/agy-task'
      export { agyResumeGuessed } from './src/main/longform/agy-gate'
      export { longformDataFolder } from './src/main/longform/settings'
    `, { electron })
    const folder = path.join(dir, 'storage', 'projects', 'video')
    fs.mkdirSync(folder, { recursive: true })
    const outcome = await app.task.runAgyTask({
      videoId: '00000000-0000-4000-8000-000000000020',
      videoFolder: folder,
      storageFolder: path.join(dir, 'storage'),
      phaseId: 'research',
      task: 'research',
      chapter: null,
      choice: { provider: 'antigravity', model: 'gemini-test-high', effort: 'high' },
      resumeSession: null,
      signal: new AbortController().signal,
      quitting: () => false,
      onSession: () => {}, onTokens: () => {}, onConversation: () => {}, onAccount: () => {}, onAgyRun: () => {}
    })
    assert.equal(outcome.status, 'paused')
    const saved = JSON.parse(fs.readFileSync(path.join(app.longformDataFolder(), 'agy-runs.json'), 'utf8'))
    assert.equal(saved.blockedGuessed, true)
    assert.equal(app.agyResumeGuessed(saved.blockedUntil), true)
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    cleanup()
  }
})

test('BUG-021: agy-gate daily cap resets at local midnight across DST fall-back and spring-forward', () => {
  const script = `
    const { buildSync } = require('esbuild');
    const vm = require('node:vm');
    const path = require('node:path');
    const { fakeElectron, tempDir } = require(${JSON.stringify(path.join(ROOT, 'tests/zernio/support/load-main.cjs'))});
    const out = buildSync({
      stdin: { contents: "export { startOfTomorrow, nextAllowed } from './src/main/longform/agy-gate';", resolveDir: ${JSON.stringify(ROOT)}, loader: 'ts' },
      bundle: true, platform: 'node', format: 'cjs', write: false, external: ['electron']
    }).outputFiles[0].text;
    const { dir, cleanup } = tempDir('bridgeclip-dst-');
    try {
      const { electron } = fakeElectron(dir);
      const mod = { exports: {} };
      const req = (id) => id === 'electron' ? electron : require(id);
      vm.runInNewContext(out, { module: mod, exports: mod.exports, require: req, process, console, Date, Math, Buffer, setTimeout, clearTimeout, Promise });
      const fallBackNow = Date.parse('2026-11-02T04:15:00.000Z'); // 2026-11-01 23:15 EST
      const fallBackExpected = Date.parse('2026-11-02T05:00:00.000Z'); // 2026-11-02 00:00 EST
      const springNow = Date.parse('2026-03-09T02:15:00.000Z'); // 2026-03-08 22:15 EDT
      const springExpected = Date.parse('2026-03-09T04:00:00.000Z'); // 2026-03-09 00:00 EDT
      const rules = { gapSeconds: 0, runsPerHour: 10, runsPerDay: 1, imagesPerDay: 10 };
      const fallFile = { runs: [{ id: '1', startedAt: '2026-11-01T15:00:00.000Z', endedAt: '2026-11-01T15:01:00.000Z', images: 0, videoId: null, conversationId: null, result: 'ok' }], blockedUntil: null };
      const springFile = { runs: [{ id: '2', startedAt: '2026-03-08T15:00:00.000Z', endedAt: '2026-03-08T15:01:00.000Z', images: 0, videoId: null, conversationId: null, result: 'ok' }], blockedUntil: null };
      console.log(JSON.stringify({
        fallAt: mod.exports.nextAllowed(fallFile, 0, fallBackNow, rules).at,
        fallExpected: fallBackExpected,
        springAt: mod.exports.nextAllowed(springFile, 0, springNow, rules).at,
        springExpected
      }));
    } finally { cleanup(); }
  `
  const run = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, TZ: 'America/New_York' }, encoding: 'utf8' })
  assert.equal(run.status, 0, run.stderr)
  const parsed = JSON.parse(run.stdout.trim())
  assert.equal(parsed.fallAt, parsed.fallExpected, 'fall-back must wait until 00:00 EST next day')
  assert.equal(parsed.springAt, parsed.springExpected, 'spring-forward must wait until 00:00 EDT next day')
})

test('BUG-022: findAgyLimit ignores USER_INPUT/tool output prose and returns the latest structured error', () => {
  const { dir, cleanup } = tempDir('bridgeclip-bug022-')
  try {
    const { electron } = fakeElectron(dir)
    const app = loadMain(`export { findAgyLimit, parseDuration } from './src/main/longform/agy-transcript'`, { electron })
    const docWith429 = [
      JSON.stringify({ type: 'USER_INPUT', text: 'Explain RESOURCE_EXHAUSTED and "code": 429' }),
      JSON.stringify({ type: 'TOOL_RESULT', output: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","details":[{"metadata":{"quotaResetTimeStamp":"2026-12-20T20:00:00Z"}}]}}' }),
      JSON.stringify({ type: 'TOOL_RESULT', error: 'HTTP error fetching docs: RESOURCE_EXHAUSTED "code": 429' }),
      JSON.stringify({ error: { code: 500, message: 'tool quoted {"code":429,"status":"RESOURCE_EXHAUSTED"}' } }),
      JSON.stringify({ type: 'MODEL', content: 'API docs mention quota will reset in 1h' }),
      'truncated-trailing-garbage'
    ].join('\n')
    assert.equal(app.findAgyLimit(docWith429).limited, false)

    const oldThenNew = [
      JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ metadata: { quotaResetTimeStamp: '2026-01-01T00:00:00Z' } }] } }),
      JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ metadata: { quotaResetTimeStamp: '2026-12-25T12:00:00+02:00' } }] } }),
      JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You have exhausted your capacity' } })
    ].join('\n')
    const found = app.findAgyLimit(oldThenNew)
    assert.equal(found.limited, true)
    assert.equal(found.resetAt, '2026-12-25T10:00:00.000Z')

    // Mixed stdout JSON + plain-text AGY_ERROR stderr must still catch the quota limit.
    const mixed = [
      JSON.stringify({ conversation_id: CID, status: 'ERROR', error: 'request failed' }),
      'AGY_ERROR: RESOURCE_EXHAUSTED: quota will reset after 30m'
    ].join('\n')
    const mixedFound = app.findAgyLimit(mixed, Date.parse('2026-12-20T12:00:00Z'))
    assert.equal(mixedFound.limited, true)
    assert.equal(mixedFound.resetAt, '2026-12-20T12:30:00.000Z')

    // Generic status: 'ERROR' with RESOURCE_EXHAUSTED message must not be suppressed,
    // and an already-past resetAt must NOT carry forward onto a fresh reset-less 429.
    const staleThenGeneric = [
      JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ metadata: { quotaResetTimeStamp: '2020-01-01T00:00:00Z' } }] } }),
      JSON.stringify({ event: 'error', status: 'ERROR', message: 'RESOURCE_EXHAUSTED: capacity exceeded' })
    ].join('\n')
    const genericFound = app.findAgyLimit(staleThenGeneric, Date.parse('2026-12-20T12:00:00Z'))
    assert.equal(genericFound.limited, true)
    assert.equal(genericFound.resetAt, null, 'past resetAt must not carry forward onto fresh 429')

    assert.equal(app.parseDuration('1d2h'), (26 * 60 * 60) * 1000)
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { cleanup() }
  }
})

test('BUG-017: askAgyPlan waits on shared agy mutex, tracks conversation on init before exit, and exposes active state', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-bug017-')
  try {
    const app = loadMain(`
      export { askAgyPlan } from './src/main/agy-plan/chat'
      export { clipsAgyConversationIds } from './src/main/agy-plan/sessions'
      export { acquireAgyLock, agyPlanActive, endAgyPlanRun, onAgyPlanChange } from './src/main/agy-lock'
    `, {})
    const script = path.join(dir, 'slow-agy.js')
    fs.writeFileSync(script, `
console.log(JSON.stringify({ event: 'init', conversation_id: '${CID}' }));
setTimeout(() => {
  console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '{"ok":true}' } }));
}, 250);
`)
    const cli = { command: process.execPath, prefixArgs: [script], pathValue: process.env.PATH ?? '' }
    const q = { system: 's', prompt: 'p', schema: { type: 'object' }, model: 'm', timeoutMs: 5000 }

    // Hold shared lock first: askAgyPlan must wait until released.
    const release = await app.acquireAgyLock()
    let finished = false
    const pending = app.askAgyPlan(q, { cli, cwd: dir, cleanup: { cli: null, data: dir, cwd: dir } }).then((r) => { finished = true; return r })
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(finished, false)
    assert.equal(app.agyPlanActive(), false)
    release()

    // While running, active state is true, init conversation id is recorded before exit, and plan changes fire.
    let planChanges = 0
    const off = app.onAgyPlanChange(() => { planChanges++ })
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(app.agyPlanActive(), true)
    assert.equal(app.clipsAgyConversationIds().has(CID), true)
    const answer = await pending
    off()
    assert.equal(answer.ok, true)
    assert.equal(app.agyPlanActive(), false)
    assert.ok(planChanges >= 1)

    // endAgyPlanRun stops an active askAgyPlan call cleanly.
    const slow = app.askAgyPlan({ ...q, timeoutMs: 10000 }, { cli, cwd: dir, cleanup: { cli: null, data: dir, cwd: dir } })
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(app.endAgyPlanRun(), true)
    assert.equal((await slow).ok, false)
    assert.equal(app.agyPlanActive(), false)
  } finally {
    await new Promise((r) => setTimeout(r, 150))
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) } catch { cleanup() }
  }
})
