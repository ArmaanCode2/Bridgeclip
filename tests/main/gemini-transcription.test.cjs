'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron, ROOT } = require('../zernio/support/load-main.cjs')

// Speech to text → Gemini: Google's transcription model through the Gemini Interactions API, with the
// Gemini key. Every request here goes to an injected fake fetch; none can reach Google.

const base = tempDir('bridgeclip-gemini-base-')
test.after(() => base.cleanup())
const gemini = loadMain("export * from './src/main/gemini-transcription'", { electron: fakeElectron(base.dir).electron })
const providers = loadMain("export * from './src/shared/providers'")
const gates = loadMain("export * from './src/main/job-gates'")
const { SPEECH_CHECK_TEXT } = loadMain("export * from './src/main/transcription-endpoint'", { electron: fakeElectron(base.dir).electron })
const FIXTURE = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/gemini/transcribe-request.json'), 'utf8'))

const SAMPLE = Buffer.from('RIFF fake wav for the fake fetch')
const SETTINGS = { geminiApiKey: 'AIza-secret-123', geminiTranscriptionModel: 'gemini-transcribe-1', customVocabulary: '' }
const settings = (patch = {}) => ({ ...SETTINGS, ...patch })
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** A completed interaction whose words are the test sentence, about a quarter second each. */
function sentenceReply(text = SPEECH_CHECK_TEXT, { punctuation = false, timed = true } = {}) {
  const words = text.split(' ')
  return {
    id: 'interactions/1', status: 'completed',
    steps: [{ type: 'model_output', content: [{ type: 'text', text, annotations: words.map((word, index) => ({
      type: 'word_info',
      text: punctuation ? word : word.replace(/[.,!?]$/, ''),
      ...(timed ? { start_offset: `${(0.2 + index * 0.26).toFixed(3)}s`, end_offset: `${(0.42 + index * 0.26).toFixed(3)}s` } : {}),
      speaker: 'spk_0'
    })) }] }]
  }
}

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
  return gemini.testGeminiTranscription(settings(patch), { fetch, sample: SAMPLE }).then((result) => ({ result, fetch }))
}
const states = (result) => Object.fromEntries(result.checks.map((check) => [check.id, check.state]))
const failure = (status, code) => json({ error: { code, message: 'provider text that must never be shown' } }, status)

test('main builds the same Gemini request as the engine', () => {
  const given = FIXTURE.input
  assert.deepEqual(gemini.geminiTranscriptionBody(given.audio, given.model, given.language, given.vocabulary, { words: given.words, diarize: given.diarize }), FIXTURE.body)
  const plain = FIXTURE.plainInput
  assert.deepEqual(gemini.geminiTranscriptionBody(plain.audio, plain.model, plain.language, plain.vocabulary, { words: plain.words, diarize: plain.diarize }), FIXTURE.plainBody)
})

test('the Test sends the spoken clip to the Interactions API with the key in its header, and passes when every word is timed', async () => {
  const { result, fetch } = await run({}, json(sentenceReply()))
  assert.equal(result.ok, true)
  assert.match(result.message, /Word-by-word timing works: 20 words timed/)
  assert.deepEqual(states(result), { server: 'ok', key: 'ok', model: 'ok', words: 'ok', heard: 'ok' })
  assert.deepEqual(result.words[0], { word: 'This', start: 0.2, end: 0.42 })
  assert.equal(result.subject, 'gemini|gemini-transcribe-1')

  const { url, init } = fetch.calls[0]
  assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/interactions')
  assert.equal(init.method, 'POST')
  assert.equal(init.redirect, 'error', 'a redirect must not carry the key and audio elsewhere')
  assert.equal(init.headers['x-goog-api-key'], 'AIza-secret-123')
  assert.equal(init.headers.Authorization, undefined)
  const body = JSON.parse(init.body)
  assert.equal(body.model, 'gemini-transcribe-1')
  assert.deepEqual(body.input, [{ type: 'audio', data: SAMPLE.toString('base64'), mime_type: 'audio/wav' }])
  // Clip jobs ask for speakers, so the Test does too.
  assert.deepEqual(body.generation_config.transcription_config.mode, { type: 'verbatim', timestamp_granularities: ['word'], diarization_mode: 'speaker' })
  assert.deepEqual(body.generation_config.transcription_config.language_codes, ['en'])
})

