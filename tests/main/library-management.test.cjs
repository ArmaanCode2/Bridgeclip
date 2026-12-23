'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')
const { directoryLinkType } = require('../support/symlinks.cjs')

function fixture(extraMocks = {}) {
  const temp = tempDir('bridgeclip-library-management-')
  const library = path.join(temp.dir, 'library')
  const run = path.join(library, 'completed-run')
  fs.mkdirSync(run, { recursive: true })
  const clip = path.join(run, 'clip.mp4')
  fs.writeFileSync(clip, 'clip bytes')
  const output = { source_video_title: 'Test run', clips: [{ clip_index: 0, s3_url: `file://${clip}`, duration_ms: 1000, start_time_ms: 0, end_time_ms: 1000, summary: 'Clip', virality_score: 0.8 }] }
  fs.writeFileSync(path.join(run, 'job_output.json'), JSON.stringify(output))
  const active = new Set(), dismissed = [], resuming = new Set(), inUse = new Set()
  const mocks = {
    electron: fakeElectron(temp.dir).electron,
    './job-manager': { liveJobIds: () => active, dismissJob: (id) => dismissed.push(id), liveResumeFolders: () => resuming, foldersInUse: () => inUse },
    ...extraMocks
  }
  const source = "export * from './src/main/library-management'; export * as files from './src/main/file-manager'; export * as settings from './src/main/settings-store'"
  const main = loadMain(source, mocks)
  main.settings.savePublicSettings({ outputDirectory: library, pythonPath: 'python3' })
  return { ...temp, library, run, clip, output, active, dismissed, resuming, inUse, main, reload: () => loadMain(source, mocks) }
}

test('favorites persist across reloads and are returned in Library history', async () => {
  const f = fixture()
  try {
    assert.equal((await f.main.files.getJobHistory(f.library))[0].favorite, false)
    await f.main.setLibraryFavorite(f.run, true)
    assert.equal((await f.reload().files.getJobHistory(f.library))[0].favorite, true)
    await f.main.setLibraryFavorite(f.run, true)
    await f.main.setLibraryFavorite(f.run, false)
    assert.equal((await f.main.files.getJobHistory(f.library))[0].favorite, false)
    await assert.rejects(f.main.setLibraryFavorite(f.run, 'true'), /valid favorite/)
  } finally { f.cleanup() }
})

/** Claude Code's folder for BridgeClip's workspace, in a test's own user data, with one saved session. */
function savedSession(f, id) {
  const workspace = path.join(f.dir, 'userData', 'claude-plan', 'workspace')
  fs.mkdirSync(workspace, { recursive: true })
  const project = path.join(f.dir, 'claude', 'projects', fs.realpathSync(workspace).replace(/[^A-Za-z0-9]/g, '-'))
  fs.mkdirSync(project, { recursive: true })
  fs.writeFileSync(path.join(project, `${id}.jsonl`), 'x')
  return project
}

test('deleting a run removes the Claude sessions its job listed, and only those', async (t) => {
  const f = fixture()
  const saved = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = path.join(f.dir, 'claude')
  t.after(() => { if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved })
  try {
    const listed = '11111111-2222-4333-8444-555555555555'
    const unrelated = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const project = savedSession(f, listed)
    fs.writeFileSync(path.join(project, `${unrelated}.jsonl`), 'x')
    fs.writeFileSync(path.join(f.run, 'claude-sessions.txt'), `${listed}\n`)
    await f.main.deleteLibraryRun(f.run)
    assert.equal(fs.existsSync(f.run), false)
    assert.deepEqual(fs.readdirSync(project), [`${unrelated}.jsonl`])
  } finally { f.cleanup() }
})

test('finishing an interrupted deletion cleans up its Claude sessions too', async (t) => {
  const f = fixture()
  const saved = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = path.join(f.dir, 'claude')
  t.after(() => { if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved })
  try {
    const listed = '11111111-2222-4333-8444-555555555555'
    const project = savedSession(f, listed)
    const interrupted = path.join(f.library, `.deleting-${listed}`)
    fs.mkdirSync(interrupted)
    fs.writeFileSync(path.join(interrupted, 'claude-sessions.txt'), `${listed}\n`)
    await f.main.sweepDeletingRuns()
    assert.equal(fs.existsSync(interrupted), false)
    assert.deepEqual(fs.readdirSync(project), [])
  } finally { f.cleanup() }
})

/** The Google plan's cleanup, recording what it is handed; the real one runs agy (tests/main/agy-plan.test.cjs covers it). */
function agyCleanup() {
  const seen = []
  const mock = {
    removeAgyRunSessions: async (folder) => {
      seen.push({ folder, list: fs.readFileSync(path.join(folder, 'agy-sessions.txt'), 'utf8') })
    }
  }
  return { seen, mocks: { './agy-plan/sessions': mock } }
}

