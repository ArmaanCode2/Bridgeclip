'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

test('BUG-034: writeWav guards NaN/Infinity and writes atomically; level rejects -inf silent loudnorm without pass 2', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-bug034-')
  const calls = []
  const spawnMock = (_cmd, args) => {
    calls.push(args)
    const proc = new EventEmitter()
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    setImmediate(() => {
      proc.stderr.emit('data', Buffer.from(JSON.stringify({
        input_i: '-inf', input_tp: '-inf', input_lra: '0.00', input_thresh: '-inf', target_offset: 'inf'
      })))
      proc.emit('close', 0)
    })
    return proc
  }
  try {
    const { electron } = fakeElectron(dir)
    const app = loadMain(`export { writeWav, level } from './src/main/longform/voice/audio'`, {
      electron,
      child_process: { ...require('node:child_process'), spawn: spawnMock },
      '../../tools': { resolveBinary: () => 'ffmpeg' }
    })
    const wav = path.join(dir, 'nan.wav')
    app.writeWav(wav, new Float32Array([NaN, Infinity, -Infinity, 0.5, -0.5]), 24000)
    const buf = fs.readFileSync(wav)
    assert.equal(buf.readInt16LE(44), 0)
    assert.equal(buf.readInt16LE(46), 0)
    assert.equal(buf.readInt16LE(48), 0)
    assert.ok(buf.readInt16LE(50) > 16000)
    assert.ok(buf.readInt16LE(52) < -16000)

    const out = path.join(dir, 'levelled.wav')
    await assert.rejects(() => app.level(wav, out, -16, -1.5), /silent/i)
    assert.equal(calls.length, 1, 'pass 2 must not be invoked with -inf')
    assert.equal(fs.existsSync(out), false)
  } finally {
    cleanup()
  }
})

