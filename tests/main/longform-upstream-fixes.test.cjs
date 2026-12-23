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
    const blocked = { status: 'blocked', task: 'review', reason: REASON, startedAt: '2026-12-17T09:30:00.000Z', finishedAt: null }
    const write = (voiceAt, review = blocked) => fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({
      schema: 2, createdAt: '2026-12-17T07:00:00.000Z', topic: 'Test', slug: 'video', targetMinutes: 5, style: 'default',
      newStyle: false, autonomous: true, runMode: 'phases', youtube: { enabled: false }, models: {}, approvals: {}, tasks: {},
      phases: {
        research: done('2026-12-17T08:00:00.000Z'), script: done('2026-12-17T08:10:00.000Z'), storyboard: done('2026-12-17T08:20:00.000Z'), voice: done(voiceAt), images: done('2026-12-17T08:30:00.000Z'),
        sound: done('2026-12-17T08:40:00.000Z'), ch00: done('2026-12-17T09:00:00.000Z'), // As the app saves it: a step that stopped has no finishing time.
        review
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
    assert.equal(view.clean, false)
    // Another review log, read by the page as it is; the first one goes back afterwards.
    const reviewFile = path.join(folder, 'logs', 'review.json')
    const firstLog = fs.readFileSync(reviewFile, 'utf8')
    const read = async (log) => { fs.writeFileSync(reviewFile, JSON.stringify(log)); return app.reviewView(VIDEO_ID) }
    // BUG-264: a Voice line that only names a chapter asks for Voice, not for the chapter.
    const voice = await read({ status: 'blocked', blocking: ['voice: p07 in ch00 loses its last word'] })
    assert.deepEqual(voice.fixChapters, [])
    assert.deepEqual(voice.fixSteps.map(({ phaseId, blocks }) => [phaseId, blocks]), [['voice', true]])
    assert.deepEqual((await read({ status: 'blocked', blocking: ['ch00 shows the wrong number'] })).fixChapters.map(({ chapter }) => chapter), ['ch00'])
    const object = await read({ status: 'blocked', blocking: [{ shot: 'ch00-s05', problem: 'p07 loses its last word', owner: 'voice' }] })
    assert.deepEqual([object.fixChapters, object.fixSteps.map(({ phaseId }) => phaseId)], [[], ['voice']])
    const notes = path.join(folder, 'review', 'review.md')
    fs.mkdirSync(path.dirname(notes), { recursive: true })
    const asked = async (text) => { fs.writeFileSync(notes, `# Review\n\n## Blocking\n\n${text}\n`); return (await read({ status: 'blocked' })).fixChapters.map(({ chapter }) => chapter) }
    assert.deepEqual(await asked('1. voice: p07 in ch00 loses its last word'), [])
    assert.deepEqual(await asked('| where | what | owner |\n| --- | --- | --- |\n| ch00-s05 | p07 loses its last word | voice |'), [])
    assert.deepEqual(await asked('1. ch00 shows the wrong number'), ['ch00'])
    assert.deepEqual(await asked('| ch00-s02 | a face is cut | animate |'), ['ch00'])
    fs.rmSync(notes)
    // BUG-265: blocked with only a reason, or unreadable, is not "found nothing".
    assert.equal((await read({ status: 'blocked', reason: 'The sound is too quiet.' })).clean, false)
    assert.equal((await read({ status: 'done', blocking: [], needsYourCall: [] })).clean, true)
    fs.writeFileSync(reviewFile, '{ half a lo')
    assert.equal((await app.reviewView(VIDEO_ID)).clean, false)
    // BUG-263: a sheet made again under its name has another version.
    const sheet = path.join(folder, 'review', 'sheets', 'ch00-1.png')
    fs.mkdirSync(path.dirname(sheet), { recursive: true })
    fs.writeFileSync(sheet, Buffer.from('89504e470d0a1a0a', 'hex'))
    const version = async () => (await app.reviewView(VIDEO_ID)).sheets[0].version
    fs.utimesSync(sheet, 1000, 1000)
    const before = await version()
    fs.utimesSync(sheet, 2000, 2000)
    assert.notEqual(await version(), before)
    fs.writeFileSync(reviewFile, firstLog)
    logged('2026-12-17T09:58:00.000Z')
    // As the redo of Voice leaves it (BUG-218): back at the start, with the run it was stopped in.
    write('2026-12-17T10:30:00.000Z', { status: 'interrupted', task: null, reason: 'Voice was redone.', startedAt: null, finishedAt: null, outOfDate: true, inputsChanged: true, stoppedRun: { startedAt: blocked.startedAt, task: 'review', reason: REASON, blocked: true } })
    assert.deepEqual(fixes().map(({ phaseId }) => phaseId), ['ch00'], 'Voice has run since')
    assert.equal(view.reviewedAt, '2026-12-17T09:58:00.000Z', 'the Review page compares with this')
    // Review ran again and failed before it wrote anything: what the run before it found is not offered again.
    write('2026-12-17T10:30:00.000Z', { ...blocked, reason: 'Claude could not be reached.', startedAt: '2026-12-17T11:00:00.000Z' })
    assert.deepEqual(fixes(), [])
  } finally { cleanup() }
})

