import { readFile } from 'fs/promises'
import { join } from 'path'
import {
  DEFAULT_GEMINI_TRANSCRIPTION_MODEL, GEMINI_INTERACTIONS_URL, isSafeModelName, transcriptionTestSubject,
  type ProviderCheck, type TranscriptionTestResult
} from '../shared/providers'
import { readResponseText } from './http-response'
import { GeminiDailyLimitError, TRANSCRIBE_TOKENS_PER_SECOND, correctGeminiRequest, limitNumber, reserveGeminiRequest, resetTime, type GeminiLimits } from './gemini-limits'
import { getEnginePath } from './pipeline-runner'
import { vocabularyTerms, type AppSettings } from './settings-store'
import { HEARD_SHARE, SPEECH_CHECK_SECONDS, heardCount, timedWords, type TimedWord } from './transcription-endpoint'

/**
 * Speech to text → Gemini: Google's transcription model through the Gemini Interactions API, with the
 * Gemini key (https://ai.google.dev/gemini-api/docs/transcribe, read 2026-12-11). Clip jobs send it audio
 * from the engine (transcription_service.py); this module sends it audio for titles and captions, and
 * runs the Test, which checks that every word of a short spoken clip comes back with its own times.
 */

export type GeminiTranscriptionSettings = Pick<AppSettings, 'geminiApiKey' | 'geminiTranscriptionModel' | 'customVocabulary'>
  & Partial<Pick<AppSettings, 'geminiTranscriptionRpm' | 'geminiTranscriptionTpm' | 'geminiTranscriptionRpd'>>

/** A transcription model may take a while to load; the spoken clip is 6 seconds. */
const TEST_TIMEOUT_MS = 120_000
/** A part for titles and captions (up to five minutes). */
const PART_TIMEOUT_MS = 10 * 60_000
const MAX_RESPONSE_BYTES = 4_000_000
const MAX_ERROR_BYTES = 64_000
/** Waits before trying a busy request again (titles and captions): about three minutes in all. */
const BUSY_WAITS_MS = [10_000, 30_000, 60_000, 90_000]
const SHOWN_WORDS = 40

/**
 * One Interactions API request for a WAV. The engine builds the same body (gemini_transcription_body);
 * tests/fixtures/gemini pins both. Word times and speakers need verbatim mode. Only fields Google's own
 * examples use are sent.
 */
export function geminiTranscriptionBody(audioBase64: string, model: string, language: string | undefined, vocabulary: readonly string[],
  options: { words: boolean; diarize: boolean }): Record<string, unknown> {
  const mode: Record<string, unknown> = { type: 'verbatim' }
  if (options.words) mode.timestamp_granularities = ['word']
  if (options.diarize) mode.diarization_mode = 'speaker'
  const config: Record<string, unknown> = { mode }
  if (language && language !== 'auto') config.language_codes = [language]
  if (vocabulary.length) config.custom_vocabulary = [...vocabulary]
  return {
    model,
    input: [{ type: 'audio', data: audioBase64, mime_type: 'audio/wav' }],
    generation_config: { transcription_config: config }
  }
}

/** The model to send, or why it can't be used. */
function modelOf(settings: GeminiTranscriptionSettings): { model: string } | { error: string } {
  const model = (settings.geminiTranscriptionModel || DEFAULT_GEMINI_TRANSCRIPTION_MODEL).trim()
  if (!isSafeModelName(model)) return { error: 'The Gemini transcription model can only contain letters, numbers and . _ : / @ + -' }
  return { model }
}

/** The person's own limits, kept with the engine in one shared file (gemini-limits.ts). */
function limitsOf(settings: GeminiTranscriptionSettings): GeminiLimits {
  return { rpm: limitNumber(settings.geminiTranscriptionRpm), tpm: limitNumber(settings.geminiTranscriptionTpm), rpd: limitNumber(settings.geminiTranscriptionRpd) }
}

/** A WAV's tokens as Google estimates them: about 25 a second of audio (16 kHz mono 16-bit is 32,000 bytes a second). */
const tokensFor = (audioBase64: string): number => Math.round((audioBase64.length * 3 / 4) / 32_000 * TRANSCRIBE_TOKENS_PER_SECOND) + 50

const dailyLimitText = (error: GeminiDailyLimitError): string =>
  `You’ve used today’s Gemini transcription limit of ${error.limit} requests. It resets at ${resetTime(error.resetsAt)}.`

