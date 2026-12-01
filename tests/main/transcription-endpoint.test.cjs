'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron, ROOT } = require('../zernio/support/load-main.cjs')

// Speech to text → Your endpoint: the person's own OpenAI-compatible transcription service, and its
// Test, which checks that every word of a short spoken clip comes back with its own start and end time.

const base = tempDir('bridgeclip-endpoint-base-')
test.after(() => base.cleanup())
const endpoint = loadMain("export * from './src/main/transcription-endpoint'", { electron: fakeElectron(base.dir).electron })
const providers = loadMain("export * from './src/shared/providers'")
const gates = loadMain("export * from './src/main/job-gates'")
const { testTranscriptionEndpoint, transcribeWithEndpoint, SPEECH_CHECK_TEXT } = endpoint

const SAMPLE = Buffer.from('RIFF fake wav for the fake fetch')
const SETTINGS = { transcriptionEndpointUrl: 'https://api.example.com/v1', transcriptionEndpointApiKey: 'sk-secret-123', transcriptionEndpointModel: 'whisper-1' }
const settings = (patch = {}) => ({ ...SETTINGS, ...patch })

/** The test sentence as a Whisper server times it: about a quarter second per word. */
function timedSentence(text = SPEECH_CHECK_TEXT) {
  return text.split(' ').map((word, index) => ({ word, start: +(0.2 + index * 0.26).toFixed(2), end: +(0.2 + index * 0.26 + 0.22).toFixed(2) }))
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function fakeFetch(reply) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url, init })
    if (reply instanceof Error) throw reply
    return typeof reply === 'function' ? reply() : reply
  }
  fn.calls = calls
  return fn
}
const run = (patch, reply) => {
  const fetch = fakeFetch(reply)
  return testTranscriptionEndpoint(settings(patch), { fetch, sample: SAMPLE }).then((result) => ({ result, fetch }))
}
const states = (result) => Object.fromEntries(result.checks.map((check) => [check.id, check.state]))

test('a model that times every word passes, and the request asks for word timestamps with the key', async () => {
  const { result, fetch } = await run({}, json({ text: SPEECH_CHECK_TEXT, language: 'en', words: timedSentence() }))
  assert.equal(result.ok, true)
  assert.match(result.message, /Word-by-word timing works: 20 words timed/)
  assert.deepEqual(states(result), { server: 'ok', key: 'ok', model: 'ok', words: 'ok', heard: 'ok' })
  assert.equal(result.words.length, 20)
  assert.deepEqual(result.words[0], { word: 'This', start: 0.2, end: 0.42 })
  assert.equal(result.subject, 'endpoint|https://api.example.com/v1|whisper-1')

  const { url, init } = fetch.calls[0]
  assert.equal(url, 'https://api.example.com/v1/audio/transcriptions')
  assert.equal(init.method, 'POST')
  assert.equal(init.redirect, 'error', 'a redirect must not carry the key and audio elsewhere')
  assert.equal(init.headers.Authorization, 'Bearer sk-secret-123')
  const form = init.body
  assert.equal(form.get('model'), 'whisper-1')
  assert.equal(form.get('response_format'), 'verbose_json')
  assert.deepEqual(form.getAll('timestamp_granularities[]'), ['word', 'segment'])
  assert.equal(form.get('language'), 'en')
  assert.equal(form.get('file').size, SAMPLE.length)
  // The key never comes back to the page.
  assert.doesNotMatch(JSON.stringify(result), /sk-secret-123/)
})

test('words a server only puts inside segments count, and no key sends no Authorization', async () => {
  const segments = [{ text: 'first', words: timedSentence().slice(0, 8) }, { text: 'second', words: timedSentence().slice(8) }]
  const { result, fetch } = await run({ transcriptionEndpointApiKey: '' }, json({ text: SPEECH_CHECK_TEXT, segments }))
  assert.equal(result.ok, true)
  assert.equal(result.words.length, 20)
  assert.match(result.checks.find((check) => check.id === 'key').message, /No key sent/)
  assert.equal(fetch.calls[0].init.headers.Authorization, undefined)
})

test('text without word timings fails the word-timing check, with advice', async () => {
  const { result } = await run({}, json({ text: SPEECH_CHECK_TEXT }))
  assert.equal(result.ok, false)
  assert.deepEqual(states(result), { server: 'ok', key: 'ok', model: 'ok', words: 'failed' })
  assert.match(result.message, /no word timings.*whisper-1/)
})