test('deleting a run hands its agy conversation list to the cleanup before the files go', async () => {
  const agy = agyCleanup()
  const f = fixture(agy.mocks)
  try {
    fs.writeFileSync(path.join(f.run, 'agy-sessions.txt'), '11111111-2222-4333-8444-555555555555\n')
    await f.main.deleteLibraryRun(f.run)
    assert.equal(agy.seen.length, 1)
    assert.equal(agy.seen[0].list, '11111111-2222-4333-8444-555555555555\n')
    assert.equal(fs.existsSync(f.run), false)
    assert.equal(fs.existsSync(agy.seen[0].folder), false)
  } finally { f.cleanup() }
})

test('finishing an interrupted deletion cleans up its agy conversations too', async () => {
  const agy = agyCleanup()
  const f = fixture(agy.mocks)
  try {
    const interrupted = path.join(f.library, '.deleting-11111111-2222-4333-8444-555555555555')
    fs.mkdirSync(interrupted)
    fs.writeFileSync(path.join(interrupted, 'agy-sessions.txt'), '66666666-7777-4888-9999-000000000000\n')
    await f.main.sweepDeletingRuns()
    assert.deepEqual(agy.seen.map((call) => call.list), ['66666666-7777-4888-9999-000000000000\n'])
    assert.equal(fs.existsSync(interrupted), false)
  } finally { f.cleanup() }
})

test('a run still deletes when Claude’s folder cannot be cleaned', async (t) => {
  const f = fixture()
  const saved = process.env.CLAUDE_CONFIG_DIR
  // A file where the folder should be: every step of the cleanup fails.
  process.env.CLAUDE_CONFIG_DIR = path.join(f.dir, 'claude-is-a-file')
  fs.writeFileSync(process.env.CLAUDE_CONFIG_DIR, 'x')
  t.after(() => { if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved })
  try {
    fs.writeFileSync(path.join(f.run, 'claude-sessions.txt'), '11111111-2222-4333-8444-555555555555\n')
    await f.main.deleteLibraryRun(f.run)
    assert.equal(fs.existsSync(f.run), false)
  } finally { f.cleanup() }
})

test('deleting a run with no Claude sessions touches nothing of Claude’s', async (t) => {
  const f = fixture()
  const saved = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = path.join(f.dir, 'claude')
  t.after(() => { if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved })
  try {
    await f.main.deleteLibraryRun(f.run)
    assert.equal(fs.existsSync(path.join(f.dir, 'claude')), false)
    assert.equal(fs.existsSync(path.join(f.dir, 'userData', 'claude-plan')), false, 'no folder is made for a run on another provider')
  } finally { f.cleanup() }
})

/** A run folder a job left without a result: its record says how it ended (BUG-032). */
function unfinishedRun(f, jobId, status, files = {}) {
  const run = path.join(f.library, jobId)
  fs.mkdirSync(run, { recursive: true })
  const finishedAt = status === 'running' ? null : '2026-12-01T10:05:00.000Z'
  fs.writeFileSync(path.join(run, 'run-history.json'), JSON.stringify({
    jobId, startedAt: '2026-12-01T10:00:00.000Z', finishedAt, sourceLabel: 'A video', status, errorMessage: null
  }))
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(run, name), bytes)
  return run
}

test('a failed, cancelled or interrupted run can be deleted, with everything it left (BUG-032)', async () => {
  const f = fixture()
  try {
    const ids = { failed: '11111111-1111-4111-8111-111111111111', cancelled: '22222222-2222-4222-8222-222222222222', running: '33333333-3333-4333-8333-333333333333' }
    for (const [status, jobId] of Object.entries(ids)) {
      // A stopped Review & edit run can leave a multi-gigabyte editor-source.mp4 behind.
      const run = unfinishedRun(f, jobId, status, { 'editor-source.mp4': 'big video', 'transcript.json': '{}' })
      await f.main.deleteLibraryRun(run)
      assert.equal(fs.existsSync(run), false, status)
    }
    // A record still saying 'running' for a job that isn't live is an interrupted run.
    assert.deepEqual(f.dismissed, Object.values(ids))
    assert.equal(fs.existsSync(f.run), true, 'other runs stay')
  } finally { f.cleanup() }
})

test('an unfinished run that is still live, has no record, or is not a job folder is not deleted (BUG-032)', async () => {
  const f = fixture()
  try {
    const live = unfinishedRun(f, '44444444-4444-4444-8444-444444444444', 'running')
    f.active.add('44444444-4444-4444-8444-444444444444')
    await assert.rejects(f.main.deleteLibraryRun(live), /Wait for this run to finish/)
    assert.equal(fs.existsSync(live), true)
    const unrecorded = path.join(f.library, '55555555-5555-4555-8555-555555555555')
    fs.mkdirSync(unrecorded)
    fs.writeFileSync(path.join(unrecorded, 'notes.txt'), 'keep')
    await assert.rejects(f.main.deleteLibraryRun(unrecorded), /no longer available/)
    assert.equal(fs.existsSync(path.join(unrecorded, 'notes.txt')), true)
    // A job continuing from this run's transcript reads it after its download: the folder must stay.
    const continued = unfinishedRun(f, '77777777-7777-4777-8777-777777777777', 'failed', { 'transcript.json': '{}' })
    f.resuming.add(continued)
    await assert.rejects(f.main.deleteLibraryRun(continued), /continuing from this run/)
    assert.equal(fs.existsSync(path.join(continued, 'transcript.json')), true)
    f.resuming.clear()
    // A record copied into a folder that isn't named for its job is not one of BridgeClip's runs.
    const misnamed = unfinishedRun(f, '66666666-6666-4666-8666-666666666666', 'failed')
    const other = path.join(f.library, 'holiday-photos')
    fs.renameSync(misnamed, other)
    await assert.rejects(f.main.deleteLibraryRun(other), /no longer available/)
    assert.equal(fs.existsSync(other), true)
  } finally { f.cleanup() }
})