test('BUG-035: applyStyleToVideo rolls back new style when no previous style existed and corrupt project.json survives recoverStyleApplies', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-bug035-style-')
  const storage = path.join(dir, 'storage')
  const styleDir = path.join(storage, 'styles', 'newlook')
  const videoDir = path.join(storage, 'projects', 'vid')
  fs.mkdirSync(styleDir, { recursive: true })
  fs.mkdirSync(videoDir, { recursive: true })
  fs.writeFileSync(path.join(styleDir, 'style.json'), JSON.stringify({ name: 'newlook', title: 'New' }))
  const videoId = '00000000-0000-4000-8000-000000000035'
  const proj = {
    schema: 2, skill: 'armaan-longform', skillVersion: '1.8.0', createdAt: new Date().toISOString(),
    topic: 'V', slug: 'vid', targetMinutes: 6, audience: '', language: 'English', angle: '', notes: '',
    style: 'oldlook', newStyle: false, autonomous: false, runMode: 'one-go',
    youtube: { enabled: false }, research: { mode: 'auto', imported: [] },
    voice: { engine: 'qwen3-tts', device: 'cpu', designModel: 'd', model: 'b', voice: 'style/voice/ref.wav', speed: 1, allowKokoroFallback: false, preset: null, presetTitle: null },
    output: { width: 1920, height: 1080, fps: 30 },
    models: {}, approvals: { sources: null, style: null, script: null, storyboard: null, images: null, final: null }, tasks: {}, phases: {}
  }
  fs.writeFileSync(path.join(videoDir, 'project.json'), JSON.stringify(proj, null, 2))
  fs.mkdirSync(path.join(dir, 'userData', 'longform'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'userData', 'longform', 'videos.json'), JSON.stringify([{ id: videoId, folder: videoDir, title: 'V', createdAt: new Date().toISOString() }]))
  const before = { root: process.env.ARMAAN_LONGFORM_ROOT }
  process.env.ARMAAN_LONGFORM_ROOT = storage
  const failUpdate = { on: true }
  try {
    const { electron } = fakeElectron(dir)
    const app = loadMain(`
      export { applyStyleToVideo, recoverStyleApplies } from './src/main/longform/apply-style'
      export { setVideoVoiceFiles } from './src/main/longform/voices'
    `, {
      electron,
      'fs/promises': {
        ...require('node:fs/promises'),
        rename: async (...args) => {
          if (failUpdate.on && path.basename(args[1]) === 'project.json') {
            throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' })
          }
          return require('node:fs/promises').rename(...args)
        }
      }
    })
    await assert.rejects(() => app.applyStyleToVideo('newlook', videoId), /EBUSY/)
    assert.equal(fs.existsSync(path.join(videoDir, 'style')), false, 'new style/ must be moved aside when project.json write fails even with no prior style/')
    assert.equal(fs.existsSync(path.join(videoDir, '.work', 'apply-style.json')), false)

    // recoverStyleApplies must preserve style/ and journal when project.json is corrupt.
    failUpdate.on = false
    fs.mkdirSync(path.join(videoDir, 'style'), { recursive: true })
    fs.writeFileSync(path.join(videoDir, 'style', 'style.json'), '{}')
    fs.mkdirSync(path.join(videoDir, '.work', 'previous', 'style-2026-11-23T10-00-00-000Z'), { recursive: true })
    fs.writeFileSync(path.join(videoDir, '.work', 'apply-style.json'), JSON.stringify({ stamp: '2026-11-23T10-00-00-000Z', style: 'newlook' }))
    fs.writeFileSync(path.join(videoDir, 'project.json'), '{not json')
    // Without its good copy (BUG-203), or the project would simply be put back.
    fs.rmSync(path.join(videoDir, 'project.last-good.json'), { force: true })
    app.recoverStyleApplies()
    assert.equal(fs.existsSync(path.join(videoDir, '.work', 'apply-style.json')), true, 'corrupt project.json must not discard journal')

    // Valid project.json with missing previous/ and hadPrevious !== false must preserve original style/.
    fs.writeFileSync(path.join(videoDir, 'project.json'), JSON.stringify(proj, null, 2))
    fs.rmSync(path.join(videoDir, '.work', 'previous', 'style-2026-11-23T10-00-00-000Z'), { recursive: true, force: true })
    fs.writeFileSync(path.join(videoDir, '.work', 'apply-style.json'), JSON.stringify({ stamp: '2026-11-23T10-00-00-000Z', style: 'newlook', hadPrevious: true }))
    app.recoverStyleApplies()
    assert.equal(fs.existsSync(path.join(videoDir, 'style', 'style.json')), true, 'must never delete original style/ when previous is missing unless hadPrevious === false')
    assert.equal(fs.existsSync(path.join(videoDir, '.work', 'apply-style.json')), false)

    // When hadPrevious === false and previous is missing, recovery moves the orphaned new style/ aside.
    fs.writeFileSync(path.join(videoDir, '.work', 'apply-style.json'), JSON.stringify({ stamp: '2026-11-23T10-00-00-000Z', style: 'newlook', hadPrevious: false }))
    app.recoverStyleApplies()
    assert.equal(fs.existsSync(path.join(videoDir, 'style')), false, 'orphaned first-ever style/ must be moved aside')

    // When project.styleApplied === journal.stamp and style/ is missing, recovery must NOT resurrect an older style.
    fs.mkdirSync(path.join(videoDir, '.work', 'previous', 'style-2026-11-23T10-00-00-000Z'), { recursive: true })
    fs.writeFileSync(path.join(videoDir, '.work', 'previous', 'style-2026-11-23T10-00-00-000Z', 'style.json'), JSON.stringify({ title: 'Stale Old' }))
    fs.writeFileSync(path.join(videoDir, 'project.json'), JSON.stringify({ ...proj, styleApplied: '2026-11-23T10-00-00-000Z' }, null, 2))
    fs.writeFileSync(path.join(videoDir, '.work', 'apply-style.json'), JSON.stringify({ stamp: '2026-11-23T10-00-00-000Z', style: 'newlook', hadPrevious: true }))
    app.recoverStyleApplies()
    assert.equal(fs.existsSync(path.join(videoDir, 'style')), false, 'matching styleApplied stamp must not restore old style/')
    assert.equal(fs.existsSync(path.join(videoDir, '.work', 'apply-style.json')), false)
  } finally {
    if (before.root === undefined) delete process.env.ARMAAN_LONGFORM_ROOT
    else process.env.ARMAAN_LONGFORM_ROOT = before.root
    cleanup()
  }
})

