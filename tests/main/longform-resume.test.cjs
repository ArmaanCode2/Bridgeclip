'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// BUG-021: a Claude phase whose saved session Claude Code no longer has is run again with a new session,
// instead of failing the same way on every Continue; Start over always runs without the old session.

const VIDEO_ID = '00000000-0000-4000-8000-000000000021'
const OLD_SESSION = '11111111-2222-4333-8444-555555555521'
const NEW_SESSION = '11111111-2222-4333-8444-555555555522'

/**
 * A fake Claude Code first on PATH. Every run is recorded in runs.jsonl. In mode `stale` a run given
 * --resume fails the way Claude Code does for a session it no longer has; in mode `error` it fails for
 * another reason. A run without --resume writes logs/storyboard.json as done, except in mode `no-start`
 * (it fails before a session exists) and `limit` (the plan's usage limit, before any work).
 * A fake agy sits beside it: the Images phase checks agy's account first, and must never start the real one.
 */
function fakeClaude(dir) {
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'mode.txt'), 'stale')
  fs.writeFileSync(path.join(bin, 'fake-claude.js'), `
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2)
if (!args.includes('-p')) { console.log('2.9.0 (Claude Code)'); process.exit(0) }
fs.appendFileSync(path.join(__dirname, 'runs.jsonl'), JSON.stringify(args) + '\\n')
const mode = fs.readFileSync(path.join(__dirname, 'mode.txt'), 'utf8').trim()
const resume = args.indexOf('--resume')
if (mode === 'no-start') { process.stderr.write('Invalid API key. Please run /login\\n'); process.exit(1) }
if (resume >= 0) {
  if (mode === 'stale') { process.stderr.write('No conversation found with session ID: ' + args[resume + 1] + '\\n'); process.exit(1) }
  if (mode === 'error') { process.stderr.write('API Error: 529 overloaded\\n'); process.exit(1) }
  if (mode === 'stale-after-output') {
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: args[resume + 1] }))
    console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Carrying on.' }] } }))
    process.stderr.write('Error: session file not found while saving\\n'); process.exit(1)
  }
}
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: '${NEW_SESSION}' }))
if (mode === 'limit') {
  console.log(JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: 'Claude usage limit reached', session_id: '${NEW_SESSION}' }))
  process.exit(1)
}
// The task's log: done, unless log.json says otherwise. The task comes from the prompt's task=.
const prompt = args[args.indexOf('-p') + 1] || ''
const task = (prompt.match(/task=(\\w+)/) || [])[1] || 'storyboard'
let log = { status: 'done' }
try { log = JSON.parse(fs.readFileSync(path.join(__dirname, 'log.json'), 'utf8')) } catch {}
fs.mkdirSync(path.join(process.cwd(), 'logs'), { recursive: true })
fs.writeFileSync(path.join(process.cwd(), 'logs', task + '.json'), JSON.stringify(log))
// A fact-check writes script/factcheck.json as factcheck.txt says: valid, strings (counts as text) or none.
if (task === 'factcheck') {
  let kind = 'none'
  try { kind = fs.readFileSync(path.join(__dirname, 'factcheck.txt'), 'utf8').trim() } catch {}
  const n = (value) => kind === 'strings' ? String(value) : value
  if (kind !== 'none') {
    fs.mkdirSync(path.join(process.cwd(), 'script'), { recursive: true })
    fs.writeFileSync(path.join(process.cwd(), 'script', 'factcheck.json'), JSON.stringify({ summary: { supported: n(3), partly: n(0), unsupported: n(0), contradicted: n(0), unverifiable: n(0) }, claims: [] }))
  }
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: '${NEW_SESSION}', usage: {} }))
`)
  // Installed, and it lists no models: BridgeClip reads that as not signed in.
  fs.writeFileSync(path.join(bin, 'fake-agy.js'), "if (process.argv.includes('--version')) console.log('1.0.0')\n")
  for (const name of ['claude', 'agy']) {
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, `${name}.cmd`), `@echo off\r\nnode "%~dp0\\fake-${name}.js" %*\r\n`)
    else {
      fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env node\nrequire(${JSON.stringify(path.join(bin, `fake-${name}.js`))})\n`)
      fs.chmodSync(path.join(bin, name), 0o755)
    }
  }
  const pathBefore = process.env.PATH
  process.env.PATH = `${bin}${path.delimiter}${pathBefore}`
  return {
    bin,
    mode: (next) => fs.writeFileSync(path.join(bin, 'mode.txt'), next),
    log: (value) => fs.writeFileSync(path.join(bin, 'log.json'), JSON.stringify(value)),
    factcheck: (kind) => fs.writeFileSync(path.join(bin, 'factcheck.txt'), kind),
    runs: () => {
      try { return fs.readFileSync(path.join(bin, 'runs.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) } catch { return [] }
    },
    restore: () => { process.env.PATH = pathBefore }
  }
}

/** A video whose Storyboard phase is in `storyboard`, with Research and Script done (it doesn't stop for approvals). */
function resumeVideo(storyboard, later = {}) {
  const { dir, cleanup } = tempDir('bridgeclip-resume-')
  const folder = path.join(dir, 'storage', 'projects', 'video')
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const skill = path.join(dir, 'claude', 'skills', 'armaan-longform')
  fs.mkdirSync(skill, { recursive: true })
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# armaan-longform (test)\n')
  fs.writeFileSync(path.join(skill, 'VERSION'), '1.7.0\n')
  const before = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude')
  // agy's conversations are read from the home folder after each task: keep them inside this test.
  process.env.HOME = dir
  process.env.USERPROFILE = dir
  const claude = fakeClaude(dir)
  const app = loadMain(`
    export * from './src/main/longform/runner'
    export { resolveCli } from './src/main/assistant/cli-process'
  `, { electron })
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({
    schema: 2, createdAt: '2026-11-21T09:00:00.000Z', topic: 'Test', slug: 'video', targetMinutes: 5, style: 'default',
    newStyle: false, autonomous: true, runMode: 'phases', youtube: { enabled: false }, models: {}, approvals: {}, tasks: {},
    phases: { research: { status: 'done' }, script: { status: 'done' }, storyboard, ...later }
  }))
  const registry = path.join(dir, 'userData', 'longform', 'videos.json')
  fs.mkdirSync(path.dirname(registry), { recursive: true })
  fs.writeFileSync(registry, JSON.stringify([{ id: VIDEO_ID, folder, title: 'Test', createdAt: '2026-11-21T09:00:00.000Z' }]))
  const project = () => JSON.parse(fs.readFileSync(path.join(folder, 'project.json'), 'utf8'))
  const status = () => app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'storyboard')?.status
  return {
    app, claude, folder, project, status,
    cleanup: () => {
      app.stopLongformForQuit()
      app.forgetVideo(VIDEO_ID)
      claude.restore()
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      cleanup()
    }
  }
}

/** Never starts the runner unless the claude and the agy it would run are this test's fakes. */
async function assertFakeClaude(app, claude) {
  for (const name of ['claude', 'agy']) {
    const cli = await app.resolveCli(name)
    assert.ok(cli, `no ${name} found`)
    const runs = [cli.command, ...cli.prefixArgs].some((part) => path.resolve(part).startsWith(path.resolve(claude.bin)))
    assert.ok(runs, `the ${name} found is not the test's fake: ${cli.command}`)
  }
}

