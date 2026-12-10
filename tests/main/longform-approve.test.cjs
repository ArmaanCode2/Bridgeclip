'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// BUG-024: the final video can't be approved while Review is out of date (a chapter was redone after it),
// and no approval goes through while a phase it needs is unfinished, unapproved or running.

const VIDEO_ID = '00000000-0000-4000-8000-000000000024'
const APPROVED = { at: '2026-11-21T09:30:00.000Z', by: 'user', note: '' }
const DONE = { status: 'done', startedAt: '2026-11-21T09:00:00.000Z', finishedAt: '2026-11-21T09:10:00.000Z' }

/** A video with one chapter, every phase up to Review done, run in one go, stopping for approvals. */
function approveVideo({ phases = {}, approvals = {} } = {}) {
  const { dir, cleanup } = tempDir('bridgeclip-approve-')
  const folder = path.join(dir, 'storage', 'projects', 'video')
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const skill = path.join(dir, 'claude', 'skills', 'armaan-longform')
  fs.mkdirSync(skill, { recursive: true })
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# armaan-longform (test)\n')
  const before = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude')
  process.env.HOME = dir
  process.env.USERPROFILE = dir
  const app = loadMain(`
    export * from './src/main/longform/runner'
    export { resolveCli } from './src/main/assistant/cli-process'
  `, { electron })
  fs.mkdirSync(path.join(folder, 'video'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'video', 'chapters.json'), JSON.stringify({ chapters: [{ id: 'ch01', title: 'One', frames: 60 }] }))
  fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({
    schema: 2, createdAt: '2026-11-21T09:00:00.000Z', topic: 'Test', slug: 'video', targetMinutes: 5, style: 'default',
    newStyle: false, autonomous: false, runMode: 'one-go', youtube: { enabled: false }, models: {}, tasks: {},
    approvals: { sources: APPROVED, script: APPROVED, storyboard: APPROVED, final: null, ...approvals },
    phases: { research: DONE, script: DONE, storyboard: DONE, voice: DONE, images: DONE, sound: DONE, ch01: { ...DONE, rendered: true }, review: DONE, ...phases }
  }))
  const registry = path.join(dir, 'userData', 'longform', 'videos.json')
  fs.mkdirSync(path.dirname(registry), { recursive: true })
  fs.writeFileSync(registry, JSON.stringify([{ id: VIDEO_ID, folder, title: 'Test', createdAt: '2026-11-21T09:00:00.000Z' }]))
  const project = () => JSON.parse(fs.readFileSync(path.join(folder, 'project.json'), 'utf8'))
  const status = (id) => app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === id)?.status
  return {
    app, dir, folder, project, status,
    cleanup: () => {
      app.stopLongformForQuit()
      app.forgetVideo(VIDEO_ID)
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      cleanup()
    }
  }
}

test('an out-of-date final video is refused, Ending stays unqueued, and a current one is approved', async () => {
  const { app, project, status, cleanup } = approveVideo({ phases: { review: { ...DONE, outOfDate: true } } })
  try {
    await assert.rejects(app.approve(VIDEO_ID, 'final', 'looks good'), /out of date/i)
    assert.equal(project().approvals.final, null)
    assert.notEqual(status('ending'), 'queued')
  } finally { cleanup() }

  const current = approveVideo()
  try {
    await current.app.approve(VIDEO_ID, 'final', '')
    assert.equal(current.project().approvals.final.by, 'user')
    assert.equal(current.status('ending'), 'queued', 'one go queues Ending once the final video is approved')
  } finally { current.cleanup() }
})

test('an approval waits for the phases it needs to be finished and approved', async () => {
  // Research was redone and stopped partway: its approval is gone and Script is out of date.
  const { app, project, cleanup } = approveVideo({
    phases: { research: { status: 'interrupted', task: 'research', startedAt: '2026-11-21T11:00:00.000Z' }, script: { ...DONE, outOfDate: true } },
    approvals: { sources: null, script: null }
  })
  try {
    await assert.rejects(app.approve(VIDEO_ID, 'script', ''), /Research/)
    assert.equal(project().approvals.script, null)
  } finally { cleanup() }
})