test('after one fix is redone the others stay on offer, until Review runs again (BUG-218)', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-fix-redo-')
  const saved = Object.fromEntries(['PATH', 'CLAUDE_CONFIG_DIR', 'HOME', 'USERPROFILE'].map((key) => [key, process.env[key]]))
  let app = null
  try {
    const folder = path.join(dir, 'video')
    const bin = path.join(dir, 'bin')
    const skill = path.join(dir, 'claude', 'skills', 'armaan-longform')
    for (const sub of [path.join(folder, 'logs'), path.join(folder, 'video'), path.join(dir, 'userData', 'longform'), bin, skill]) fs.mkdirSync(sub, { recursive: true })
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '# armaan-longform (test)\n')
    // A Claude Code that finishes Sound, and stops Review before it writes anything.
    fs.writeFileSync(path.join(bin, 'fake-claude.js'), `
const fs = require('fs')
const args = process.argv.slice(2)
if (!args.includes('-p')) { console.log('2.9.0 (Claude Code)'); process.exit(0) }
if (!/task=sound/.test(args[args.indexOf('-p') + 1])) { process.stderr.write('API Error: 529 overloaded\\n'); process.exit(1) }
fs.writeFileSync('logs/sound.json', JSON.stringify({ status: 'done' }))
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: {} }))
`)
    if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\nnode "%~dp0\\fake-claude.js" %*\r\n')
    else fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node\nrequire(${JSON.stringify(path.join(bin, 'fake-claude.js'))})\n`, { mode: 0o755 })
    Object.assign(process.env, { PATH: `${bin}${path.delimiter}${process.env.PATH}`, CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), HOME: dir, USERPROFILE: dir })
    fs.writeFileSync(path.join(folder, 'video', 'chapters.json'), JSON.stringify({ chapters: [{ id: 'ch00', title: 'Cold open' }] }))
    fs.writeFileSync(path.join(folder, 'logs', 'review.json'), JSON.stringify({ status: 'blocked', blocking: ['sound: the music covers the voice', 'animate: s02 shows the wrong number'] }))
    fs.utimesSync(path.join(folder, 'logs', 'review.json'), new Date('2026-12-17T09:58:00.000Z'), new Date('2026-12-17T09:58:00.000Z'))
    const done = { status: 'done', startedAt: '2026-12-17T08:00:00.000Z', finishedAt: '2026-12-17T08:30:00.000Z' }
    fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({
      schema: 2, createdAt: '2026-12-17T07:00:00.000Z', topic: 'Test', slug: 'video', targetMinutes: 5, style: 'default',
      newStyle: false, autonomous: true, runMode: 'phases', youtube: { enabled: false }, models: {}, approvals: {}, tasks: {},
      phases: { research: done, script: done, storyboard: done, voice: done, images: done, sound: done, ch00: done, review: { status: 'blocked', task: 'review', reason: 'Two problems.', startedAt: '2026-12-17T09:30:00.000Z' } }
    }))
    fs.writeFileSync(path.join(dir, 'userData', 'longform', 'videos.json'), JSON.stringify([{ id: VIDEO_ID, folder, title: 'Test', createdAt: '2026-12-17T07:00:00.000Z' }]))
    const { electron } = fakeElectron(dir)
    electron.app.getVersion = () => '0.1.19'
    app = loadMain(`
      export * from './src/main/longform/runner'
      export { resolveCli } from './src/main/assistant/cli-process'
    `, { electron })
    const cli = await app.resolveCli('claude')
    assert.ok(cli && [cli.command, ...cli.prefixArgs].some((part) => path.resolve(part).startsWith(path.resolve(bin))), 'the claude found must be the test’s fake')
    const view = (id) => app.getVideo(VIDEO_ID).phases.find((phase) => phase.id === id)
    const until = async (what, check) => {
      for (const end = Date.now() + 30000; !check(); await new Promise((resolve) => setTimeout(resolve, 100))) if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
    }
    assert.deepEqual(view('review').fixes.map(({ phaseId }) => phaseId), ['sound', 'ch00'])
    app.startLongformRunner(() => null)
    app.startPhase(VIDEO_ID, 'sound')
    await until('Sound', () => view('review').status === 'interrupted' && ['done', 'blocked'].includes(view('sound').status))
    assert.equal(view('sound').status, 'done', view('sound').reason)
    assert.deepEqual(view('review').fixes.map(({ phaseId }) => phaseId), ['ch00'], 'the chapter still has to be fixed')
    assert.equal(view('review').ranBefore, true, 'what the review found can still be opened')
    app.continuePhase(VIDEO_ID, 'review')
    await until('Review', () => view('review').status === 'blocked')
    assert.deepEqual(view('review').fixes, [], 'a run that found nothing new offers nothing old')
    assert.equal(JSON.parse(fs.readFileSync(path.join(folder, 'project.json'), 'utf8')).phases.review.stoppedRun, undefined)
  } finally {
    app?.stopLongformForQuit()
    app?.forgetVideo(VIDEO_ID)
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    cleanup()
  }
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
