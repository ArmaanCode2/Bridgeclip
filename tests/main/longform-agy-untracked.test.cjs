'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// BUG-019: Long-form Claude tasks get the web tools only where the skill needs them, and agy runs a
// task starts itself (past the Bash(agy:*) prefix rule) are found afterwards and counted against the
// agy pacing limits.

function workspace() {
  const { dir, cleanup } = tempDir('bridgeclip-agy-untracked-')
  const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  // agy keeps its conversations under ~/.gemini/antigravity-cli/brain; point the home folder here.
  process.env.HOME = dir
  process.env.USERPROFILE = dir
  const { electron } = fakeElectron(dir)
  const app = loadMain(`
    export * as gate from './src/main/longform/agy-gate'
    export * as task from './src/main/longform/claude-task'
    export { longformDataFolder } from './src/main/longform/settings'
  `, { electron })
  const brain = path.join(dir, '.gemini', 'antigravity-cli', 'brain')
  fs.mkdirSync(brain, { recursive: true })
  const conversation = () => {
    const id = randomUUID()
    fs.mkdirSync(path.join(brain, id))
    return id
  }
  const writeGate = (runs) => fs.writeFileSync(path.join(app.longformDataFolder(), 'agy-runs.json'), JSON.stringify({ runs, blockedUntil: null }))
  return {
    app, conversation, writeGate,
    cleanup: () => {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      cleanup()
    }
  }
}

const iso = (ms) => new Date(ms).toISOString()

test('only research and fact-check get web search and fetch; every task keeps the agy prefix rule', () => {
  const { app, cleanup } = workspace()
  try {
    const args = (task) => app.task.claudeTaskArgs({ task, prompt: 'p', model: 'sonnet', effort: 'medium', storageFolder: 'S', mcpConfig: 'mcp.json', resumeSession: null })
    const allowed = (task) => args(task)[args(task).indexOf('--allowedTools') + 1].split(',')
    for (const task of ['research', 'factcheck']) {
      assert.ok(allowed(task).includes('WebSearch') && allowed(task).includes('WebFetch'), task)
    }
    for (const task of ['style', 'script', 'storyboard', 'voice', 'images', 'sound', 'animate', 'review', 'youtube']) {
      assert.ok(!allowed(task).includes('WebSearch') && !allowed(task).includes('WebFetch'), task)
      assert.ok(allowed(task).includes('Bash') && allowed(task).includes('Read'), task)
      assert.deepEqual(args(task).slice(args(task).indexOf('--disallowedTools') + 1, args(task).indexOf('--disallowedTools') + 3), ['Bash(agy:*)', 'Bash(agy.exe:*)'])
    }
  } finally { cleanup() }
})

test('an agy conversation no gate run started is found, counted against the limits, and not counted twice', () => {
  const { app, conversation, writeGate, cleanup } = workspace()
  try {
    const now = Date.now()
    // A run BridgeClip let through an hour ago, long finished.
    writeGate([{ id: 'old', startedAt: iso(now - 3_600_000), endedAt: iso(now - 3_590_000), images: 2, videoId: 'v', conversationId: null, result: 'ok' }])
    const before = app.gate.agyPacingState().runsToday
    const outside = conversation()
    const found = app.gate.untrackedAgyConversations(now - 60_000)
    assert.deepEqual(found.map((entry) => entry.id), [outside])
    app.gate.recordUntrackedAgyRuns(found, 'video-1')
    assert.equal(app.gate.agyPacingState().runsToday, before + 1)
    // Recorded now, so the next check doesn't find it again.
    assert.deepEqual(app.gate.untrackedAgyConversations(now - 60_000), [])
    app.gate.recordUntrackedAgyRuns(found, 'video-1')
    assert.equal(app.gate.agyPacingState().runsToday, before + 1)
  } finally { cleanup() }
})