async function until(what, check, timeout = 30000) {
  const end = Date.now() + timeout
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

const SETTLED = ['blocked', 'done', 'interrupted', 'paused', 'waiting-approval']
const interrupted = { status: 'interrupted', task: 'storyboard', session: OLD_SESSION, startedAt: '2026-11-21T10:00:00.000Z', reason: 'Stopped by you.' }

test('Continue on a phase whose session Claude Code no longer has runs the task again with a new session', async () => {
  const { app, claude, project, status, cleanup } = resumeVideo(interrupted)
  try {
    await assertFakeClaude(app, claude)
    app.startLongformRunner(() => null)
    app.continuePhase(VIDEO_ID, 'storyboard')
    await until('the phase to settle', () => claude.runs().length > 0 && SETTLED.includes(status()))
    const runs = claude.runs()
    assert.equal(status(), 'done', project().phases.storyboard.reason)
    assert.equal(runs.length, 2)
    assert.equal(runs[0][runs[0].indexOf('--resume') + 1], OLD_SESSION)
    assert.ok(!runs[1].includes('--resume'), 'the second run must not resume the lost session')
    // The new run is told the files show how far the stopped run got.
    assert.match(runs[1][runs[1].indexOf('-p') + 1], /continue from where the files show/)
    assert.equal(project().phases.storyboard.session, null)
  } finally { cleanup() }
})

test('a resumed run that fails for another reason keeps its session and is not run again', async () => {
  const { app, claude, project, status, cleanup } = resumeVideo(interrupted)
  try {
    await assertFakeClaude(app, claude)
    claude.mode('error')
    app.startLongformRunner(() => null)
    app.continuePhase(VIDEO_ID, 'storyboard')
    await until('the phase to settle', () => claude.runs().length > 0 && SETTLED.includes(status()))
    assert.equal(status(), 'blocked')
    assert.equal(claude.runs().length, 1)
    assert.equal(project().phases.storyboard.session, OLD_SESSION)
  } finally { cleanup() }
})

test('Start over on a blocked phase with a saved session runs the task without that session', async () => {
  const { app, claude, status, cleanup } = resumeVideo({ ...interrupted, status: 'blocked', reason: 'Claude Code stopped: error' })
  try {
    await assertFakeClaude(app, claude)
    app.startLongformRunner(() => null)
    app.startPhase(VIDEO_ID, 'storyboard')
    await until('the phase to settle', () => claude.runs().length > 0 && SETTLED.includes(status()))
    assert.equal(status(), 'done')
    assert.deepEqual(claude.runs().map((args) => args.includes('--resume')), [false])
  } finally { cleanup() }
})

test('Start over on a stopped phase marks the finished phases that used it out of date', async () => {
  // Images finished on an earlier storyboard; the storyboard's redo was stopped partway.
  const { app, claude, project, status, cleanup } = resumeVideo({ ...interrupted, status: 'blocked' }, { images: { status: 'done', finishedAt: '2026-11-21T09:00:00.000Z' } })
  try {
    await assertFakeClaude(app, claude)
    app.startLongformRunner(() => null)
    app.startPhase(VIDEO_ID, 'storyboard')
    await until('the phase to settle', () => claude.runs().length > 0 && SETTLED.includes(status()))
    assert.equal(status(), 'done')
    assert.equal(project().phases.images.outOfDate, true)
  } finally { cleanup() }
})

test('a resumed run that did work before failing is not run again in a new session', async () => {
  const { app, claude, status, cleanup } = resumeVideo(interrupted)
  try {
    await assertFakeClaude(app, claude)
    claude.mode('stale-after-output')
    app.startLongformRunner(() => null)
    app.continuePhase(VIDEO_ID, 'storyboard')
    await until('the phase to settle', () => claude.runs().length > 0 && SETTLED.includes(status()))
    assert.equal(status(), 'blocked')
    assert.equal(claude.runs().length, 1)
  } finally { cleanup() }
})

// BUG-089: a fact-check counts only when it wrote a readable script/factcheck.json during its own run.
const SCRIPT_CHOICES = { script: { provider: 'claude', model: 'sonnet', effort: 'medium' }, factcheck: { provider: 'claude', model: 'opus', effort: 'medium' } }
const checking = { status: 'interrupted', task: 'factcheck', rounds: 0, startedAt: '2026-11-21T10:00:00.000Z', reason: 'Stopped by you.', choices: SCRIPT_CHOICES }

async function factcheckRun(prepare) {
  const video = resumeVideo({ status: 'pending' }, { script: checking })
  const { app, claude, folder } = video
  try {
    await assertFakeClaude(app, claude)
    fs.mkdirSync(path.join(folder, 'script'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'script', 'script.md'), '# Test\n\n## One\n<!-- p01 -->\nWords.\n')
    fs.writeFileSync(path.join(folder, 'script', 'claims.json'), JSON.stringify({ claims: [] }))
    prepare(video)
    const script = () => app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'script')?.status
    app.startLongformRunner(() => null)
    app.continuePhase(VIDEO_ID, 'script')
    await until('the Script phase to settle', () => claude.runs().length > 0 && SETTLED.includes(script()))
    return { status: script(), saved: video.project(), runs: claude.runs().length }
  } finally { video.cleanup() }
}

