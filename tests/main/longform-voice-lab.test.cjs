'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

const FFMPEG = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0

/** The voice lab with a pretend Qwen: `next` is what the next run does. */
function lab(t) {
  const { dir, cleanup } = tempDir('bridgeclip-voice-lab-')
  t.after(cleanup)
  const storage = path.join(dir, 'storage')
  fs.mkdirSync(storage)
  const next = { run: 'speak' }
  const runPython = async ({ args, signal }) => {
    if (args[1] === 'check') return { code: 0, stopped: false, stderr: '', json: [{ match: 1, heard: 'What Whisper heard' }] }
    if (next.run === 'fail') return { code: 1, stopped: false, stderr: 'broken', json: [] }
    if (next.run === 'hang') return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ code: null, stopped: true, stderr: '', json: [] })))
    const { items } = JSON.parse(fs.readFileSync(args[args.indexOf('--jobs') + 1], 'utf8'))
    for (const item of items) app.writeWav(item.out, Float32Array.from({ length: 24000 * 11 }, (_, i) => 0.3 * Math.sin(i * 0.06)), 24000)
    return { code: 0, stopped: false, stderr: '', json: [] }
  }
  const { electron } = fakeElectron(dir)
  electron.dialog = { showOpenDialog: async () => ({ canceled: false, filePaths: [path.join(dir, 'recording.wav')] }) }
  const app = loadMain("export * from './src/main/longform/voice-lab'; export { writeWav } from './src/main/longform/voice/audio'", {
    electron,
    './settings': { loadLongformSettings: () => ({ storageFolder: storage, qwen: { designModel: 'Design', baseModel: 'Base' } }) },
    './qwen': { checkQwen: () => ({ ok: true, python: 'python', dir }) },
    './voice/task': { modelFolder: () => dir },
    './runner': { runnerSnapshot: () => ({ running: [] }) },
    './events': { longformWindow: () => null, sendToWindow() {} },
    './voice/python': { runPython, lastError: (text) => text, readCheckAnswer: (_code, line) => ({ kind: 'match', match: line.match, heard: line.heard, speech: null }) }
  })
  const done = async () => {
    for (let i = 0; i < 200 && app.voiceLabState().busy; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(app.voiceLabState().busy, null)
    return app.voiceLabState()
  }
  const design = (seed) => app.designVoice({ description: 'A calm, warm narrator.', text: 'These are the words to say.', seed })
  return { app, dir, next, done, design }
}

test('a new take that fails or is stopped leaves the voice you had (BUG-240)', async (t) => {
  const { app, next, done, design } = lab(t)
  design(7)
  const first = await done()
  assert.equal(first.error, null)
  const clip = first.draft.clip.file
  assert.ok(fs.existsSync(clip))

  next.run = 'fail'
  design(8)
  const failed = await done()
  assert.match(failed.error, /could not make the clip/)
  assert.equal(failed.draft.clip.file, clip)
  assert.equal(failed.draft.seed, 7)
  assert.ok(fs.existsSync(clip))

  next.run = 'hang'
  design(9)
  assert.equal(app.voiceLabState().draft.clip, null, 'the new take has no clip yet')
  app.stopVoiceLab()
  assert.equal((await done()).draft.clip.file, clip)

  next.run = 'speak'
  design(10)
  const second = await done()
  assert.notEqual(second.draft.clip.file, clip)
  assert.equal(second.draft.seed, 10)
  assert.equal(fs.existsSync(clip), false, 'the old take goes once the new one exists')
})

test('the words you corrected stay with the clip once it was tested (BUG-241)', async (t) => {
  const { app, done, design } = lab(t)
  design(7)
  await done()
  app.testVoice({ text: 'These are the fixed words.', sentence: 'A test sentence.' })
  const tested = await done()
  assert.equal(tested.draft.text, 'These are the fixed words.')
  assert.equal(tested.draft.test.text, 'These are the fixed words.')
  assert.equal(tested.draft.said, 'These are the words to say.', 'another take says what it was asked to say')
})

test('another recording keeps the voice from before until it has a clip of its own (BUG-240)', { skip: !FFMPEG && 'needs FFmpeg' }, async (t) => {
  const { app, dir, done } = lab(t)
  app.writeWav(path.join(dir, 'recording.wav'), Float32Array.from({ length: 24000 * 14 }, (_, i) => 0.3 * Math.sin(i * 0.05)), 24000)
  const open = async () => { await app.openVoiceFile(); const state = await done(); assert.equal(state.error, null); return state }
  const cut = async () => { app.cutVoiceClip({ start: 1, end: 12 }); const state = await done(); assert.equal(state.error, null); return state.draft.clip.file }
  await open()
  const first = await cut()
  assert.ok(fs.existsSync(first))

  assert.equal((await open()).draft.clip, null)
  await open()
  assert.ok(fs.existsSync(first), 'also after a second recording')
  assert.equal(app.discardVoiceDraft().draft.clip.file, first, 'Start over gives it back')
  assert.ok(fs.existsSync(first))

  await open()
  const second = await cut()
  assert.notEqual(second, first)
  assert.equal(fs.existsSync(first), false, 'the new clip took its place')
  assert.equal(app.discardVoiceDraft().draft, null)
})