test('conversations of BridgeClip’s own runs, finished or still going, are not counted', () => {
  const { app, conversation, writeGate, cleanup } = workspace()
  try {
    const now = Date.now()
    const own = conversation()
    const subAgent = conversation()
    // One run recorded with its conversation; one still going (no conversation yet), whose window covers the sub-agent.
    writeGate([
      { id: 'a', startedAt: iso(now - 20_000), endedAt: iso(now - 15_000), images: 1, videoId: 'v', conversationId: own, result: 'ok' },
      { id: 'b', startedAt: iso(now - 3_000), endedAt: null, images: 1, videoId: 'v', conversationId: null, result: 'running' }
    ])
    assert.deepEqual(app.gate.untrackedAgyConversations(now - 60_000).map((entry) => entry.id).filter((id) => id === own || id === subAgent), [])
    // Older than the task: not the task's.
    assert.deepEqual(app.gate.untrackedAgyConversations(Date.now() + 60_000), [])
  } finally { cleanup() }
})

test('a task’s connection token is in a private file, never its command line or the environment its commands inherit (BUG-019)', () => {
  const { app, cleanup } = workspace()
  try {
    const config = app.task.writeMcpConfigFile('http://127.0.0.1:5555/mcp', 'secret-task-token')
    try {
      const saved = JSON.parse(fs.readFileSync(config.path, 'utf8'))
      assert.deepEqual(saved.mcpServers.bridgeclip, { type: 'http', url: 'http://127.0.0.1:5555/mcp', headers: { Authorization: 'Bearer secret-task-token' } })
      if (process.platform !== 'win32') assert.equal(fs.statSync(config.path).mode & 0o077, 0, 'only the user can read it')
      const args = app.task.claudeTaskArgs({ task: 'script', prompt: 'p', model: 'sonnet', effort: 'medium', storageFolder: 'S', mcpConfig: config.path, resumeSession: null })
      assert.equal(args[args.indexOf('--mcp-config') + 1], config.path)
      assert.ok(!args.join(' ').includes('secret-task-token'), 'not on the command line')
      assert.ok(!args.join(' ').includes('BRIDGECLIP_MCP_TOKEN'), 'no environment variable is asked for')
    } finally { config.remove() }
    assert.equal(fs.existsSync(config.path), false, 'removed afterwards')
    assert.doesNotThrow(() => config.remove(), 'removing twice is harmless')
  } finally { cleanup() }
})

/** Settles with the promise's outcome, or 'still waiting' after ms. */
function within(promise, ms) {
  let timer
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve('still waiting'), ms) })
  return Promise.race([promise.then((value) => ({ value }), (error) => ({ error })), late]).finally(() => clearTimeout(timer))
}

test('a damaged agy pacing record answers a run that can be stopped, instead of leaving it waiting, and a repaired one works again (BUG-087)', async () => {
  const { app, writeGate, cleanup } = workspace()
  try {
    const file = path.join(app.longformDataFolder(), 'agy-runs.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{ not json')
    const answer = await within(app.gate.acquireAgyRun({ videoId: null, images: 0, maxWaitMs: 1000, signal: new AbortController().signal }), 2000)
    assert.notEqual(answer, 'still waiting', 'the run gets an answer')
    assert.match(answer.error?.message ?? '', /damaged/)
    writeGate([])
    const next = await within(app.gate.acquireAgyRun({ videoId: null, images: 0, maxWaitMs: 1000, signal: new AbortController().signal }), 2000)
    assert.equal(next.value?.ok, true, 'the gate is free again')
    next.value.ticket.cancel()
  } finally { cleanup() }
})

