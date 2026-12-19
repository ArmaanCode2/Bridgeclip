'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// The person's own Gemini limits and the Gemini Decision review: settings, what the engine gets, the
// check before Start, and main's own requests (the Test button, titles and captions). No request reaches Google.

function openStore() {
  const { dir, cleanup } = tempDir('bridgeclip-gemini-limits-settings-')
  const { electron } = fakeElectron(dir)
  const store = loadMain("export * from './src/main/settings-store'", { electron })
  return { dir, store, electron, cleanup, raw: () => JSON.parse(fs.readFileSync(path.join(dir, 'userData', 'settings.json'), 'utf8')) }
}

test('limits save as whole numbers, empty is no limit, and the engine gets 0 for none', () => {
  const t = openStore()
  try {
    let pub = t.store.publicSettings(t.store.loadSettings())
    assert.deepEqual([pub.geminiTranscriptionRpm, pub.geminiTranscriptionTpm, pub.geminiTranscriptionRpd, pub.geminiDecisionReview], ['', '', '', 'off'])
    pub = t.store.savePublicSettings({ geminiTranscriptionRpm: ' 30 ', geminiTranscriptionTpm: '100000', geminiTranscriptionRpd: '300',
      geminiDecisionReview: 'on', geminiDecisionRpm: '200', geminiDecisionTpm: '50000', geminiDecisionRpd: '10000' })
    assert.deepEqual([pub.geminiTranscriptionRpm, pub.geminiTranscriptionTpm, pub.geminiTranscriptionRpd], ['30', '100000', '300'])
    assert.equal(t.raw().geminiDecisionRpd, '10000')
    t.store.replaceApiKey('geminiApiKey', 'AIza-limits')
    // A run that reviews (pipeline-runner turns Jev on for Review & edit; the clip editor always does).
    const env = t.store.getSettingsForBridge({ ...t.store.loadSettings(), jevEnabled: 'on' })
    assert.deepEqual([env.GEMINI_TRANSCRIPTION_RPM, env.GEMINI_TRANSCRIPTION_TPM, env.GEMINI_TRANSCRIPTION_RPD], ['30', '100000', '300'])
    assert.deepEqual([env.GEMINI_DECISION_ENABLED, env.GEMINI_DECISION_RPM, env.GEMINI_DECISION_TPM, env.GEMINI_DECISION_RPD], ['true', '200', '50000', '10000'])
    assert.equal(env.GEMINI_USAGE_LOG, path.join(t.dir, 'userData', 'gemini-usage.log'))
    // The review needs the Gemini key even when OpenRouter picks and transcribes.
    assert.equal(env.GEMINI_API_KEY, 'AIza-limits')
    // Decision 1 unless the person picks Decision 2.
    assert.equal(env.GEMINI_DECISION_MODEL, 'gemini-decision-1')
    // With Jev off, Gemini Decision is the only review: the engine still gets the switch and the key.
    const alone = t.store.getSettingsForBridge({ ...t.store.loadSettings(), jevEnabled: 'off' })
    assert.equal(alone.GEMINI_DECISION_ENABLED, 'true')
    assert.equal(alone.GEMINI_API_KEY, 'AIza-limits')
    // The model: one of Google's two, saved and sent; anything else is refused.
    assert.equal(t.store.savePublicSettings({ geminiDecisionModel: 'gemini-decision-2' }).geminiDecisionModel, 'gemini-decision-2')
    assert.equal(t.raw().geminiDecisionModel, 'gemini-decision-2')
    assert.equal(t.store.getSettingsForBridge(t.store.loadSettings()).GEMINI_DECISION_MODEL, 'gemini-decision-2')
    // Both: Decision 2, then Decision 1, then no review (the engine's FallbackDecision).
    assert.equal(t.store.savePublicSettings({ geminiDecisionModel: 'both' }).geminiDecisionModel, 'both')
    assert.equal(t.store.getSettingsForBridge(t.store.loadSettings()).GEMINI_DECISION_MODEL, 'both')
    assert.equal(t.store.savePublicSettings({ geminiDecisionModel: 'gemini-decision-2' }).geminiDecisionModel, 'gemini-decision-2')
    assert.throws(() => t.store.savePublicSettings({ geminiDecisionModel: 'gemini-decision-9' }), /Invalid Gemini Decision model/)
    assert.equal(t.store.loadSettings().geminiDecisionModel, 'gemini-decision-2', 'a refused model changes nothing')
    for (const bad of ['0', '-1', '2.5', 'many', '1e3']) {
      assert.throws(() => t.store.savePublicSettings({ geminiTranscriptionRpd: bad }), /Requests per day must be a whole number from 1/, bad)
    }
    t.store.savePublicSettings({ geminiTranscriptionRpm: '', geminiDecisionReview: 'off' })
    const cleared = t.store.getSettingsForBridge(t.store.loadSettings())
    assert.equal(cleared.GEMINI_TRANSCRIPTION_RPM, '0')
    assert.equal(cleared.GEMINI_DECISION_ENABLED, 'false')
    assert.equal(cleared.GEMINI_API_KEY, '', 'nothing uses Gemini now: the key stays in main')
  } finally { t.cleanup() }
})

