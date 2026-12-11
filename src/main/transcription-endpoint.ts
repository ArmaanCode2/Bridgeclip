import { readFile } from 'fs/promises'
import { join } from 'path'
import {
  checkEndpointUrl, isSafeModelName, transcriptionEndpointUrl, transcriptionTestSubject,
  type ProviderCheck, type TranscriptionTestResult
} from '../shared/providers'
import { readResponseText } from './http-response'
import { getEnginePath } from './pipeline-runner'
import type { AppSettings } from './settings-store'

/**
 * Speech to text → Your endpoint: any OpenAI-compatible /audio/transcriptions service. Clip jobs send
 * it audio from the engine (transcription_service.py); this module sends it audio for titles and
 * captions, and runs the Test, which checks that every word of a short spoken clip comes back with
 * its own start and end time, since captions and clip cuts are timed by word.
 */

/** The words spoken in engine/assets/speech-check.wav: 6 s, 16 kHz mono, made with Qwen3-TTS (Apache-2.0). */
export const SPEECH_CHECK_TEXT = 'This is a short test of word timings. Every word should come back with its own start and end time.'
export const SPEECH_CHECK_SECONDS = 6
/** Share of the sentence's words the endpoint must hear for "Words heard" to pass. */
export const HEARD_SHARE = 0.7
/** A self-hosted server may load its model on the first request. */
const TEST_TIMEOUT_MS = 120_000
const MAX_RESPONSE_BYTES = 2_000_000
const SHOWN_WORDS = 40

export type EndpointSettings = Pick<AppSettings, 'transcriptionEndpointUrl' | 'transcriptionEndpointApiKey' | 'transcriptionEndpointModel'>

/** The checked URL and model, or why they can't be used yet. */
function endpointTarget(settings: EndpointSettings): { url: string; model: string } | { error: string } {
  const checked = checkEndpointUrl(settings.transcriptionEndpointUrl)
  if (!checked.ok) return { error: `Endpoint URL: ${checked.error}` }
  const model = settings.transcriptionEndpointModel.trim()
  if (!checked.url || !model) return { error: 'Enter the endpoint URL and the model name first.' }
  if (!isSafeModelName(model)) return { error: 'The model name can only contain letters, numbers and . _ : / @ + -' }
  return { url: transcriptionEndpointUrl(checked.url), model }
}

/** One WAV to the endpoint. `words` asks for word timestamps (verbose_json); otherwise plain text (json). */
export async function postToEndpoint(settings: EndpointSettings, audio: Buffer, options: {
  words: boolean
  language?: string
  timeoutMs: number
  fetch?: typeof fetch
}): Promise<Response> {
  const target = endpointTarget(settings)
  if ('error' in target) throw new Error(target.error)
  const form = new FormData()
  form.append('file', new Blob([new Uint8Array(audio)], { type: 'audio/wav' }), 'speech.wav')
  form.append('model', target.model)
  form.append('response_format', options.words ? 'verbose_json' : 'json')
  if (options.words) {
    form.append('timestamp_granularities[]', 'word')
    form.append('timestamp_granularities[]', 'segment')
  }
  if (options.language && options.language !== 'auto') form.append('language', options.language)
  const key = settings.transcriptionEndpointApiKey.trim()
  return (options.fetch ?? fetch)(target.url, {
    method: 'POST',
    body: form,
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    // A redirect could carry the key and the audio somewhere else.
    redirect: 'error',
    signal: AbortSignal.timeout(options.timeoutMs)
  })
}

/** Text for titles and captions: one WAV part through the person's endpoint. */
export async function transcribeWithEndpoint(settings: EndpointSettings, file: string): Promise<string> {
  let response: Response
  try {
    // A slow self-hosted server can need minutes for a five-minute part.
    response = await postToEndpoint(settings, await readFile(file), { words: false, timeoutMs: 30 * 60_000 })
  } catch (error) {
    if (error instanceof Error && /^(Endpoint URL|Enter the endpoint|The model name)/.test(error.message)) throw new Error(`Your transcription endpoint isn’t set up. ${error.message}`)
    throw new Error('Your transcription endpoint could not be reached. Check it in Settings → AI & transcription.')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`Your transcription endpoint failed (${response.status}). Test it in Settings → AI & transcription.`)
  }
  const raw = await readResponseText(response, MAX_RESPONSE_BYTES, 'Your transcription endpoint returned too much text.')
  try {
    const parsed = JSON.parse(raw) as { text?: unknown }
    if (typeof parsed.text === 'string') return parsed.text
  } catch { /* Fixed message below. */ }
  throw new Error('Your transcription endpoint returned an invalid transcript.')
}