test('a limit with no reset time leaves the gate a guessed time, which a pause can be recognised by (BUG-090)', async () => {
  const { app, writeGate, cleanup } = workspace()
  try {
    writeGate([])
    const first = await app.gate.acquireAgyRun({ videoId: null, images: 0, maxWaitMs: 1000 })
    first.ticket.finish({ result: 'limit' })
    const guessed = JSON.parse(fs.readFileSync(path.join(app.longformDataFolder(), 'agy-runs.json'), 'utf8')).blockedUntil
    assert.equal(app.gate.agyResumeGuessed(guessed), true)
    assert.equal(app.gate.agyResumeGuessed(new Date(Date.parse(guessed) + 30 * 1000).toISOString()), true, 'a time copied from it a moment later')
    assert.equal(app.gate.agyResumeGuessed(new Date(Date.parse(guessed) + 3 * 60 * 60 * 1000).toISOString()), false)
    writeGate([])
    const second = await app.gate.acquireAgyRun({ videoId: null, images: 0, maxWaitMs: 1000 })
    const real = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
    second.ticket.finish({ result: 'limit', blockedUntil: real })
    assert.equal(app.gate.agyResumeGuessed(real), false, 'a reset time agy gave is real')
  } finally { cleanup() }
})

test('what was recorded while the clock was ahead no longer holds agy, and the record stays as it is (BUG-318)', () => {
  const { app, cleanup } = workspace()
  const file = path.join(app.longformDataFolder(), 'agy-runs.json')
  const HOUR = 60 * 60_000, YEAR = 365 * 24 * HOUR
  const run = (id, startedAt, endedAt, result = 'ok') => ({ id, startedAt: iso(startedAt), endedAt: iso(endedAt), images: 5, videoId: null, conversationId: null, result })
  const state = (saved, at) => {
    fs.writeFileSync(file, JSON.stringify(saved))
    const shown = app.gate.agyPacingState(at)
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(saved), 'reading changes nothing')
    return shown
  }
  try {
    // Noon, so that "today" doesn't depend on when the test runs.
    const now = new Date(2026, 11, 23, 12).getTime()
    const ahead = Array.from({ length: 12 }, (_, i) => run(`ahead-${i}`, now + YEAR + i * HOUR / 20, now + YEAR + i * HOUR / 20 + 60_000))
    let shown = state({ runs: [run('old', now - 3 * HOUR, now - 2 * HOUR), ...ahead], blockedUntil: null }, now)
    assert.equal(shown.nextAllowedAt, null, 'neither the pause after a run nor the hourly limit waits for that date')
    assert.deepEqual([shown.runsToday, shown.runsLastHour, shown.imagesToday], [1, 0, 5])

    // The clock jumped back while a run was going: its end is ahead, its start isn't.
    assert.equal(state({ runs: [run('across', now - HOUR / 2, now + YEAR)], blockedUntil: null }, now).nextAllowedAt, null)

    // A limit found then is left out, also when another run came after it. Any other reset, however far ahead, stays.
    for (const runs of [[run('a', now + YEAR, now + YEAR, 'limit')], [run('a', now + YEAR, now + YEAR, 'limit'), run('b', now + YEAR + HOUR, now + YEAR + 2 * HOUR)]]) {
      assert.equal(state({ runs, blockedUntil: iso(now + YEAR + HOUR), blockedAt: iso(now + YEAR) }, now).blockedUntil, null)
    }
    const week = iso(now + 7 * 24 * HOUR)
    for (const blockedAt of [iso(now - HOUR), undefined]) {
      shown = state({ runs: [run('fine', now - HOUR, now - HOUR, 'limit')], blockedUntil: week, blockedAt }, now)
      assert.deepEqual([shown.blockedUntil, shown.nextAllowedAt], [week, week])
    }

    // The clock is hours behind, before Windows sets it: afterwards everything counts again, as nothing was changed.
    const real = { runs: [run('one', now - HOUR / 2, now - HOUR / 3), run('two', now - HOUR / 4, now - HOUR / 6, 'limit')], blockedUntil: iso(now + 3 * HOUR), blockedAt: iso(now - HOUR / 6) }
    state(real, now - 6 * HOUR)
    shown = state(real, now)
    assert.deepEqual([shown.blockedUntil, shown.runsLastHour], [real.blockedUntil, 2])
  } finally { cleanup() }
})