test('timings out of order, backwards or past the clip fail', async () => {
  for (const words of [
    [{ word: 'b', start: 2, end: 2.3 }, { word: 'a', start: 0.5, end: 0.8 }],
    [{ word: 'a', start: 1, end: 0.5 }],
    [{ word: 'a', start: 1, end: 9 }],
    [{ word: 'a', start: 'soon', end: 1 }]
  ]) {
    const { result } = await run({}, json({ text: 'a b', words }))
    assert.equal(result.ok, false)
    assert.equal(states(result).words, 'failed', JSON.stringify(words))
  }
})

test('a model that mishears the sentence still passes on timings, with a warning', async () => {
  const words = timedSentence('Lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua enim')
  const { result } = await run({}, json({ text: 'Lorem ipsum', words }))
  assert.equal(result.ok, true)
  assert.equal(states(result).heard, 'warning')
  assert.match(result.checks.find((check) => check.id === 'heard').message, /only 0 of the 20 words/)
})

test('timings that aren’t really per word fail: whole phrases, one shared time, too few words, no lengths', async () => {
  const sentences = [
    { word: 'This is a short test of word timings.', start: 0, end: 2.3 },
    { word: 'Every word should come back with its own start and end time.', start: 2.9, end: 5.6 }
  ]
  let { result } = await run({}, json({ text: SPEECH_CHECK_TEXT, words: sentences }))
  assert.equal(states(result).words, 'failed')
  assert.match(result.message, /whole phrases/)

  ;({ result } = await run({}, json({ text: SPEECH_CHECK_TEXT, words: timedSentence().map((w) => ({ ...w, start: 0, end: 0 })) })))
  assert.equal(states(result).words, 'failed')
  assert.match(result.message, /nearly the same time/)

  ;({ result } = await run({}, json({ text: SPEECH_CHECK_TEXT, words: timedSentence().slice(0, 9) })))
  assert.match(result.message, /only 9 words/)

  ;({ result } = await run({}, json({ text: SPEECH_CHECK_TEXT, words: timedSentence().map((w) => ({ ...w, end: w.start })) })))
  assert.match(result.message, /no length/)

  // Blank entries are skipped (as the engine skips them), and shown words are cut to letters and punctuation.
  const words = [{ word: ' ', start: 0, end: 0.1 }, ...timedSentence().map((w, i) => (i === 0 ? { ...w, word: 'This<script>' } : w))]
  ;({ result } = await run({}, json({ text: SPEECH_CHECK_TEXT, words })))
  assert.equal(result.ok, true)
  assert.equal(result.words[0].word, 'Thisscript')
})

test('an unreachable server, a refused key, a wrong path, a refused model and odd replies each say what failed', async () => {
  let { result } = await run({}, new TypeError('fetch failed'))
  assert.deepEqual(states(result), { server: 'failed' })
  assert.match(result.message, /Nothing answered at this address/)

  ;({ result } = await run({}, Object.assign(new Error('timeout'), { name: 'TimeoutError' })))
  assert.match(result.message, /within 2 minutes/)

  // A server that refuses before reading the upload drops the connection: not "nothing answered".
  ;({ result } = await run({}, new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })))
  assert.deepEqual(states(result), { server: 'warning' })
  assert.match(result.message, /cut the connection.*refused the key/)

  ;({ result } = await run({}, json({ error: 'bad key sk-secret-123' }, 401)))
  assert.deepEqual(states(result), { server: 'ok', key: 'failed' })
  assert.doesNotMatch(JSON.stringify(result), /sk-secret-123/)

  ;({ result } = await run({}, json({}, 404)))
  assert.deepEqual(states(result), { server: 'failed' })
  assert.match(result.message, /api\.example\.com\/v1\/audio\/transcriptions.*\/v1/)

  ;({ result } = await run({}, json({ error: { message: 'response_format verbose_json is not supported' } }, 400)))
  assert.deepEqual(states(result), { server: 'ok', key: 'ok', model: 'failed' })
  assert.match(result.message, /whisper-1.*word timestamps/)
  assert.doesNotMatch(result.message, /not supported/, 'provider text never reaches the page')

  ;({ result } = await run({}, new Response('<html>hi</html>', { status: 200 })))
  assert.equal(states(result).model, 'failed')

  ;({ result } = await run({}, json({}, 429)))
  assert.match(result.message, /limiting requests/)
})

