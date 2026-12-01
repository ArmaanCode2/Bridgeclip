'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// Long-form chapter notes (docs/LONGFORM_NEXT_PLAN.md Phase 1).
const notes = loadMain("export * from './src/main/longform/chapter-notes'")

const VIDEO_ID = '00000000-0000-4000-8000-000000000001'

function videoFolder() {
  const { dir, cleanup } = tempDir('bridgeclip-notes-')
  const folder = path.join(dir, 'storage', 'projects', 'video')
  fs.mkdirSync(folder, { recursive: true })
  return { dir, folder, cleanup }
}

test('a chapter note is checked: plain text, trimmed, at most 4,000 characters', () => {
  const bell = String.fromCharCode(7)
  assert.equal(notes.checkedNoteText(`  Make it slower.\r\nThen stop.${bell}  `), 'Make it slower.\nThen stop.')
  assert.equal(notes.checkedNoteText('   '), '')
  assert.equal(notes.checkedNoteText('x'.repeat(4000)).length, 4000)
  assert.throws(() => notes.checkedNoteText('x'.repeat(4001)), /under 4,000 characters/)
  assert.throws(() => notes.checkedNoteText(42), /Invalid note/)
  // Pasted soft breaks (vertical tab, U+2028) become line breaks instead of gluing lines together.
  assert.equal(notes.checkedNoteText(`one${String.fromCharCode(11)}two${String.fromCharCode(0x2028)}three`), 'one\ntwo\nthree')
})

test('saving a note writes notes/<chapter>.md and its history; an empty note removes the file', () => {
  const { folder, cleanup } = videoFolder()
  try {
    assert.equal(notes.readChapterNote(folder, 'ch01'), '')
    assert.equal(notes.saveChapterNote(folder, 'ch01', 'Bigger chart', '2026-11-19T10:00:00.000Z'), true)
    assert.equal(fs.readFileSync(path.join(folder, 'notes', 'ch01.md'), 'utf8'), 'Bigger chart\n')
    assert.equal(notes.readChapterNote(folder, 'ch01'), 'Bigger chart')
    // The same text again writes nothing.
    assert.equal(notes.saveChapterNote(folder, 'ch01', 'Bigger chart', '2026-11-19T10:01:00.000Z'), false)
    assert.equal(notes.saveChapterNote(folder, 'ch01', '', '2026-11-19T10:02:00.000Z'), true)
    assert.equal(fs.existsSync(path.join(folder, 'notes', 'ch01.md')), false)
    assert.deepEqual(notes.readNoteHistory(folder, 'ch01'), [
      { at: '2026-11-19T10:00:00.000Z', text: 'Bigger chart', usedBy: null },
      { at: '2026-11-19T10:02:00.000Z', text: '', usedBy: null }
    ])
    assert.throws(() => notes.readChapterNote(folder, '../ch01'), /Invalid chapter/)
  } finally {
    cleanup()
  }
})

test('the note history keeps the last 50 notes', () => {
  const { folder, cleanup } = videoFolder()
  try {
    for (let n = 0; n < 55; n++) notes.saveChapterNote(folder, 'ch02', `note ${n}`, new Date(Date.UTC(2026, 10, 19, 10, n)).toISOString())
    const history = notes.readNoteHistory(folder, 'ch02')
    assert.equal(history.length, 50)
    assert.equal(history[0].text, 'note 5')
    assert.equal(history[49].text, 'note 54')
  } finally {
    cleanup()
  }
})

