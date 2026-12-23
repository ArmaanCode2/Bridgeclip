'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// BUG-203: a power cut can leave a file that was just replaced with its full size and only zeros. The bytes now go to
// the disk before the rename, and the files nothing can be rebuilt from keep a good copy.

const VIDEO_ID = '00000000-0000-4000-8000-000000000203'
const read = (file) => fs.readFileSync(file, 'utf8')
const json = (file) => JSON.parse(read(file))

test('the bytes are on the disk before the file takes its place, in every way BridgeClip writes one', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-durable-')
  try {
    const steps = []
    const spied = {
      ...fs,
      fsyncSync: (fd) => { steps.push('flush'); return fs.fsyncSync(fd) },
      renameSync: (from, to) => { steps.push('rename'); return fs.renameSync(from, to) }
    }
    const real = require('node:fs/promises')
    const promises = {
      ...real,
      open: async (...args) => {
        const handle = await real.open(...args)
        const sync = handle.sync.bind(handle)
        handle.sync = async () => { steps.push('flush'); return sync() }
        return handle
      },
      rename: async (from, to) => { steps.push('rename'); return real.rename(from, to) }
    }
    const { electron } = fakeElectron(dir)
    const app = loadMain(`
      export * from './src/main/durable-file'
      export { writeJsonAtomic, writeJsonAtomicAsync } from './src/main/longform/json-file'
      export { writeTextAtomic } from './src/main/longform/research'
      export { writeWav } from './src/main/longform/voice/audio'
      export { createRunRecord } from './src/main/run-history'
      export { updateCliLedger } from './src/main/assistant/cli-ledger'
    `, { electron, fs: spied, 'fs/promises': promises })
    const file = (name) => path.join(dir, name)
    const writers = {
      'writeFileDurable': () => app.writeFileDurable(file('a.txt'), 'a'),
      'writeFileDurableAsync': () => app.writeFileDurableAsync(file('b.txt'), 'b'),
      'writeJsonAtomic': () => app.writeJsonAtomic(file('c.json'), { c: 1 }),
      'writeJsonAtomicAsync': () => app.writeJsonAtomicAsync(file('d.json'), { d: 1 }),
      'writeTextAtomic': () => app.writeTextAtomic(file('script.md'), 'words'),
      'writeWav': () => app.writeWav(file('take.wav'), new Float32Array(8), 24000),
      'createRunRecord': () => app.createRunRecord(dir, '00000000-0000-4000-8000-000000000001', 'https://example.com/video'),
      'updateCliLedger': () => app.updateCliLedger((entries) => entries, file('cli-runs.json'))
    }
    for (const [name, write] of Object.entries(writers)) {
      steps.length = 0
      await write()
      assert.deepEqual(steps, ['flush', 'rename'], name)
    }
    assert.deepEqual(json(file('c.json')), { c: 1 })
    assert.equal(read(file('script.md')), 'words')
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), [], 'nothing is left behind')
  } finally { cleanup() }
})

/** Power cuts: the size is right and the bytes are gone, the file is empty, or half of it is there. */
const cuts = (text) => [Buffer.alloc(Buffer.byteLength(text)), Buffer.alloc(0), Buffer.from(text.slice(0, Math.floor(text.length / 2)))]
const RULES = { maxBytes: 1024 * 1024, valid: (value) => !!value && typeof value === 'object' }

test('a damaged file comes back from its good copy, and the damaged one is kept beside it', () => {
  const { dir, cleanup } = tempDir('bridgeclip-restore-')
  try {
    const app = loadMain("export * from './src/main/durable-file'")
    const file = path.join(dir, 'thing.json')
    const told = []
    app.writeWithLastGood(file, '{"n":1}', RULES)
    assert.ok(!fs.existsSync(app.lastGoodPath(file)), 'nothing to keep before the first change')
    app.writeWithLastGood(file, '{"n":2}', RULES)
    app.writeWithLastGood(file, '{"n":3}', RULES)
    assert.equal(read(app.lastGoodPath(file)), '{"n":2}')
    for (const damaged of cuts('{"n":3,"words":"something longer"}')) {
      fs.writeFileSync(file, damaged)
      const result = app.readRestoring(file, RULES)
      assert.deepEqual([result.state, result.value], ['ok', { n: 2 }])
      assert.equal(read(file), '{"n":2}')
    }
    // Told once somebody listens, also what was put back before that.
    app.onFileRestored((restored) => told.push(restored))
    assert.equal(told.length, 3)
    assert.equal(told[0].path, file)
    assert.equal(fs.readdirSync(dir).filter((name) => /^thing\.damaged-.*\.json$/.test(name)).length, new Set(told.map(({ keptAs }) => keptAs)).size)
    // A damaged file never becomes the good copy.
    fs.writeFileSync(file, Buffer.alloc(7))
    app.writeWithLastGood(file, '{"n":4}', RULES)
    assert.equal(read(app.lastGoodPath(file)), '{"n":2}')
    assert.equal(app.readRestoring(file, RULES).value.n, 4)
  } finally { cleanup() }
})

test('a file that is missing, held by another program or damaged without a copy is left alone', () => {
  const { dir, cleanup } = tempDir('bridgeclip-restore-none-')
  try {
    const file = path.join(dir, 'thing.json')
    let held = false
    const app = loadMain("export * from './src/main/durable-file'", {
      fs: { ...fs, readFileSync: (target, ...rest) => { if (held && target === file) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return fs.readFileSync(target, ...rest) } }
    })
    assert.equal(app.readRestoring(file, RULES).state, 'missing')
    fs.writeFileSync(file, 'xx')
    assert.equal(app.readRestoring(file, RULES).state, 'damaged')
    assert.equal(read(file), 'xx')
    fs.writeFileSync(file, '{"n":2}')
    fs.writeFileSync(app.lastGoodPath(file), '{"n":1}')
    held = true
    assert.equal(app.readRestoring(file, RULES).state, 'unreadable')
    held = false
    assert.equal(read(file), '{"n":2}', 'never replaced for a moment’s lock')
    // Removed on purpose: the copy doesn't bring it back.
    fs.rmSync(file)
    assert.equal(app.readRestoring(file, RULES).state, 'missing')
  } finally { cleanup() }
})