test('nothing is sent until the URL and model are set and valid', async () => {
  for (const patch of [{ transcriptionEndpointUrl: '' }, { transcriptionEndpointModel: '' }, { transcriptionEndpointUrl: 'http://api.example.com/v1' }, { transcriptionEndpointModel: 'two words' }]) {
    const { result, fetch } = await run(patch, json({}))
    assert.equal(result.ok, false)
    assert.equal(fetch.calls.length, 0, JSON.stringify(patch))
  }
})

test('the bundled test clip is a 6-second, 16 kHz mono WAV', () => {
  const wav = fs.readFileSync(path.join(ROOT, 'engine', 'assets', 'speech-check.wav'))
  assert.equal(wav.toString('latin1', 0, 4), 'RIFF')
  assert.equal(wav.toString('latin1', 8, 12), 'WAVE')
  assert.equal(wav.readUInt16LE(22), 1, 'mono')
  assert.equal(wav.readUInt32LE(24), 16000)
  const seconds = (wav.length - 44) / (16000 * 2)
  assert.ok(seconds > 5.5 && seconds < 6.5, String(seconds))
})

test('titles and captions: a WAV part goes to the endpoint as plain text, with the key', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-endpoint-')
  const seen = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.setEncoding('latin1')
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ text: 'Hello from the endpoint.' }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const file = path.join(dir, 'speech.wav')
    fs.writeFileSync(file, SAMPLE)
    const url = `http://127.0.0.1:${server.address().port}/v1`
    assert.equal(await transcribeWithEndpoint(settings({ transcriptionEndpointUrl: url }), file), 'Hello from the endpoint.')
    assert.equal(seen[0].url, '/v1/audio/transcriptions')
    assert.equal(seen[0].auth, 'Bearer sk-secret-123')
    assert.match(seen[0].body, /name="response_format"\r\n\r\njson\r\n/)
    await assert.rejects(transcribeWithEndpoint(settings({ transcriptionEndpointUrl: '' }), file), /transcription endpoint isn’t set up/)
  } finally {
    server.close()
    cleanup()
  }
})

test('setup checks: Your endpoint needs a URL and a model; the key is optional', () => {
  const base = {
    aiProvider: 'openrouter', openrouterConfigured: true, geminiConfigured: false, openaiCompatibleUrl: '', openaiCompatibleModel: '',
    transcriptionSource: 'endpoint', localWhisperMode: 'builtin', localWhisperUrl: '', transcriptionEndpointUrl: '', transcriptionEndpointModel: ''
  }
  assert.equal(providers.transcriptionReady(base), false)
  assert.deepEqual(providers.setupGaps(base).map((gap) => gap.id), ['transcription-endpoint'])
  assert.match(providers.metadataWriterGap(base), /transcription endpoint’s URL and model/)
  const ready = { ...base, transcriptionEndpointUrl: 'https://api.example.com/v1', transcriptionEndpointModel: 'whisper-1' }
  assert.equal(providers.transcriptionReady(ready), true)
  assert.deepEqual(providers.setupGaps(ready), [])
  assert.equal(providers.metadataWriterGap(ready), null)
  // Choosing another AI provider without an OpenRouter key leaves Your endpoint alone.
  assert.deepEqual(providers.aiProviderChange('gemini', { openrouterConfigured: false, transcriptionSource: 'endpoint' }), { aiProvider: 'gemini' })

  const job = {
    aiProvider: 'gemini', openrouterApiKey: '', geminiApiKey: 'AIza', openaiCompatibleUrl: '', openaiCompatibleModel: '', openaiCompatibleVision: 'off',
    claudePlanVision: 'off', transcriptionSource: 'endpoint', localWhisperMode: 'builtin', localWhisperUrl: ''
  }
  assert.equal(gates.gateJobStart(job, {}).missing, 'transcription-endpoint')
  assert.equal(gates.gateJobStart({ ...job, transcriptionEndpointUrl: 'https://api.example.com/v1', transcriptionEndpointModel: 'whisper-1' }, {}).ok, true)
  // A run continuing from a saved transcript doesn't need it.
  assert.equal(gates.gateJobStart(job, {}, { transcribes: false }).ok, true)
})

