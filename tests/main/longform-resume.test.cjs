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
 * another reason. A run without --resume writes logs/storyboard.json as done.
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
fs.mkdirSync(path.join(process.cwd(), 'logs'), { recursive: true })
fs.writeFileSync(path.join(process.cwd(), 'logs', 'storyboard.json'), JSON.stringify({ status: 'done' }))
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: '${NEW_SESSION}', usage: {} }))
`)
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\nnode "%~dp0\\fake-claude.js" %*\r\n')
  else {
    fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node\nrequire(${JSON.stringify(path.join(bin, 'fake-claude.js'))})\n`)
    fs.chmodSync(path.join(bin, 'claude'), 0o755)
  }
  const pathBefore = process.env.PATH
  process.env.PATH = `${bin}${path.delimiter}${pathBefore}`
  return {
    bin,
    mode: (next) => fs.writeFileSync(path.join(bin, 'mode.txt'), next),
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

/** Never starts the runner unless the claude it would run is this test's fake. */
async function assertFakeClaude(app, claude) {
  const cli = await app.resolveCli('claude')
  assert.ok(cli, 'no claude found')
  const runs = [cli.command, ...cli.prefixArgs].some((part) => path.resolve(part).startsWith(path.resolve(claude.bin)))
  assert.ok(runs, `the claude found is not the test's fake: ${cli.command}`)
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
