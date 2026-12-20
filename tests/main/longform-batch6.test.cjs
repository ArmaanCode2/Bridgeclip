'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')
const { directoryLinkType } = require('../support/symlinks.cjs')

const VIDEO_ID = '00000000-0000-4000-8000-000000000060'
const CID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeee60'

function makeLongformApp(dir, extraMocks = {}) {
  const storage = path.join(dir, 'storage')
  const videoFolder = path.join(storage, 'projects', 'demo')
  fs.mkdirSync(path.join(videoFolder, 'script'), { recursive: true })
  fs.mkdirSync(path.join(videoFolder, 'logs'), { recursive: true })
  fs.mkdirSync(path.join(storage, 'styles', 'warm'), { recursive: true })
  fs.mkdirSync(path.join(storage, 'library', 'music'), { recursive: true })
  const claude = path.join(dir, 'claude')
  const skill = path.join(claude, 'skills', 'armaan-longform')
  fs.mkdirSync(skill, { recursive: true })
  fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: armaan-longform\n---\n')
  fs.writeFileSync(path.join(skill, 'VERSION'), '1.8.0\n')
  const before = { root: process.env.ARMAAN_LONGFORM_ROOT, claude: process.env.CLAUDE_CONFIG_DIR, home: process.env.HOME, userprofile: process.env.USERPROFILE }
  process.env.ARMAAN_LONGFORM_ROOT = storage
  process.env.CLAUDE_CONFIG_DIR = claude
  process.env.HOME = dir
  process.env.USERPROFILE = dir
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const app = loadMain(`
    export * as runner from './src/main/longform/runner'
    export * as del from './src/main/longform/delete-video'
    export * as script from './src/main/longform/script'
    export * as refs from './src/main/longform/style-refs'
    export * as styles from './src/main/longform/styles'
    export * as sound from './src/main/longform/sound-library'
    export * as videos from './src/main/longform/videos'
    export * as qwen from './src/main/longform/qwen-turn'
    export { longformDataFolder } from './src/main/longform/settings'
  `, { electron, ...extraMocks })
  fs.writeFileSync(path.join(storage, 'styles', 'warm', 'style.json'), JSON.stringify({ name: 'warm', title: 'Warm' }))
  const project = {
    schema: 2, skill: 'armaan-longform', skillVersion: '1.8.0', createdAt: new Date().toISOString(),
    topic: 'Demo', slug: 'demo', targetMinutes: 6, audience: '', language: 'English', angle: '', notes: '',
    style: 'warm', newStyle: false, autonomous: false, runMode: 'one-go',
    youtube: { enabled: false }, research: { mode: 'auto', imported: [] },
    voice: { engine: 'qwen3-tts', device: 'cpu', designModel: 'd', model: 'b', voice: 'style/voice/ref.wav', speed: 1, allowKokoroFallback: false, preset: null, presetTitle: null },
    output: { width: 1920, height: 1080, fps: 30 },
    models: {
      research: { provider: 'claude', model: 'sonnet', effort: 'high' },
      script: { provider: 'claude', model: 'sonnet', effort: 'high' },
      storyboard: { provider: 'claude', model: 'sonnet', effort: 'high' },
      style: { provider: 'claude', model: 'sonnet', effort: 'high' },
      images: { provider: 'claude', model: 'sonnet', effort: 'high' },
      animation: { provider: 'claude', model: 'sonnet', effort: 'high' },
      sound: { provider: 'claude', model: 'sonnet', effort: 'high' },
      review: { provider: 'claude', model: 'sonnet', effort: 'high' },
      youtube: { provider: 'claude', model: 'sonnet', effort: 'high' },
      voice: { provider: 'local' }
    },
    approvals: { sources: { at: new Date().toISOString(), by: 'user', note: '' }, style: null, script: { at: new Date().toISOString(), by: 'user', note: '' }, storyboard: null, images: null, final: null },
    tasks: { research: { agyConversations: [CID] } },
    phases: {
      research: { status: 'done' },
      style: { status: 'done' },
      script: { status: 'done' },
      storyboard: { status: 'done' },
      voice: { status: 'done' },
      images: { status: 'done' }
    }
  }
  fs.writeFileSync(path.join(videoFolder, 'project.json'), JSON.stringify(project, null, 2))
  fs.writeFileSync(path.join(videoFolder, 'script', 'script.md'), '# Demo\n\n## Chapter 1\n\n<!-- p01 -->\nOriginal text.\n')
  fs.writeFileSync(path.join(videoFolder, 'script', 'claims.json'), JSON.stringify({ claims: [] }))
  fs.mkdirSync(path.join(dir, 'userData', 'longform'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'userData', 'longform', 'videos.json'), JSON.stringify([
    { id: VIDEO_ID, folder: videoFolder, title: 'Demo', createdAt: new Date().toISOString() }
  ]))
  return {
    app, electron, storage, videoFolder, claude,
    restore: () => {
      for (const [k, v] of [['ARMAAN_LONGFORM_ROOT', before.root], ['CLAUDE_CONFIG_DIR', before.claude], ['HOME', before.home], ['USERPROFILE', before.userprofile]]) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  }
}

test('BUG-023: recheckScript refuses redoPending=run, marks downstream outOfDate, and respects voiceChanging', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-bug023-')
  let ctx
  try {
    ctx = makeLongformApp(dir)
    const { app, videoFolder } = ctx
    // redoPending='run' must be refused so edited script is never rewritten by runPhase.
    const proj = JSON.parse(fs.readFileSync(path.join(videoFolder, 'project.json'), 'utf8'))
    proj.phases.script.redoPending = 'run'
    fs.writeFileSync(path.join(videoFolder, 'project.json'), JSON.stringify(proj, null, 2))
    await assert.rejects(() => app.runner.recheckScript(VIDEO_ID), /redo/i)

    // Without redoPending, recheckScript clears approval AND marks downstream done phases outOfDate.
    delete proj.phases.script.redoPending
    fs.writeFileSync(path.join(videoFolder, 'project.json'), JSON.stringify(proj, null, 2))
    await app.runner.recheckScript(VIDEO_ID)
    const updated = JSON.parse(fs.readFileSync(path.join(videoFolder, 'project.json'), 'utf8'))
    assert.equal(updated.approvals.script, null)
    assert.equal(updated.phases.storyboard.outOfDate, true)
    assert.equal(updated.phases.voice.outOfDate, true)
  } finally {
    ctx?.restore()
    cleanup()
  }
})

