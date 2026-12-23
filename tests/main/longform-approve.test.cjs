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
    export { chooseAngle } from './src/main/longform/research'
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

/** The file Review assembles: the final video. */
function writeFinal(folder) {
  fs.mkdirSync(path.join(folder, 'renders'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'renders', 'final.mp4'), 'final video')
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
    writeFinal(current.folder)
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
  const { app, dir, project, status, cleanup } = approveVideo({ phases: { ending: { ...DONE } }, approvals: { final: APPROVED } })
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
    await assert.rejects(app.approve(VIDEO_ID, 'final', ''), /must be finished and approved/)
    assert.equal(project().approvals.final, null)
    assert.notEqual(status('ending'), 'queued')
  } finally {
    claude.restore()
    cleanup()
  }
})

/** A fake Claude Code whose Review says done; per mode.txt it also exports the final video, or stops halfway after exporting it. */
function fakeReview(dir, mode) {
  const claude = fakeClaude(dir)
  fs.writeFileSync(path.join(claude.bin, 'mode.txt'), mode)
  fs.writeFileSync(path.join(claude.bin, 'fake-claude.js'), `
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2)
if (!args.includes('-p')) { console.log('2.9.0 (Claude Code)'); process.exit(0) }
const mode = fs.readFileSync(path.join(__dirname, 'mode.txt'), 'utf8')
fs.appendFileSync(path.join(__dirname, 'runs.txt'), 'run\\n')
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: '11111111-2222-4333-8444-555555555513' }))
fs.mkdirSync('logs', { recursive: true })
if (mode === 'export' || mode === 'export-then-fail') {
  fs.mkdirSync('renders', { recursive: true })
  fs.writeFileSync('renders/final.mp4', 'a new final video')
}
if (mode === 'export-then-fail') { process.stderr.write('API Error: 529 overloaded\\n'); process.exit(1) }
fs.writeFileSync('logs/review.json', JSON.stringify({ status: 'done' }))
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }))
`)
  return { ...claude, mode: (next) => fs.writeFileSync(path.join(claude.bin, 'mode.txt'), next) }
}