test('BUG-035: setVideoVoiceFiles preserves existing voice on invalid pick and rolls back partial copy or removal', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-bug035-voice-')
  const storage = path.join(dir, 'storage')
  const libVoice = path.join(storage, 'voices', 'next-voice')
  const videoDir = path.join(storage, 'projects', 'vid')
  const vDir = path.join(videoDir, 'voice')
  fs.mkdirSync(libVoice, { recursive: true })
  fs.mkdirSync(vDir, { recursive: true })
  fs.writeFileSync(path.join(libVoice, 'ref.wav'), 'NEW-WAV')
  fs.writeFileSync(path.join(libVoice, 'ref.txt'), 'new words\n')
  fs.writeFileSync(path.join(libVoice, 'voice.json'), JSON.stringify({ title: 'Next' }))
  const origMeta = JSON.stringify({ name: 'old-voice', title: 'Old', clipHash: 'a', wordsHash: 'b' })
  fs.writeFileSync(path.join(vDir, 'ref.wav'), 'OLD-WAV')
  fs.writeFileSync(path.join(vDir, 'ref.txt'), 'old words\n')
  fs.writeFileSync(path.join(vDir, 'voice.json'), origMeta)
  const before = { root: process.env.ARMAAN_LONGFORM_ROOT }
  process.env.ARMAAN_LONGFORM_ROOT = storage
  const failCopy = { on: false }
  const failRemove = { on: false }
  const realFsp = require('node:fs/promises')
  try {
    const { electron } = fakeElectron(dir)
    const app = loadMain(`export { setVideoVoiceFiles } from './src/main/longform/voices'`, {
      electron,
      './settings': { loadLongformSettings: () => ({ storageFolder: storage }) },
      'fs/promises': {
        ...realFsp,
        rename: async (...args) => {
          if (failCopy.on && String(args[0]).endsWith('.new') && path.basename(args[1]) === 'ref.txt') {
            throw Object.assign(new Error('EIO'), { code: 'EIO' })
          }
          return realFsp.rename(...args)
        },
        rm: async (...args) => {
          if (failRemove.on && path.basename(args[0]) === 'ref.txt') {
            throw Object.assign(new Error('EIO'), { code: 'EIO' })
          }
          return realFsp.rm(...args)
        }
      }
    })

    // Invalid voice name must never wipe the existing voice.
    await assert.rejects(() => app.setVideoVoiceFiles(videoDir, 'missing-voice'), /no longer in the voices folder/)
    assert.equal(fs.readFileSync(path.join(vDir, 'ref.wav'), 'utf8'), 'OLD-WAV')
    assert.equal(fs.readFileSync(path.join(vDir, 'ref.txt'), 'utf8'), 'old words\n')
    assert.equal(fs.readFileSync(path.join(vDir, 'voice.json'), 'utf8'), origMeta)

    // Partial copy failing after ref.wav was replaced must restore all three files.
    failCopy.on = true
    await assert.rejects(() => app.setVideoVoiceFiles(videoDir, 'next-voice'), /EIO/)
    failCopy.on = false
    assert.equal(fs.readFileSync(path.join(vDir, 'ref.wav'), 'utf8'), 'OLD-WAV')
    assert.equal(fs.readFileSync(path.join(vDir, 'ref.txt'), 'utf8'), 'old words\n')
    assert.equal(fs.readFileSync(path.join(vDir, 'voice.json'), 'utf8'), origMeta)

    // Partial removal failing after ref.wav was deleted must restore all three files.
    failRemove.on = true
    await assert.rejects(() => app.setVideoVoiceFiles(videoDir, null), /EIO/)
    failRemove.on = false
    assert.equal(fs.readFileSync(path.join(vDir, 'ref.wav'), 'utf8'), 'OLD-WAV')
    assert.equal(fs.readFileSync(path.join(vDir, 'ref.txt'), 'utf8'), 'old words\n')
    assert.equal(fs.readFileSync(path.join(vDir, 'voice.json'), 'utf8'), origMeta)

    const workDir = path.join(videoDir, '.work')
    assert.deepEqual(fs.existsSync(workDir) ? fs.readdirSync(workDir) : [], [], 'backup folder cleaned up')

    // If rollback itself fails after partial removal, backup folder must be preserved (never silently deleted).
    const failRestore = { on: true }
    const appRestoreFail = loadMain(`export { setVideoVoiceFiles } from './src/main/longform/voices'`, {
      electron,
      './settings': { loadLongformSettings: () => ({ storageFolder: storage }) },
      'fs/promises': {
        ...realFsp,
        rm: async (...args) => {
          if (path.basename(args[0]) === 'ref.txt') throw Object.assign(new Error('EIO'), { code: 'EIO' })
          return realFsp.rm(...args)
        },
        rename: async (...args) => {
          if (failRestore.on && String(args[0]).endsWith('.restore')) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
          return realFsp.rename(...args)
        }
      }
    })
    await assert.rejects(() => appRestoreFail.setVideoVoiceFiles(videoDir, null), /EIO/)
    const leftBackups = fs.existsSync(workDir) ? fs.readdirSync(workDir).filter((n) => n.startsWith('voice-backup-')) : []
    assert.equal(leftBackups.length, 1, 'failed rollback must keep voice-backup-* so user files are not lost')
    assert.equal(fs.readFileSync(path.join(workDir, leftBackups[0], 'ref.wav'), 'utf8'), 'OLD-WAV')
  } finally {
    if (before.root === undefined) delete process.env.ARMAAN_LONGFORM_ROOT
    else process.env.ARMAAN_LONGFORM_ROOT = before.root
    cleanup()
  }
})

