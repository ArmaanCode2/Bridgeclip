'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// BUG-023: a paragraph over 80 words is cut only where a sentence really ends, and its pieces are cut from
// the paragraph's own text, so "3.5" reaches Qwen as "3.5", never "3. 5".

function voiceText() {
  const { dir, cleanup } = tempDir('bridgeclip-voice-text-')
  const { electron } = fakeElectron(dir)
  const app = loadMain(`export * from './src/main/longform/voice/script-text'`, { electron })
  return { app, cleanup }
}

const words = (text) => text.split(/\s+/).filter(Boolean).length
const sentence = (count, word) => `${Array.from({ length: count - 1 }, () => word).join(' ')} end.`

const DOTTED = [
  'The project cost 3.5 million dollars in its first year, which was far more than anyone at the council had planned for.',
  'By the end it had reached $1.2 billion, and the interest rate rose by 0.5 percent every single quarter after that.',
  'U.S. officials said the numbers were checked twice before they were published on example.com for the public.',
  'Nobody believed them at first, so a second team went through every invoice and every contract line by line again.',
  'That review took most of a year and found the same total, which ended the argument for good and closed the file.'
].join(' ')

test('decimals, money, dotted names and web addresses stay whole, and the pieces are the paragraph’s own text', () => {
  const { app, cleanup } = voiceText()
  try {
    assert.ok(words(DOTTED) > 80, `the paragraph needs more than 80 words, it has ${words(DOTTED)}`)
    const pieces = app.splitAtSentences(DOTTED)
    assert.ok(pieces.length > 1)
    assert.equal(pieces.join(' '), DOTTED, 'nothing is added to or removed from what Qwen is given')
    for (const token of ['3.5 million', '$1.2 billion', '0.5 percent', 'U.S.', 'example.com']) {
      assert.equal(pieces.filter((piece) => piece.includes(token)).length, 1, `${token} is whole in one piece`)
    }
    for (const piece of pieces) assert.ok(words(piece) <= 80, `a piece of ${words(piece)} words`)
  } finally { cleanup() }
})

test('ordinary sentences are cut as before, and a paragraph within the limit stays one piece', () => {
  const { app, cleanup } = voiceText()
  try {
    const [one, two, three] = [sentence(40, 'alpha'), sentence(40, 'beta'), sentence(40, 'gamma')]
    assert.deepEqual(app.splitAtSentences(`${one} ${two} ${three}`), [`${one} ${two}`, three])
    const question = `${sentence(50, 'why').replace(/\.$/, '?')} ${sentence(50, 'because')}`
    assert.deepEqual(app.splitAtSentences(question), [sentence(50, 'why').replace(/\.$/, '?'), sentence(50, 'because')])
    const short = 'It cost 3.5 million dollars. That was a lot.'
    assert.deepEqual(app.splitAtSentences(short), [short])
  } finally { cleanup() }
})

test('only long paragraphs the old cut changed get a new hash, so only they are spoken again', () => {
  const { app, cleanup } = voiceText()
  try {
    const plain = `${sentence(40, 'alpha')} ${sentence(40, 'beta')} ${sentence(40, 'gamma')}`
    const script = app.parseScript(['## Chapter 1', '<!-- p01 -->', DOTTED, '<!-- p02 -->', plain, '<!-- p03 -->', 'It cost 3.5 million dollars.'].join('\n'))
    const [dotted, long, short] = script.paragraphs
    const textHash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16)
    assert.equal(dotted.pieces.join(' '), dotted.text)
    assert.notEqual(dotted.hash, textHash(dotted.text), 'a take made with the old cut is spoken again')
    assert.equal(long.hash, textHash(long.text), 'a long paragraph the old cut spoke correctly keeps its take')
    assert.equal(short.hash, textHash(short.text), 'a paragraph spoken in one piece keeps its take')
  } finally { cleanup() }
})

test('a long paragraph is never cut right after an initial, a dotted acronym or a title before a name', () => {
  const { app, cleanup } = voiceText()
  try {
    const filler = (count, word) => Array.from({ length: count }, () => word).join(' ')
    for (const name of ['the U.S. Senate', 'Mr. Smith', 'Dr. Patel', 'J. Edgar Hoover']) {
      const text = `${filler(70, 'alpha')} ${name} ${filler(30, 'beta')} end. ${filler(10, 'gamma')} end.`
      const pieces = app.splitAtSentences(text)
      assert.equal(pieces.join(' '), text)
      assert.ok(pieces.length > 1, name)
      for (const piece of pieces) assert.doesNotMatch(piece, /(?:U\.S\.|Mr\.|Dr\.|\bJ\.)$/, `${name}: a piece ends inside the name`)
    }
  } finally { cleanup() }
})