test('manual posted marks persist, undo independently, and validate clip IDs and run state', async () => {
  const f = fixture()
  try {
    const manifest = fs.readFileSync(path.join(f.run, 'job_output.json'), 'utf8')
    await f.main.setLibraryPosted(f.run, 0, true)
    await f.main.setLibraryPosted(f.run, 0, true)
    assert.equal(f.reload().files.isManuallyPosted(f.run, 0), true)
    assert.equal(fs.readFileSync(path.join(f.run, 'job_output.json'), 'utf8'), manifest)
    assert.equal(fs.readFileSync(f.clip, 'utf8'), 'clip bytes')
    for (const id of [-1, 1000, 0.5, '0', null, 1]) await assert.rejects(f.main.setLibraryPosted(f.run, id, true))
    await assert.rejects(f.main.setLibraryPosted(f.run, 0, 'true'))
    await assert.rejects(f.main.setLibraryPosted(f.library, 0, true))
    f.active.add('completed-run')
    await assert.rejects(f.main.setLibraryPosted(f.run, 0, false), /finish/)
    assert.equal(f.main.files.isManuallyPosted(f.run, 0), true)
    f.active.clear()
    await f.main.setLibraryPosted(f.run, 0, false)
    await f.main.setLibraryPosted(f.run, 0, false)
    assert.equal(f.reload().files.isManuallyPosted(f.run, 0), false)
  } finally { f.cleanup() }
})

test('deletion removes every run file and its cached previews, preserving other runs and external sources', async () => {
  const f = fixture()
  try {
    const sibling = path.join(f.library, 'other-run')
    const outside = path.join(f.dir, 'original.mp4')
    fs.mkdirSync(sibling)
    fs.writeFileSync(path.join(sibling, 'keep.txt'), 'keep')
    fs.writeFileSync(outside, 'original')
    fs.mkdirSync(path.join(f.run, 'nested'))
    fs.writeFileSync(path.join(f.run, 'nested', 'transcript.json'), '{}')
    fs.writeFileSync(path.join(f.run, 'run.log'), 'log')
    if (directoryLinkType) fs.symlinkSync(sibling, path.join(f.run, 'linked-folder'), directoryLinkType)
    await f.main.setLibraryFavorite(f.run, true)
    const cache = path.join(f.dir, 'userData', 'thumbnails')
    fs.mkdirSync(cache)
    const stat = fs.statSync(f.clip)
    const thumbnails = ['middle', 0.5].map((seek) => {
      const identity = `${fs.realpathSync(f.clip)}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${seek}`
      const file = path.join(cache, `${createHash('sha256').update(identity).digest('hex')}.jpg`)
      fs.writeFileSync(file, 'preview')
      return file
    })
    fs.writeFileSync(path.join(cache, 'unrelated.jpg'), 'keep')
    await f.main.deleteLibraryRun(f.run)
    assert.equal(fs.existsSync(f.run), false)
    assert.ok(thumbnails.every((file) => !fs.existsSync(file)))
    assert.equal(fs.readFileSync(path.join(cache, 'unrelated.jpg'), 'utf8'), 'keep')
    assert.equal(fs.readFileSync(outside, 'utf8'), 'original')
    assert.equal(fs.readFileSync(path.join(sibling, 'keep.txt'), 'utf8'), 'keep')
    assert.deepEqual(f.dismissed, ['completed-run'])
    assert.deepEqual(fs.readdirSync(f.library), ['other-run'], 'no deletion folder is left behind')
  } finally { f.cleanup() }
})