test('a fact-check that leaves script/factcheck.json missing, unreadable or from before its run stops the Script instead of passing it (BUG-089)', async () => {
  const cases = {
    missing: ({ claude }) => claude.factcheck('none'),
    'counts as text': ({ claude }) => claude.factcheck('strings'),
    'from an earlier run': ({ claude, folder }) => {
      claude.factcheck('none')
      const file = path.join(folder, 'script', 'factcheck.json')
      fs.writeFileSync(file, JSON.stringify({ summary: { supported: 3, partly: 0, unsupported: 0, contradicted: 0, unverifiable: 0 }, claims: [] }))
      const hourAgo = new Date(Date.now() - 60 * 60 * 1000)
      fs.utimesSync(file, hourAgo, hourAgo)
    }
  }
  for (const [name, prepare] of Object.entries(cases)) {
    const { status, saved } = await factcheckRun(prepare)
    assert.equal(status, 'blocked', `${name}: ${saved.phases.script.reason}`)
    assert.match(saved.phases.script.reason, /factcheck\.json/, name)
    assert.match(saved.phases.script.reason, /Continue runs the fact-check again/, name)
    assert.equal(saved.phases.script.task, 'factcheck', `${name}: Continue runs the fact-check`)
    assert.ok(!saved.approvals.script, `${name}: never approved`)
  }
})

test('a fact-check that wrote a fresh, readable result with nothing unsupported finishes the Script (BUG-089)', async () => {
  const { status, saved } = await factcheckRun(({ claude }) => claude.factcheck('valid'))
  assert.equal(status, 'done', saved.phases.script.reason)
})