test('a run marks the note it used; a later run keeps the first mark, and a hand edit gets its own entry', () => {
  const { folder, cleanup } = videoFolder()
  const run1 = '2026-11-19T11:00:00.000Z'
  const run2 = '2026-11-19T12:00:00.000Z'
  const run3 = '2026-11-19T13:00:00.000Z'
  try {
    assert.equal(notes.markNoteUsed(folder, 'ch01', run1), false, 'no note, nothing to mark')
    notes.saveChapterNote(folder, 'ch01', 'Slower zoom', '2026-11-19T10:00:00.000Z')
    assert.equal(notes.markNoteUsed(folder, 'ch01', run1), true)
    assert.equal(notes.markNoteUsed(folder, 'ch01', run2), true)
    assert.deepEqual(notes.readNoteHistory(folder, 'ch01').map((entry) => entry.usedBy), [run1])
    fs.writeFileSync(path.join(folder, 'notes', 'ch01.md'), 'Edited by hand\n')
    notes.markNoteUsed(folder, 'ch01', run3)
    const history = notes.readNoteHistory(folder, 'ch01')
    assert.equal(history.length, 2)
    assert.equal(history[1].text, 'Edited by hand')
    assert.equal(history[1].usedBy, run3)
    // A note made longer than 4,000 characters by hand is one entry, however many runs use it.
    fs.writeFileSync(path.join(folder, 'notes', 'ch01.md'), `${'y'.repeat(4500)}\n`)
    notes.markNoteUsed(folder, 'ch01', run1)
    notes.markNoteUsed(folder, 'ch01', run2)
    assert.equal(notes.readNoteHistory(folder, 'ch01').length, 3)
  } finally {
    cleanup()
  }
})

test('a note that is not a plain file is refused, so a run never drops it silently', () => {
  const { folder, cleanup } = videoFolder()
  try {
    fs.mkdirSync(path.join(folder, 'notes', 'ch03.md'), { recursive: true })
    assert.throws(() => notes.readChapterNote(folder, 'ch03'), /not a plain file/)
  } finally {
    cleanup()
  }
})

test('the animate task gets note=notes/<chapter>.md only when the chapter has a note', () => {
  const { dir, folder, cleanup } = videoFolder()
  const { electron } = fakeElectron(dir)
  const { taskPrompt } = loadMain("export * from './src/main/longform/task-common'", { electron })
  const context = { task: 'animate', videoFolder: folder, chapter: 'ch01', resumeSession: null }
  try {
    assert.doesNotMatch(taskPrompt(context, null), /note=/)
    notes.saveChapterNote(folder, 'ch01', 'Slower zoom', '2026-11-19T10:00:00.000Z')
    const prompt = taskPrompt(context, null)
    assert.match(prompt, / chapter=ch01 note=notes\/ch01\.md\. /)
    assert.doesNotMatch(prompt, /Read the note again/)
    assert.match(taskPrompt({ ...context, resumeSession: VIDEO_ID }, null), /Read the note again: it may have changed\./)
    assert.doesNotMatch(taskPrompt({ ...context, task: 'review', chapter: null }, null), /note=/)
    // Cleared after the session read it: a resumed session is told to stop following it; a fresh run hears nothing.
    notes.saveChapterNote(folder, 'ch01', '', '2026-11-19T10:05:00.000Z')
    const resumed = taskPrompt({ ...context, resumeSession: VIDEO_ID }, null)
    assert.doesNotMatch(resumed, /note=/)
    assert.match(resumed, /This chapter has no note now: if you read one earlier, stop following it\./)
    assert.doesNotMatch(taskPrompt(context, null), /no note now/)
  } finally {
    cleanup()
  }
})

/** A video whose chapters can start (storyboard, voice and images done), in the runner's registry. */
function runnerVideo(chapterOne = {}) {
  const { dir, folder, cleanup } = videoFolder()
  const { electron } = fakeElectron(dir)
  const runner = loadMain("export * from './src/main/longform/runner'", { electron })
  fs.mkdirSync(path.join(folder, 'video'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'video', 'chapters.json'), JSON.stringify({ chapters: [{ id: 'ch00', title: 'Cold open' }, { id: 'ch01', title: 'One' }] }))
  fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({
    schema: 2, createdAt: '2026-11-19T09:00:00.000Z', topic: 'Test', slug: 'video', targetMinutes: 5, style: 'default',
    newStyle: false, autonomous: true, runMode: 'phases', youtube: { enabled: false }, models: {}, approvals: {}, tasks: {},
    phases: { storyboard: { status: 'done' }, voice: { status: 'done' }, images: { status: 'done' }, ...(Object.keys(chapterOne).length ? { ch01: chapterOne } : {}) }
  }))
  const registry = path.join(dir, 'userData', 'longform', 'videos.json')
  fs.mkdirSync(path.dirname(registry), { recursive: true })
  fs.writeFileSync(registry, JSON.stringify([{ id: VIDEO_ID, folder, title: 'Test', createdAt: '2026-11-19T09:00:00.000Z' }]))
  const project = () => JSON.parse(fs.readFileSync(path.join(folder, 'project.json'), 'utf8'))
  return { folder, runner, project, cleanup }
}

