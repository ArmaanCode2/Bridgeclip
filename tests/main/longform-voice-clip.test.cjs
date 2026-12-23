'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { join } = require('node:path')
const { writeFileSync } = require('node:fs')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// A copied clip that stops mid-word came back as a stray sound and a hiss around every paragraph: about 4 s
// of a finished Short, and its first word 0.8 s late.

const RATE = 24000

function load() {
  const { dir, cleanup } = tempDir('bridgeclip-voice-clip-')
  const { electron } = fakeElectron(dir)
  const app = loadMain(`
    export * from './src/main/longform/voice/clip-health'
    export { trimSpeech, writeWav } from './src/main/longform/voice/audio'
    export { readExtents, readCheckAnswer } from './src/main/longform/voice/python'
  `, { electron })
  return { app, dir, cleanup }
}

/** Parts of [seconds, dB] as one steady tone. */
function sound(...parts) {
  const out = []
  for (const [seconds, level] of parts) {
    const size = Math.round(seconds * RATE)
    const gain = Math.SQRT2 * 10 ** (level / 20)
    for (let i = 0; i < size; i++) out.push(gain * Math.sin((2 * Math.PI * 220 * i) / RATE))
  }
  return Float32Array.from(out)
}

test('a clip that stops mid-word or has noise behind it is named, and a clean one is not', () => {
  const { app, dir, cleanup } = load()
  try {
    const clean = sound([0.1, -80], [3, -16], [0.4, -80], [3, -17], [0.3, -80])
    assert.deepEqual(app.clipProblems(clean, RATE), [])
    const cutOff = sound([0.1, -80], [3, -16], [0.6, -80], [3, -17])
    assert.deepEqual(app.clipProblems(cutOff, RATE), ['The clip stops while the voice is still speaking.'])
    const noisy = sound([0.2, -40], [3, -16], [0.6, -40], [3, -17], [0.4, -40])
    assert.deepEqual(app.clipProblems(noisy, RATE), ['There is music or noise behind the voice.'])
    assert.equal(app.clipAdvice([]), null)
    // The Voice Lab adds a quarter of a second of nothing before it saves a clip: it hid both.
    const faded = Float32Array.from(sound([0.2, -40], [2, -16], [0.6, -40], [1, -17]))
    for (let i = 0; i < 720; i++) faded[faded.length - 1 - i] *= i / 720
    const saved = Float32Array.from([...faded, ...new Float32Array(RATE / 4)])
    assert.deepEqual(app.clipProblems(saved, RATE), ['The clip stops while the voice is still speaking.', 'There is music or noise behind the voice.'])
    assert.deepEqual(app.clipProblems(Float32Array.from([...clean, ...new Float32Array(RATE / 4)]), RATE), [])

    const file = join(dir, 'ref.wav')
    app.writeWav(file, cutOff, RATE)
    assert.match(app.savedClipAdvice(file), /still speaking/)
    app.writeWav(file, clean.subarray(0, clean.length - 10), RATE)
    assert.equal(app.savedClipAdvice(file), null)
    writeFileSync(file, 'not a wav, but long enough to be read as one, or so it would seem')
    assert.equal(app.savedClipAdvice(file), null)
    assert.equal(app.savedClipAdvice(join(dir, 'missing.wav')), null)
  } finally { cleanup() }
})

test('a cut moves to the nearest pause within reach, and stays where there is none', () => {
  const { app, cleanup } = load()
  try {
    const levels = app.clipLevels(sound([2, -16], [0.3, -60], [2, -16], [0.05, -60], [2, -16]), RATE)
    const near = app.pauseNear(levels, 2.9, 1.2)
    assert.ok(Math.abs(near.start - 2) < 0.03 && Math.abs(near.end - 2.3) < 0.03, JSON.stringify(near))
    assert.equal(app.pauseNear(levels, 5.9, 1.2), null)
    // 50 ms inside a word is not a pause.
    assert.ok(app.pauseNear(levels, 4.3, 2.5).end < 2.4)
  } finally { cleanup() }
})

test('the words found in the sound cut a stray sound and a hiss off both ends, and never add any', () => {
  const { app, cleanup } = load()
  try {
    // Stray sound, hiss, 2 s of speech, hiss.
    const take = sound([0.2, -26], [0.5, -40], [2, -16], [0.5, -40])
    const byLoudness = app.trimSpeech(take, RATE, 0.05, 0.12, 0.012)
    const byWords = app.trimSpeech(take, RATE, 0.05, 0.12, 0.012, { start: 0.7, end: 2.7 })
    assert.ok(byLoudness.length / RATE > 3.1)
    assert.ok(Math.abs(byWords.length / RATE - 2.17) < 0.03, String(byWords.length / RATE))
    // Times outside the sound leave it as loudness found it.
    const clean = sound([0.3, -90], [2, -16], [0.3, -90])
    assert.equal(app.trimSpeech(clean, RATE, 0.05, 0.12, 0.012, { start: 0.1, end: 2.5 }).length, app.trimSpeech(clean, RATE, 0.05, 0.12, 0.012).length)
  } finally { cleanup() }
})

test('only complete answers of the voice tools are used', () => {
  const { app, cleanup } = load()
  try {
    const found = app.readExtents({ takes: [{ id: 'p01', start: 0.78, end: 5.61 }, { id: 'p02', error: 'x' }, { id: 'p03', start: 2, end: 1 }, null, { id: 7, start: 0, end: 1 }] })
    assert.deepEqual([...found], [['p01', { start: 0.78, end: 5.61 }]])
    assert.equal(app.readExtents(undefined).size, 0)
    assert.deepEqual(app.readCheckAnswer(0, { match: 0.98, heard: 'hi', speech: [0.2, 1.4] }).speech, { start: 0.2, end: 1.4 })
    assert.equal(app.readCheckAnswer(0, { match: 0.98, heard: 'hi', speech: null }).speech, null)
  } finally { cleanup() }
})