test('run deletion renames first: an interrupted removal is hidden from the Library and finished at startup', async () => {
  let failRemoval = true
  const f = fixture({ fs: { ...fs, rmSync: (target, options) => {
    if (failRemoval && path.basename(target).startsWith('.deleting-')) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    return fs.rmSync(target, options)
  } } })
  try {
    const sibling = path.join(f.library, 'other-run')
    fs.mkdirSync(sibling); fs.writeFileSync(path.join(sibling, 'job_output.json'), JSON.stringify(f.output))
    await f.main.deleteLibraryRun(f.run)
    assert.equal(fs.existsSync(f.run), false)
    const hidden = fs.readdirSync(f.library).filter((name) => name.startsWith('.deleting-'))
    assert.equal(hidden.length, 1, 'the renamed run waits for cleanup')
    assert.deepEqual((await f.main.files.getJobHistory(f.library)).map((entry) => entry.jobId), ['other-run'], 'the listing ignores it')
    assert.deepEqual(f.dismissed, ['completed-run'])

    // The sweep removes only real .deleting-<uuid> folders directly in the Library.
    const outside = path.join(f.dir, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep')
    const decoys = ['.deleting-not-a-uuid', '.deleting-00000000-0000-0000-0000-00000000000g']
    for (const name of decoys) fs.mkdirSync(path.join(f.library, name))
    fs.writeFileSync(path.join(f.library, '.deleting-11111111-1111-1111-1111-111111111111'), 'a file')
    if (directoryLinkType) fs.symlinkSync(outside, path.join(f.library, '.deleting-22222222-2222-2222-2222-222222222222'), directoryLinkType)
    fs.mkdirSync(path.join(sibling, '.deleting-33333333-3333-3333-3333-333333333333'))
    failRemoval = false
    await f.main.sweepDeletingRuns()
    assert.equal(fs.existsSync(path.join(f.library, hidden[0])), false)
    for (const name of decoys) assert.ok(fs.existsSync(path.join(f.library, name)), name)
    assert.ok(fs.existsSync(path.join(f.library, '.deleting-11111111-1111-1111-1111-111111111111')))
    assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep', 'a linked folder is never followed')
    assert.ok(fs.existsSync(path.join(sibling, '.deleting-33333333-3333-3333-3333-333333333333')), 'only the Library root is swept')
    assert.equal(fs.readFileSync(path.join(sibling, 'job_output.json'), 'utf8'), JSON.stringify(f.output))
  } finally { f.cleanup() }
})

test('a run that cannot be renamed (for example, a file open on Windows) is left untouched', async () => {
  const f = fixture({ fs: { ...fs, renameSync: (from, to) => {
    if (path.basename(to).startsWith('.deleting-')) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' })
    return fs.renameSync(from, to)
  } } })
  try {
    await assert.rejects(f.main.deleteLibraryRun(f.run), /busy/)
    assert.equal(fs.readFileSync(f.clip, 'utf8'), 'clip bytes')
    assert.deepEqual(fs.readdirSync(f.library), ['completed-run'])
    assert.deepEqual(f.dismissed, [])
  } finally { f.cleanup() }
})

test('Library mutations reject the root, outside folders, nested folders, symlink runs and active jobs', async () => {
  const f = fixture()
  try {
    const nested = path.join(f.run, 'nested')
    fs.mkdirSync(nested)
    const invalid = [f.library, f.dir, nested, 'relative/path']
    if (directoryLinkType) {
      const link = path.join(f.library, 'linked-run')
      fs.symlinkSync(f.run, link, directoryLinkType)
      invalid.push(link)
    }
    for (const file of invalid) {
      await assert.rejects(f.main.deleteLibraryRun(file))
      await assert.rejects(f.main.setLibraryFavorite(file, true))
    }
    f.active.add('completed-run')
    await assert.rejects(f.main.deleteLibraryRun(f.run), /finish/)
    assert.equal(fs.existsSync(f.clip), true)
    f.active.clear()
    fs.unlinkSync(path.join(f.run, 'job_output.json'))
    // No result and no run record of its own: not a run BridgeClip can delete (BUG-032 allows recorded unfinished runs).
    await assert.rejects(f.main.deleteLibraryRun(f.run), /no longer available/)
    await assert.rejects(f.main.setLibraryFavorite(f.run, true), /completed run/)
  } finally { f.cleanup() }
})

test('a run becoming active during manifest validation cannot be deleted', async () => {
  let release, entered
  const started = new Promise((resolve) => { entered = resolve })
  const f = fixture({ './file-manager': { getJobOutput: () => { entered(); return new Promise((resolve) => { release = resolve }) } } })
  try {
    const deletion = f.main.deleteLibraryRun(f.run)
    await started
    f.active.add('completed-run')
    release(f.output)
    await assert.rejects(deletion, /finish/)
    assert.equal(fs.existsSync(f.clip), true)
  } finally { f.cleanup() }
})

test('a favorite marker symlink cannot overwrite a file outside the run', async (t) => {
  if (!directoryLinkType) { t.skip('Symlinks unavailable'); return }
  const f = fixture()
  try {
    const outside = path.join(f.dir, 'keep.txt')
    fs.writeFileSync(outside, 'keep')
    fs.symlinkSync(outside, path.join(f.run, '.bridgeclip-favorite'))
    await assert.rejects(f.main.setLibraryFavorite(f.run, true))
    assert.equal(fs.readFileSync(outside, 'utf8'), 'keep')
    await f.main.setLibraryFavorite(f.run, false)
    assert.equal(fs.readFileSync(outside, 'utf8'), 'keep')
  } finally { f.cleanup() }
})

function clipFixture(mocks = {}) {
  const f = fixture(mocks)
  const first = f.output.clips[0]
  fs.unlinkSync(f.clip)
  f.output.clips = [0, 2, 9].map(clip_index => ({ ...first, clip_index, s3_url: path.join(f.run, `clip_${String(clip_index).padStart(2, '0')}.mp4`) }))
  for (const clip of f.output.clips) {
    fs.writeFileSync(clip.s3_url, `clip ${clip.clip_index}`)
    for (const suffix of ['.framing.json', '.srt', '.youtube.txt']) fs.writeFileSync(clip.s3_url.replace('.mp4', suffix), 'sidecar')
  }
  f.output.editor_project = true
  f.output.custom_metadata = { keep: 'complete raw metadata' }
  f.output.total_clips = 3
  fs.writeFileSync(path.join(f.run, 'job_output.json'), JSON.stringify(f.output))
  const project = structuredClone(require('../fixtures/editor/project.json'))
  project.candidates = ['baked', 'baked', 'refining', 'discarded'].map((status, i) => ({
    ...structuredClone(project.candidates[0]), id: `candidate-${i}`, status, exports: i === 0 ? [0, 2] : i === 1 ? [2] : [9]
  }))
  fs.writeFileSync(path.join(f.run, 'editor-project.json'), JSON.stringify(project))
  for (const name of ['editor-source.mp4', 'editor-preview.mp4', 'framing-source.mp4', 'transcript.json']) fs.writeFileSync(path.join(f.run, name), 'preserved')
  return { ...f, project }
}

test('selected clip deletion preserves sources, unselected files, metadata, posting copies and stable IDs', async () => {
  const f = clipFixture()
  try {
    const copy = path.join(f.dir, 'automation-copy.mp4')
    fs.copyFileSync(f.output.clips[1].s3_url, copy)
    await f.main.setLibraryPosted(f.run, 0, true)
    await f.main.setLibraryPosted(f.run, 2, true)
    const output = await f.main.deleteLibraryClips(f.run, [2, 9])
    assert.equal(f.main.files.isManuallyPosted(f.run, 0), true)
    assert.equal(fs.existsSync(path.join(f.run, '.bridgeclip-posted-2')), false)
    assert.deepEqual(output.clips.map(c => c.clip_index), [0])
    assert.equal(output.total_clips, 1)
    assert.equal(fs.existsSync(path.join(f.run, 'clip_02.mp4')), false)
    for (const name of ['clip_09.framing.json', 'clip_02.srt', 'clip_09.srt', 'clip_02.youtube.txt', 'clip_09.youtube.txt']) assert.equal(fs.existsSync(path.join(f.run, name)), false, name)
    assert.equal(fs.readFileSync(path.join(f.run, 'clip_00.mp4'), 'utf8'), 'clip 0')
    for (const name of ['clip_00.framing.json', 'clip_00.srt', 'clip_00.youtube.txt']) assert.ok(fs.existsSync(path.join(f.run, name)), name)
    assert.equal(fs.readFileSync(copy, 'utf8'), 'clip 2')
    for (const name of ['editor-source.mp4', 'editor-preview.mp4', 'framing-source.mp4', 'transcript.json']) assert.equal(fs.readFileSync(path.join(f.run, name), 'utf8'), 'preserved')
    const raw = JSON.parse(fs.readFileSync(path.join(f.run, 'job_output.json')))
    assert.deepEqual(raw.custom_metadata, f.output.custom_metadata)
    assert.equal(raw.next_clip_index, 10)
    const project = JSON.parse(fs.readFileSync(path.join(f.run, 'editor-project.json')))
    assert.equal(project.revision, f.project.revision + 1)
    assert.deepEqual(project.candidates.map(c => c.status), ['ready', 'ready', 'refining', 'discarded'])
    assert.deepEqual(project.candidates.map(c => c.exports), [[0], [], [], []])
    assert.deepEqual(project.candidates[1].ranges, f.project.candidates[1].ranges)
    assert.deepEqual(project.transcript, f.project.transcript)
    assert.deepEqual(f.dismissed, [])
    await f.main.deleteLibraryClips(f.run, [0])
    assert.equal((await f.reload().files.getJobHistory(f.library))[0].clipCount, 0)
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.run, 'job_output.json'))).next_clip_index, 10)
    assert.ok(fs.existsSync(path.join(f.run, 'editor-source.mp4')))
    assert.equal(fs.readdirSync(f.run).some(name => name.startsWith('.delete-clips-')), false)
  } finally { f.cleanup() }
})