test('with Gemini Decision on, every job needs the Gemini key, whether Jev reviews too or not', () => {
  const gates = loadMain("export * from './src/main/job-gates'")
  const settings = {
    aiProvider: 'openrouter', openrouterApiKey: 'sk-or', geminiApiKey: '', openaiCompatibleUrl: '', openaiCompatibleModel: '', openaiCompatibleVision: 'off',
    claudePlanVision: 'off', transcriptionSource: 'cloud', localWhisperMode: 'builtin', localWhisperUrl: '', jevEnabled: 'off', geminiDecisionReview: 'on'
  }
  const review = gates.gateJobStart(settings, { workflow: 'review' })
  assert.equal(review.ok, false)
  assert.equal(review.missing, 'gemini-key')
  assert.match(review.error, /Review by Gemini Decision uses your Google Gemini API key/)
  assert.equal(gates.gateJobStart({ ...settings, jevEnabled: 'on' }, { workflow: 'automatic' }).ok, false)
  // An Automatic run with Jev off is reviewed by Gemini Decision alone, so it needs the key too.
  assert.equal(gates.gateJobStart(settings, { workflow: 'automatic' }).ok, false)
  assert.equal(gates.gateJobStart({ ...settings, geminiApiKey: 'AIza' }, { workflow: 'automatic' }).ok, true)
  assert.equal(gates.gateJobStart({ ...settings, geminiApiKey: 'AIza' }, { workflow: 'review' }).ok, true)
  assert.equal(gates.gateJobStart({ ...settings, geminiDecisionReview: 'off' }, { workflow: 'review' }).ok, true)
})

test('a settings file from before these settings, or with unreadable ones, loads with none set', () => {
  const { dir, cleanup } = tempDir('bridgeclip-gemini-limits-old-')
  try {
    const { electron } = fakeElectron(dir)
    fs.mkdirSync(path.join(dir, 'userData'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'userData', 'settings.json'), JSON.stringify({ localWhisperMode: 'builtin', transcriptionSource: 'gemini', geminiTranscriptionRpd: 'lots', geminiDecisionReview: 'yes', geminiDecisionModel: 'gemini-decision-9' }))
    const store = loadMain("export * from './src/main/settings-store'", { electron })
    const loaded = store.loadSettings()
    assert.equal(loaded.geminiTranscriptionRpd, '')
    assert.equal(loaded.geminiDecisionRpm, '')
    assert.equal(loaded.geminiDecisionReview, 'off')
    assert.equal(loaded.geminiDecisionModel, 'gemini-decision-1', 'an unknown model loads as Decision 1')
  } finally { cleanup() }
})