test('if Gemini refuses speakers, the Test sends the clip again without them and says jobs will too', async () => {
  const replies = [failure(400, 'invalid_request'), json(sentenceReply())]
  const fetch = fakeFetch(() => replies.shift())
  const result = await gemini.testGeminiTranscription(settings(), { fetch, sample: SAMPLE })
  assert.equal(result.ok, true)
  assert.equal(fetch.calls.length, 2)
  assert.equal(JSON.parse(fetch.calls[1].init.body).generation_config.transcription_config.mode.diarization_mode, undefined)
  assert.equal(states(result).model, 'warning')
  assert.match(result.checks.find((check) => check.id === 'model').message, /without speakers/)
})

test('a first word at zero may come without its start (Google leaves out a zero time)', async () => {
  const reply = sentenceReply()
  const words = reply.steps[0].content[0].annotations
  words[0].start_offset = null
  const { result } = await run({}, json(reply))
  assert.equal(result.ok, true)
  assert.deepEqual(result.words[0], { word: 'This', start: 0, end: 0.42 })
})

test('the Test says when Gemini gives words without punctuation, since sentence ends steer captions and cuts', async () => {
  const withMarks = await run({}, json(sentenceReply(SPEECH_CHECK_TEXT, { punctuation: true })))
  assert.equal(withMarks.result.checks.find((check) => check.id === 'words').message.includes('punctuation'), false)
  const bare = await run({}, json(sentenceReply()))
  assert.equal(bare.result.ok, true)
  assert.match(bare.result.checks.find((check) => check.id === 'words').message, /punctuation comes from the transcript text/)
})

test('a refused key, a missing model, a used-up quota, rate limiting and odd replies each say what failed, never Google’s text', async () => {
  const cases = [
    [failure(401, 'authentication'), { key: 'failed' }, /Gemini refused the API key/],
    [failure(403, 'permission_denied'), { key: 'failed' }, /Gemini refused the API key/],
    [failure(404, 'model_not_found'), { model: 'failed' }, /Gemini has no model called gemini-transcribe-1/],
    [failure(429, 'quota_exceeded'), { model: 'failed' }, /quota or credit is used up/],
    [failure(402, 'payment_required'), { model: 'failed' }, /quota or credit is used up/],
    [failure(429, 'rate_limit_exceeded'), { model: 'failed' }, /limiting requests right now/],
    [failure(400, 'invalid_request'), { model: 'failed' }, /refused the request for gemini-transcribe-1/],
    [failure(500, 'api_error'), { model: 'failed' }, /Gemini answered HTTP 500/],
    [json({ status: 'failed', steps: [] }), { model: 'failed' }, /wasn’t a transcript BridgeClip can read/],
    [json(sentenceReply(SPEECH_CHECK_TEXT, { timed: false })), { words: 'failed' }, /no word timings/],
    [new TypeError('fetch failed'), { server: 'failed' }, /Gemini could not be reached/]
  ]
  for (const [reply, expected, message] of cases) {
    const { result } = await run({}, reply)
    assert.equal(result.ok, false, String(message))
    assert.match(result.message, message)
    assert.doesNotMatch(JSON.stringify(result), /provider text/)
    for (const [id, state] of Object.entries(expected)) assert.equal(states(result)[id], state, `${message}: ${id}`)
  }
})

test('nothing is sent without a Gemini key or with an unusable model name', async () => {
  for (const patch of [{ geminiApiKey: '' }, { geminiTranscriptionModel: 'bad model name' }]) {
    const { result, fetch } = await run(patch, json(sentenceReply()))
    assert.equal(result.ok, false)
    assert.equal(fetch.calls.length, 0)
  }
})