test('clip deletion rejects invalid selections and unsafe media without removing any files', async () => {
  const f = clipFixture()
  try {
    for (const ids of [[], null, '0', [0, 0], [1], [-1], [0.1], [1000], ['0']]) await assert.rejects(f.main.deleteLibraryClips(f.run, ids))
    for (const run of [f.library, f.dir, 'relative']) await assert.rejects(f.main.deleteLibraryClips(run, [0]))
    const keep = path.join(f.dir, 'keep.mp4')
    fs.writeFileSync(keep, 'outside')
    for (const file of [keep, path.join(f.run, 'editor-source.mp4')]) {
      const altered = structuredClone(f.output); altered.clips[0].s3_url = file
      fs.writeFileSync(path.join(f.run, 'job_output.json'), JSON.stringify(altered))
      await assert.rejects(f.main.deleteLibraryClips(f.run, [0]), /outside/)
      assert.ok(fs.existsSync(file))
    }
    fs.writeFileSync(path.join(f.run, 'job_output.json'), JSON.stringify(f.output))
    if (directoryLinkType) {
      const clip = path.join(f.run, 'clip_00.mp4')
      fs.unlinkSync(clip); fs.symlinkSync(keep, clip)
      await assert.rejects(f.main.deleteLibraryClips(f.run, [0]), /unsafe/)
      assert.equal(fs.readFileSync(keep, 'utf8'), 'outside')
    }
    assert.ok(fs.existsSync(path.join(f.run, 'clip_02.mp4')))
  } finally { f.cleanup() }
})