test('before Start: a local video that needs more Gemini requests than are left today is flagged; otherwise nothing', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-gemini-preflight-')
  try {
    const { electron } = fakeElectron(dir)
    const { geminiPreflight } = loadMain("export * from './src/main/gemini-preflight'", { electron })
    const video = path.join(dir, 'long.mp4')
    fs.writeFileSync(video, 'video')
    const usage = path.join(dir, 'usage.log')
    const now = Date.parse('2026-12-13T20:00:00Z')
    fs.writeFileSync(usage, Array.from({ length: 250 }, () => JSON.stringify({ t: now - 1000, m: 'transcribe', k: 7600 })).join('\n') + '\n')
    const settings = { transcriptionSource: 'gemini', geminiTranscriptionRpd: '300', jevEnabled: 'off' }
    const tenHours = async () => 10 * 60 * 60
    // Ten hours is 300 two-minute parts, as the engine cuts Gemini's audio; 50 are left today.
    const check = await geminiPreflight({ videoUrl: video, workflow: 'automatic', startTimeSeconds: null, endTimeSeconds: null }, { settings, duration: tenHours, now, usagePath: usage })
    assert.equal(check.model, 'transcribe')
    assert.equal(check.needed, 300)
    assert.equal(check.remaining, 50)
    assert.equal(check.limit, 300)
    assert.equal(new Date(check.resetsAt).toISOString(), '2026-12-14T08:00:00.000Z')
    // Only the chosen range is transcribed without review: an hour (31 parts with its padding) fits.
    assert.equal(await geminiPreflight({ videoUrl: video, workflow: 'automatic', startTimeSeconds: 0, endTimeSeconds: 3600 }, { settings, duration: tenHours, now, usagePath: usage }), null)
    // A range is padded five seconds each side, as the engine does: 600-4200 s is 3610 s, 31 two-minute parts.
    const padded = path.join(dir, 'padded.log')
    fs.writeFileSync(padded, Array.from({ length: 288 }, () => JSON.stringify({ t: now - 1000, m: 'transcribe', k: 7600 }) + '\n').join(''))
    assert.equal((await geminiPreflight({ videoUrl: video, workflow: 'automatic', startTimeSeconds: 600, endTimeSeconds: 4200 }, { settings, duration: tenHours, now, usagePath: padded })).needed, 31)
    // A reviewed run transcribes the whole source, whatever the range.
    assert.equal((await geminiPreflight({ videoUrl: video, workflow: 'review', startTimeSeconds: 0, endTimeSeconds: 3600 }, { settings, duration: tenHours, now, usagePath: usage })).needed, 300)
    for (const [why, request, overrides] of [
      ['a link: its length is checked by the engine', { videoUrl: 'https://www.youtube.com/watch?v=abcdefghijk' }, {}],
      ['continuing from a saved transcript', { videoUrl: video, resumeTranscriptPath: 'x/transcript.partial.json' }, {}],
      ['another Speech to text', { videoUrl: video }, { transcriptionSource: 'cloud' }],
      ['no daily limit set', { videoUrl: video }, { geminiTranscriptionRpd: '' }]
    ]) {
      assert.equal(await geminiPreflight(request, { settings: { ...settings, ...overrides }, duration: tenHours, now, usagePath: usage }), null, why)
    }
    // Review by Gemini Decision is on and today's Decision requests are used: flagged before anything is spent, whatever
    // the transcription, the video (a link too) or its length.
    const decisionLog = path.join(dir, 'decision.log')
    fs.writeFileSync(decisionLog, Array.from({ length: 10 }, () => JSON.stringify({ t: now - 1000, m: 'decision', k: 900 }) + '\n').join(''))
    const reviewing = { transcriptionSource: 'endpoint', geminiTranscriptionRpd: '', jevEnabled: 'off', geminiDecisionReview: 'on', geminiDecisionRpd: '10' }
    const used = await geminiPreflight({ videoUrl: 'https://www.youtube.com/watch?v=abcdefghijk' }, { settings: reviewing, now, usagePath: decisionLog })
    assert.deepEqual([used.model, used.needed, used.remaining, used.limit], ['decision', 1, 0, 10])
    assert.equal(new Date(used.resetsAt).toISOString(), '2026-12-14T08:00:00.000Z')
    // One request left, the review off, no Decision limit set, or the sends from yesterday: nothing to flag.
    assert.equal(await geminiPreflight({ videoUrl: video }, { settings: { ...reviewing, geminiDecisionRpd: '11' }, now, usagePath: decisionLog }), null)
    assert.equal(await geminiPreflight({ videoUrl: video }, { settings: { ...reviewing, geminiDecisionReview: 'off' }, now, usagePath: decisionLog }), null)
    assert.equal(await geminiPreflight({ videoUrl: video }, { settings: { ...reviewing, geminiDecisionRpd: '' }, now, usagePath: decisionLog }), null)
    assert.equal(await geminiPreflight({ videoUrl: video }, { settings: reviewing, now: now + 24 * 3600 * 1000, usagePath: decisionLog }), null)
    // Each Decision model has its own count: Decision 1's used day doesn't stop a run that reviews with Decision 2.
    const second = { ...reviewing, geminiDecisionModel: 'gemini-decision-2' }
    assert.equal(await geminiPreflight({ videoUrl: video }, { settings: second, now, usagePath: decisionLog }), null)
    const bothLog = path.join(dir, 'both.log')
    fs.writeFileSync(bothLog, Array.from({ length: 10 }, () => JSON.stringify({ t: now - 1000, m: 'decision-2', k: 900 }) + '\n').join(''))
    assert.equal((await geminiPreflight({ videoUrl: video }, { settings: second, now, usagePath: bothLog })).model, 'decision')
    // Both: Decision 2's day used leaves Decision 1, so nothing to say; both used, the clips would be made without review.
    const bothSet = { ...reviewing, geminiDecisionModel: 'both' }
    assert.equal(await geminiPreflight({ videoUrl: video }, { settings: bothSet, now, usagePath: bothLog }), null)
    fs.appendFileSync(bothLog, Array.from({ length: 10 }, () => JSON.stringify({ t: now - 1000, m: 'decision', k: 900 }) + '\n').join(''))
    const unreviewed = await geminiPreflight({ videoUrl: 'https://www.youtube.com/watch?v=abcdefghijk' }, { settings: bothSet, now, usagePath: bothLog })
    assert.deepEqual([unreviewed.model, unreviewed.needed, unreviewed.remaining, unreviewed.limit], ['decision-both', 1, 0, 10])
    // A transcription shortfall stops the job, so it is what's flagged.
    fs.appendFileSync(bothLog, Array.from({ length: 250 }, () => JSON.stringify({ t: now - 1000, m: 'transcribe', k: 7600 }) + '\n').join(''))
    const short = await geminiPreflight({ videoUrl: video, workflow: 'automatic' }, {
      settings: { ...bothSet, transcriptionSource: 'gemini', geminiTranscriptionRpd: '300' }, duration: tenHours, now, usagePath: bothLog })
    assert.deepEqual([short.model, short.needed, short.remaining], ['transcribe', 300, 50])
    assert.equal((await geminiPreflight({ videoUrl: video, workflow: 'automatic', startTimeSeconds: 0, endTimeSeconds: 60 }, {
      settings: { ...bothSet, transcriptionSource: 'gemini', geminiTranscriptionRpd: '300' }, duration: tenHours, now, usagePath: bothLog })).model, 'decision-both')
  } finally { cleanup() }
})