/** The settings store on a temp user-data folder, with a visible fake keychain. */
function openStore() {
  const { dir, cleanup } = tempDir('bridgeclip-endpoint-settings-')
  const { electron } = fakeElectron(dir)
  const store = loadMain("export * from './src/main/settings-store'", { electron })
  return { store, cleanup, raw: () => JSON.parse(fs.readFileSync(path.join(dir, 'userData', 'settings.json'), 'utf8')) }
}

test('settings: the URL and model save, the key is stored encrypted and never shown, and moving servers drops it', () => {
  const t = openStore()
  try {
    // A key pasted before any URL is kept when the first URL is saved.
    let pub = t.store.replaceApiKey('transcriptionEndpointApiKey', 'sk-early')
    pub = t.store.savePublicSettings({ transcriptionSource: 'endpoint', transcriptionEndpointUrl: 'https://api.example.com/v1/', transcriptionEndpointModel: 'whisper-1' })
    assert.equal(pub.transcriptionEndpointUrl, 'https://api.example.com/v1')
    assert.equal(pub.transcriptionEndpointConfigured, true)
    assert.equal(t.store.loadSettings().transcriptionEndpointApiKey, 'sk-early')
    pub = t.store.replaceApiKey('transcriptionEndpointApiKey', ' sk-secret-123 ')
    assert.equal(pub.transcriptionEndpointConfigured, true)
    assert.doesNotMatch(JSON.stringify(pub), /sk-secret-123/)
    const raw = t.raw()
    assert.equal(raw.transcriptionEndpointApiKey.scheme, 'safeStorage')
    assert.doesNotMatch(JSON.stringify(raw), /sk-secret-123/)
    assert.equal(t.store.loadSettings().transcriptionEndpointApiKey, 'sk-secret-123')

    let env = t.store.getSettingsForBridge(t.store.loadSettings())
    assert.equal(env.TRANSCRIPTION_SOURCE, 'endpoint')
    assert.equal(env.TRANSCRIPTION_ENDPOINT_URL, 'https://api.example.com/v1')
    assert.equal(env.TRANSCRIPTION_ENDPOINT_API_KEY, 'sk-secret-123')
    assert.equal(env.TRANSCRIPTION_ENDPOINT_MODEL, 'whisper-1')
    // The OpenRouter key isn't sent for transcription it doesn't do.
    t.store.replaceApiKey('openrouterApiKey', 'sk-or-1')
    t.store.savePublicSettings({ aiProvider: 'gemini' })
    assert.equal(t.store.getSettingsForBridge(t.store.loadSettings()).OPENROUTER_API_KEY, '')

    // Same server, another path: the key stays. Another server: it goes.
    t.store.savePublicSettings({ transcriptionEndpointUrl: 'https://api.example.com/openai/v1' })
    assert.equal(t.store.loadSettings().transcriptionEndpointApiKey, 'sk-secret-123')
    t.store.savePublicSettings({ transcriptionEndpointUrl: 'https://other.example.net/v1' })
    assert.equal(t.store.loadSettings().transcriptionEndpointApiKey, '')

    // A save that carries the same URL (every page save does) leaves the key alone.
    t.store.replaceApiKey('transcriptionEndpointApiKey', 'sk-other')
    t.store.savePublicSettings({ transcriptionEndpointUrl: 'https://other.example.net/v1', customVocabulary: 'x' })
    assert.equal(t.store.loadSettings().transcriptionEndpointApiKey, 'sk-other')

    // Plain http outside your own network is refused; a local server is fine.
    assert.throws(() => t.store.savePublicSettings({ transcriptionEndpointUrl: 'http://api.example.com/v1' }), /Transcription endpoint URL: Use https/)
    t.store.savePublicSettings({ transcriptionEndpointUrl: 'http://127.0.0.1:8000/v1' })

    // Another source sends none of it to the engine.
    t.store.savePublicSettings({ transcriptionSource: 'local' })
    env = t.store.getSettingsForBridge(t.store.loadSettings())
    assert.equal(env.TRANSCRIPTION_ENDPOINT_URL, '')
    assert.equal(env.TRANSCRIPTION_ENDPOINT_API_KEY, '')
  } finally { t.cleanup() }
})
