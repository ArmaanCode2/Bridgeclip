'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// Review of a real Short ran nine times on unchanged files: its fix was in Voice, and only Continue was offered.

const VIDEO_ID = '00000000-0000-4000-8000-0000000000ab'
const REASON = 'P1: audio/words.json number spans (owner voice) make the hook captions read SEVEN ... BILLION. renders/final.mp4 is otherwise complete and checked.'

function load(dir) {
  return loadMain(`
    export { upstreamFixes } from './src/main/longform/upstream-fixes'
    export { getVideo } from './src/main/longform/runner'
    export { reviewView } from './src/main/longform/review-view'
  `, { electron: fakeElectron(dir).electron })
}

test('the owner of a fix is read from the words real logs use, and an unclear one is left out', () => {
  const { dir, cleanup } = tempDir('bridgeclip-fixes-')
  try {
    const { upstreamFixes } = load(dir)
    const log = {
      needsFixingUpstream: [
        'voice: all seven paragraphs open with a stray sound (p06 too: 40.49-40.56 s)',
        'animate: s06 31.2-33.2 s, Wren’s face is cut by the right edge',
        'animate ch01: s07 41.0-46.5 s, the scientist’s face is cut',
        'script p02: optional wording fixes, see factcheck.json context',
        'script (optional, not blocking): fact-check context note on p02',
        'sound: audio/cues.json keeps its music gap ranges in another field',
        "audio/words.json: 'nine' and 'twenty-six' last 20 ms, so their captions would flash by",
        'project.json: audience is empty',
        'narrator voice: permission for the copied voice is still open',
        'review: the sheet is too small',
        { owner: 'Voice', problem: 'p03 is too loud', time: '12 s' },
        { problem: 'no owner' }, 7, null
      ],
      needsYourCall: ['voice: permission for the copied voice, before uploading', 'Accept this cut, or do one redo']
    }
    const one = upstreamFixes(log, { self: 'review', chapters: ['ch00', 'ch01'] })
    assert.deepEqual(one.map(({ phaseId, lines }) => [phaseId, lines.length]), [['voice', 3], ['ch01', 1], ['script', 2], ['sound', 1]], 'an animate line without a chapter names none when there are two')
    assert.match(one[0].lines[2], /^12 s: p03 is too loud$/)
    // A Short has one chapter, so every animate line is about it.
    assert.deepEqual(upstreamFixes(log, { self: 'review', chapters: ['ch00'] }).map(({ phaseId }) => phaseId), ['voice', 'ch00', 'script', 'sound'])
    assert.deepEqual(upstreamFixes(log, { self: 'voice', chapters: [] }).map(({ phaseId }) => phaseId), ['script', 'sound'], 'never its own')
    assert.deepEqual(upstreamFixes(null, { self: 'review', chapters: [], reason: REASON }), [{ phaseId: 'voice', lines: [REASON], blocks: true }])
    assert.deepEqual(upstreamFixes({ blocking: ['voice: p02 is cut'], needsFixingUpstream: ['voice: hiss', 'sound: a field name'] }, { self: 'review', chapters: [] }).map(({ phaseId, lines, blocks }) => [phaseId, lines.length, blocks]), [['voice', 2, true], ['sound', 1, false]])
    assert.deepEqual(upstreamFixes({ needsYourCall: ['voice: permission for the copied voice'] }, { self: 'review', chapters: [] }), [], 'a decision is no fix')
    assert.deepEqual(upstreamFixes({ blocking: ['renders/chapters/ch01.mp4 is older than audio/words.json: render ch01 again'] }, { self: 'review', chapters: ['ch00', 'ch01'] }), [], 'the file it is compared with is not at fault')
    for (const odd of [null, [], 'x', { blocking: 14 }, { needsFixingUpstream: { a: 1 } }]) assert.deepEqual(upstreamFixes(odd, { self: 'review', chapters: [] }), [])
  } finally { cleanup() }
})