test('an approval waits while anything it was made from is queued for a redo, directly or further up', async () => {
  // A chapter redo waiting for its slot: its old render still counts as done until the run starts.
  const chapter = approveVideo()
  try {
    chapter.app.startPhase(VIDEO_ID, 'ch01')
    assert.equal(chapter.status('ch01'), 'queued')
    await assert.rejects(chapter.app.approve(VIDEO_ID, 'final', ''), /Wait for Chapter/)
    assert.equal(chapter.project().approvals.final, null)
  } finally { chapter.cleanup() }

  // A Voice redo is further up: Review doesn't need Voice directly, but the chapters do.
  const voice = approveVideo()
  try {
    voice.app.startPhase(VIDEO_ID, 'voice')
    assert.equal(voice.status('voice'), 'queued')
    await assert.rejects(voice.app.approve(VIDEO_ID, 'final', ''), /Wait for Voice/)
  } finally { voice.cleanup() }
})

test('Review can’t be run again while a chapter it needs is unfinished, and says why', () => {
  const { app, status, cleanup } = approveVideo({ phases: { ch01: { status: 'blocked', reason: 'The frame scan found a glitch.' }, review: { ...DONE, outOfDate: true } } })
  try {
    assert.throws(() => app.startPhase(VIDEO_ID, 'review'), /Chapter/)
    assert.notEqual(status('review'), 'queued')
  } finally { cleanup() }
})