test('a long paragraph the old cut shortened (a lone "." or "!" after a sentence) is spoken again too', () => {
  const { app, cleanup } = voiceText()
  try {
    const textHash = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16)
    const long = (middle) => `${sentence(40, 'alpha')} ${middle} ${sentence(40, 'beta')}`
    for (const middle of ['Wait . . . what happened next?', 'Really ? ! No.', 'It ended. … And then?']) {
      const [paragraph] = app.parseScript(['<!-- p01 -->', long(middle)].join('\n')).paragraphs
      assert.equal(paragraph.pieces.join(' '), paragraph.text, middle)
      assert.notEqual(paragraph.hash, textHash(paragraph.text), `${middle}: its old take is spoken again`)
    }
  } finally { cleanup() }
})

// BUG-120: for a line that is not in Latin letters the engine's check answers `match: null` ("could
// not compare") where it used to answer a false 1.0. That is "not checked", not a Whisper failure.
test('a check that could not compare the line is read as not checked, not as a failure (BUG-120)', (t) => {
  const { dir, cleanup } = tempDir('bridgeclip-voice-check-')
  t.after(cleanup)
  const { readCheckAnswer } = loadMain(`export { readCheckAnswer } from './src/main/longform/voice/python'`, { electron: fakeElectron(dir).electron })
  assert.deepEqual({ ...readCheckAnswer(0, { heard: 'नमस्ते', match: null, heardWords: 0, textWords: 0 }) }, { kind: 'not-comparable' })
  assert.deepEqual({ ...readCheckAnswer(0, { heard: 'the cat sat', match: 0.931 }) }, { kind: 'match', match: 0.931, heard: 'the cat sat', speech: null })
  assert.deepEqual({ ...readCheckAnswer(0, { match: 1 }) }, { kind: 'match', match: 1, heard: null, speech: null })
  assert.equal(readCheckAnswer(1, { error: 'no model' }).kind, 'failed')
  assert.equal(readCheckAnswer(1, { match: null }).kind, 'failed', 'a failed run is a failure whatever it printed')
  assert.equal(readCheckAnswer(0, undefined).kind, 'failed')
  assert.equal(readCheckAnswer(0, { heard: 'x' }).kind, 'failed')
})

test('signs stay with their number in the word list, and the text to speak and its hash are as before (BUG-245)', () => {
  const { app, cleanup } = voiceText()
  try {
    const script = app.parseScript(['## One', '<!-- p01 -->', 'It fell 96%, to $5 million (from −5° or -3), “not 40” — ok?'].join('\n'))
    const [p] = script.paragraphs
    assert.deepEqual(p.words, ['It', 'fell', '96%', 'to', '$5', 'million', 'from', '−5°', 'or', '-3', 'not', '40', '—', 'ok'])
    assert.equal(p.text, 'It fell 96 percent, to $5 million (from −5 degrees or -3), not 40 — ok?')
    assert.equal(p.hash, createHash('sha256').update(p.text).digest('hex').slice(0, 16), 'a finished narration doesn’t go out of date')
    assert.deepEqual(p.written, ['It', 'fell', '96%,', 'to', '$5', 'million', '(from', '−5°', 'or', '-3),', 'not', '40', '—', 'ok?'])
    assert.equal(p.written.length, p.words.length, 'one for one (BUG-260)')
    assert.deepEqual(app.spokenWords('well-known 3-5 people’s, "x" #7'), ['well-known', '3-5', 'people’s', 'x', '7'])
  } finally { cleanup() }
})

test('the writer’s [NEEDS SOURCE] mark is never spoken, and its paragraphs are named (BUG-244)', () => {
  const { app, cleanup } = voiceText()
  try {
    const script = app.parseScript(['## One', '<!-- p01 -->', 'A fact. [NEEDS SOURCE]', '<!-- p02 -->', 'Another. [C1]', '> visual: [NEEDS SOURCE] a map', '<!-- p03 -->', 'Third [needs source: the year].'].join('\n'))
    assert.deepEqual(script.paragraphs[0].words, ['A', 'fact'])
    assert.doesNotMatch(script.paragraphs.map((p) => p.text).join(' '), /source/i)
    assert.deepEqual(script.unsourced, ['p01', 'p03'])
  } finally { cleanup() }
})

test('the pause check measures between the found words, not from a stray sound before them (BUG-259)', () => {
  const { dir, cleanup } = tempDir('bridgeclip-voice-pause-')
  try {
    const app = loadMain("export * from './src/main/longform/voice/audio'", { electron: fakeElectron(dir).electron })
    const rate = 24000
    const part = (seconds, loud) => Array.from({ length: seconds * rate }, (_, i) => loud ? 0.3 * Math.sin(i * 0.06) : 0)
    const take = Float32Array.from([...part(0.2, true), ...part(1, false), ...part(2, true)])
    assert.ok(app.measureSamples(take, rate).longestPause > 0.9, 'the whole take has the quiet second in it')
    assert.ok(app.longestPause(take, rate, 1.2, 3.2) < 0.1)
    const paused = Float32Array.from([...part(1, true), ...part(1, false), ...part(1, true)])
    assert.ok(app.longestPause(paused, rate, 0, 3) > 0.9, 'a pause between the words still counts')
  } finally { cleanup() }
})