/** One request, counted against the person's limits first; Google's own token count corrects the estimate. */
async function postToGemini(key: string, body: Record<string, unknown>, timeoutMs: number, fetcher: typeof fetch = fetch, limits?: GeminiLimits): Promise<Response> {
  const audio = ((body.input as { data?: string }[] | undefined)?.[0]?.data) ?? ''
  const estimate = tokensFor(audio)
  const sent = await reserveGeminiRequest('transcribe', limits ?? { rpm: 0, tpm: 0, rpd: 0 }, estimate)
  const response = await sendToGemini(key, body, timeoutMs, fetcher)
  if (response.ok) {
    try {
      void response.clone().json().then((reply: { usage?: { total_input_tokens?: unknown } }) => {
        correctGeminiRequest('transcribe', sent, estimate, reply?.usage?.total_input_tokens)
      }, () => {})
    } catch { /* A body already read can't be cloned; the estimate stands. */ }
  }
  return response
}

async function sendToGemini(key: string, body: Record<string, unknown>, timeoutMs: number, fetcher: typeof fetch = fetch): Promise<Response> {
  return fetcher(GEMINI_INTERACTIONS_URL, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    // A redirect could carry the key and the audio somewhere else.
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs)
  })
}

/** Google's snake_case error code from a failed reply (https://ai.google.dev/gemini-api/docs/api-errors). Its message is never read. */
async function errorCode(response: Response): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readResponseText(response, MAX_ERROR_BYTES, 'too large')) as { error?: { code?: unknown } }
    return typeof parsed?.error?.code === 'string' ? parsed.error.code : null
  } catch {
    return null
  }
}

type Failure = { kind: 'key' | 'quota' | 'rate' | 'model' | 'request' | 'other'; message: string }

/** A fixed sentence for a failed reply. A used-up daily quota and a per-minute limit share HTTP 429; the code tells them apart. */
function failureOf(status: number, code: string | null, model: string): Failure {
  if (status === 401 || status === 403) return { kind: 'key', message: 'Gemini refused the API key.' }
  if (status === 402 || code === 'quota_exceeded' || code === 'payment_required') {
    return { kind: 'quota', message: 'Gemini’s quota or credit is used up. Try again when it resets, or check billing in Google AI Studio.' }
  }
  if (status === 429) return { kind: 'rate', message: 'Gemini is limiting requests right now. Try again in a minute.' }
  if (code === 'model_not_found') return { kind: 'model', message: `Gemini has no model called ${model}. Check the name, such as ${DEFAULT_GEMINI_TRANSCRIPTION_MODEL}.` }
  if (status === 400 || status === 422) return { kind: 'request', message: `Gemini refused the request for ${model}. The model may not transcribe audio with word timings.` }
  return { kind: 'other', message: `Gemini answered HTTP ${status}.` }
}

interface GeminiReply { text: string; words: { word: string; start: number; end: number }[]; untimed: boolean }

const seconds = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null
  if (typeof value !== 'string') return null
  const match = /^\s*(\d+(?:\.\d+)?)s\s*$/.exec(value)
  return match ? Number(match[1]) : null
}

/** A completed interaction's transcript and its timed words, or null when it isn't one. No text at all is a part without speech. */
function readReply(value: unknown): GeminiReply | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const reply = value as { status?: unknown; steps?: unknown }
  if (reply.status !== 'completed' || !Array.isArray(reply.steps)) return null
  const texts: string[] = []
  const words: GeminiReply['words'] = []
  let untimed = false
  for (const step of reply.steps) {
    if (!step || typeof step !== 'object' || (step as { type?: unknown }).type !== 'model_output') continue
    const content = (step as { content?: unknown }).content
    for (const part of Array.isArray(content) ? content : []) {
      if (!part || typeof part !== 'object' || part.type !== 'text' || typeof part.text !== 'string') continue
      texts.push(part.text)
      for (const note of Array.isArray(part.annotations) ? part.annotations : []) {
        if (!note || typeof note !== 'object' || note.type !== 'word_info') continue
        if (typeof note.text !== 'string') return null
        if (note.start_offset == null && note.end_offset == null) { untimed = true; continue }
        // Google's JSON leaves out a zero Duration: a missing start is 0, a missing end is the start.
        const start = note.start_offset == null ? 0 : seconds(note.start_offset)
        const end = note.end_offset == null ? start : seconds(note.end_offset)
        if (start === null || end === null) return null
        words.push({ word: note.text, start, end })
      }
    }
  }
  return { text: texts.map((text) => text.trim()).filter(Boolean).join(' '), words, untimed }
}