test('clip deletion restores media and both manifests if committing the output fails', async () => {
  let failed = false
  const f = clipFixture({ fs: { ...fs, renameSync: (from, to) => {
    if (!failed && path.basename(from) === 'new-job_output.json') { failed = true; throw new Error('disk failure') }
    fs.renameSync(from, to)
  } } })
  try {
    await assert.rejects(f.main.deleteLibraryClips(f.run, [0, 2]), /disk failure/)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.run, 'job_output.json'))), f.output)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.run, 'editor-project.json'))), f.project)
    for (const clip of f.output.clips) assert.ok(fs.existsSync(clip.s3_url))
    assert.equal(fs.readdirSync(f.run).some(name => name.startsWith('.delete-clips-')), false)
  } finally { f.cleanup() }
})

test('overlapping deletions re-read current metadata and tolerate already missing video files', async () => {
  const f = clipFixture()
  try {
    fs.unlinkSync(path.join(f.run, 'clip_02.mp4'))
    await Promise.all([f.main.deleteLibraryClips(f.run, [2]), f.main.deleteLibraryClips(f.run, [9])])
    assert.deepEqual((await f.main.files.getJobOutput(f.run)).clips.map(c => c.clip_index), [0])
    await assert.rejects(f.main.deleteLibraryClips(f.run, [2]), /no longer/)
  } finally { f.cleanup() }
})

test('clip deletion refuses active jobs and editor operations', async () => {
  let busy = false
  const f = clipFixture({ './clip-editor': { editorBusy: () => busy } })
  try {
    busy = true
    await assert.rejects(f.main.deleteLibraryClips(f.run, [0]), /editor to finish/)
    busy = false; f.active.add('completed-run')
    await assert.rejects(f.main.deleteLibraryClips(f.run, [0]), /run to finish/)
    assert.ok(fs.existsSync(path.join(f.run, 'clip_00.mp4')))
  } finally { f.cleanup() }
})

test('a library that was moved keeps working: every clip is its own run folder and file name (BUG-233)', async () => {
  const f = fixture()
  try {
    const moved = path.join(f.dir, 'elsewhere', 'My clips')
    fs.mkdirSync(path.dirname(moved))
    fs.renameSync(f.library, moved)
    const run = path.join(moved, 'completed-run'), manifest = path.join(run, 'job_output.json'), before = fs.readFileSync(manifest, 'utf8')
    f.main.settings.savePublicSettings({ outputDirectory: moved, pythonPath: 'python3' })
    const output = await f.main.files.getJobOutput(run, moved)
    assert.equal(output.clips[0].s3_url, `file://${path.join(run, 'clip.mp4')}`)
    assert.equal(output.clips[0].moved_from, f.clip, 'posts made before the move are found by this')
    assert.equal(fs.readFileSync(manifest, 'utf8'), before, 'nothing on disk is rewritten')
    // Where it was saved: untouched, so nothing looks changed to a page that already shows it.
    fs.renameSync(moved, f.library)
    assert.deepEqual(await f.main.files.getJobOutput(f.run, f.library), f.main.files.clipsInRun(await f.main.files.getJobOutput(f.run, f.library), f.run))
    assert.equal((await f.main.files.getJobOutput(f.run, f.library)).clips[0].moved_from, undefined)
    // A Windows path, as in a library that came from another drive; a name that is no name is left alone.
    const at = (s3_url) => f.main.files.clipsInRun({ clips: [{ s3_url }] }, f.run).clips[0].s3_url
    assert.equal(at('file://D:\\Clips\\completed-run\\clip_03.mp4'), `file://${path.join(f.run, 'clip_03.mp4')}`)
    assert.equal(at('/elsewhere/..'), '/elsewhere/..')
  } finally { f.cleanup() }
})

test('clips of a copied library are deleted in the copy, never where they came from (BUG-233)', async () => {
  const f = clipFixture()
  try {
    const copy = path.join(f.dir, 'copy')
    fs.cpSync(f.library, copy, { recursive: true })
    f.main.settings.savePublicSettings({ outputDirectory: copy, pythonPath: 'python3' })
    const run = path.join(copy, path.basename(f.run))
    const left = await f.main.deleteLibraryClips(run, [0])
    assert.ok(left.clips.every((clip) => clip.s3_url.includes(run)))
    assert.equal(fs.existsSync(path.join(run, 'clip_00.mp4')), false)
    assert.ok(fs.existsSync(path.join(f.run, 'clip_00.mp4')))
  } finally { f.cleanup() }
})

