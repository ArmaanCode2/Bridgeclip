'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// Long-form Director review (docs/LONGFORM_NEXT_PLAN.md Phase 2): notes, targets, the fix run and the app's render.

const VIDEO_ID = '00000000-0000-4000-8000-000000000002'
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')

/**
 * A video whose chapter ch01 has a HyperFrames project, in the runner's registry; runner and notes share
 * one bundle. Its own armaan-longform skill (CLAUDE_CONFIG_DIR), at `skillVersion`.
 */
function reviewVideo(chapterOne = {}, skillVersion = '1.3.0') {
  const { dir, cleanup } = tempDir('bridgeclip-review-')
  const folder = path.join(dir, 'storage', 'projects', 'video')
  const { electron } = fakeElectron(dir)
  // The task tools' local server names the app's version.
  electron.app.getVersion = () => '0.1.19'
  const skill = path.join(dir, 'claude', 'skills', 'armaan-longform')
  fs.mkdirSync(skill, { recursive: true })
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '# armaan-longform (test)\n')
  fs.writeFileSync(path.join(skill, 'VERSION'), `${skillVersion}\n`)
  const configBefore = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude')
  const app = loadMain(`
    export * from './src/main/longform/runner'
    export * as notes from './src/main/longform/review-notes'
    export * as cli from './src/main/longform/hyperframes-cli'
    export { taskPrompt } from './src/main/longform/task-common'
  `, { electron })
  fs.mkdirSync(path.join(folder, 'video', 'ch01'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'video', 'chapters.json'), JSON.stringify({ chapters: [{ id: 'ch00', title: 'Cold open' }, { id: 'ch01', title: 'One' }] }))
  fs.writeFileSync(path.join(folder, 'video', 'ch01', 'index.html'), '<!doctype html><div id="root"></div>')
  fs.writeFileSync(path.join(folder, 'video', 'ch01', 'package.json'), JSON.stringify({ scripts: { dev: 'npx --yes hyperframes@0.9.65 preview', render: 'npx --yes hyperframes@0.9.65 render' } }))
  fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({
    schema: 2, createdAt: '2026-11-20T09:00:00.000Z', topic: 'Test', slug: 'video', targetMinutes: 5, style: 'default',
    newStyle: false, autonomous: true, runMode: 'phases', youtube: { enabled: false }, models: {}, approvals: {}, tasks: {},
    phases: { storyboard: { status: 'done' }, voice: { status: 'done' }, images: { status: 'done' }, ...(Object.keys(chapterOne).length ? { ch01: chapterOne } : {}) }
  }))
  const registry = path.join(dir, 'userData', 'longform', 'videos.json')
  fs.mkdirSync(path.dirname(registry), { recursive: true })
  fs.writeFileSync(registry, JSON.stringify([{ id: VIDEO_ID, folder, title: 'Test', createdAt: '2026-11-20T09:00:00.000Z' }]))
  const project = () => JSON.parse(fs.readFileSync(path.join(folder, 'project.json'), 'utf8'))
  const notesFile = path.join(folder, 'review', 'notes', 'ch01.json')
  return {
    app, dir, folder, project, notesFile,
    cleanup: () => {
      app.forgetVideo(VIDEO_ID)
      if (configBefore === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = configBefore
      cleanup()
    }
  }
}

/** ch01 built and rendered once: its log says done and its render is in place. */
const BUILT = { status: 'done', rendered: true, startedAt: '2026-11-20T08:00:00.000Z', finishedAt: '2026-11-20T08:30:00.000Z' }

function markBuilt(folder) {
  fs.mkdirSync(path.join(folder, 'logs'), { recursive: true })
  const log = path.join(folder, 'logs', 'animate.json')
  fs.writeFileSync(log, JSON.stringify({ chapters: { ch01: { status: 'done', render: 'renders/chapters/ch01.mp4' } } }))
  // Written by an earlier run: a run starting now must not take it for its own.
  const hourAgo = new Date(Date.now() - 3600_000)
  fs.utimesSync(log, hourAgo, hourAgo)
  fs.mkdirSync(path.join(folder, 'renders', 'chapters'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'renders', 'chapters', 'ch01.mp4'), 'not really a video')
}