test('a Review that says done without a new final video stops, and doesn’t approve itself (BUG-213)', async () => {
  const { app, dir, folder, project, status, cleanup } = approveVideo({ phases: { review: { ...DONE, outOfDate: true, inputsChanged: true } } })
  const claude = fakeReview(dir, 'log-only')
  try {
    const cli = await app.resolveCli('claude')
    assert.ok(cli && [cli.command, ...cli.prefixArgs].some((part) => path.resolve(part).startsWith(path.resolve(claude.bin))), 'the claude found must be the test’s fake')
    const file = path.join(folder, 'project.json')
    fs.writeFileSync(file, JSON.stringify({ ...project(), autonomous: true, runMode: 'phases' }))
    writeFinal(folder)
    const old = new Date('2026-11-21T09:05:00.000Z')
    fs.utimesSync(path.join(folder, 'renders', 'final.mp4'), old, old)
    const settled = (runs) => until('Review to settle', () => claude.runs() === runs && !['queued', 'running', 'stopping'].includes(status('review')))
    app.startLongformRunner(() => null)
    app.startPhase(VIDEO_ID, 'review')
    await settled(1)
    let review = project().phases.review
    assert.equal(review.status, 'blocked')
    assert.match(review.reason, /final video is still the one from/)
    assert.equal(review.inputsChanged, true, 'the next run is still told to make it again')
    assert.equal(project().approvals.final, null, 'a video that doesn’t stop for approvals doesn’t approve the old file')
    assert.equal(fs.readFileSync(path.join(folder, 'renders', 'final.mp4'), 'utf8'), 'final video', 'the old one stays where it is')

    // Exported, then cut short: Continue finds the file made in this attempt, whatever it does itself.
    fs.utimesSync(path.join(folder, 'logs', 'review.json'), old, old)
    claude.mode('export-then-fail')
    app.startPhase(VIDEO_ID, 'review')
    await settled(2)
    assert.equal(status('review'), 'blocked')
    claude.mode('log-only')
    app.continuePhase(VIDEO_ID, 'review')
    await until('Review to finish', () => status('review') === 'done')
    review = project().phases.review
    assert.deepEqual([review.outOfDate, review.inputsChanged], [false, undefined])
    assert.equal(project().approvals.final.by, 'autonomous')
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

test('a step waiting for a limit’s reset can be stopped, also when no timer is set for it (BUG-219)', async () => {
  const paused = { status: 'paused', task: 'sound', startedAt: '2026-11-21T09:00:00.000Z', reason: 'Waiting for a limit.', resumeAfter: '2099-01-01T00:00:00.000Z' }
  // Nothing starts the runner here, so its timer was never armed: as after a start-up that couldn't read the video.
  const { app, project, cleanup } = approveVideo({ phases: { sound: paused } })
  try {
    await app.stopPhase(VIDEO_ID, 'sound')
    const sound = project().phases.sound
    assert.deepEqual([sound.status, sound.resumeAfter], ['interrupted', null])
    assert.match(sound.reason, /Stopped waiting for the reset/)
    await assert.rejects(app.stopPhase(VIDEO_ID, 'sound'), /isn’t running/)
  } finally { cleanup() }
})

// BUG-084: a redo refused before it starts changes nothing, and is remembered for the retry that runs it.
test('a chapter redo refused before it starts changes nothing, and the retry that runs it marks later phases', async () => {
  const { app, dir, folder, project, status, cleanup } = approveVideo({ phases: { ch01: { ...DONE }, ending: { ...DONE } }, approvals: { final: APPROVED } })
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
  const { app, dir, folder, project, status, cleanup } = approveVideo({ phases: { ending: { ...DONE } }, approvals: { final: APPROVED } })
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

test('Render chapter says what it waits for, instead of being dropped from the queue without a word (BUG-270)', async () => {
  const { app, folder, status, cleanup } = approveVideo({ approvals: { storyboard: null } })
  try {
    builtChapter(folder)
    assert.throws(() => app.renderChapter(VIDEO_ID, 'ch01'), /needs Storyboard finished first/)
    assert.notEqual(status('ch01'), 'queued')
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

// BUG-093: project.json is updated before the script or voice files change, so a save that fails leaves
// both as they were and saving again works.
function editsFor(dir, fsMock) {
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  return loadMain(`
    export { saveScript, scriptView } from './src/main/longform/script'
    export { setVideoVoice } from './src/main/longform/voice-use'
  `, fsMock ? { electron, fs: fsMock } : { electron })
}

function writeScript(folder) {
  fs.mkdirSync(path.join(folder, 'script'), { recursive: true })
  const file = path.join(folder, 'script', 'script.md')
  fs.writeFileSync(file, '# T\n\n## One\n<!-- p01 -->\nOld words.\n')
  return file
}

const NEW_WORDS = (revision) => ({ revision, paragraphs: [{ id: 'p01', text: 'New words.', visuals: [] }] })

test('a script edit marks later phases also when the approval is gone, as in a video that never stops for one (BUG-202)', async () => {
  const { dir, folder, project, cleanup } = approveVideo({ approvals: { sources: null, script: null, storyboard: null } })
  try {
    const file = path.join(folder, 'project.json')
    fs.writeFileSync(file, JSON.stringify({ ...project(), autonomous: true }))
    writeScript(folder)
    const edits = editsFor(dir)
    const view = edits.scriptView(VIDEO_ID)
    assert.equal(view.usedByLater, true, 'the page says that saving marks later phases')
    await edits.saveScript(VIDEO_ID, NEW_WORDS(view.revision))
    for (const id of ['storyboard', 'voice', 'images', 'sound', 'ch01', 'review']) assert.equal(project().phases[id].outOfDate, true, `${id} was made from the old words`)
  } finally { cleanup() }
})

test('a second script edit says nothing new about a phase the first one already reset (BUG-202)', async () => {
  const { dir, folder, project, cleanup } = approveVideo({ phases: { sound: { status: 'interrupted', task: 'sound', startedAt: '2026-11-21T09:00:00.000Z', reason: 'Stopped by you.' } } })
  try {
    const { electron } = fakeElectron(dir)
    electron.app.getVersion = () => '0.1.19'
    const edits = loadMain(`
      export { saveScript, scriptView } from './src/main/longform/script'
      export { activityEntries } from './src/main/longform/activity'
    `, { electron })
    writeScript(folder)
    for (const text of ['New words.', 'Newer words.']) {
      await edits.saveScript(VIDEO_ID, { revision: edits.scriptView(VIDEO_ID).revision, paragraphs: [{ id: 'p01', text, visuals: [] }] })
    }
    assert.equal(edits.activityEntries().filter((entry) => entry.phaseId === 'sound' && entry.event === 'stopped').length, 1)
    assert.equal(project().phases.sound.inputsChanged, true)
  } finally { cleanup() }
})

test('a fact-check run again marks only what is older than the script it checks (BUG-201)', async () => {
  const { app, folder, project, cleanup } = approveVideo()
  try {
    const file = writeScript(folder)
    fs.writeFileSync(path.join(folder, 'script', 'claims.json'), '[]')
    // Voice and everything after it were made from these very words.
    fs.utimesSync(file, new Date('2026-11-21T08:00:00.000Z'), new Date('2026-11-21T08:00:00.000Z'))
    await app.recheckScript(VIDEO_ID)
    assert.equal(project().approvals.script, null, 'the script needs approving again')
    assert.ok(!project().phases.voice.outOfDate, 'no words changed, so Voice is still right')
    // Changed by hand since: nothing had said so.
    await app.stopPhase(VIDEO_ID, 'script')
    fs.utimesSync(file, new Date('2026-11-21T10:00:00.000Z'), new Date('2026-11-21T10:00:00.000Z'))
    await app.recheckScript(VIDEO_ID)
    assert.equal(project().phases.voice.outOfDate, true)
    // Kept as it is: another fact-check changes no words, so it takes nothing back.
    await app.stopPhase(VIDEO_ID, 'script')
    await app.keepSteps(VIDEO_ID, ['voice'])
    await app.recheckScript(VIDEO_ID)
    assert.deepEqual([project().phases.voice.outOfDate, project().phases.voice.kept], [false, true])
    // Changed by hand after that: what was kept was kept for other words.
    await app.stopPhase(VIDEO_ID, 'script')
    fs.utimesSync(file, new Date(Date.now() + 60000), new Date(Date.now() + 60000))
    await app.recheckScript(VIDEO_ID)
    assert.equal(project().phases.voice.outOfDate, true)
  } finally { cleanup() }
})

test('a script save that can’t be recorded in project.json saves nothing, and saving again records it (BUG-093)', async () => {
  const { dir, folder, project, cleanup } = approveVideo()
  try {
    const edits = editsFor(dir)
    const scriptFile = writeScript(folder)
    const { revision } = edits.scriptView(VIDEO_ID)
    const good = fs.readFileSync(path.join(folder, 'project.json'), 'utf8')
    fs.writeFileSync(path.join(folder, 'project.json'), '{')
    await assert.rejects(edits.saveScript(VIDEO_ID, NEW_WORDS(revision)), /Nothing was saved/)
    assert.match(fs.readFileSync(scriptFile, 'utf8'), /Old words\./, 'script.md still matches its approval')
    fs.writeFileSync(path.join(folder, 'project.json'), good)
    await edits.saveScript(VIDEO_ID, NEW_WORDS(revision))
    assert.match(fs.readFileSync(scriptFile, 'utf8'), /New words\./)
    assert.equal(project().approvals.script, null)
    assert.equal(project().phases.voice.outOfDate, true)
    assert.ok(project().phases.script.editedAt)
  } finally { cleanup() }
})

test('a script file that can’t be written leaves project.json as it was (BUG-093)', async () => {
  const { dir, folder, project, cleanup } = approveVideo()
  try {
    const failing = { ...fs, renameSync: (from, to) => { if (path.basename(to) === 'script.md') throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); return fs.renameSync(from, to) } }
    const edits = editsFor(dir, failing)
    const scriptFile = writeScript(folder)
    const { revision } = edits.scriptView(VIDEO_ID)
    await assert.rejects(edits.saveScript(VIDEO_ID, NEW_WORDS(revision)), /wasn’t saved/)
    assert.match(fs.readFileSync(scriptFile, 'utf8'), /Old words\./)
    assert.ok(project().approvals.script, 'the approval still stands: the script didn’t change')
    assert.ok(!project().phases.voice.outOfDate)
  } finally { cleanup() }
})

test('a voice change that can’t be recorded in project.json copies no voice files, and choosing it again records it (BUG-093)', async () => {
  const { dir, folder, project, cleanup } = approveVideo()
  const rootBefore = process.env.ARMAAN_LONGFORM_ROOT
  try {
    const storage = path.join(dir, 'storage')
    process.env.ARMAAN_LONGFORM_ROOT = storage
    const voice = path.join(storage, 'voices', 'calm')
    fs.mkdirSync(voice, { recursive: true })
    fs.writeFileSync(path.join(voice, 'ref.wav'), 'RIFF')
    fs.writeFileSync(path.join(voice, 'ref.txt'), 'Hello there.')
    fs.writeFileSync(path.join(voice, 'voice.json'), JSON.stringify({ name: 'calm', title: 'Calm' }))
    const edits = editsFor(dir)
    const good = fs.readFileSync(path.join(folder, 'project.json'), 'utf8')
    fs.writeFileSync(path.join(folder, 'project.json'), '{')
    await assert.rejects(edits.setVideoVoice(VIDEO_ID, 'calm'))
    assert.equal(fs.existsSync(path.join(folder, 'voice', 'ref.wav')), false, 'the narration still matches project.json')
    fs.writeFileSync(path.join(folder, 'project.json'), good)
    await edits.setVideoVoice(VIDEO_ID, 'calm')
    assert.ok(fs.existsSync(path.join(folder, 'voice', 'ref.wav')))
    assert.equal(project().voice.preset, 'calm')
    assert.equal(project().phases.voice.outOfDate, true)
  } finally {
    if (rootBefore === undefined) delete process.env.ARMAAN_LONGFORM_ROOT
    else process.env.ARMAAN_LONGFORM_ROOT = rootBefore
    cleanup()
  }
})

// BUG-097: a render of the wrong length is said as that, and is never kept on advice written for flashes.
const MISMATCH = 'frames decoded: 870\nFRAME COUNT: expected 900, got 870\nsingle-frame glitches: 0\nverdict: GLITCH, render again'
const ENGINE_PYTHON = path.join(__dirname, '..', '..', 'engine-venv', process.platform === 'win32' ? 'python.exe' : 'bin/python3')

test('a frame-count mismatch is said as a render of the wrong length, naming both counts and chapters.json', () => {
  const { dir, cleanup } = tempDir('bridgeclip-glitch-')
  try {
    const { electron } = fakeElectron(dir)
    const render = loadMain("export { glitchReason } from './src/main/longform/chapter-render'", { electron })
    const reason = render.glitchReason({ ok: false, glitch: true, exitCode: 1, frames: 870, detail: MISMATCH, scannedAt: '2026-12-10T00:00:00.000Z' })
    assert.match(reason, /870/)
    assert.match(reason, /900/)
    assert.match(reason, /chapters\.json/)
    assert.doesNotMatch(reason, /one-frame flash|watch that moment/)
    const both = render.glitchReason({ ok: false, glitch: true, exitCode: 1, frames: 870, detail: `${MISMATCH}\n  frame 400  diff to previous 3.30`, scannedAt: '2026-12-10T00:00:00.000Z' })
    assert.match(both, /870/, 'a flagged frame doesn’t hide the length')
    const oneShort = render.glitchReason({ ok: false, glitch: true, exitCode: 1, frames: 899, detail: 'FRAME COUNT: expected 900, got 899\nverdict: GLITCH, render again', scannedAt: '2026-12-10T00:00:00.000Z' })
    assert.match(oneShort, /1 frame short/)
  } finally { cleanup() }
})

test('a chapter blocked for its length can’t be kept, and Keep this render refuses when its scan finds the wrong length', { skip: !fs.existsSync(ENGINE_PYTHON) && 'needs the engine Python' }, async () => {
  const scan = { ok: false, glitch: true, exitCode: 1, frames: 870, detail: MISMATCH, scannedAt: '2026-12-10T00:00:00.000Z' }
  const { app, dir, folder, project, cleanup } = approveVideo({ phases: { ch01: { status: 'blocked', startedAt: '2026-11-21T09:00:00.000Z', reason: 'Wrong length.', rendered: true, scan } } })
  try {
    assert.equal(app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'ch01').canKeep, false)
    fs.mkdirSync(path.join(folder, 'renders', 'chapters'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'renders', 'chapters', 'ch01.mp4'), 'render')
    const scripts = path.join(dir, 'claude', 'skills', 'armaan-longform', 'scripts')
    fs.mkdirSync(scripts, { recursive: true })
    fs.writeFileSync(path.join(scripts, 'frame_scan.py'), 'import sys\nprint(' + JSON.stringify(MISMATCH) + ')\nsys.exit(1)\n')
    fs.writeFileSync(path.join(dir, 'userData', 'settings.json'), JSON.stringify({ version: 6, openrouterApiKey: '', zernioApiKey: '', outputDirectory: path.join(dir, 'out'), pythonPath: ENGINE_PYTHON }))
    await assert.rejects(app.keepChapterRender(VIDEO_ID, 'ch01'), /870/)
    assert.equal(project().phases.ch01.status, 'blocked')
    assert.match(project().phases.ch01.reason, /870 frames/, 'the reason now says why, so Keep isn’t offered again')
  } finally { cleanup() }
})

test('a voice whose files can’t be copied leaves project.json as it was, task rows included (BUG-093)', async () => {
  const { dir, folder, project, cleanup } = approveVideo({ phases: { sound: { status: 'interrupted', task: 'sound', startedAt: '2026-11-21T09:00:00.000Z', reason: 'Stopped by you.' } } })
  const rootBefore = process.env.ARMAAN_LONGFORM_ROOT
  try {
    const storage = path.join(dir, 'storage')
    process.env.ARMAAN_LONGFORM_ROOT = storage
    const voice = path.join(storage, 'voices', 'calm')
    fs.mkdirSync(voice, { recursive: true })
    fs.writeFileSync(path.join(voice, 'ref.wav'), 'RIFF')
    fs.writeFileSync(path.join(voice, 'ref.txt'), 'Hello there.')
    fs.writeFileSync(path.join(voice, 'voice.json'), JSON.stringify({ name: 'calm', title: 'Calm' }))
    const saved = JSON.parse(fs.readFileSync(path.join(folder, 'project.json'), 'utf8'))
    saved.tasks = { sound: { status: 'paused' } }
    fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify(saved))
    const fsp = require('node:fs/promises')
    // Only the voice clip's copy fails, as when the page holds voice/ref.wav open.
    const failing = { ...fsp, rename: async (from, to) => { if (path.basename(to) === 'ref.wav') throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); return fsp.rename(from, to) } }
    const { electron } = fakeElectron(dir)
    electron.app.getVersion = () => '0.1.19'
    const edits = loadMain("export { setVideoVoice } from './src/main/longform/voice-use'", { electron, 'fs/promises': failing })
    await assert.rejects(edits.setVideoVoice(VIDEO_ID, 'calm'), /EBUSY/)
    const after = project()
    assert.ok(!after.voice?.preset, 'the voice is as it was')
    assert.ok(!after.phases.voice.outOfDate)
    assert.equal(after.phases.sound.status, 'interrupted')
    assert.equal(after.phases.sound.task, 'sound', 'Sound wasn’t restarted')
    assert.equal(after.tasks.sound.status, 'paused', 'and its task row is as it was')
  } finally {
    if (rootBefore === undefined) delete process.env.ARMAAN_LONGFORM_ROOT
    else process.env.ARMAAN_LONGFORM_ROOT = rootBefore
    cleanup()
  }
})

// BUG-106: the Sources page refused approval until an angle was chosen, but the Research row's own
// Approve button reached main directly, and main checked only the phase's state.
const ANGLES = ['## Angle 1 (Recommended): The Terrible Bargain', 'One-line promise: what the deal cost.', '', '## Angle 2: The Long Road', 'One-line promise: how it took so long.', '',
  '## Angle 3: The Quiet Winner', 'One-line promise: who gained.', ''].join('\n')

function writeAngles(folder) {
  fs.mkdirSync(path.join(folder, 'research'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'research', 'angles.md'), ANGLES)
}

test('sources with several angles are approved only once an angle is chosen, whichever button asks (BUG-106)', async () => {
  const { app, folder, project, cleanup } = approveVideo({ approvals: { sources: null } })
  try {
    writeAngles(folder)
    await assert.rejects(app.approve(VIDEO_ID, 'sources', ''), /Choose an angle in Sources first/)
    assert.equal(project().approvals.sources, null)
    // An angle typed on the New video form is not one of the listed ones: the rule is the Sources page's.
    fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({ ...project(), angle: 'My own angle' }))
    await assert.rejects(app.approve(VIDEO_ID, 'sources', ''), /Choose an angle in Sources first/)
    await app.chooseAngle(VIDEO_ID, 1)
    assert.match(project().angle, /^The Long Road/)
    await app.approve(VIDEO_ID, 'sources', 'second angle')
    assert.equal(project().approvals.sources.by, 'user')
  } finally { cleanup() }
})

test('a video that does not stop for approvals is not held for an angle (BUG-106)', async () => {
  const { app, folder, project, cleanup } = approveVideo({ approvals: { sources: null } })
  try {
    writeAngles(folder)
    fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({ ...project(), autonomous: true }))
    await app.approve(VIDEO_ID, 'sources', '')
    assert.equal(project().approvals.sources.by, 'user')
  } finally { cleanup() }
})

test('a final video that is not there is not approved (BUG-106)', async () => {
  const { app, folder, project, status, cleanup } = approveVideo()
  try {
    await assert.rejects(app.approve(VIDEO_ID, 'final', ''), /There is no final video to approve/)
    assert.equal(project().approvals.final, null)
    assert.notEqual(status('ending'), 'queued')
    writeFinal(folder)
    await app.approve(VIDEO_ID, 'final', '')
    assert.equal(project().approvals.final.by, 'user')
  } finally { cleanup() }
})