// BUG-090: an automatic continue waits at least 5 minutes, and a run of pauses that would loop blocks the phase.
test('the pause rule: under 5 minutes waits 5 minutes, and 3 early pauses or 6 guessed hours in a row block (BUG-090)', () => {
  const { nextPause } = loadMain("export { nextPause } from './src/main/longform/phases'")
  const now = Date.parse('2026-12-10T10:00:00.000Z')
  const at = (ms) => new Date(now + ms).toISOString()
  const MIN = 60 * 1000
  // A past or near time waits 5 minutes and counts as early; 4 to 5 minutes waits 5 without counting.
  assert.deepEqual(nextPause({}, at(-1000), false, now), { resumeAfter: at(5 * MIN), earlyPauses: 1, blocked: null })
  // Under 5 minutes counts as early; agy's own 5-minute retry wait, a moment later, doesn't.
  assert.deepEqual(nextPause({}, at(4.4 * MIN), false, now), { resumeAfter: at(5 * MIN), earlyPauses: 1, blocked: null })
  assert.deepEqual(nextPause({}, at(5 * MIN - 50), false, now), { resumeAfter: at(5 * MIN), blocked: null })
  assert.deepEqual(nextPause({ earlyPauses: 1 }, at(0), false, now), { resumeAfter: at(5 * MIN), earlyPauses: 2, blocked: null })
  const third = nextPause({ earlyPauses: 2 }, at(0), false, now)
  assert.equal(third.resumeAfter, null)
  assert.match(third.blocked, /3 times in a row/)
  // A real reset time, however long, never counts and clears the counts.
  assert.deepEqual(nextPause({ earlyPauses: 2, blindRetries: 4 }, at(26 * 60 * MIN), false, now), { resumeAfter: at(26 * 60 * MIN), blocked: null })
  // agy's limit without a reset time: an hour each, the sixth in a row blocks.
  assert.deepEqual(nextPause({ blindRetries: 4, earlyPauses: 1 }, at(60 * MIN), true, now), { resumeAfter: at(60 * MIN), blindRetries: 5, blocked: null })
  const sixth = nextPause({ blindRetries: 5 }, at(60 * MIN), true, now)
  assert.equal(sixth.resumeAfter, null)
  assert.match(sixth.blocked, /6 times in a row/)
  // No time at all: the phase waits for the person, nothing is armed or counted.
  assert.deepEqual(nextPause({ earlyPauses: 2 }, null, false, now), { resumeAfter: null, blocked: null })
})

test('a task that pauses asking to continue at once runs once and waits 5 minutes, instead of looping (BUG-090)', async () => {
  const { app, claude, project, status, cleanup } = resumeVideo({ status: 'interrupted', task: 'storyboard', startedAt: '2026-11-21T10:00:00.000Z', reason: 'Stopped by you.' })
  try {
    await assertFakeClaude(app, claude)
    claude.log({ status: 'paused', reason: 'Try again now.', resumeAfter: new Date(Date.now() - 1000).toISOString() })
    app.startLongformRunner(() => null)
    app.continuePhase(VIDEO_ID, 'storyboard')
    await until('the phase to pause', () => claude.runs().length > 0 && status() === 'paused')
    await new Promise((resolve) => setTimeout(resolve, 2500))
    assert.equal(claude.runs().length, 1, 'no automatic continue at once')
    const saved = project().phases.storyboard
    assert.ok(Date.parse(saved.resumeAfter) > Date.now() + 4 * 60 * 1000, saved.resumeAfter)
    assert.equal(saved.earlyPauses, 1)
  } finally { cleanup() }
})

test('the third early pause in a row, from a timer continue saved in the queue, blocks the phase (BUG-090)', async () => {
  const { app, claude, folder, project, status, cleanup } = resumeVideo({ status: 'paused', task: 'storyboard', startedAt: '2026-11-21T10:00:00.000Z', reason: 'Waiting.', resumeAfter: null, earlyPauses: 2 })
  try {
    await assertFakeClaude(app, claude)
    claude.log({ status: 'paused', reason: 'Try again now.', resumeAfter: new Date(Date.now() - 1000).toISOString() })
    const runner = path.join(path.dirname(path.dirname(path.dirname(folder))), 'userData', 'longform', 'runner.json')
    fs.writeFileSync(runner, JSON.stringify({ queue: [{ videoId: VIDEO_ID, phaseId: 'storyboard', slot: 'claude', mode: 'continue', by: 'timer', queuedAt: new Date().toISOString() }] }))
    app.startLongformRunner(() => null)
    await until('the phase to settle', () => claude.runs().length > 0 && SETTLED.includes(status()))
    const saved = project().phases.storyboard
    assert.equal(status(), 'blocked', saved.reason)
    assert.equal(saved.resumeAfter, null)
    assert.match(saved.reason, /3 times in a row/)
    assert.equal(app.isVideoBusy(VIDEO_ID), false)
  } finally { cleanup() }
})

// BUG-085: a redo restarts later phases that were part-way, instead of letting them finish as current.
const storyboardDone = { status: 'done', startedAt: '2026-11-21T10:00:00.000Z', finishedAt: '2026-11-21T10:20:00.000Z' }