test('a voice made again under its name is another voice for the videos that took the old one (BUG-258)', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-bug258-')
  const storage = path.join(dir, 'storage')
  const saved = path.join(storage, 'voices', 'calm')
  const video = path.join(storage, 'projects', 'vid')
  fs.mkdirSync(saved, { recursive: true })
  fs.mkdirSync(video, { recursive: true })
  const write = (clip, text) => { fs.writeFileSync(path.join(saved, 'ref.wav'), clip); fs.writeFileSync(path.join(saved, 'ref.txt'), `${text}\n`) }
  write('OLD-WAV', 'the words')
  fs.writeFileSync(path.join(saved, 'voice.json'), JSON.stringify({ title: 'Calm' }))
  try {
    const app = loadMain("export { setVideoVoiceFiles, videoVoice, videoVoiceOutdated } from './src/main/longform/voices'", {
      electron: fakeElectron(dir).electron, './settings': { loadLongformSettings: () => ({ storageFolder: storage }) }
    })
    await app.setVideoVoiceFiles(video, 'calm')
    const outdated = () => app.videoVoiceOutdated(app.videoVoice(video), video)
    assert.equal(outdated(), false)
    write('NEW-WAV', 'the words')
    assert.equal(outdated(), true, 'another clip')
    await app.setVideoVoiceFiles(video, 'calm')
    assert.equal(outdated(), false)
    write('NEW-WAV', 'other words')
    assert.equal(outdated(), true, 'other words')
    fs.rmSync(saved, { recursive: true })
    assert.equal(outdated(), false, 'nothing to change to')
  } finally { cleanup() }
})