/** Text for titles and captions: one WAV part through Gemini. A vocabulary Gemini refuses is dropped and the part sent again. */
export async function transcribeWithGemini(settings: GeminiTranscriptionSettings, file: string, deps: { fetch?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}): Promise<string> {
  const key = settings.geminiApiKey.trim()
  if (!key) throw new Error('Add your Gemini API key in Settings → AI & transcription to transcribe clips for titles and captions.')
  const target = modelOf(settings)
  if ('error' in target) throw new Error(`${target.error}. Check it in Settings → AI & transcription.`)
  const audio = (await readFile(file)).toString('base64')
  const vocabulary = vocabularyTerms(settings.customVocabulary)
  const send = async (terms: readonly string[]): Promise<Response> => {
    try {
      return await postToGemini(key, geminiTranscriptionBody(audio, target.model, undefined, terms, { words: false, diarize: false }), PART_TIMEOUT_MS, deps.fetch, limitsOf(settings))
    } catch (error) {
      if (error instanceof GeminiDailyLimitError) throw new Error(dailyLimitText(error))
      throw new Error('Gemini could not be reached to transcribe this clip. Check your internet connection.')
    }
  }
  let response = await send(vocabulary)
  let vocabularyRefused = false
  if (response.status === 400 && vocabulary.length) {
    vocabularyRefused = true
    await response.body?.cancel().catch(() => {})
    response = await send([])
  }
  // Google's "high demand" (503) and per-minute limits (429) usually pass: wait and try again, as clip jobs do.
  for (const wait of BUSY_WAITS_MS) {
    if (response.status !== 503 && response.status !== 429 && response.status !== 408) break
    const code = await errorCode(response.clone())
    if (code === 'quota_exceeded') break
    await response.body?.cancel().catch(() => {})
    await (deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms))))(wait)
    response = await send(vocabulary.length && !vocabularyRefused ? vocabulary : [])
  }
  if (!response.ok) {
    const failure = failureOf(response.status, await errorCode(response), target.model)
    throw new Error(`${failure.message} Settings → AI & transcription has a Test.`)
  }
  let reply: GeminiReply | null = null
  try {
    reply = readReply(JSON.parse(await readResponseText(response, MAX_RESPONSE_BYTES, 'too large')))
  } catch { reply = null }
  if (!reply) throw new Error('Gemini returned a transcript BridgeClip could not read.')
  // Silence, music or only a sound tag such as [music]: an empty part, as for clip jobs (gemini_reply_words in
  // engine/clip_engine/services/transcription_service.py). One silent part must not fail the whole clip (BUG-314).
  return /[^\s.,!?…-]/.test(reply.text.replace(/\[[^\]]*\]|\([^)]*\)/g, '')) ? reply.text : ''
}

export interface GeminiTestDeps {
  fetch?: typeof fetch
  /** The spoken clip; the bundled one when missing. */
  sample?: Buffer
}

/**
 * Test for Gemini under Speech to text: sends the 6-second spoken clip asking for word times, then
 * checks Gemini answered, the key was accepted, the model replied with a transcript, every word has a
 * sane start and end time, and it heard the sentence. Messages are fixed sentences, never Google's text.
 */