test('an output folder that is gone is named, the default one may not exist yet (BUG-251)', async () => {
  const f = fixture()
  try {
    const { assertLibraryFolder } = f.main.files
    const gone = path.join(f.dir, 'unplugged', 'Clips'), standard = path.join(f.dir, 'home', 'BridgeClip')
    assert.throws(() => assertLibraryFolder(gone, standard), (error) => error.message.includes(gone) && /can’t be found/.test(error.message))
    assertLibraryFolder(standard, standard)
    assertLibraryFolder(f.library, standard)
    // Once it has held a run, a default folder that was moved is missing too; an empty one never was used.
    fs.mkdirSync(standard, { recursive: true })
    assertLibraryFolder(standard, standard)
    fs.rmSync(standard, { recursive: true })
    assertLibraryFolder(standard, standard)
    fs.mkdirSync(path.join(standard, 'run'), { recursive: true })
    assertLibraryFolder(standard, standard)
    fs.rmSync(standard, { recursive: true })
    assert.throws(() => assertLibraryFolder(standard, standard), /can’t be found/)
    assert.equal(path.basename(f.main.settings.DEFAULT_OUTPUT_DIRECTORY), 'BridgeClip')
  } finally { f.cleanup() }
})

test('a run is deleted only once the process of its cancelled job has ended (BUG-306)', async () => {
  const f = fixture()
  try {
    f.inUse.add(f.run)
    await assert.rejects(f.main.deleteLibraryRun(f.run), /still stopping/)
    await assert.rejects(f.main.deleteLibraryClips(f.run, [0]), /still stopping/)
    assert.ok(fs.existsSync(f.clip))
    await f.main.setLibraryFavorite(f.run, true)
    f.inUse.clear()
    await f.main.deleteLibraryRun(f.run)
    assert.equal(fs.existsSync(f.run), false)
  } finally { f.cleanup() }
})

/** What the run holds, without the staging folder: names and texts. */
const runFiles = (run) => Object.fromEntries(fs.readdirSync(run).filter((name) => !name.startsWith('.delete-clips-')).sort()
  .map((name) => [name, fs.readFileSync(path.join(run, name), 'utf8')]))
const stagingLeft = (run) => fs.readdirSync(run).filter((name) => name.startsWith('.delete-clips-'))

/**
 * Deletes clips 2 and 9 with the power going at one step: from that step on nothing touches the disk, the app's own
 * undo included. Returns the steps that ran.
 */
async function cutOffAt(step) {
  let steps = 0, off = false
  const cut = (name) => (...args) => {
    if (off) throw new Error('no power')
    if (args.some((arg) => String(arg).includes('.delete-clips-')) && steps++ === step) { off = true; throw new Error('no power') }
    return fs[name](...args)
  }
  const f = clipFixture({ fs: { ...fs, renameSync: cut('renameSync'), rmSync: cut('rmSync'), unlinkSync: cut('unlinkSync') } })
  const before = runFiles(f.run)
  let done = null
  try { await f.main.deleteLibraryClips(f.run, [2, 9]); done = runFiles(f.run) } catch { /* the power went */ }
  return { f, before, steps, done }
}

test('a "Delete clips" cut off at any step is finished or undone at the next start (BUG-307)', async () => {
  const whole = await cutOffAt(-1)
  assert.ok(whole.done && whole.steps > 10, 'the deletion takes many steps')
  whole.f.cleanup()
  const names = Object.keys(whole.done).sort()
  let undone = 0, finished = 0
  for (let step = 0; step < whole.steps; step++) {
    const { f, before } = await cutOffAt(step)
    try {
      assert.equal(stagingLeft(f.run).length, 1, `step ${step}`)
      // A new start, with the power back.
      const next = loadMain("export * from './src/main/library-management'; export * as settings from './src/main/settings-store'", {
        electron: fakeElectron(f.dir).electron,
        './job-manager': { liveJobIds: () => f.active, dismissJob() {}, liveResumeFolders: () => f.resuming, foldersInUse: () => f.inUse }
      })
      await next.sweepDeletedClips()
      const after = runFiles(f.run)
      assert.deepEqual(stagingLeft(f.run), [], `step ${step}`)
      if (Object.keys(after).length === names.length) {
        finished += 1
        assert.deepEqual(Object.keys(after).sort(), names, `step ${step}`)
        assert.deepEqual(JSON.parse(after['job_output.json']).clips.map((clip) => clip.clip_index), [0])
      } else {
        undone += 1
        assert.deepEqual(after, before, `step ${step}: everything is back as it was`)
      }
    } finally { f.cleanup() }
  }
  assert.ok(undone > 5 && finished >= 1, `${undone} undone, ${finished} finished`)
})

test('a cut-off clean-up only finishes, whatever is left of it, and never brings deleted clips back (BUG-307)', async () => {
  const f = clipFixture()
  try {
    await f.main.deleteLibraryClips(f.run, [2])
    const staging = path.join(f.run, '.delete-clips-Abc123')
    // The backup of the list is already gone, one clip isn't.
    fs.mkdirSync(staging)
    fs.writeFileSync(path.join(staging, 'clip_02.mp4'), 'clip 2')
    await f.main.sweepDeletedClips()
    assert.deepEqual(stagingLeft(f.run), [])
    assert.equal(fs.existsSync(path.join(f.run, 'clip_02.mp4')), false)
    assert.ok(fs.existsSync(path.join(f.run, 'clip_00.mp4')))
  } finally { f.cleanup() }
})