test('titles and captions: a WAV part goes to Gemini for plain text, with the key, and failures say Gemini', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-gemini-')
  try {
    const file = path.join(dir, 'speech.wav')
    fs.writeFileSync(file, SAMPLE)
    const fetch = fakeFetch(json(sentenceReply('Hello from Gemini.', { punctuation: true })))
    assert.equal(await gemini.transcribeWithGemini(settings({ customVocabulary: 'BridgeClip' }), file, { fetch }), 'Hello from Gemini.')
    const body = JSON.parse(fetch.calls[0].init.body)
    assert.deepEqual(body.generation_config.transcription_config.mode, { type: 'verbatim' })
    assert.deepEqual(body.generation_config.transcription_config.custom_vocabulary, ['BridgeClip'])
    assert.equal(fetch.calls[0].init.headers['x-goog-api-key'], 'AIza-secret-123')
    await assert.rejects(gemini.transcribeWithGemini(settings(), file, { fetch: fakeFetch(failure(401, 'authentication')) }), /Gemini refused the API key/)
    await assert.rejects(gemini.transcribeWithGemini(settings(), file, { fetch: fakeFetch(failure(429, 'quota_exceeded')) }), /Gemini’s quota or credit is used up/)
    await assert.rejects(gemini.transcribeWithGemini(settings({ geminiApiKey: '' }), file, { fetch }), /Add your Gemini API key/)
  } finally { cleanup() }
})

const FFMPEG = fs.existsSync(path.join(ROOT, 'engine-bin/ffmpeg')) ? path.join(ROOT, 'engine-bin/ffmpeg') : 'ffmpeg'

test('titles and captions for a real clip go through Gemini, and its failures reach the person as they are', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-gemini-clip-')
  const oldFetch = global.fetch
  const sent = []
  try {
    const api = loadMain("export * from './src/main/automation-metadata'; export * as settings from './src/main/settings-store'", { electron: fakeElectron(dir).electron })
    const file = path.join(dir, 'clip.mp4')
    require('node:child_process').execFileSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x64:d=0.5', '-f', 'lavfi', '-i', 'sine=duration=0.5', '-shortest', '-c:v', 'mpeg4', '-c:a', 'aac', file])
    api.settings.savePublicSettings({ transcriptionSource: 'gemini' })
    // Every request goes to this fake; none can reach Google.
    let reply = json(sentenceReply('Hello from Gemini.', { punctuation: true }))
    global.fetch = async (url, init) => { sent.push({ url, init }); return reply }
    await assert.rejects(api.transcribeAutomationClip(file), /Add your Gemini API key/)
    assert.equal(sent.length, 0)
    api.settings.replaceApiKey('geminiApiKey', 'AIza-clip')
    assert.equal(await api.transcribeAutomationClip(file), 'Hello from Gemini.')
    assert.equal(sent[0].url, 'https://generativelanguage.googleapis.com/v1beta/interactions')
    assert.equal(sent[0].init.headers['x-goog-api-key'], 'AIza-clip')
    reply = failure(429, 'quota_exceeded')
    await assert.rejects(api.transcribeAutomationClip(file), /Gemini’s quota or credit is used up/)
  } finally { global.fetch = oldFetch; cleanup() }
})

test('the test result is about the Gemini model, not an endpoint', () => {
  assert.equal(providers.transcriptionTestSubject({ transcriptionSource: 'gemini', geminiTranscriptionModel: ' gemini-transcribe-1 ', transcriptionEndpointUrl: 'https://x.example/v1', transcriptionEndpointModel: 'whisper-1' }),
    'gemini|gemini-transcribe-1')
  assert.equal(providers.transcriptionTestSubject({ transcriptionSource: 'endpoint', geminiTranscriptionModel: 'gemini-transcribe-1', transcriptionEndpointUrl: 'https://x.example/v1', transcriptionEndpointModel: 'whisper-1' }),
    'endpoint|https://x.example/v1|whisper-1')
  assert.equal(providers.DEFAULT_GEMINI_TRANSCRIPTION_MODEL, 'gemini-transcribe-1')
  assert.ok(providers.TRANSCRIPTION_SOURCES.includes('gemini'))
})

