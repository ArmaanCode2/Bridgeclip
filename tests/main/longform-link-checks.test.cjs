'use strict'
// BUG-059: Long-form reads and writes only inside its own folders, also when a task (or anything else) left
// a link there. Folder links are junctions and the file link is a hard link, which Windows lets anyone make.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

const VIDEO_ID = '00000000-0000-4000-8000-000000000059'
const DIR_LINK = process.platform === 'win32' ? 'junction' : 'dir'
const read = (file) => fs.readFileSync(file, 'utf8')

/** A storage folder with one video and one style, an outside folder, and the modules in one bundle. */
function workspace() {
  const { dir, cleanup } = tempDir('bridgeclip-link-checks-')
  const storage = path.join(dir, 'storage')
  const video = path.join(storage, 'projects', 'video')
  const outside = path.join(dir, 'outside')
  const claude = path.join(dir, 'claude')
  for (const folder of [path.join(video, 'review', 'notes'), path.join(storage, 'styles'), outside, path.join(claude, 'skills', 'armaan-longform', 'tasks'), path.join(dir, 'userData', 'longform')]) {
    fs.mkdirSync(folder, { recursive: true })
  }
  fs.writeFileSync(path.join(claude, 'skills', 'armaan-longform', 'SKILL.md'), '---\nname: armaan-longform\n---\n')
  fs.writeFileSync(path.join(claude, 'skills', 'armaan-longform', 'tasks', 'style-chat.md'), '# Task: style-chat\n')
  const before = { ARMAAN_LONGFORM_ROOT: process.env.ARMAAN_LONGFORM_ROOT, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR }
  Object.assign(process.env, { ARMAAN_LONGFORM_ROOT: storage, CLAUDE_CONFIG_DIR: claude })
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  // The file picker answers with whatever the test put here.
  const picked = []
  electron.dialog = { showOpenDialog: async () => ({ canceled: false, filePaths: picked }) }
  /** What the engine's zip checker does: unpack a good skill, without Python. */
  const unpack = (_cli, args) => {
    const out = args[args.length - 1]
    fs.mkdirSync(out, { recursive: true })
    fs.writeFileSync(path.join(out, 'SKILL.md'), '---\nname: brand-colors\ndescription: Picks colours\n---\n# New\n')
    unpack.after?.()
    const answer = Buffer.from(JSON.stringify({ ok: true, name: 'brand-colors', originalName: 'brand-colors', nameSource: 'skillmd', files: [] }))
    return { child: { stdin: { end: () => {} }, stdout: { on: (_event, listener) => listener(answer) } }, exited: Promise.resolve({ code: 0, signal: null }), stop: () => {} }
  }
  const app = loadMain(`
    export * as notes from './src/main/longform/review-notes'
    export * as videos from './src/main/longform/videos'
    export * as voice from './src/main/longform/voice/view'
    export * as chat from './src/main/longform/style-chat'
    export * as skills from './src/main/longform/skill-import'
    export * as script from './src/main/longform/script'
    export * as voiceTask from './src/main/longform/voice/task'
    export * as voiceLogs from './src/main/longform/voice/logs'
  `, { electron, '../assistant/cli-process': { spawnCli: unpack, resolveCli: async () => null, resolveCliNow: () => null, cliEnvironment: () => ({}), runCliCommand: async () => ({ code: 1, stdout: '', stderr: '' }) } })
  fs.writeFileSync(path.join(dir, 'userData', 'longform', 'videos.json'), JSON.stringify([{ id: VIDEO_ID, folder: video, title: 'Test', createdAt: '2026-12-01T00:00:00.000Z' }]))
  return {
    app, dir, storage, video, outside, unpack, picked,
    cleanup: () => {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      cleanup()
    }
  }
}

test('the notes copy made before a fix run never writes into a file linked in its place', () => {
  const { app, video, outside, cleanup } = workspace()
  try {
    const notes = path.join(video, 'review', 'notes')
    const copy = path.join(notes, 'ch01.before-fix.json')
    fs.writeFileSync(path.join(notes, 'ch01.json'), '["the notes"]')
    fs.writeFileSync(path.join(outside, 'theirs.txt'), 'KEEP ME')
    fs.linkSync(path.join(outside, 'theirs.txt'), copy)
    app.notes.backUpNotes(video, 'ch01')
    assert.equal(read(path.join(outside, 'theirs.txt')), 'KEEP ME')
    assert.equal(read(copy), '["the notes"]')
    // Again, over its own copy; and nothing half-written stays behind.
    fs.writeFileSync(path.join(notes, 'ch01.json'), '["later notes"]')
    app.notes.backUpNotes(video, 'ch01')
    assert.equal(read(copy), '["later notes"]')
    assert.deepEqual(fs.readdirSync(notes).filter((name) => name.endsWith('.tmp')), [])
  } finally { cleanup() }
})