test('a redo restarts a part-way later phase: it waits for the person, its next run remakes its work, and later continues carry on (BUG-085)', async () => {
  const images = { status: 'interrupted', task: 'images', session: OLD_SESSION, startedAt: '2026-11-21T10:30:00.000Z', reason: 'Stopped by you.' }
  const { app, claude, project, status, cleanup } = resumeVideo(storyboardDone, { images })
  const imagesStatus = () => app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'images')?.status
  const prompt = (run) => run[run.indexOf('-p') + 1]
  try {
    await assertFakeClaude(app, claude)
    app.startLongformRunner(() => null)
    app.startPhase(VIDEO_ID, 'storyboard')
    await until('the redo to finish', () => claude.runs().length > 0 && SETTLED.includes(status()))
    const saved = project().phases.images
    assert.equal(saved.status, 'interrupted', 'stopped, so Run in one go never starts it by itself')
    assert.equal(imagesStatus(), 'interrupted')
    assert.equal(saved.session, null)
    assert.equal(saved.task, null)
    assert.equal(saved.outOfDate, true)
    assert.equal(saved.inputsChanged, true)
    assert.match(saved.reason, /Storyboard/)
    // Its first run remakes everything, and pauses for the daily image cap.
    claude.log({ status: 'paused', reason: 'Daily image cap.', resumeAfter: new Date(Date.now() + 60 * 60 * 1000).toISOString() })
    app.continuePhase(VIDEO_ID, 'images')
    await until('the Images run to pause', () => claude.runs().length > 1 && imagesStatus() === 'paused')
    const first = claude.runs()[1]
    assert.match(prompt(first), /An earlier phase changed/)
    assert.match(prompt(first), /not done/, 'and resets its progress, so a later continue redoes only what it hasn’t remade')
    assert.ok(!first.includes('--resume'), 'the old session is not resumed')
    // Not finished, so the phase still knows its earlier files are old.
    const began = project().phases.images
    assert.equal(began.inputsChanged, true)
    // The next day's continue keeps what this run made and remakes only what is older: never everything again.
    app.continuePhase(VIDEO_ID, 'images')
    await until('the continue to pause again', () => claude.runs().length > 2 && imagesStatus() === 'paused')
    const second = prompt(claude.runs()[2])
    assert.doesNotMatch(second, /mark everything this phase made before as not done/)
    assert.ok(second.includes(began.startedAt), 'told when this phase began being made again')
    assert.match(second, /Keep what was made since/)
    assert.equal(project().phases.images.startedAt, began.startedAt, 'the cutoff stays put across continues')
    // Finished: a later run has nothing old left to remake.
    claude.log({ status: 'done' })
    app.continuePhase(VIDEO_ID, 'images')
    await until('the Images run to finish', () => claude.runs().length > 3 && SETTLED.includes(imagesStatus()) && imagesStatus() !== 'paused')
    assert.equal(project().phases.images.status, 'done')
    assert.equal(project().phases.images.inputsChanged, undefined)
  } finally { cleanup() }
})

test('a redo waits until a later phase waiting for its reset is stopped (BUG-085)', async () => {
  const images = { status: 'paused', task: 'images', startedAt: '2026-11-21T10:30:00.000Z', reason: 'Daily image cap.', resumeAfter: new Date(Date.now() + 60 * 60 * 1000).toISOString() }
  const { app, claude, cleanup } = resumeVideo(storyboardDone, { images })
  try {
    await assertFakeClaude(app, claude)
    app.startLongformRunner(() => null)
    assert.throws(() => app.startPhase(VIDEO_ID, 'storyboard'), /Stop Images first/)
    assert.equal(claude.runs().length, 0)
  } finally { cleanup() }
})

// BUG-050: a run that never did any work must not use up the "make this again" instruction.
const redoneImages = { status: 'interrupted', task: null, session: null, inputsChanged: true, outOfDate: true, reason: 'Storyboard was redone.' }

/** Runs Images once in `mode` (it does no work), then Continues it. Resolves to the prompts and the saved phase. */
async function imagesAfterNoWork(mode, then) {
  const { app, claude, project, cleanup } = resumeVideo(storyboardDone, { images: redoneImages })
  const status = () => app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'images')?.status
  const promptOf = (run) => run[run.indexOf('-p') + 1]
  try {
    await assertFakeClaude(app, claude)
    claude.mode(mode)
    app.startLongformRunner(() => null)
    app.continuePhase(VIDEO_ID, 'images')
    await until('the first Images run to stop', () => claude.runs().length > 0 && ['blocked', 'paused'].includes(status()))
    const stopped = project().phases.images
    const before = claude.runs().length
    claude.mode(then)
    app.continuePhase(VIDEO_ID, 'images')
    await until('Images to finish', () => claude.runs().length > before && status() === 'done')
    const runs = claude.runs()
    return { first: promptOf(runs[0]), later: runs.slice(before).map((run) => ({ prompt: promptOf(run), resumed: run.includes('--resume') })), stopped, finished: project().phases.images }
  } finally { cleanup() }
}

test('a first run that Claude Code never started keeps the instruction to remake for the next Continue (BUG-050)', async () => {
  const { first, later, stopped, finished } = await imagesAfterNoWork('no-start', 'stale')
  assert.match(first, /mark everything this phase made before as not done/)
  assert.equal(stopped.status, 'blocked')
  assert.equal(stopped.session, null)
  assert.equal(stopped.inputsChanged, true)
  assert.equal(later.length, 1)
  assert.ok(later[0].prompt.includes(stopped.startedAt), 'everything from before the remake began is still old')
  assert.match(later[0].prompt, /make it again/)
  assert.equal(finished.inputsChanged, undefined)
  assert.equal(finished.outOfDate, false)
})