export type TimedWord = TranscriptionTestResult['words'][number]

/** Words with times from a verbose_json reply: top-level `words`, or each segment's `words`. */
function wordsOf(reply: Record<string, unknown>): unknown[] {
  if (Array.isArray(reply.words) && reply.words.length) return reply.words
  if (!Array.isArray(reply.segments)) return []
  return reply.segments.flatMap((segment) => segment && typeof segment === 'object' && Array.isArray((segment as { words?: unknown }).words)
    ? (segment as { words: unknown[] }).words : [])
}

/** Fewest words of the 20-word sentence a timing must cover. */
const MIN_TIMED_WORDS = 14
/** The sentence takes about 5.5 s: timings squeezed into less than this aren't per word. */
const MIN_SPAN_SECONDS = 3

/** What a word may show on the page: letters, digits and simple punctuation, short. */
const shown = (word: string): string => word.replace(/[^\p{L}\p{N}'.,!?-]/gu, '').slice(0, 24)

/**
 * The words, or why they don't time the clip word by word: each entry one word with finite times,
 * starts moving forward, inside the clip, enough of the sentence, spread over it, most with a length.
 * Blank entries are skipped, as the engine skips them.
 */
export function timedWords(raw: unknown[], duration: number): { words: TimedWord[] } | { problem: string } {
  const words: TimedWord[] = []
  let phrases = 0
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') return { problem: 'Some word timings aren’t timings at all.' }
    const { word, start, end } = entry as { word?: unknown; start?: unknown; end?: unknown }
    if (typeof word !== 'string' || typeof start !== 'number' || typeof end !== 'number' || !Number.isFinite(start) || !Number.isFinite(end)) {
      return { problem: 'Some word timings aren’t timings at all.' }
    }
    const text = word.replace(/\s+/g, ' ').trim()
    if (!text) continue
    if (start < 0 || end < start || end > duration + 1) return { problem: 'Some words end before they start, or past the end of the clip.' }
    // Neighbouring words may touch or overlap slightly; a word starting well before the last one is out of order.
    if (words.length && start < words[words.length - 1].start - 0.05) return { problem: 'The words come back out of order.' }
    if (text.includes(' ')) phrases++
    words.push({ word: shown(text), start: Math.round(start * 100) / 100, end: Math.round(end * 100) / 100 })
  }
  if (phrases > words.length / 10) return { problem: 'It times whole phrases, not single words, so captions and cuts can’t follow the speech.' }
  if (words.length < MIN_TIMED_WORDS) return { problem: `It timed only ${words.length} words of the 20-word test sentence.` }
  if (words[words.length - 1].end - words[0].start < MIN_SPAN_SECONDS) return { problem: 'The words are all given nearly the same time, not one time each.' }
  if (words.filter((word) => word.end > word.start).length < words.length * 0.8) return { problem: 'Most words have no length (they start and end at once).' }
  return { words }
}

const plain = (text: string): string[] => text.toLowerCase().split(/\s+/).map((word) => word.replace(/[^a-z']/g, '')).filter(Boolean)

/** How many of the test sentence's words the endpoint heard (each counted once). */
export function heardCount(words: TimedWord[]): { heard: number; total: number } {
  const expected = plain(SPEECH_CHECK_TEXT)
  const left = new Map<string, number>()
  for (const word of expected) left.set(word, (left.get(word) ?? 0) + 1)
  let heard = 0
  for (const word of plain(words.map((entry) => entry.word).join(' '))) {
    const count = left.get(word) ?? 0
    if (count > 0) {
      heard++
      left.set(word, count - 1)
    }
  }
  return { heard, total: expected.length }
}

export interface TranscriptionTestDeps {
  fetch?: typeof fetch
  /** The spoken clip; the bundled one when missing. */
  sample?: Buffer
}

/**
 * Test for Your endpoint: sends the 6-second spoken clip asking for word timestamps, then checks the
 * server answered, the key was accepted, the model replied with a transcript, every word has a sane
 * start and end time, and it heard the sentence. Messages are fixed sentences, never the provider's text.
 */
export async function testTranscriptionEndpoint(settings: EndpointSettings, deps: TranscriptionTestDeps = {}): Promise<TranscriptionTestResult> {
  const subject = transcriptionTestSubject(settings)
  const result = (ok: boolean, message: string, checks: ProviderCheck[], words: TimedWord[] = []): TranscriptionTestResult =>
    ({ ok, message, checks, words: words.slice(0, SHOWN_WORDS), subject })
  const target = endpointTarget(settings)
  if ('error' in target) return result(false, target.error, [])

  let sample: Buffer
  try {
    sample = deps.sample ?? await readFile(join(getEnginePath(), 'assets', 'speech-check.wav'))
  } catch {
    return result(false, 'BridgeClip’s spoken test clip is missing. Reinstall BridgeClip, then test again.', [])
  }
  const server: ProviderCheck = { id: 'server', state: 'ok', message: 'The server answered.' }
  const key: ProviderCheck = { id: 'key', state: 'ok', message: settings.transcriptionEndpointApiKey.trim() ? 'The key was accepted.' : 'No key sent; the server didn’t ask for one.' }
  let response: Response
  try {
    response = await postToEndpoint(settings, sample, { words: true, language: 'en', timeoutMs: TEST_TIMEOUT_MS, fetch: deps.fetch })
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError'
    // A server that refuses a request before reading the upload may drop the connection mid-send.
    const code = error instanceof Error && error.cause && typeof error.cause === 'object' ? (error.cause as { code?: unknown }).code : undefined
    const dropped = code === 'ECONNRESET' || code === 'EPIPE' || code === 'UND_ERR_SOCKET'
    const message = timedOut ? 'The endpoint didn’t answer within 2 minutes.'
      : dropped ? 'The server cut the connection while the test audio was uploading. It may have refused the key or the request: check both.'
        : 'Nothing answered at this address. Check the URL and that the service is running.'
    return result(false, message, [{ id: 'server', state: dropped ? 'warning' : 'failed', message }])
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => {})
    return result(false, 'The endpoint refused the API key.', [server, { id: 'key', state: 'failed', message: 'The server refused the key. Check it, or whether this service needs one.' }])
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {})
    const message = `Nothing takes audio at ${target.url}. The URL usually ends in /v1.`
    return result(false, message, [{ id: 'server', state: 'failed', message }])
  }
  if (response.status === 429) {
    await response.body?.cancel().catch(() => {})
    return result(false, 'The endpoint is limiting requests right now. Try again in a minute.', [server, key, { id: 'model', state: 'failed', message: 'Rate limited (429).' }])
  }
  if (response.status === 400 || response.status === 422) {
    await response.body?.cancel().catch(() => {})
    const message = `It refused the request for ${target.model}. The model may not exist here, or may not give word timestamps (verbose_json).`
    return result(false, message, [server, key, { id: 'model', state: 'failed', message }])
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    const message = `The endpoint answered HTTP ${response.status}.`
    return result(false, message, [server, key, { id: 'model', state: 'failed', message }])
  }

  let reply: Record<string, unknown> | null = null
  try {
    const parsed: unknown = JSON.parse(await readResponseText(response, MAX_RESPONSE_BYTES, 'too large'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof (parsed as { text?: unknown }).text === 'string') reply = parsed as Record<string, unknown>
  } catch { reply = null }
  if (!reply) {
    const message = 'The reply wasn’t a transcript BridgeClip can read.'
    return result(false, message, [server, key, { id: 'model', state: 'failed', message }])
  }
  const model: ProviderCheck = { id: 'model', state: 'ok', message: `${target.model} sent a transcript.` }
  const raw = wordsOf(reply)
  if (!raw.length) {
    const message = 'It sent text but no word timings, so it can’t time captions or cuts. Use a Whisper model, such as whisper-1.'
    return result(false, message, [server, key, model, { id: 'words', state: 'failed', message }])
  }
  const checked = timedWords(raw, SPEECH_CHECK_SECONDS)
  if ('problem' in checked) return result(false, checked.problem, [server, key, model, { id: 'words', state: 'failed', message: checked.problem }])
  const words = checked.words
  const first = words[0]
  const last = words[words.length - 1]
  const timing: ProviderCheck = { id: 'words', state: 'ok', message: `${words.length} words, each with its own start and end, from ${first.start.toFixed(2)} s to ${last.end.toFixed(2)} s.` }
  const { heard, total } = heardCount(words)
  const heardWell = heard >= Math.ceil(total * HEARD_SHARE)
  const heardCheck: ProviderCheck = heardWell
    ? { id: 'heard', state: 'ok', message: `It heard ${heard} of the ${total} words in the test sentence.` }
    : { id: 'heard', state: 'warning', message: `It heard only ${heard} of the ${total} words in the test sentence. Timings work, but check the model’s accuracy.` }
  return result(true, `Word-by-word timing works: ${words.length} words timed.`, [server, key, model, timing, heardCheck], words)
}