test('the notes copy is refused, in words, when the notes folder or the copy is a link to somewhere else', () => {
  const { app, video, outside, cleanup } = workspace()
  try {
    const notes = path.join(video, 'review', 'notes')
    fs.writeFileSync(path.join(notes, 'ch01.json'), '["the notes"]')
    fs.symlinkSync(outside, path.join(notes, 'ch01.before-fix.json'), DIR_LINK)
    assert.throws(() => app.notes.backUpNotes(video, 'ch01'), /ch01\.before-fix\.json is not a plain file/)
    fs.rmSync(notes, { recursive: true })
    fs.writeFileSync(path.join(outside, 'ch01.json'), '["theirs"]')
    fs.symlinkSync(outside, notes, DIR_LINK)
    assert.throws(() => app.notes.backUpNotes(video, 'ch01'), /not a plain folder inside the video folder/)
    assert.deepEqual(fs.readdirSync(outside), ['ch01.json'])
  } finally { cleanup() }
})

test('a picture added to a review note never writes into a file linked where it goes', async () => {
  const { app, dir, video, outside, picked, cleanup } = workspace()
  try {
    const picture = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
    fs.writeFileSync(path.join(dir, 'mine.png'), picture)
    picked.push(path.join(dir, 'mine.png'))
    fs.mkdirSync(path.join(video, 'video', 'ch01'), { recursive: true })
    fs.writeFileSync(path.join(video, 'video', 'ch01', 'index.html'), '<!doctype html>')
    const id = app.notes.saveReviewNote(VIDEO_ID, 'ch01', { pointingId: null, targets: [], time: 1, text: 'Brighter.' }).notes[0].id
    fs.writeFileSync(path.join(outside, 'theirs.txt'), 'KEEP ME')
    const place = path.join(video, 'review', 'notes', 'ch01', `${id}-ref-1.png`)
    fs.mkdirSync(path.dirname(place), { recursive: true })
    fs.linkSync(path.join(outside, 'theirs.txt'), place)
    await app.notes.addReviewImage({}, VIDEO_ID, 'ch01', id)
    assert.equal(read(path.join(outside, 'theirs.txt')), 'KEEP ME')
    assert.deepEqual(fs.readFileSync(place), picture)
  } finally { cleanup() }
})