test('a usage limit before any work, then a lost session: the new session is still told to remake (BUG-050)', async () => {
  const { later, stopped } = await imagesAfterNoWork('limit', 'stale')
  assert.equal(stopped.status, 'paused')
  assert.equal(stopped.session, NEW_SESSION)
  assert.deepEqual(later.map((run) => run.resumed), [true, false], 'the saved session is gone, so a new one runs')
  for (const run of later) assert.ok(run.prompt.includes(stopped.startedAt) && /make it again/.test(run.prompt), run.prompt)
})

test('running only the fact-check again keeps the script’s "make this again" marks until the script is written again', async () => {
  const { app, claude, folder, project, cleanup } = resumeVideo({ status: 'pending' }, { script: { status: 'done', startedAt: '2026-11-21T09:10:00.000Z', outOfDate: true, inputsChanged: true, styleRedo: true, choices: SCRIPT_CHOICES } })
  const scriptStatus = () => app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'script')?.status
  const tasks = () => claude.runs().map((run) => /task=(\w+)/.exec(run[run.indexOf('-p') + 1])[1])
  const settled = (runs) => until(`${runs} runs to settle`, () => claude.runs().length >= runs && SETTLED.includes(scriptStatus()))
  try {
    await assertFakeClaude(app, claude)
    fs.mkdirSync(path.join(folder, 'script'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'script', 'claims.json'), '[]')
    claude.factcheck('valid')
    app.startLongformRunner(() => null)
    // Stopped by a limit part-way, then continued: still only a fact-check.
    claude.mode('limit')
    await app.recheckScript(VIDEO_ID)
    await settled(1)
    assert.equal(scriptStatus(), 'paused')
    claude.mode('stale')
    app.continuePhase(VIDEO_ID, 'script')
    await until('the fact-check to finish', () => claude.runs().length > 1 && scriptStatus() === 'done')
    assert.deepEqual([...new Set(tasks())], ['factcheck'], 'the script itself was not written again')
    let script = project().phases.script
    assert.deepEqual([script.inputsChanged, script.styleRedo, script.outOfDate], [true, true, true])
    // The redo that follows is told why, and then nothing is left to remake.
    const before = claude.runs().length
    app.startPhase(VIDEO_ID, 'script')
    await until('the redo to finish', () => claude.runs().length > before + 1 && scriptStatus() === 'done')
    assert.deepEqual(tasks().slice(before), ['script', 'factcheck'])
    const prompt = claude.runs()[before][claude.runs()[before].indexOf('-p') + 1]
    assert.match(prompt, /An earlier phase changed/)
    assert.match(prompt, /style was replaced since the script was written/)
    script = project().phases.script
    assert.deepEqual([script.inputsChanged, script.styleRedo, script.recheck, script.outOfDate], [undefined, undefined, undefined, false])
  } finally { cleanup() }
})

test('a script written again for a new style needs no more making again, also when only its fact-check is finished later', async () => {
  const { app, claude, folder, project, cleanup } = resumeVideo({ status: 'pending' }, { script: { status: 'done', startedAt: '2026-11-21T09:10:00.000Z', outOfDate: true, styleRedo: true, choices: SCRIPT_CHOICES } })
  const scriptStatus = () => app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'script')?.status
  try {
    await assertFakeClaude(app, claude)
    fs.mkdirSync(path.join(folder, 'script'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'script', 'claims.json'), '[]')
    // The script is written, then its fact-check leaves nothing readable and the phase stops there.
    claude.factcheck('none')
    app.startLongformRunner(() => null)
    app.startPhase(VIDEO_ID, 'script')
    await until('the fact-check to block', () => claude.runs().length > 1 && scriptStatus() === 'blocked')
    claude.factcheck('valid')
    await app.recheckScript(VIDEO_ID)
    await until('the repeated fact-check to finish', () => claude.runs().length > 2 && scriptStatus() === 'done')
    const script = project().phases.script
    assert.deepEqual([script.styleRedo, script.outOfDate], [undefined, false])
  } finally { cleanup() }
})

test('a phase marked changed whose saved session is gone passes the instruction to the new session (BUG-050)', async () => {
  const { app, claude, project, status, cleanup } = resumeVideo({ ...interrupted, inputsChanged: true })
  try {
    await assertFakeClaude(app, claude)
    app.startLongformRunner(() => null)
    app.continuePhase(VIDEO_ID, 'storyboard')
    await until('the phase to settle', () => claude.runs().length > 1 && SETTLED.includes(status()))
    assert.deepEqual(claude.runs().map((run) => run.includes('--resume')), [true, false])
    for (const run of claude.runs()) assert.match(run[run.indexOf('-p') + 1], /An earlier phase changed/)
    assert.equal(project().phases.storyboard.inputsChanged, undefined)
  } finally { cleanup() }
})