test('setup checks: Gemini transcription needs the Gemini key, reported once', () => {
  const input = {
    aiProvider: 'openrouter', openrouterConfigured: true, geminiConfigured: false, openaiCompatibleUrl: '', openaiCompatibleModel: '',
    transcriptionSource: 'gemini', localWhisperMode: 'builtin', localWhisperUrl: '', transcriptionEndpointUrl: '', transcriptionEndpointModel: ''
  }
  assert.equal(providers.transcriptionReady(input), false)
  assert.deepEqual(providers.setupGaps(input).map((gap) => gap.id), ['gemini-key'])
  assert.match(providers.setupGaps(input)[0].message, /Gemini transcription uses your Google Gemini API key/)
  assert.match(providers.metadataWriterGap(input), /Gemini API key/)
  // Gemini also picking clips: one gap for the one key.
  assert.deepEqual(providers.setupGaps({ ...input, aiProvider: 'gemini' }).map((gap) => gap.id), ['gemini-key'])
  const ready = { ...input, geminiConfigured: true }
  assert.equal(providers.transcriptionReady(ready), true)
  assert.deepEqual(providers.setupGaps(ready), [])
  assert.equal(providers.metadataWriterGap(ready), null)
  // Choosing another AI provider without an OpenRouter key leaves Gemini transcription alone.
  assert.deepEqual(providers.aiProviderChange('claude-plan', { openrouterConfigured: false, transcriptionSource: 'gemini' }), { aiProvider: 'claude-plan' })

  const job = {
    aiProvider: 'openrouter', openrouterApiKey: 'sk-or', geminiApiKey: '', openaiCompatibleUrl: '', openaiCompatibleModel: '', openaiCompatibleVision: 'off',
    claudePlanVision: 'off', transcriptionSource: 'gemini', localWhisperMode: 'builtin', localWhisperUrl: ''
  }
  assert.equal(gates.gateJobStart(job, {}).missing, 'gemini-key')
  assert.equal(gates.gateJobStart({ ...job, geminiApiKey: 'AIza' }, {}).ok, true)
  assert.equal(gates.gateJobStart(job, {}, { transcribes: false }).ok, true)
})

/** The settings store on a temp user-data folder, with a visible fake keychain. */
function openStore() {
  const { dir, cleanup } = tempDir('bridgeclip-gemini-settings-')
  const { electron } = fakeElectron(dir)
  const store = loadMain("export * from './src/main/settings-store'", { electron })
  return { store, cleanup, raw: () => JSON.parse(fs.readFileSync(path.join(dir, 'userData', 'settings.json'), 'utf8')) }
}

test('settings: the Gemini transcription model saves with a default, and the engine gets the key only when Gemini is used', () => {
  const t = openStore()
  try {
    let pub = t.store.publicSettings(t.store.loadSettings())
    assert.equal(pub.geminiTranscriptionModel, 'gemini-transcribe-1')
    t.store.replaceApiKey('geminiApiKey', 'AIza-secret-123')
    t.store.replaceApiKey('openrouterApiKey', 'sk-or-1')
    pub = t.store.savePublicSettings({ transcriptionSource: 'gemini', geminiTranscriptionModel: ' gemini-3.5-transcribe ' })
    assert.equal(pub.transcriptionSource, 'gemini')
    assert.equal(pub.geminiTranscriptionModel, 'gemini-3.5-transcribe')
    assert.equal(t.raw().geminiTranscriptionModel, 'gemini-3.5-transcribe')
    assert.doesNotMatch(JSON.stringify(pub), /AIza-secret-123/)

    // OpenRouter picks the clips, Gemini transcribes: both keys go, each for its own job.
    let env = t.store.getSettingsForBridge(t.store.loadSettings())
    assert.equal(env.TRANSCRIPTION_SOURCE, 'gemini')
    assert.equal(env.GEMINI_API_KEY, 'AIza-secret-123')
    assert.equal(env.GEMINI_TRANSCRIPTION_MODEL, 'gemini-3.5-transcribe')
    assert.equal(env.OPENROUTER_API_KEY, 'sk-or-1')
    assert.equal(env.TRANSCRIPTION_ENDPOINT_URL, '')

    // Gemini for both: the OpenRouter key isn't sent.
    t.store.savePublicSettings({ aiProvider: 'gemini' })
    env = t.store.getSettingsForBridge(t.store.loadSettings())
    assert.equal(env.OPENROUTER_API_KEY, '')
    assert.equal(env.GEMINI_API_KEY, 'AIza-secret-123')

    // Neither uses Gemini: its key stays in main.
    t.store.savePublicSettings({ aiProvider: 'openrouter', transcriptionSource: 'local' })
    assert.equal(t.store.getSettingsForBridge(t.store.loadSettings()).GEMINI_API_KEY, '')

    // A bad name is refused; an empty one goes back to the default.
    assert.throws(() => t.store.savePublicSettings({ geminiTranscriptionModel: 'two words' }), /Gemini transcription model can only contain/)
    assert.equal(t.store.savePublicSettings({ geminiTranscriptionModel: '' }).geminiTranscriptionModel, 'gemini-transcribe-1')
    assert.equal(t.store.savePublicSettings({ aiProvider: 'gemini' }).geminiTranscriptionModel, 'gemini-transcribe-1', 'another change leaves it')
  } finally { t.cleanup() }
})