test('the voice task writes nothing through a linked folder or a linked log, and says so', async () => {
  const { app, video, outside, cleanup } = workspace()
  const run = () => app.voiceTask.runVoiceTask({ task: 'voice', videoFolder: video, storageFolder: path.join(video, '..'), chapter: null, signal: new AbortController().signal }, () => {})
  try {
    // The log, as a hard link: a stopped run writes it, whatever stopped it.
    fs.mkdirSync(path.join(video, 'logs'))
    fs.writeFileSync(path.join(outside, 'theirs.txt'), 'KEEP ME')
    fs.linkSync(path.join(outside, 'theirs.txt'), path.join(video, 'logs', 'voice.md'))
    assert.equal((await run()).status, 'blocked')
    assert.equal(read(path.join(outside, 'theirs.txt')), 'KEEP ME')
    assert.match(read(path.join(video, 'logs', 'voice.md')), /^# Voice/)
    // An ordinary log is written in place: another program that has it open may let it be written, not replaced.
    const reader = fs.openSync(path.join(video, 'logs', 'voice.md'), 'r+')
    try {
      app.voiceLogs.writeVoiceLogs(video, { startedAt: '', status: 'blocked', reason: 'second run', setup: null, refNote: null, designed: null, notes: [], paragraphs: [], join: null, words: null, chapters: null, targetSeconds: null, rtf: null, outputs: [] })
      assert.match(fs.readFileSync(reader, 'utf8'), /second run/)
    } finally { fs.closeSync(reader) }
    for (const folder of ['logs', 'audio', 'video', '.work']) {
      fs.rmSync(path.join(video, folder), { recursive: true, force: true })
      fs.symlinkSync(outside, path.join(video, folder), DIR_LINK)
      const outcome = await run()
      assert.equal(outcome.status, 'blocked', folder)
      assert.match(outcome.reason, new RegExp(`${folder.replace('.', '\\.')}.* is a link`), folder)
      assert.deepEqual(fs.readdirSync(outside), ['theirs.txt'], folder)
      fs.unlinkSync(path.join(video, folder))
    }
  } finally { cleanup() }
})

test('the phases and the Narration page read no project file through a linked folder', () => {
  const { app, video, outside, cleanup } = workspace()
  try {
    fs.writeFileSync(path.join(outside, 'chapters.json'), JSON.stringify({ chapters: [{ id: 'ch00', title: 'Theirs' }] }))
    fs.writeFileSync(path.join(outside, 'voice.md'), 'their log')
    for (const folder of ['video', 'logs']) fs.symlinkSync(outside, path.join(video, folder), DIR_LINK)
    assert.equal(app.videos.phaseInputs(video).chapters, null)
    const view = app.voice.narrationView(VIDEO_ID)
    assert.equal(view.chapters, null)
    assert.equal(app.voiceLogs.readVoiceLog(video).markdown, null)
  } finally { cleanup() }
})

test('a script reached through a linked folder is not read as the video’s own', () => {
  const { app, video, outside, cleanup } = workspace()
  try {
    const script = '# Title\n\n## Somewhere else\n\n<!-- p01 -->\nSome words.\n'
    fs.mkdirSync(path.join(video, 'script'))
    fs.writeFileSync(path.join(video, 'script', 'script.md'), script)
    assert.ok(app.videos.phaseInputs(video).chapters.length > 0, 'its own script gives the chapters')
    assert.ok(app.voice.narrationView(VIDEO_ID).paragraphs.length > 0)
    fs.rmSync(path.join(video, 'script'), { recursive: true })
    fs.writeFileSync(path.join(outside, 'script.md'), script)
    fs.symlinkSync(outside, path.join(video, 'script'), DIR_LINK)
    assert.equal(app.videos.phaseInputs(video).chapters, null)
    assert.equal(app.voice.narrationView(VIDEO_ID).paragraphs.length, 0)
  } finally { cleanup() }
})

test('the Script page neither shows nor saves a script through a linked folder', async () => {
  const { app, video, outside, cleanup } = workspace()
  try {
    fs.writeFileSync(path.join(video, 'project.json'), JSON.stringify({ schema: 2, createdAt: '2026-12-01T00:00:00.000Z', topic: 'Test', slug: 'video', targetMinutes: 5, style: 'default', newStyle: false, autonomous: true, runMode: 'phases', youtube: { enabled: false }, models: {}, approvals: {}, tasks: {}, phases: { research: { status: 'done' }, script: { status: 'done' } } }))
    fs.symlinkSync(outside, path.join(video, 'script'), DIR_LINK)
    // Nothing there yet: a save would have made the file outside.
    assert.throws(() => app.script.scriptView(VIDEO_ID), /script folder is a link/)
    await assert.rejects(async () => app.script.saveScript(VIDEO_ID, { revision: 'da39a3ee5e6b4b0d3255bfef95601890afd80709', paragraphs: [{ id: 'p01', text: 'Mine', visuals: [] }] }), /script folder is a link/)
    assert.deepEqual(fs.readdirSync(outside), [])
    fs.writeFileSync(path.join(outside, 'script.md'), 'theirs')
    assert.throws(() => app.script.scriptView(VIDEO_ID), /script folder is a link/)
    fs.writeFileSync(path.join(outside, 'factcheck.json'), '{"summary":{}}')
    assert.equal(app.videos.readFactcheck(video), null)
    assert.equal(read(path.join(outside, 'script.md')), 'theirs')
  } finally { cleanup() }
})

test('skills behind a linked skills folder are not listed, changed or removed', () => {
  const { app, storage, outside, cleanup } = workspace()
  try {
    const real = path.join(outside, 'real-skill')
    fs.mkdirSync(real)
    fs.writeFileSync(path.join(real, 'SKILL.md'), '---\nname: real-skill\ndescription: Somebody else’s\n---\n')
    fs.symlinkSync(outside, path.join(storage, 'skills'), DIR_LINK)
    assert.deepEqual(app.skills.importedSkills(), [])
    assert.match(app.skills.importedSkillsProblem(), /skills folder .* is a link/, 'the Skills list says why they are gone')
    assert.throws(() => app.skills.setImportedSkillScripts('real-skill', true), /skills folder .* is a link/)
    assert.throws(() => app.skills.removeImportedSkill('real-skill'), /skills folder .* is a link/)
    assert.deepEqual(fs.readdirSync(real), ['SKILL.md'])
  } finally { cleanup() }
})

test('a style whose .chat folder is a link saves nothing through it and says so', () => {
  const { app, storage, outside, cleanup } = workspace()
  try {
    app.chat.createStyle('one', 'One')
    const chat = path.join(storage, 'styles', 'one', '.chat')
    fs.rmSync(chat, { recursive: true })
    fs.writeFileSync(path.join(outside, 'conversation.json'), '{"messages":[]}')
    fs.symlinkSync(outside, chat, DIR_LINK)
    assert.match(app.chat.styleChatView('one').notice, /\.chat folder is a link/)
    assert.throws(() => app.chat.setStyleSkills('one', []), /\.chat folder is a link/)
    assert.throws(() => app.chat.sendStyleMessage('one', { text: 'Hello', model: 'sonnet', effort: 'high' }), /\.chat folder is a link/)
    assert.deepEqual(fs.readdirSync(outside), ['conversation.json'])
    assert.equal(read(path.join(outside, 'conversation.json')), '{"messages":[]}')
    // With the link gone it works again.
    fs.unlinkSync(chat)
    app.chat.setStyleSkills('one', [])
    assert.ok(fs.lstatSync(path.join(chat, 'conversation.json')).isFile())
  } finally { cleanup() }
})

test('a zip that is gone is refused with a reason, before or while it is checked', async () => {
  const { app, dir, unpack, cleanup } = workspace()
  try {
    const gone = await app.skills.stageSkillZip(path.join(dir, 'nonexistent.zip'))
    assert.equal(gone.stagingId, null)
    assert.equal(gone.zipName, 'nonexistent.zip')
    assert.match(gone.problems.join(' '), /can’t be read/)
    const zip = path.join(dir, 'brand.zip')
    fs.writeFileSync(zip, 'zip')
    unpack.after = () => fs.rmSync(zip)
    const later = await app.skills.stageSkillZip(zip)
    assert.equal(later.stagingId, null)
    assert.match(later.problems.join(' '), /can’t be read/)
    assert.deepEqual(fs.readdirSync(path.join(dir, 'userData', 'longform', 'skill-import')), [])
  } finally { cleanup() }
})

test('installing a skill never replaces a link or goes through a linked skills folder', async () => {
  const { app, dir, storage, outside, cleanup } = workspace()
  try {
    const zip = path.join(dir, 'brand.zip')
    fs.writeFileSync(zip, 'zip')
    const skills = path.join(storage, 'skills')
    fs.writeFileSync(path.join(outside, 'SKILL.md'), 'theirs')
    fs.mkdirSync(skills)
    fs.symlinkSync(outside, path.join(skills, 'brand-colors'), DIR_LINK)
    let review = await app.skills.stageSkillZip(zip)
    assert.throws(() => app.skills.installSkillImport(review.stagingId, true), /skills\/brand-colors is a link/)
    assert.ok(fs.lstatSync(path.join(skills, 'brand-colors')).isSymbolicLink(), 'the person’s link stays')
    fs.rmSync(skills, { recursive: true })
    fs.symlinkSync(outside, skills, DIR_LINK)
    assert.throws(() => app.skills.installSkillImport(review.stagingId, true), /skills folder .* is a link/)
    assert.deepEqual(fs.readdirSync(outside), ['SKILL.md'])
    assert.equal(read(path.join(outside, 'SKILL.md')), 'theirs')
    // A plain folder installs as before, with the same review.
    fs.unlinkSync(skills)
    app.skills.installSkillImport(review.stagingId, false)
    assert.match(read(path.join(skills, 'brand-colors', 'SKILL.md')), /# New/)
  } finally { cleanup() }
})

test('the voice log counts words the sound placed apart, and names the tail that is really there (BUG-320)', () => {
  const { app, video, cleanup } = workspace()
  const report = (words, tailSilence) => ({
    startedAt: '', status: 'done', reason: null, setup: null, refNote: null, designed: null, notes: [], paragraphs: [], strays: [],
    join: { seconds: 40, lufs: -16, truePeak: -1.6, gapInChapter: 0.4, gapBetweenChapters: 0.8, lead: 0.1, tail: 0.12 },
    words: { total: 100, exact: 90, fuzzy: 5, placed: 5, unmatched: 0, unmatchedShare: 0, fuzzyWords: [], missed: [], lastWordEnd: 39.8, byTranscript: [], ...words },
    chapters: { chapters: [{ id: 'ch00', title: 'All of it', paragraphs: ['p01'], start: 0, end: 40.5, frames: 1215, tailSilence }] },
    targetSeconds: null, rtf: null, outputs: []
  })
  const logs = () => [JSON.parse(fs.readFileSync(path.join(video, 'logs', 'voice.json'), 'utf8')).summary, fs.readFileSync(path.join(video, 'logs', 'voice.md'), 'utf8')]
  try {
    fs.mkdirSync(path.join(video, 'logs'), { recursive: true })
    app.voiceLogs.writeVoiceLogs(video, report({}, 0.5))
    let [summary, markdown] = logs()
    assert.match(summary, /95 of 100 script words matched the transcript; 5 more are not in it as written/)
    assert.doesNotMatch(summary, /100 of 100/)
    assert.match(markdown, /plus its 0\.5 s tail/)
    // Two dashes standing on their own are in none of the counts.
    app.voiceLogs.writeVoiceLogs(video, report({ exact: 93, placed: 0, unmatched: 0 }, 2))
    ;[summary, markdown] = logs()
    assert.match(summary, /98 of 100 script words matched the transcript\./)
    assert.match(markdown, /plus its 2 s tail/)
  } finally { cleanup() }
})