test('a chapter blocked by an unreadable note before starting keeps inputsChanged, redoPending and session (BUG-050)', async () => {
  const ch00 = { status: 'interrupted', task: 'animate', session: OLD_SESSION, inputsChanged: true, redoPending: 'run', startedAt: '2026-11-21T10:30:00.000Z' }
  const { app, claude, folder, project, cleanup } = resumeVideo(storyboardDone, {
    images: storyboardDone,
    voice: storyboardDone,
    ch00
  })
  const chStatus = () => app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'ch00')?.status
  try {
    await assertFakeClaude(app, claude)
    fs.mkdirSync(path.join(folder, 'script'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'script', 'script.md'), '## Chapter 1: Test\nHello\n')
    // A directory at notes/ch00.md causes readChapterNote() to throw -> noteCheck blocks before mutating phase state.
    const notePath = path.join(folder, 'notes', 'ch00.md')
    fs.mkdirSync(notePath, { recursive: true })
    app.startLongformRunner(() => null)
    app.continuePhase(VIDEO_ID, 'ch00')
    await until('ch00 to block on unreadable note', () => chStatus() === 'blocked')
    assert.equal(claude.runs().length, 0)
    assert.equal(project().phases.ch00.inputsChanged, true)
    assert.equal(project().phases.ch00.redoPending, 'run')
    assert.equal(project().phases.ch00.session, OLD_SESSION)
    // Fixing the note lets the follow-up Continue carry out the redo, pass inputsChanged, and clear both flags,
    // also when the chapter has a render from before: this Continue makes a new one, it doesn't scan the old.
    fs.rmSync(notePath, { recursive: true, force: true })
    const data = project()
    data.phases.ch00.rendered = true
    fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify(data))
    claude.log({ status: 'paused', reason: 'Stopped mid-chapter.', resumeAfter: new Date(Date.now() + 60 * 60 * 1000).toISOString() })
    app.continuePhase(VIDEO_ID, 'ch00')
    await until('ch00 follow-up run to settle', () => claude.runs().length > 0 && SETTLED.includes(chStatus()))
    const prompt = claude.runs()[0][claude.runs()[0].indexOf('-p') + 1]
    assert.match(prompt, /mark everything this phase made before as not done/)
    assert.equal(project().phases.ch00.inputsChanged, true, 'kept until the chapter is made again')
    assert.equal(project().phases.ch00.redoPending, undefined)
  } finally { cleanup() }
})

test('startPhase on a done rendered chapter with an unreadable note keeps redoPending so Continue redoes instead of scan-only (BUG-050)', async () => {
  const ch00 = { status: 'done', task: null, rendered: true, startedAt: '2026-11-21T10:30:00.000Z' }
  const { app, claude, folder, project, cleanup } = resumeVideo(storyboardDone, {
    images: storyboardDone,
    voice: storyboardDone,
    ch00
  })
  const chStatus = () => app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'ch00')?.status
  try {
    await assertFakeClaude(app, claude)
    fs.mkdirSync(path.join(folder, 'script'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'script', 'script.md'), '## Chapter 1: Test\nHello\n')
    const notePath = path.join(folder, 'notes', 'ch00.md')
    fs.mkdirSync(notePath, { recursive: true })
    app.startLongformRunner(() => null)
    app.startPhase(VIDEO_ID, 'ch00')
    await until('ch00 redo to block on unreadable note', () => chStatus() === 'blocked')
    assert.equal(claude.runs().length, 0)
    assert.equal(project().phases.ch00.redoPending, 'run')
    assert.equal(project().phases.ch00.rendered, true)
    assert.equal(project().tasks.animate.chapters.ch00.status, 'blocked')
    // Fixing the note lets Continue run animate (not scanOnly).
    fs.rmSync(notePath, { recursive: true, force: true })
    claude.log({ status: 'paused', reason: 'Stopped mid-chapter.', resumeAfter: new Date(Date.now() + 60 * 60 * 1000).toISOString() })
    app.continuePhase(VIDEO_ID, 'ch00')
    await until('ch00 redo follow-up run to invoke claude', () => claude.runs().length > 0 && SETTLED.includes(chStatus()))
    assert.equal(project().phases.ch00.redoPending, undefined)
  } finally { cleanup() }
})