export async function testGeminiTranscription(settings: GeminiTranscriptionSettings, deps: GeminiTestDeps = {}): Promise<TranscriptionTestResult> {
  const subject = transcriptionTestSubject({ transcriptionSource: 'gemini', geminiTranscriptionModel: settings.geminiTranscriptionModel, transcriptionEndpointUrl: '', transcriptionEndpointModel: '' })
  const result = (ok: boolean, message: string, checks: ProviderCheck[], words: TimedWord[] = []): TranscriptionTestResult =>
    ({ ok, message, checks, words: words.slice(0, SHOWN_WORDS), subject })
  const key = settings.geminiApiKey.trim()
  if (!key) return result(false, 'Add your Gemini API key first.', [])
  const target = modelOf(settings)
  if ('error' in target) return result(false, target.error, [])

  let sample: Buffer
  try {
    sample = deps.sample ?? await readFile(join(getEnginePath(), 'assets', 'speech-check.wav'))
  } catch {
    return result(false, 'BridgeClip’s spoken test clip is missing. Reinstall BridgeClip, then test again.', [])
  }
  const server: ProviderCheck = { id: 'server', state: 'ok', message: 'Gemini answered.' }
  const keyCheck: ProviderCheck = { id: 'key', state: 'ok', message: 'The key was accepted.' }
  // Clip jobs ask for speakers too, so the Test does. If Gemini refuses them, jobs send the part again
  // without them (transcription_service.py), and so does the Test, saying so.
  let response: Response
  let speakersRefused = false
  try {
    const send = (diarize: boolean): Promise<Response> =>
      postToGemini(key, geminiTranscriptionBody(sample.toString('base64'), target.model, 'en', [], { words: true, diarize }), TEST_TIMEOUT_MS, deps.fetch, limitsOf(settings))
    response = await send(true)
    if (response.status === 400) {
      await response.body?.cancel().catch(() => {})
      response = await send(false)
      speakersRefused = response.ok
    }
  } catch (error) {
    if (error instanceof GeminiDailyLimitError) {
      const message = dailyLimitText(error)
      return result(false, message, [{ id: 'server', state: 'warning', message }])
    }
    const timedOut = error instanceof Error && error.name === 'TimeoutError'
    const message = timedOut ? 'Gemini didn’t answer within 2 minutes.' : 'Gemini could not be reached. Check your internet connection.'
    return result(false, message, [{ id: 'server', state: 'failed', message }])
  }
  if (!response.ok) {
    const failure = failureOf(response.status, await errorCode(response), target.model)
    if (failure.kind === 'key') {
      return result(false, failure.message, [server, { id: 'key', state: 'failed', message: 'Gemini refused the key. Check it, and that the Gemini API is turned on for its project.' }])
    }
    return result(false, failure.message, [server, keyCheck, { id: 'model', state: 'failed', message: failure.message }])
  }

  let reply: GeminiReply | null = null
  try {
    reply = readReply(JSON.parse(await readResponseText(response, MAX_RESPONSE_BYTES, 'too large')))
  } catch { reply = null }
  // The test clip is speech, so no text is not a pass here.
  if (!reply?.text) {
    const message = 'The reply wasn’t a transcript BridgeClip can read.'
    return result(false, message, [server, keyCheck, { id: 'model', state: 'failed', message }])
  }
  const model: ProviderCheck = speakersRefused
    ? { id: 'model', state: 'warning', message: `${target.model} sent a transcript, but refused to tell speakers apart. Clip jobs will transcribe without speakers.` }
    : { id: 'model', state: 'ok', message: `${target.model} sent a transcript.` }
  if (!reply.words.length) {
    const message = `Gemini sent text but no word timings, so it can’t time captions or cuts. Use a transcription model such as ${DEFAULT_GEMINI_TRANSCRIPTION_MODEL}.`
    return result(false, message, [server, keyCheck, model, { id: 'words', state: 'failed', message }])
  }
  const checked = timedWords(reply.words, SPEECH_CHECK_SECONDS)
  if ('problem' in checked) return result(false, checked.problem, [server, keyCheck, model, { id: 'words', state: 'failed', message: checked.problem }])
  const words = checked.words
  const first = words[0]
  const last = words[words.length - 1]
  // Clip jobs take a word's punctuation from the transcript text when Gemini leaves it off the word.
  const bare = !reply.words.some((entry) => /[.,!?;:]$/.test(entry.word.trim()))
  const timing: ProviderCheck = {
    id: 'words', state: 'ok',
    message: `${words.length} words, each with its own start and end, from ${first.start.toFixed(2)} s to ${last.end.toFixed(2)} s.` +
      (bare ? ' The words come without punctuation; punctuation comes from the transcript text.' : '')
  }
  const { heard, total } = heardCount(words)
  const heardWell = heard >= Math.ceil(total * HEARD_SHARE)
  const heardCheck: ProviderCheck = heardWell
    ? { id: 'heard', state: 'ok', message: `It heard ${heard} of the ${total} words in the test sentence.` }
    : { id: 'heard', state: 'warning', message: `It heard only ${heard} of the ${total} words in the test sentence. Timings work, but check the model’s accuracy.` }
  return result(true, `Word-by-word timing works: ${words.length} words timed.`, [server, keyCheck, model, timing, heardCheck], words)
}