test('titles and captions wait out Google’s “high demand” and try again before giving up', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-gemini-busy-')
  try {
    const { electron } = fakeElectron(dir)
    const gemini = loadMain("export * from './src/main/gemini-transcription'", { electron })
    const file = path.join(dir, 'part.wav')
    fs.writeFileSync(file, 'RIFF')
    const busy = () => new Response(JSON.stringify({ error: { code: 'service_unavailable', message: 'high demand' } }), { status: 503 })
    const done = () => new Response(JSON.stringify({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Back again.' }] }] }))
    const replies = [busy(), busy(), done()]
    const waits = []
    const settings = { geminiApiKey: 'AIza-x', geminiTranscriptionModel: 'gemini-transcribe-1', customVocabulary: '' }
    assert.equal(await gemini.transcribeWithGemini(settings, file, { fetch: async () => replies.shift(), sleep: async (ms) => { waits.push(ms) } }), 'Back again.')
    assert.equal(waits.length, 2)
    // Still busy after every wait: a fixed message, never Google's text.
    await assert.rejects(gemini.transcribeWithGemini(settings, file, { fetch: async () => busy(), sleep: async () => {} }), /Gemini answered HTTP 503|busy/)
  } finally { cleanup() }
})

test('the Test button and titles and captions stop at the day’s limit, saying when it resets, and send nothing', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-gemini-main-limit-')
  try {
    const { electron } = fakeElectron(dir)
    const gemini = loadMain("export * from './src/main/gemini-transcription'", { electron })
    fs.mkdirSync(path.join(dir, 'userData'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'userData', 'gemini-usage.log'), JSON.stringify({ t: Date.now(), m: 'transcribe', k: 150 }) + '\n')
    let calls = 0
    const fetch = async () => { calls++; return new Response('{}') }
    const settings = { geminiApiKey: 'AIza-x', geminiTranscriptionModel: 'gemini-transcribe-1', customVocabulary: '', geminiTranscriptionRpd: '1' }
    const result = await gemini.testGeminiTranscription(settings, { fetch, sample: Buffer.from('RIFF') })
    assert.equal(result.ok, false)
    assert.match(result.message, /You’ve used today’s Gemini transcription limit of 1 requests\. It resets at/)
    const file = path.join(dir, 'part.wav')
    fs.writeFileSync(file, 'RIFF')
    await assert.rejects(gemini.transcribeWithGemini(settings, file, { fetch }), /You’ve used today’s Gemini transcription limit/)
    assert.equal(calls, 0)
  } finally { cleanup() }
})