// BUG-088: a Long-form start-up that fails keeps the saved queue and tries again.
test('a start-up that can’t read the video list keeps the saved queue, and the retry restores it and re-arms waits (BUG-088)', async () => {
  const images = { status: 'paused', task: 'images', startedAt: '2026-11-21T10:30:00.000Z', reason: 'Daily image cap.', resumeAfter: new Date(Date.now() + 60 * 60 * 1000).toISOString() }
  const { app, claude, folder, status, cleanup } = resumeVideo({ status: 'interrupted', task: 'storyboard', startedAt: '2026-11-21T10:00:00.000Z', reason: 'Stopped by you.' }, { images })
  try {
    await assertFakeClaude(app, claude)
    const longform = path.join(path.dirname(path.dirname(path.dirname(folder))), 'userData', 'longform')
    const runner = path.join(longform, 'runner.json')
    const registry = path.join(longform, 'videos.json')
    const entry = { videoId: VIDEO_ID, phaseId: 'storyboard', slot: 'claude', mode: 'continue', by: 'user', queuedAt: new Date().toISOString() }
    fs.writeFileSync(runner, JSON.stringify({ queue: [entry], running: [] }))
    const saved = fs.readFileSync(registry, 'utf8')
    fs.writeFileSync(registry, '{}')
    assert.doesNotThrow(() => app.startLongformRunner(() => null))
    // Anything that would save the runner's state now must not save an empty queue over the real one.
    app.forgetVideo('00000000-0000-4000-8000-0000000000ff')
    assert.deepEqual(JSON.parse(fs.readFileSync(runner, 'utf8')).queue.map((queued) => queued.phaseId), ['storyboard'])
    assert.equal(app.isVideoBusy(VIDEO_ID), false, 'nothing ran or was armed')
    // Repaired; the retry (standing in for its timer) starts the runner properly.
    fs.writeFileSync(registry, saved)
    app.startLongformRunner(() => null)
    assert.equal(app.isVideoBusy(VIDEO_ID), true, 'the queue is back and the wait for the reset is armed')
    await until('the restored Storyboard run', () => claude.runs().length > 0 && SETTLED.includes(status()))
  } finally { cleanup() }
})

test('a damaged runner.json is kept aside, not overwritten as an empty queue (BUG-088)', async () => {
  const { app, claude, folder, cleanup } = resumeVideo({ status: 'done' })
  try {
    await assertFakeClaude(app, claude)
    const longform = path.join(path.dirname(path.dirname(path.dirname(folder))), 'userData', 'longform')
    fs.writeFileSync(path.join(longform, 'runner.json'), '{ not json')
    app.startLongformRunner(() => null)
    const kept = fs.readdirSync(longform).filter((name) => /^runner\.damaged-.*\.json$/.test(name))
    assert.equal(kept.length, 1, fs.readdirSync(longform).join(', '))
    assert.equal(fs.readFileSync(path.join(longform, kept[0]), 'utf8'), '{ not json')
  } finally { cleanup() }
})

test('a phase that never ran, started for the first time, restarts nothing after it (BUG-085)', async () => {
  const blocked = { status: 'blocked', task: 'images', startedAt: '2026-11-21T10:30:00.000Z', reason: 'Needs you.' }
  const { app, claude, project, cleanup } = resumeVideo({ status: 'pending' }, { images: blocked })
  try {
    await assertFakeClaude(app, claude)
    app.startLongformRunner(() => null)
    app.startPhase(VIDEO_ID, 'storyboard')
    await until('the first Storyboard run', () => claude.runs().length > 0 && SETTLED.includes(app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'storyboard')?.status))
    assert.equal(project().phases.images.status, 'blocked', 'nothing after a first run is restarted')
    assert.equal(project().phases.images.task, 'images')
  } finally { cleanup() }
})

test('Continue on a refused redo waits until a later phase waiting for its reset is stopped (BUG-084)', async () => {
  const images = { status: 'paused', task: 'images', startedAt: '2026-11-21T10:30:00.000Z', reason: 'Daily image cap.', resumeAfter: new Date(Date.now() + 60 * 60 * 1000).toISOString() }
  const { app, claude, cleanup } = resumeVideo({ ...storyboardDone, status: 'blocked', reason: 'Refused.', redoPending: 'run' }, { images })
  try {
    await assertFakeClaude(app, claude)
    app.startLongformRunner(() => null)
    assert.throws(() => app.continuePhase(VIDEO_ID, 'storyboard'), /Stop Images first/)
    assert.equal(claude.runs().length, 0)
  } finally { cleanup() }
})

test('a step that waits for a date no limit has, saved while the clock was ahead, asks again at the next start (BUG-318)', async () => {
  const DAY = 24 * 60 * 60 * 1000
  const paused = (days) => ({ status: 'paused', task: 'storyboard', startedAt: '2026-11-21T10:00:00.000Z', reason: 'Waiting for a limit.', resumeAfter: new Date(Date.now() + days * DAY).toISOString() })
  for (const [days, runs] of [[365, 1], [6, 0]]) {
    const { app, claude, status, cleanup } = resumeVideo(paused(days))
    try {
      await assertFakeClaude(app, claude)
      claude.log({ status: 'paused', reason: 'Still limited.', resumeAfter: new Date(Date.now() + DAY).toISOString() })
      app.startLongformRunner(() => null)
      if (runs) await until('the step to ask again', () => claude.runs().length > 0 && status() === 'paused')
      else await new Promise((resolve) => setTimeout(resolve, 2000))
      assert.equal(claude.runs().length, runs, `${days} days`)
    } finally { cleanup() }
  }
})
