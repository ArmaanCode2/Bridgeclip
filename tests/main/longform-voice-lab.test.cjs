'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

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
  const app = loadMain("export * from './src/main/longform/voice-lab'; export { writeWav } from './src/main/longform/voice/audio'", {
    electron: fakeElectron(dir).electron,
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
  return { app, next, done, design }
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