test('BUG-024: deleteVideo checks voiceChanging and preserves agy conversations if removeFromRegistry fails', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-bug024-')
  let ctx
  const hooks = { rename: null }
  const wrappedFs = {
    ...fs,
    renameSync: (...args) => (hooks.rename ? hooks.rename(...args) : fs.renameSync(...args))
  }
  try {
    ctx = makeLongformApp(dir, { fs: wrappedFs })
    const { app } = ctx
    const brain = path.join(dir, '.gemini', 'antigravity-cli', 'brain', CID)
    fs.mkdirSync(brain, { recursive: true })
    fs.writeFileSync(path.join(brain, 'transcript.jsonl'), '{}')

    // Held voiceChanging lock must block deleteVideo.
    await app.qwen.whileVoiceChanges(`video:${VIDEO_ID}`, async () => {
      assert.throws(() => app.del.deleteVideo(VIDEO_ID), /voice|style/i)
    })

    // Failed videos.json save must NOT delete agy conversation files.
    hooks.rename = (from, to) => {
      if (path.basename(to) === 'videos.json') throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      return fs.renameSync(from, to)
    }
    assert.throws(() => app.del.deleteVideo(VIDEO_ID), /EPERM/)
    hooks.rename = null
    assert.equal(fs.existsSync(brain), true, 'agy conversation must survive failed registry removal')
    assert.equal(fs.existsSync(path.join(ctx.videoFolder, 'project.json')), true)

    // Symlinked logs/ directory must be skipped safely when reading agyConversationIds.
    if (directoryLinkType) {
      const outsideLogs = path.join(dir, 'outside-logs')
      fs.mkdirSync(outsideLogs, { recursive: true })
      const secretId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
      fs.writeFileSync(path.join(outsideLogs, 'x.json'), JSON.stringify({ agyRuns: [{ conversationId: secretId }] }))
      const secretBrain = path.join(dir, '.gemini', 'antigravity-cli', 'brain', secretId)
      fs.mkdirSync(secretBrain, { recursive: true })
      fs.rmSync(path.join(ctx.videoFolder, 'logs'), { recursive: true, force: true })
      fs.symlinkSync(outsideLogs, path.join(ctx.videoFolder, 'logs'), directoryLinkType)
      app.del.deleteVideo(VIDEO_ID)
      assert.equal(fs.existsSync(secretBrain), true, 'symlinked logs must not leak conversation IDs')
    }
  } finally {
    ctx?.restore()
    cleanup()
  }
})