test('a blocked Review offers the step its fix is in, until that step has run again', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-fix-step-')
  try {
    const folder = path.join(dir, 'video')
    for (const sub of ['logs', 'video', 'renders']) fs.mkdirSync(path.join(folder, sub), { recursive: true })
    fs.mkdirSync(path.join(dir, 'userData', 'longform'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'video', 'chapters.json'), JSON.stringify({ chapters: [{ id: 'ch00', title: 'Cold open' }] }))
    fs.writeFileSync(path.join(folder, 'logs', 'review.json'), JSON.stringify({ status: 'blocked', reason: `${REASON} Then ch00 (owner animate) needs its times.`, needsFixingUpstream: ['animate: s06, a face is cut', 'sound: a field name'], blocking: ['animate: s02 shows the wrong number'] }))
    const logged = (at) => fs.utimesSync(path.join(folder, 'logs', 'review.json'), new Date(at), new Date(at))
    logged('2026-12-17T09:58:00.000Z')
    const done = (at) => ({ status: 'done', startedAt: at, finishedAt: at })
    const write = (voiceAt, failed = null) => fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({
      schema: 2, createdAt: '2026-12-17T07:00:00.000Z', topic: 'Test', slug: 'video', targetMinutes: 5, style: 'default',
      newStyle: false, autonomous: true, runMode: 'phases', youtube: { enabled: false }, models: {}, approvals: {}, tasks: {},
      phases: {
        research: done('2026-12-17T08:00:00.000Z'), script: done('2026-12-17T08:10:00.000Z'), storyboard: done('2026-12-17T08:20:00.000Z'), voice: done(voiceAt), images: done('2026-12-17T08:30:00.000Z'),
        sound: done('2026-12-17T08:40:00.000Z'), ch00: done('2026-12-17T09:00:00.000Z'), // As the app saves it: a step that stopped has no finishing time.
        review: { status: 'blocked', task: 'review', reason: failed ?? REASON, startedAt: failed ? '2026-12-17T11:00:00.000Z' : '2026-12-17T09:30:00.000Z', finishedAt: null }
      }
    }))
    fs.writeFileSync(path.join(dir, 'userData', 'longform', 'videos.json'), JSON.stringify([{ id: VIDEO_ID, folder, title: 'Test', createdAt: '2026-12-17T07:00:00.000Z' }]))
    write('2026-12-17T08:25:00.000Z')
    const app = load(dir)
    const fixes = () => app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'review').fixes
    assert.deepEqual(fixes().map(({ phaseId }) => phaseId), ['voice', 'ch00'])
    const view = await app.reviewView(VIDEO_ID)
    assert.deepEqual(view.fixSteps.map(({ phaseId, blocks }) => [phaseId, blocks]), [['voice', true], ['sound', false]], 'Review shows what it only noticed too')
    assert.deepEqual(view.fixChapters.map(({ chapter }) => chapter), ['ch00'], 'a chapter joins the fix round')
    write('2026-12-17T10:30:00.000Z')
    assert.deepEqual(fixes().map(({ phaseId }) => phaseId), ['ch00'], 'Voice has run since')
    assert.equal(view.reviewedAt, '2026-12-17T09:58:00.000Z', 'the Review page compares with this')
    // Review ran again and failed before it wrote anything: what the run before it found is not offered again.
    write('2026-12-17T10:30:00.000Z', 'Claude could not be reached.')
    assert.deepEqual(fixes(), [])
  } finally { cleanup() }
})

test('a chapter goes by its own entry: another chapter’s run does not bring a finished fix back', () => {
  const { dir, cleanup } = tempDir('bridgeclip-fix-chapter-')
  try {
    const folder = path.join(dir, 'video')
    for (const sub of ['logs', 'video']) fs.mkdirSync(path.join(folder, sub), { recursive: true })
    fs.mkdirSync(path.join(dir, 'userData', 'longform'), { recursive: true })
    fs.writeFileSync(path.join(folder, 'video', 'chapters.json'), JSON.stringify({ chapters: [{ id: 'ch00', title: 'One' }, { id: 'ch01', title: 'Two' }] }))
    const done = (at) => ({ status: 'done', startedAt: at, finishedAt: at })
    const log = (finishedAt) => {
      fs.writeFileSync(path.join(folder, 'logs', 'animate.json'), JSON.stringify({ chapters: { ch00: { status: 'done' }, ch01: { status: 'blocked', finishedAt, blocking: ['sound: the cue at 12 s is missing'] } } }))
      fs.utimesSync(path.join(folder, 'logs', 'animate.json'), new Date('2026-12-17T12:00:00.000Z'), new Date('2026-12-17T12:00:00.000Z'))
    }
    const write = (soundAt) => fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({
      schema: 2, createdAt: '2026-12-17T07:00:00.000Z', topic: 'Test', slug: 'video', targetMinutes: 5, style: 'default',
      newStyle: false, autonomous: true, runMode: 'phases', youtube: { enabled: false }, models: {}, approvals: {}, tasks: {},
      phases: {
        research: done('2026-12-17T08:00:00.000Z'), script: done('2026-12-17T08:10:00.000Z'), storyboard: done('2026-12-17T08:20:00.000Z'), voice: done('2026-12-17T08:25:00.000Z'), images: done('2026-12-17T08:30:00.000Z'), sound: done(soundAt),
        ch00: done('2026-12-17T12:00:00.000Z'), ch01: { status: 'blocked', task: 'animate', reason: 'A cue is missing.', startedAt: '2026-12-17T09:00:00.000Z', finishedAt: null }
      }
    }))
    fs.writeFileSync(path.join(dir, 'userData', 'longform', 'videos.json'), JSON.stringify([{ id: VIDEO_ID, folder, title: 'Test', createdAt: '2026-12-17T07:00:00.000Z' }]))
    const app = load(dir)
    const fixes = () => app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === 'ch01').fixes.map(({ phaseId }) => phaseId)
    log('2026-12-17T09:30:00.000Z')
    write('2026-12-17T08:40:00.000Z')
    assert.deepEqual(fixes(), ['sound'])
    write('2026-12-17T10:00:00.000Z')
    assert.deepEqual(fixes(), [], 'Sound has run since ch01 wrote this')
    write('2026-12-17T08:40:00.000Z')
    log('2026-12-17T08:50:00.000Z')
    assert.deepEqual(fixes(), [], 'an entry from before this run')
    log(undefined)
    assert.deepEqual(fixes(), ['sound'], 'without a time of its own, the file’s')
  } finally { cleanup() }
})