test('an interrupted delete with files BridgeClip does not know, or in a run that is in use, is left alone (BUG-307)', async () => {
  const f = clipFixture()
  try {
    const staging = path.join(f.run, '.delete-clips-Abc123')
    fs.mkdirSync(staging)
    fs.renameSync(path.join(f.run, 'clip_02.mp4'), path.join(staging, 'clip_02.mp4'))
    fs.writeFileSync(path.join(staging, 'notes.txt'), 'mine')
    await f.main.sweepDeletedClips()
    assert.deepEqual(fs.readdirSync(staging).sort(), ['clip_02.mp4', 'notes.txt'])
    fs.unlinkSync(path.join(staging, 'notes.txt'))
    f.active.add('completed-run')
    await f.main.sweepDeletedClips()
    assert.deepEqual(fs.readdirSync(staging), ['clip_02.mp4'])
    f.active.clear()
    // A project edited since the deletion was cut off keeps its edits.
    fs.writeFileSync(path.join(staging, 'editor-project.json'), JSON.stringify(f.project))
    fs.writeFileSync(path.join(f.run, 'editor-project.json'), JSON.stringify({ ...f.project, revision: f.project.revision + 5 }))
    await f.main.sweepDeletedClips()
    assert.equal(fs.readFileSync(path.join(f.run, 'clip_02.mp4'), 'utf8'), 'clip 2')
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.run, 'editor-project.json'))).revision, f.project.revision + 5)
    assert.deepEqual(stagingLeft(f.run), [])
  } finally { f.cleanup() }
})

test('what happened after a deletion that failed half-way is kept when it is settled at the next start (BUG-307)', async () => {
  const f = clipFixture()
  const list = path.join(f.run, 'job_output.json')
  const staged = (id, files) => {
    const folder = path.join(f.run, `.delete-clips-${id}`)
    fs.mkdirSync(folder)
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(folder, name), text)
  }
  try {
    // Clip 2 was deleted again and is not listed any more; clip 9 still is, and was marked as posted meanwhile.
    fs.unlinkSync(path.join(f.run, 'clip_02.mp4')); fs.unlinkSync(path.join(f.run, 'clip_09.mp4'))
    fs.writeFileSync(list, JSON.stringify({ ...f.output, clips: f.output.clips.filter((clip) => clip.clip_index !== 2) }))
    fs.writeFileSync(path.join(f.run, '.bridgeclip-posted-9'), '')
    staged('Aaa111', { 'clip_02.mp4': 'clip 2', 'clip_09.mp4': 'clip 9', '.bridgeclip-posted-9': '' })
    await f.main.sweepDeletedClips()
    assert.equal(fs.readFileSync(path.join(f.run, 'clip_09.mp4'), 'utf8'), 'clip 9')
    assert.equal(fs.existsSync(path.join(f.run, 'clip_02.mp4')), false, 'deleted for good')
    assert.deepEqual(stagingLeft(f.run), [])

    // The clean-up of one deletion failed; the next one was cut off while it replaced the list.
    const older = fs.readFileSync(list, 'utf8')
    const newer = JSON.stringify({ ...JSON.parse(older), clips: JSON.parse(older).clips.filter((clip) => clip.clip_index === 0) })
    fs.unlinkSync(list)
    staged('Aaa222', { 'clip_09.mp4': 'clip 9', 'job_output.json': older })
    staged('Bbb333', { 'job_output.json': newer, 'new-job_output.json': '{"clips":[]}' })
    await f.main.sweepDeletedClips()
    assert.equal(fs.readFileSync(list, 'utf8'), newer, 'the newer list, never the older one')
    await f.main.sweepDeletedClips()
    assert.deepEqual(stagingLeft(f.run), [], 'the older one is finished next')

    // A list that says nothing about clips decides nothing.
    fs.writeFileSync(list, '{"total_clips":1}')
    staged('Ccc444', { 'clip_00.srt': 'words' })
    await f.main.sweepDeletedClips()
    assert.equal(stagingLeft(f.run).length, 1)
    fs.rmSync(path.join(f.run, '.delete-clips-Ccc444'), { recursive: true })

    // Edited since, and damaged by another power cut: the editor's own copy is newer than the staged project.
    const project = path.join(f.run, 'editor-project.json')
    fs.writeFileSync(list, older)
    fs.unlinkSync(path.join(f.run, 'clip_09.mp4'))
    fs.writeFileSync(project, Buffer.alloc(50))
    fs.writeFileSync(path.join(f.run, 'editor-project.last-good.json'), '{"revision":7}')
    staged('Ddd555', { 'clip_09.mp4': 'clip 9', 'editor-project.json': '{"revision":3}' })
    await f.main.sweepDeletedClips()
    assert.deepEqual([JSON.parse(fs.readFileSync(project, 'utf8')).revision, stagingLeft(f.run)], [7, []])
  } finally { f.cleanup() }
})