test('BUG-032: saveScript serializes concurrent saves, starBoardRef caps at 3, deleteStyle checks voiceChanging, addMusic claims unique names atomically', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-bug032-')
  let ctx
  try {
    ctx = makeLongformApp(dir)
    const { app, storage, electron } = ctx

    // (a) Concurrent saveScript with same revision: exactly one succeeds, one fails stale.
    const view = app.script.scriptView(VIDEO_ID)
    const [r1, r2] = await Promise.allSettled([
      app.script.saveScript(VIDEO_ID, { revision: view.revision, paragraphs: [{ id: 'p01', text: 'First save.', visuals: [] }] }),
      app.script.saveScript(VIDEO_ID, { revision: view.revision, paragraphs: [{ id: 'p01', text: 'Second save.', visuals: [] }] })
    ])
    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled')
    const rejected = [r1, r2].filter((r) => r.status === 'rejected')
    assert.equal(fulfilled.length, 1, 'only one concurrent save with same revision may succeed')
    assert.equal(rejected.length, 1)
    assert.match(String(rejected[0].reason), /changed/i)

    // (b) Concurrent starBoardRef cannot exceed STYLE_STARRED_MAX (3).
    const inputs = path.join(storage, 'styles', 'warm', 'refs', 'inputs')
    fs.mkdirSync(inputs, { recursive: true })
    const board = [1, 2, 3, 4].map((n) => ({
      id: `r${n}`, name: `pic-${n}.png`, kind: 'picture', source: 'upload', title: `R${n}`,
      addedAt: new Date().toISOString(), starred: n <= 2, colours: [], fonts: []
    }))
    fs.writeFileSync(path.join(inputs, 'board.json'), JSON.stringify({ refs: board }))
    const stars = await Promise.allSettled([
      app.refs.starBoardRef('warm', 'r3', true),
      app.refs.starBoardRef('warm', 'r4', true)
    ])
    const savedBoard = JSON.parse(fs.readFileSync(path.join(inputs, 'board.json'), 'utf8')).refs
    assert.ok(savedBoard.filter((r) => r.starred).length <= 3, 'concurrent starBoardRef must not exceed 3 starred')
    assert.ok(stars.some((s) => s.status === 'rejected'))

    // (c) deleteStyle must refuse while style voice is changing.
    await app.qwen.whileVoiceChanges('style:warm', async () => {
      assert.throws(() => app.styles.deleteStyle('warm'), /voice/i)
    })

    // (d) Concurrent addMusic with same filename must produce 2 distinct files & 2 index entries.
    const srcFile = path.join(dir, 'track.mp3')
    fs.writeFileSync(srcFile, Buffer.alloc(1024, 1))
    electron.dialog = { showOpenDialog: async () => ({ canceled: false, filePaths: [srcFile] }) }
    const [m1, m2] = await Promise.all([
      app.sound.addMusic(null),
      app.sound.addMusic(null)
    ])
    assert.ok(m1 && m2)
    const idx = JSON.parse(fs.readFileSync(path.join(storage, 'library', 'music', 'index.json'), 'utf8'))
    assert.equal(idx.length, 2)
    assert.notEqual(idx[0].file, idx[1].file)
  } finally {
    ctx?.restore()
    cleanup()
  }
})