/**
 * A fake Claude Code first on PATH (a .cmd shim on Windows, a node script elsewhere): it records each
 * prompt, and per `mode.txt` either applies every open review note and logs done, or ends without a log.
 */
function fakeClaude(dir, mode) {
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'mode.txt'), mode)
  fs.writeFileSync(path.join(bin, 'fake-claude.js'), `
const fs = require('fs'), path = require('path')
const args = process.argv.slice(2)
if (!args.includes('-p')) { console.log('2.9.0 (Claude Code)'); process.exit(0) }
const prompt = args[args.indexOf('-p') + 1]
fs.appendFileSync(path.join(__dirname, 'prompts.txt'), prompt + '\\n')
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: '11111111-2222-4333-8444-555555555555' }))
const mode = fs.readFileSync(path.join(__dirname, 'mode.txt'), 'utf8').trim()
if (mode === 'apply' || mode === 'skip') {
  const file = path.join(process.cwd(), 'review', 'notes', 'ch01.json')
  const notes = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (mode === 'apply') for (const note of notes) if (note.status === 'open') Object.assign(note, { status: 'applied', result: 'Done by the fake.' })
  fs.writeFileSync(file, JSON.stringify(notes))
  const log = path.join(process.cwd(), 'logs', 'animate.json')
  const data = JSON.parse(fs.readFileSync(log, 'utf8'))
  data.chapters.ch01 = { ...data.chapters.ch01, status: 'done', fix: { at: new Date().toISOString(), applied: notes.length, declined: 0 } }
  fs.writeFileSync(log, JSON.stringify(data))
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }))
`)
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\nnode "%~dp0\\fake-claude.js" %*\r\n')
  else {
    fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node\nrequire(${JSON.stringify(path.join(bin, 'fake-claude.js'))})\n`)
    fs.chmodSync(path.join(bin, 'claude'), 0o755)
  }
  const pathBefore = process.env.PATH
  process.env.PATH = `${bin}${path.delimiter}${pathBefore}`
  return { prompts: () => { try { return fs.readFileSync(path.join(bin, 'prompts.txt'), 'utf8') } catch { return '' } }, restore: () => { process.env.PATH = pathBefore } }
}

async function until(what, check, timeout = 30000) {
  const end = Date.now() + timeout
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

function pointAt(app, targets = [{ id: 's03-pip-idle', tag: 'img', classes: ['k-pose'], text: '', box: { x: 1200, y: 700, w: 200, h: 260 }, shot: 'compositions/s03.html' }]) {
  const pointingId = 'p-' + Math.random().toString(16).slice(2)
  app.notes.rememberPointing({
    videoId: VIDEO_ID,
    chapter: 'ch01',
    pointing: { pointingId, time: 12.3456, shot: 'compositions/s03.html', shape: 'box', box: { x: 1180, y: 680, w: 240, h: 300 }, targets: app.notes.checkedTargets(targets) },
    crop: PNG
  })
  return pointingId
}

test('targets from the player page are checked: ids, shot files and boxes, at most 8', () => {
  const { app, cleanup } = reviewVideo()
  try {
    const raw = [
      { id: 's03-pip-idle', tag: 'img', classes: ['k-pose', 'bad class'], text: 'Hi\u0007 there', box: { x: 1, y: 2, w: 3, h: 4 }, shot: 'compositions/s03.html' },
      { id: '1bad', box: { x: 0, y: 0, w: 1, h: 1 }, shot: 'compositions/s03.html' },
      { id: 'ok', box: { x: 0, y: 0, w: 1, h: 1 }, shot: '../secrets.html' },
      { id: 'nobox', shot: 'compositions/s03.html' },
      ...Array.from({ length: 12 }, (_, n) => ({ id: `s03-m-${n}`, box: { x: n, y: 0, w: 1, h: 1 }, shot: 'compositions/s03.html' }))
    ]
    const targets = app.notes.checkedTargets(raw)
    assert.equal(targets.length, 8)
    assert.deepEqual(targets[0], { id: 's03-pip-idle', selector: '#s03-pip-idle', tag: 'img', classes: ['k-pose'], text: 'Hi there', box: { x: 1, y: 2, w: 3, h: 4 }, shot: 'compositions/s03.html' })
    assert.ok(!targets.some((target) => target.id === '1bad' || target.id === 'ok' || target.id === 'nobox'))
    assert.throws(() => app.notes.checkedShape('triangle'), /Invalid pointing shape/)
    assert.equal(app.notes.imageType(PNG), 'png')
    assert.equal(app.notes.imageType(Buffer.from('ffd8ffe000104a46', 'hex')), 'jpg')
    assert.equal(app.notes.imageType(Buffer.from('<svg></svg>')), null)
  } finally {
    cleanup()
  }
})

test('a review note saves from the last pointing with its picture, edits, OK, reopens and deletes its files', () => {
  const { app, folder, notesFile, cleanup } = reviewVideo()
  try {
    const pointingId = pointAt(app)
    let view = app.notes.saveReviewNote(VIDEO_ID, 'ch01', { pointingId, targets: [0], time: 0, text: '  Make Pip wave instead.  ' })
    assert.equal(view.notes.length, 1)
    const note = view.notes[0]
    assert.equal(note.text, 'Make Pip wave instead.')
    assert.equal(note.time, 12.346)
    assert.equal(note.shot, 'compositions/s03.html')
    assert.equal(note.targets[0].selector, '#s03-pip-idle')
    assert.equal(note.status, 'open')
    assert.ok(fs.existsSync(path.join(folder, 'review', 'notes', 'ch01', note.crop)))
    assert.equal(view.openCount, 1)
    // The same pointing can't make a second note, and a target index must exist.
    assert.throws(() => app.notes.saveReviewNote(VIDEO_ID, 'ch01', { pointingId, targets: [0], time: 0, text: 'again' }), /no longer there/)
    assert.throws(() => app.notes.saveReviewNote(VIDEO_ID, 'ch01', { pointingId: pointAt(app), targets: [5], time: 0, text: 'x' }), /Invalid target/)
    // A note about the whole moment needs no pointing.
    view = app.notes.saveReviewNote(VIDEO_ID, 'ch01', { pointingId: null, targets: [], time: 3.5, text: 'Slower start.' })
    assert.equal(view.notes[0].time, 3.5)
    assert.equal(view.notes[0].targets.length, 0)

    view = app.notes.updateReviewNote(VIDEO_ID, 'ch01', note.id, { kind: 'text', text: 'Make Pip wave, twice.' })
    assert.equal(view.notes.find((entry) => entry.id === note.id).text, 'Make Pip wave, twice.')
    assert.throws(() => app.notes.updateReviewNote(VIDEO_ID, 'ch01', note.id, { kind: 'ok' }), /once a fix run has handled it/)
    // As a fix run leaves it: applied with a result.
    const saved = JSON.parse(fs.readFileSync(notesFile, 'utf8'))
    Object.assign(saved.find((entry) => entry.id === note.id), { status: 'applied', result: 'Pip waves twice at 0:12.' })
    fs.writeFileSync(notesFile, JSON.stringify(saved))
    app.notes.markFixRun(folder, 'ch01', '2026-11-20T10:00:00.000Z')
    view = app.notes.reviewNotesView(VIDEO_ID, 'ch01')
    const applied = view.notes.find((entry) => entry.id === note.id)
    assert.equal(applied.appliedIn, '2026-11-20T10:00:00.000Z')
    assert.equal(applied.result, 'Pip waves twice at 0:12.')
    view = app.notes.updateReviewNote(VIDEO_ID, 'ch01', note.id, { kind: 'reopen', text: 'Wave with the other arm.' })
    const reopened = view.notes.find((entry) => entry.id === note.id)
    assert.equal(reopened.status, 'open')
    assert.equal(reopened.earlier.length, 1)
    assert.equal(reopened.earlier[0].result, 'Pip waves twice at 0:12.')

    view = app.notes.deleteReviewNote(VIDEO_ID, 'ch01', note.id)
    assert.equal(view.notes.length, 1)
    assert.equal(fs.existsSync(path.join(folder, 'review', 'notes', 'ch01', note.crop)), false)
  } finally {
    cleanup()
  }
})

test('review notes are locked while the chapter is queued, and a damaged notes file is never written over', async () => {
  const { app, folder, notesFile, cleanup } = reviewVideo(BUILT)
  markBuilt(folder)
  try {
    app.notes.saveReviewNote(VIDEO_ID, 'ch01', { pointingId: null, targets: [], time: 1, text: 'First.' })
    app.startPhase(VIDEO_ID, 'ch01')
    assert.throws(() => app.notes.saveReviewNote(VIDEO_ID, 'ch01', { pointingId: null, targets: [], time: 2, text: 'Second.' }), /running or waiting/)
    await app.stopPhase(VIDEO_ID, 'ch01')
    fs.writeFileSync(notesFile, '{ not json')
    const view = app.notes.reviewNotesView(VIDEO_ID, 'ch01')
    assert.match(view.problem, /can’t be read/)
    assert.throws(() => app.notes.saveReviewNote(VIDEO_ID, 'ch01', { pointingId: null, targets: [], time: 2, text: 'Second.' }), /can’t be read/)
    assert.equal(fs.readFileSync(notesFile, 'utf8'), '{ not json')
    assert.throws(() => app.applyReview(VIDEO_ID, 'ch01'), /can’t be read/)
  } finally {
    cleanup()
  }
})

test('a picture link must be a public web address', async () => {
  const { app, cleanup } = reviewVideo()
  try {
    const view = app.notes.saveReviewNote(VIDEO_ID, 'ch01', { pointingId: null, targets: [], time: 1, text: 'Like this.' })
    for (const url of ['http://127.0.0.1/a.png', 'http://localhost:3913/a.png', 'http://192.168.1.4/a.png', 'file:///C:/a.png']) {
      await assert.rejects(app.notes.addReviewLink(VIDEO_ID, 'ch01', view.notes[0].id, url), /public web address/)
    }
  } finally {
    cleanup()
  }
})

test('the render command is built by the app: the pinned version, a checked worker count, an absolute output', () => {
  const { app, folder, cleanup } = reviewVideo()
  try {
    const source = path.join(folder, 'video', 'ch01')
    assert.equal(app.cli.chapterSource(folder, 'ch01'), source)
    assert.equal(app.cli.chapterSource(folder, 'ch02'), null)
    assert.equal(app.cli.hyperframesVersion(source), '0.9.65')
    const output = path.join(folder, 'renders', 'chapters', 'ch01.mp4')
    assert.deepEqual(app.cli.renderArgs('delivery', output, null), ['render', '--fps', '30', '--quality', 'delivery', '--output', output])
    assert.deepEqual(app.cli.renderArgs('draft', output, 2).slice(-2), ['--workers', '2'])
    assert.deepEqual(app.cli.renderArgs('draft', output, 99), ['render', '--fps', '30', '--quality', 'draft', '--output', output])
    assert.throws(() => app.cli.renderArgs('delivery', 'renders/ch01.mp4', null), /Invalid render output/)
    fs.mkdirSync(path.join(folder, 'logs'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'logs', 'animate.json'), JSON.stringify({ chapters: { ch01: { renderWorkers: 2 }, ch00: { renderWorkers: '4; rm -rf /' } } }))
    assert.equal(app.cli.renderWorkers(folder, 'ch01'), 2)
    assert.equal(app.cli.renderWorkers(folder, 'ch00'), null)
  } finally {
    cleanup()
  }
})

test('Apply changes queues a fix run only with open notes; the fix prompt names the notes file', async () => {
  const { app, folder, cleanup } = reviewVideo(BUILT)
  markBuilt(folder)
  try {
    assert.throws(() => app.applyReview(VIDEO_ID, 'ch01'), /no open review notes/)
    app.notes.saveReviewNote(VIDEO_ID, 'ch01', { pointingId: null, targets: [], time: 1, text: 'Brighter sky.' })
    const detail = app.applyReview(VIDEO_ID, 'ch01')
    assert.equal(detail.phases.find((phase) => phase.id === 'ch01').status, 'queued')
    assert.ok(fs.existsSync(path.join(folder, 'review', 'notes', 'ch01.before-fix.json')))
    assert.throws(() => app.renderChapter(VIDEO_ID, 'ch01'), /already running or waiting/)
    await app.stopPhase(VIDEO_ID, 'ch01')
    const prompt = app.taskPrompt({ task: 'animate', videoFolder: folder, chapter: 'ch01', fix: true, resumeSession: null }, null)
    assert.match(prompt, / chapter=ch01 fix=review\/notes\/ch01\.json\. /)
    assert.doesNotMatch(app.taskPrompt({ task: 'animate', videoFolder: folder, chapter: 'ch01', resumeSession: null }, null), /fix=/)
  } finally {
    cleanup()
  }
})

test('a chapter made from old material takes no fix run, until it is kept (BUG-217)', async () => {
  const marks = [{ outOfDate: true, inputsChanged: true }, { outOfDate: true, styleRedo: true }]
  for (const mark of marks) {
    const { app, folder, project, notesFile, cleanup } = reviewVideo({ ...BUILT, ...mark })
    markBuilt(folder)
    try {
      app.notes.saveReviewNote(VIDEO_ID, 'ch01', { pointingId: null, targets: [], time: 1, text: 'Brighter sky.' })
      const status = () => app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'ch01').status
      const why = mark.styleRedo ? /style changed since the chapter was made/ : /An earlier phase changed since this chapter was made/
      assert.throws(() => app.applyReview(VIDEO_ID, 'ch01'), why, 'the run would end in a chapter that can’t be rendered')
      assert.throws(() => app.renderChapter(VIDEO_ID, 'ch01'), why)
      assert.equal(status(), 'done', 'nothing was queued')
      assert.ok(!fs.existsSync(path.join(folder, 'review', 'notes', 'ch01.before-fix.json')))
      assert.equal(JSON.parse(fs.readFileSync(notesFile, 'utf8')).length, 1, 'the notes stay')
      await app.keepSteps(VIDEO_ID, ['ch01'])
      app.applyReview(VIDEO_ID, 'ch01')
      assert.equal(status(), 'queued')
      assert.equal(project().phases.ch01.kept, true)
      await app.stopPhase(VIDEO_ID, 'ch01')
    } finally {
      cleanup()
    }
  }
})

test('Apply changes and Render chapter refuse a chapter never built, and Apply refuses a skill older than 1.3.0', () => {
  const unbuilt = reviewVideo()
  try {
    unbuilt.app.notes.saveReviewNote(VIDEO_ID, 'ch01', { pointingId: null, targets: [], time: 1, text: 'Brighter sky.' })
    assert.throws(() => unbuilt.app.applyReview(VIDEO_ID, 'ch01'), /hasn’t finished building/)
    assert.throws(() => unbuilt.app.renderChapter(VIDEO_ID, 'ch01'), /hasn’t finished building/)
  } finally {
    unbuilt.cleanup()
  }
  const old = reviewVideo(BUILT, '1.2.0')
  markBuilt(old.folder)
  try {
    old.app.notes.saveReviewNote(VIDEO_ID, 'ch01', { pointingId: null, targets: [], time: 1, text: 'Brighter sky.' })
    assert.throws(() => old.app.applyReview(VIDEO_ID, 'ch01'), /needs version 1\.3\.0 or newer .*installed: 1\.2\.0/)
  } finally {
    old.cleanup()
  }
})

test('a fix run applies the notes through the runner: render pending, results with their run, no chapter note in the prompt', async () => {
  const { app, dir, folder, project, notesFile, cleanup } = reviewVideo(BUILT)
  markBuilt(folder)
  fs.mkdirSync(path.join(folder, 'notes'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'notes', 'ch01.md'), 'A chapter note the fix run must not get.\n')
  const claude = fakeClaude(dir, 'apply')
  try {
    app.notes.saveReviewNote(VIDEO_ID, 'ch01', { pointingId: pointAt(app), targets: [0], time: 0, text: 'Make Pip wave.' })
    app.startLongformRunner(() => null)
    app.applyReview(VIDEO_ID, 'ch01')
    await until('the fix run to end', () => project().phases.ch01?.status === 'blocked')
    const phase = project().phases.ch01
    assert.equal(phase.renderPending, true, phase.reason)
    assert.equal(phase.fixRun, undefined, phase.reason)
    assert.match(phase.reason, /applied to the chapter’s sources/)
    const note = JSON.parse(fs.readFileSync(notesFile, 'utf8'))[0]
    assert.equal(note.status, 'applied')
    assert.equal(note.appliedIn, phase.startedAt)
    assert.match(claude.prompts(), /fix=review\/notes\/ch01\.json/)
    assert.doesNotMatch(claude.prompts(), /note=/)
    // Downstream of a done chapter is out of date, and the chapter can't be kept or continued, only rendered.
    const row = app.getVideo(VIDEO_ID).phases.find((entry) => entry.id === 'ch01')
    assert.equal(row.renderPending, true)
    assert.equal(row.canKeep, false)
    assert.throws(() => app.continuePhase(VIDEO_ID, 'ch01'), /Use Render chapter/)
  } finally {
    app.stopLongformForQuit()
    claude.restore()
    cleanup()
  }
})

test('a fix run that says done but handled no note is reported as such, not as applied', async () => {
  const { app, dir, folder, project, cleanup } = reviewVideo(BUILT)
  markBuilt(folder)
  const claude = fakeClaude(dir, 'skip')
  try {
    app.notes.saveReviewNote(VIDEO_ID, 'ch01', { pointingId: null, targets: [], time: 2, text: 'Slower zoom.' })
    app.startLongformRunner(() => null)
    app.applyReview(VIDEO_ID, 'ch01')
    await until('the fix run to end', () => project().phases.ch01?.status === 'blocked')
    const phase = project().phases.ch01
    assert.match(phase.reason, /without handling any review note/)
    assert.equal(phase.renderPending, true)
    assert.equal(app.notes.reviewNotesView(VIDEO_ID, 'ch01').openCount, 1)
  } finally {
    app.stopLongformForQuit()
    claude.restore()
    cleanup()
  }
})

test('a fix run that ends without its log still leaves the chapter render-pending: Keep refuses the old render', async () => {
  const { app, dir, folder, project, cleanup } = reviewVideo(BUILT)
  markBuilt(folder)
  const claude = fakeClaude(dir, 'nolog')
  try {
    app.notes.saveReviewNote(VIDEO_ID, 'ch01', { pointingId: null, targets: [], time: 2, text: 'Slower zoom.' })
    app.startLongformRunner(() => null)
    app.applyReview(VIDEO_ID, 'ch01')
    await until('the fix run to end', () => project().phases.ch01?.status === 'blocked')
    const phase = project().phases.ch01
    // Blocked by the missing log (not by a crash), with the fix run left to continue.
    assert.match(phase.reason, /without writing its log/)
    assert.equal(phase.renderPending, true)
    assert.equal(phase.fixRun, true)
    const row = app.getVideo(VIDEO_ID).phases.find((entry) => entry.id === 'ch01')
    assert.equal(row.canKeep, false)
    assert.equal(row.fixRun, true)
    await assert.rejects(app.keepChapterRender(VIDEO_ID, 'ch01'), /Render the chapter instead/)
  } finally {
    app.stopLongformForQuit()
    claude.restore()
    cleanup()
  }
})

test('a chapter with review changes waiting for a render: Continue and Keep refuse, Render chapter queues, the row says so', async () => {
  const pending = { status: 'blocked', renderPending: true, rendered: false, startedAt: '2026-11-20T10:00:00.000Z', reason: 'Your review notes were applied.' }
  const { app, cleanup } = reviewVideo(pending)
  try {
    const row = app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'ch01')
    assert.equal(row.renderPending, true)
    assert.equal(row.canKeep, false)
    assert.throws(() => app.continuePhase(VIDEO_ID, 'ch01'), /Use Render chapter/)
    await assert.rejects(app.keepChapterRender(VIDEO_ID, 'ch01'), /Keep this render is for|Render the chapter instead/)
    const detail = app.renderChapter(VIDEO_ID, 'ch01')
    assert.equal(detail.phases.find((phase) => phase.id === 'ch01').status, 'queued')
    await app.stopPhase(VIDEO_ID, 'ch01')
  } finally {
    cleanup()
  }
  // A fix run that stopped partway continues as a fix run, so Continue is allowed.
  const stopped = reviewVideo({ status: 'interrupted', fixRun: true, renderPending: true, task: 'animate', startedAt: '2026-11-20T10:00:00.000Z' })
  try {
    stopped.app.continuePhase(VIDEO_ID, 'ch01')
    assert.equal(stopped.app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'ch01').status, 'queued')
    await stopped.app.stopPhase(VIDEO_ID, 'ch01')
  } finally {
    stopped.cleanup()
  }
})