/** A fake Claude Code first on PATH that finishes a chapter's animate task without rendering. */
function fakeClaude(dir) {
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'fake-claude.js'), `
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2)
if (!args.includes('-p')) { console.log('2.9.0 (Claude Code)'); process.exit(0) }
fs.appendFileSync(path.join(__dirname, 'runs.txt'), 'run\\n')
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: '11111111-2222-4333-8444-555555555524' }))
fs.mkdirSync(path.join(process.cwd(), 'logs'), { recursive: true })
fs.writeFileSync(path.join(process.cwd(), 'logs', 'animate.json'), JSON.stringify({ chapters: { ch01: { status: 'done' } } }))
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }))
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
    runs: () => { try { return fs.readFileSync(path.join(bin, 'runs.txt'), 'utf8').trim().split('\n').length } catch { return 0 } },
    restore: () => { process.env.PATH = pathBefore }
  }
}

async function until(what, check, timeout = 30000) {
  const end = Date.now() + timeout
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

test('after a chapter is redone, the final video it replaces can no longer be approved', async () => {
  const { app, dir, project, status, cleanup } = approveVideo({ approvals: { final: APPROVED } })
  const claude = fakeClaude(dir)
  try {
    const cli = await app.resolveCli('claude')
    assert.ok(cli && [cli.command, ...cli.prefixArgs].some((part) => path.resolve(part).startsWith(path.resolve(claude.bin))), 'the claude found must be the test’s fake')
    app.startLongformRunner(() => null)
    app.startPhase(VIDEO_ID, 'ch01')
    // The redo marks Review out of date and drops the final approval when its run starts.
    await until('the redo to start', () => project().phases.review.outOfDate === true)
    assert.equal(project().approvals.final, null)
    await until('the chapter run to end', () => claude.runs() === 1 && !['queued', 'running', 'stopping'].includes(status('ch01')))
    await assert.rejects(app.approve(VIDEO_ID, 'final', ''))
    assert.equal(project().approvals.final, null)
    assert.notEqual(status('ending'), 'queued')
  } finally {
    claude.restore()
    cleanup()
  }
})

// BUG-083: Stop on a queued phase holds. Nothing here starts the runner, so queued phases stay queued.
test('a phase stopped while queued in Run in one go is not queued again by the next approval', async () => {
  const { app, project, status, cleanup } = approveVideo({ approvals: { sources: null, final: APPROVED } })
  try {
    await app.setRunMode(VIDEO_ID, 'one-go')
    assert.equal(status('ending'), 'queued')
    await app.stopPhase(VIDEO_ID, 'ending')
    await app.approve(VIDEO_ID, 'sources', '')
    assert.notEqual(status('ending'), 'queued', 'the stopped phase stays stopped')
    assert.equal(project().phases.ending.status, 'interrupted')
    assert.equal(status('ending'), 'interrupted')
  } finally { cleanup() }
})

test('stopping a queued Continue of a paused phase forgets its resume time, so it never continues by itself', async () => {
  const paused = { status: 'paused', task: 'sound', startedAt: '2026-11-21T09:00:00.000Z', reason: 'Waiting for a limit.', resumeAfter: '2099-01-01T00:00:00.000Z' }
  const { app, project, status, cleanup } = approveVideo({ phases: { sound: paused } })
  try {
    app.continuePhase(VIDEO_ID, 'sound')
    assert.equal(status('sound'), 'queued')
    await app.stopPhase(VIDEO_ID, 'sound')
    assert.equal(project().phases.sound.status, 'interrupted')
    assert.equal(project().phases.sound.resumeAfter, null)
  } finally { cleanup() }
})

// BUG-084: a redo refused before it starts changes nothing, and is remembered for the retry that runs it.
test('a chapter redo refused before it starts changes nothing, and the retry that runs it marks later phases', async () => {
  const { app, dir, folder, project, status, cleanup } = approveVideo({ phases: { ch01: { ...DONE } }, approvals: { final: APPROVED } })
  const claude = fakeClaude(dir)
  try {
    const cli = await app.resolveCli('claude')
    assert.ok(cli && [cli.command, ...cli.prefixArgs].some((part) => path.resolve(part).startsWith(path.resolve(claude.bin))), 'the claude found must be the test’s fake')
    fs.mkdirSync(path.join(folder, 'renders', 'chapters'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'renders', 'chapters', 'ch01.mp4'), 'old render')
    // A folder where the old render must go: moving it aside fails, as with a player holding the file.
    fs.mkdirSync(path.join(folder, '.work', 'previous', 'ch01.mp4', 'inside'), { recursive: true })
    app.startLongformRunner(() => null)
    app.startPhase(VIDEO_ID, 'ch01')
    await until('the redo to be refused', () => status('ch01') === 'blocked')
    assert.equal(claude.runs(), 0)
    assert.ok(!project().phases.review.outOfDate, 'the old render still stands, so Review is still current')
    assert.ok(project().approvals.final, 'and so is the final approval')
    assert.equal(project().phases.ch01.redoPending, 'run')
    // The obstacle is gone; Continue runs the redo the person asked for.
    fs.rmSync(path.join(folder, '.work', 'previous'), { recursive: true, force: true })
    app.continuePhase(VIDEO_ID, 'ch01')
    await until('the redo to start', () => project().phases.review.outOfDate === true)
    assert.equal(project().approvals.final, null)
    await until('the chapter run to end', () => claude.runs() === 1 && !['queued', 'running', 'stopping'].includes(status('ch01')))
    assert.equal(project().phases.ch01.redoPending, undefined)
  } finally {
    claude.restore()
    cleanup()
  }
})

/** A rendered ch01 whose HyperFrames project and animate log exist, so Render chapter is offered. */
function builtChapter(folder) {
  fs.mkdirSync(path.join(folder, 'video', 'ch01'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'video', 'ch01', 'index.html'), '<!doctype html><div id="root"></div>')
  fs.mkdirSync(path.join(folder, 'logs'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'logs', 'animate.json'), JSON.stringify({ chapters: { ch01: { status: 'done' } } }))
  fs.mkdirSync(path.join(folder, 'renders', 'chapters'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'renders', 'chapters', 'ch01.mp4'), 'old render')
}

test('a refused Render chapter, continued, does not become a Claude rebuild of the chapter (BUG-084)', async () => {
  const { app, dir, folder, project, status, cleanup } = approveVideo({ approvals: { final: APPROVED } })
  const claude = fakeClaude(dir)
  try {
    const cli = await app.resolveCli('claude')
    assert.ok(cli && [cli.command, ...cli.prefixArgs].some((part) => path.resolve(part).startsWith(path.resolve(claude.bin))), 'the claude found must be the test’s fake')
    builtChapter(folder)
    fs.mkdirSync(path.join(folder, '.work', 'previous', 'ch01.mp4', 'inside'), { recursive: true })
    app.startLongformRunner(() => null)
    app.renderChapter(VIDEO_ID, 'ch01')
    await until('the render to be refused', () => status('ch01') === 'blocked')
    assert.equal(project().phases.ch01.redoPending, 'render')
    fs.rmSync(path.join(folder, '.work', 'previous'), { recursive: true, force: true })
    app.continuePhase(VIDEO_ID, 'ch01')
    await until('the Continue to settle', () => !['queued', 'running', 'stopping'].includes(status('ch01')))
    assert.equal(claude.runs(), 0, 'Continue only scans the render that stands')
  } finally {
    claude.restore()
    cleanup()
  }
})

test('Render chapter is refused for a chapter whose inputs changed since it was made (BUG-085)', async () => {
  const { app, folder, cleanup } = approveVideo({ phases: { ch01: { status: 'interrupted', task: null, reason: 'Restarted.', rendered: true, outOfDate: true, inputsChanged: true } } })
  try {
    builtChapter(folder)
    assert.throws(() => app.renderChapter(VIDEO_ID, 'ch01'), /earlier phase changed/)
  } finally { cleanup() }
})

test('a Stop that can’t be saved says so instead of claiming the phase is stopped (BUG-083)', async () => {
  const paused = { status: 'paused', task: 'sound', startedAt: '2026-11-21T09:00:00.000Z', reason: 'Waiting for a limit.', resumeAfter: '2099-01-01T00:00:00.000Z' }
  const { app, folder, cleanup } = approveVideo({ phases: { sound: paused } })
  try {
    app.continuePhase(VIDEO_ID, 'sound')
    // The stop's save reads project.json a moment after Stop is pressed: damaged by then, it can't be saved.
    const stopping = app.stopPhase(VIDEO_ID, 'sound')
    fs.writeFileSync(path.join(folder, 'project.json'), '{')
    await assert.rejects(stopping, /couldn’t save/)
  } finally { cleanup() }
})

test('a script edit that restarts a part-way later phase says so in the Activity log (BUG-085)', async () => {
  const { dir, folder, project, cleanup } = approveVideo({ phases: { sound: { status: 'interrupted', task: 'sound', startedAt: '2026-11-21T09:00:00.000Z', reason: 'Stopped by you.' } } })
  try {
    const { electron } = fakeElectron(dir)
    electron.app.getVersion = () => '0.1.19'
    const edits = loadMain(`
      export { saveScript, scriptView } from './src/main/longform/script'
      export { activityEntries } from './src/main/longform/activity'
    `, { electron })
    fs.mkdirSync(path.join(folder, 'script'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'script', 'script.md'), '# T\n\n## One\n<!-- p01 -->\nOld words.\n')
    const { revision } = edits.scriptView(VIDEO_ID)
    await edits.saveScript(VIDEO_ID, { revision, paragraphs: [{ id: 'p01', text: 'New words.', visuals: [] }] })
    assert.equal(project().phases.sound.status, 'interrupted')
    assert.equal(project().phases.sound.task, null, 'Sound starts again')
    assert.ok(edits.activityEntries().some((entry) => entry.phaseId === 'sound' && entry.event === 'stopped' && /starts again/.test(entry.detail ?? '')), 'and the Activity log says so')
  } finally { cleanup() }
})