/** A video in BridgeClip's list, changed twice, so its project and the list have good copies. */
async function savedVideo() {
  const { dir, cleanup } = tempDir('bridgeclip-video-cut-')
  const folder = path.join(dir, 'storage', 'projects', 'video')
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const load = () => loadMain(`
    export * as runner from './src/main/longform/runner'
    export * as videos from './src/main/longform/videos'
    export * as gate from './src/main/longform/agy-gate'
    export { activityEntries } from './src/main/longform/activity'
  `, { electron })
  fs.mkdirSync(folder, { recursive: true })
  fs.mkdirSync(path.join(dir, 'userData', 'longform'), { recursive: true })
  const list = path.join(dir, 'userData', 'longform', 'videos.json')
  const project = path.join(folder, 'project.json')
  const entry = { id: VIDEO_ID, folder, title: 'Test', createdAt: '2026-12-01T09:00:00.000Z' }
  const other = { id: '00000000-0000-4000-8000-000000000204', folder: path.join(dir, 'storage', 'projects', 'other'), title: 'Other', createdAt: '2026-12-01T09:00:00.000Z' }
  fs.writeFileSync(list, JSON.stringify([entry, other]))
  fs.writeFileSync(project, JSON.stringify({
    schema: 2, createdAt: '2026-12-01T09:00:00.000Z', topic: 'Test', slug: 'video', targetMinutes: 5, style: 'default',
    newStyle: false, autonomous: true, runMode: 'phases', youtube: { enabled: false }, models: {}, approvals: {}, tasks: {}, phases: { research: { status: 'done' } }
  }))
  const app = load()
  await app.videos.updateProject(entry, (file) => { app.videos.phaseState(file, 'script').status = 'done' })
  await app.videos.updateProject(entry, (file) => { app.videos.phaseState(file, 'storyboard').status = 'done' })
  app.videos.removeFromRegistry(other.id)
  return { dir, list, project, entry, load, cleanup }
}

test('after a power cut a video and the list of videos are there again, one change older', async () => {
  const { list, project, load, cleanup } = await savedVideo()
  try {
    for (const damaged of cuts(read(project))) {
      fs.writeFileSync(project, damaged)
      fs.writeFileSync(list, damaged)
      const app = load()
      const phases = Object.fromEntries(app.runner.getVideo(VIDEO_ID).phases.map((phase) => [phase.id, phase.status]))
      assert.deepEqual([phases.script, phases.storyboard], ['done', 'ready'])
      app.runner.startLongformRunner(() => null)
      const told = app.activityEntries().filter((entry) => entry.event === 'restored')
      assert.ok(told.some((entry) => /^project\.json was damaged/.test(entry.detail) && entry.videoTitle === 'Test'), JSON.stringify(told))
      assert.ok(told.some((entry) => /^videos\.json was damaged/.test(entry.detail)))
      app.runner.stopLongformForQuit()
    }
  } finally { cleanup() }
})

test('damaged without a good copy, a video and the list say so and nothing is written over them', async () => {
  const { list, project, load, cleanup } = await savedVideo()
  try {
    for (const file of [list, project]) fs.rmSync(file.replace(/\.json$/, '.last-good.json'))
    fs.writeFileSync(project, Buffer.alloc(40))
    assert.throws(() => load().runner.getVideo(VIDEO_ID), /project\.json could not be read/)
    assert.deepEqual(fs.readFileSync(project), Buffer.alloc(40))
    fs.writeFileSync(list, Buffer.alloc(40))
    assert.throws(() => load().videos.loadRegistry(), /is damaged/)
    assert.throws(() => load().videos.removeFromRegistry(VIDEO_ID), /is damaged/)
    assert.deepEqual(fs.readFileSync(list), Buffer.alloc(40))
  } finally { cleanup() }
})

test('the agy counts come back from their copy, and without one agy still refuses to run', () => {
  const { dir, cleanup } = tempDir('bridgeclip-gate-cut-')
  try {
    fs.mkdirSync(path.join(dir, 'userData', 'longform'), { recursive: true })
    const file = path.join(dir, 'userData', 'longform', 'agy-runs.json')
    const run = (id) => ({ id, startedAt: new Date().toISOString(), endedAt: null, images: 2, videoId: null, conversationId: null, result: 'running' })
    fs.writeFileSync(file, JSON.stringify({ runs: [run('one'), run('two')], blockedUntil: null }))
    const { electron } = fakeElectron(dir)
    const app = loadMain("export * from './src/main/longform/agy-gate'", { electron })
    // The first start after a crash closes the open runs: a change, so there is a copy from now on.
    app.recoverAgyGate()
    assert.equal(app.agyPacingState().runsToday, 2)
    fs.writeFileSync(file, Buffer.alloc(200))
    assert.equal(app.agyPacingState().runsToday, 2, 'the counts are not lost')
    fs.rmSync(file.replace(/\.json$/, '.last-good.json'))
    fs.writeFileSync(file, Buffer.alloc(200))
    app.recoverAgyGate()
    assert.deepEqual(fs.readFileSync(file), Buffer.alloc(200), 'an empty count could break the person’s limits')
  } finally { cleanup() }
})