test('a settings file that names Gemini transcription loads it, and an unreadable model loads as the default', () => {
  const { dir, cleanup } = tempDir('bridgeclip-gemini-load-')
  try {
    const { electron } = fakeElectron(dir)
    fs.mkdirSync(path.join(dir, 'userData'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'userData', 'settings.json'), JSON.stringify({ localWhisperMode: 'builtin', transcriptionSource: 'gemini', geminiTranscriptionModel: 'not a model' }))
    const store = loadMain("export * from './src/main/settings-store'", { electron })
    const loaded = store.loadSettings()
    assert.equal(loaded.transcriptionSource, 'gemini')
    assert.equal(loaded.geminiTranscriptionModel, 'gemini-transcribe-1')
  } finally { cleanup() }
})

test('every place that branches on the transcription source knows Gemini', () => {
  // These read the source in plain if/else chains whose last branch would quietly claim a Gemini
  // run for OpenRouter or Local Whisper.
  const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8')
  for (const file of ['src/main/automation-metadata.ts', 'src/main/assistant/bridgeclip-tools.ts', 'src/renderer/components/JobForm.tsx',
    'src/renderer/pages/SettingsPage.tsx', 'src/renderer/components/ProviderSetup.tsx', 'src/main/ipc-handlers.ts']) {
    assert.match(read(file), /transcriptionSource === 'gemini'/, file)
  }
  assert.match(read('src/main/library-posting.ts'), /settings\.geminiTranscriptionModel/, 'a new model makes a new metadata draft')
})

test('a silent part of a clip is empty text for titles and captions, not a failure (BUG-314)', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-gemini-silent-')
  try {
    const file = path.join(dir, 'speech.wav')
    fs.writeFileSync(file, SAMPLE)
    const heard = (reply) => gemini.transcribeWithGemini(settings(), file, { fetch: fakeFetch(json(reply)) })
    const text = (value) => ({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: value }] }] })
    // The same rule as gemini_reply_words in the engine (engine/tests/test_gemini_transcription.py).
    for (const silent of [{ status: 'completed', steps: [] }, { status: 'completed', steps: [{ type: 'model_output', content: [] }] }, text(''), text(' \n'), text('[music]'), text('(applause) …')]) {
      assert.equal(await heard(silent), '', JSON.stringify(silent))
    }
    assert.equal(await heard(text('[music] Hello there.')), '[music] Hello there.')
    for (const broken of [{ status: 'failed', steps: [] }, { status: 'completed' }, [], null]) await assert.rejects(heard(broken), /could not read/)
    // Settings → Test sends speech, so hearing nothing is not a pass there.
    const checked = await gemini.testGeminiTranscription(settings(), { fetch: fakeFetch(json({ status: 'completed', steps: [] })), sample: SAMPLE })
    assert.equal(checked.ok, false)
    assert.match(checked.message, /wasn’t a transcript/)
  } finally { cleanup() }
})