test('a chapter note saves through the runner, shows on the row, and is refused while the chapter is queued', async () => {
  const { folder, runner, cleanup } = runnerVideo()
  const chapterOne = (detail) => detail.phases.find((phase) => phase.id === 'ch01')
  try {
    let detail = await runner.setChapterNote(VIDEO_ID, 'ch01', 'Bigger chart\nThen slower')
    assert.equal(chapterOne(detail).note, 'Bigger chart\nThen slower')
    assert.match(JSON.parse(fs.readFileSync(path.join(folder, 'project.json'), 'utf8')).phases.ch01.noteUpdatedAt, /^\d{4}-\d{2}-\d{2}T/)
    await assert.rejects(runner.setChapterNote(VIDEO_ID, 'script', 'x'), /Only a chapter has a note/)
    await assert.rejects(runner.setChapterNote(VIDEO_ID, 'ch09', 'x'), /not in this video/)

    // The runner isn't started, so the chapter stays queued.
    runner.startPhase(VIDEO_ID, 'ch01')
    assert.equal(chapterOne(runner.getVideo(VIDEO_ID)).status, 'queued')
    await assert.rejects(runner.setChapterNote(VIDEO_ID, 'ch01', 'Changed'), /Stop it first/)
    assert.equal(notes.readChapterNote(folder, 'ch01'), 'Bigger chart\nThen slower')

    await runner.stopPhase(VIDEO_ID, 'ch01')
    detail = await runner.setChapterNote(VIDEO_ID, 'ch01', '')
    assert.equal(chapterOne(detail).note, null)
  } finally {
    runner.forgetVideo(VIDEO_ID)
    cleanup()
  }
})

test('Continue on a rendered chapter is refused when the note changed after the render', async () => {
  const blocked = { status: 'blocked', rendered: true, startedAt: '2026-11-19T10:00:00.000Z', reason: 'flagged frame' }
  const changed = runnerVideo({ ...blocked, noteUpdatedAt: '2026-11-19T11:00:00.000Z' })
  try {
    assert.throws(() => changed.runner.continuePhase(VIDEO_ID, 'ch01'), /Redo the chapter to use the note, or Keep this render/)
  } finally {
    changed.runner.forgetVideo(VIDEO_ID)
    changed.cleanup()
  }
  // A note saved before the run doesn't stop the scan-only Continue.
  const unchanged = runnerVideo({ ...blocked, noteUpdatedAt: '2026-11-19T09:00:00.000Z' })
  try {
    unchanged.runner.continuePhase(VIDEO_ID, 'ch01')
    assert.equal(unchanged.runner.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'ch01').status, 'queued')
    await unchanged.runner.stopPhase(VIDEO_ID, 'ch01')
  } finally {
    unchanged.runner.forgetVideo(VIDEO_ID)
    unchanged.cleanup()
  }
})

test('a note that cannot be read blocks the chapter before Claude starts, and the task is not left running', async () => {
  const { folder, runner, project, cleanup } = runnerVideo()
  fs.mkdirSync(path.join(folder, 'notes', 'ch01.md'), { recursive: true })
  try {
    runner.startLongformRunner(() => null)
    runner.startPhase(VIDEO_ID, 'ch01')
    const end = Date.now() + 15000
    while (project().phases.ch01?.status !== 'blocked') {
      if (Date.now() > end) throw new Error(`still ${project().phases.ch01?.status}`)
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    const saved = project()
    assert.match(saved.phases.ch01.reason, /note can’t be read: notes\/ch01\.md is not a plain file/)
    assert.equal(saved.tasks.animate.chapters.ch01.status, 'blocked')
  } finally {
    runner.stopLongformForQuit()
    runner.forgetVideo(VIDEO_ID)
    cleanup()
  }
})
