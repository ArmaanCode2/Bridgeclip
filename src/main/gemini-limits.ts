import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { app } from 'electron'
import { GEMINI_USAGE_LOG_FILE, nextPacificMidnight, pacificDate } from '../shared/gemini-day'

/**
 * The person's own Gemini rate limits (requests and tokens per minute, requests per day), kept by every
 * process that calls Gemini: the engine's clip jobs (engine/clip_engine/services/gemini_limits.py) and the
 * app itself (the Test button, titles and captions). They share one append-only file in userData, one JSON
 * line per request sent; tests/fixtures/gemini/usage-log.txt pins the format both sides read:
 *
 *   {"t": <send time, epoch ms>, "m": "transcribe" | "decision" | "decision-2", "k": <tokens>}
 *   {"t": <that send time>, "m": ..., "k": <actual minus estimate>, "fix": 1}
 *
 * Google counts a day from midnight Pacific time.
 */

/** decision is Gemini Decision 1 (the key its lines were always written with), decision-2 is Gemini Decision 2. */
export type GeminiUsageModel = 'transcribe' | 'decision' | 'decision-2'
/** Each Gemini Decision model's key in the usage file: each has its own count against the same limits. */
export const DECISION_USAGE_KEYS = { 'gemini-decision-1': 'decision', 'gemini-decision-2': 'decision-2' } as const satisfies Record<string, GeminiUsageModel>
export interface GeminiLimits { rpm: number; tpm: number; rpd: number }
interface Entry { t: number; m: string; k: number; fix?: number }

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * 60_000
const MAX_WAIT_MS = 30_000
const LOCK_WAIT_MS = 1000
const LOCK_STALE_MS = 5000
/** Requests a Gemini transcription part counts: about 25 tokens a second of audio (Google's estimate), plus its text. */
export const TRANSCRIBE_TOKENS_PER_SECOND = 25

export function usageLogPath(): string {
  return join(app.getPath('userData'), GEMINI_USAGE_LOG_FILE)
}

export { pacificDate, nextPacificMidnight, resetTime } from '../shared/gemini-day'

export { limitNumber } from '../shared/gemini-day'

function entries(model: GeminiUsageModel, since: number, path: string): Entry[] {
  let text: string
  try { text = readFileSync(path, 'utf8') } catch { return [] }
  const found: Entry[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue
    try {
      const entry = JSON.parse(line) as Partial<Entry>
      if (entry && entry.m === model && Number.isInteger(entry.t) && typeof entry.k === 'number' && Number.isFinite(entry.k) && entry.t! >= since) found.push(entry as Entry)
    } catch { /* A damaged line is skipped. */ }
  }
  return found
}

function append(entry: Entry, path: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, JSON.stringify(entry) + '\n')
  } catch { /* Counting never stops the request; Google's own limit still answers. */ }
}

/** Requests sent to this model so far today (Pacific). */
export function usedToday(model: GeminiUsageModel, now = Date.now(), path = usageLogPath()): number {
  const today = pacificDate(now)
  return entries(model, now - 2 * DAY_MS, path).filter((entry) => !entry.fix && pacificDate(entry.t) === today).length
}

export class GeminiDailyLimitError extends Error {
  constructor(readonly model: GeminiUsageModel, readonly limit: number, readonly resetsAt: number) {
    super(`${model === 'transcribe' ? 'Gemini transcription' : 'Gemini Decision'} daily limit reached`)
  }
}

/**
 * Counts one request of about `tokens` tokens once the limits allow it, waiting if they don't; returns its
 * send time. Throws GeminiDailyLimitError when the day's requests are used.
 */
export async function reserveGeminiRequest(model: GeminiUsageModel, limits: GeminiLimits, tokens: number, options: {
  now?: () => number; sleep?: (ms: number) => Promise<void>; path?: string
} = {}): Promise<number> {
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  const path = options.path ?? usageLogPath()
  const cost = Math.max(0, Math.round(tokens))
  for (;;) {
    // Reading, deciding and writing happen under the lock, with nothing awaited in between.
    const decided = await withLock(path, (): { sent: number } | { wait: number } => {
      const at = now()
      const rows = entries(model, at - 2 * DAY_MS, path)
      if (limits.rpd) {
        const today = pacificDate(at)
        if (rows.filter((entry) => !entry.fix && pacificDate(entry.t) === today).length >= limits.rpd) {
          throw new GeminiDailyLimitError(model, limits.rpd, nextPacificMidnight(at))
        }
      }
      const window = rows.filter((entry) => entry.t > at - MINUTE_MS)
      let wait = 0
      if (limits.rpm) {
        const sends = window.filter((entry) => !entry.fix).map((entry) => entry.t).sort((a, b) => a - b)
        if (sends.length >= limits.rpm) wait = Math.max(wait, sends[sends.length - limits.rpm] + MINUTE_MS - at)
      }
      if (limits.tpm && window.length) {
        let total = window.reduce((sum, entry) => sum + entry.k, 0)
        if (total + cost > limits.tpm) {
          // A request bigger than the whole limit goes alone, once the minute is empty.
          const sorted = [...window].sort((a, b) => a.t - b.t)
          let until = sorted[sorted.length - 1].t + MINUTE_MS - at
          for (const entry of sorted) {
            total -= entry.k
            if (total + cost <= limits.tpm || total <= 0) { until = entry.t + MINUTE_MS - at; break }
          }
          wait = Math.max(wait, until)
        }
      }
      if (wait > 0) return { wait }
      append({ t: at, m: model, k: cost }, path)
      return { sent: at }
    })
    if ('sent' in decided) return decided.sent
    await sleep(Math.min(decided.wait + 50, MAX_WAIT_MS))
  }
}

/**
 * Runs `decide` holding a lock file beside the usage file, so the engine's processes and this one can't both
 * take the last request of a minute or a day (engine/clip_engine/services/gemini_limits.py takes the same lock).
 * A lock older than LOCK_STALE_MS was left by a process that died; one that can't be had within LOCK_WAIT_MS
 * is gone without: counting never stops a request.
 */
async function withLock<T>(path: string, decide: () => T): Promise<T> {
  const lock = `${path}.lock`
  const deadline = Date.now() + LOCK_WAIT_MS
  let held = false
  for (;;) {
    try {
      mkdirSync(dirname(lock), { recursive: true })
      closeSync(openSync(lock, 'wx'))
      held = true
      break
    } catch (error) {
      // EPERM: on Windows, a lock file whose delete is still pending can't be made again yet.
      if (!['EEXIST', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) break
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) { rmSync(lock, { force: true }); continue }
      } catch { /* Gone meanwhile: try again. */ }
      if (Date.now() > deadline) break
      await new Promise<void>((done) => setTimeout(done, 10))
    }
  }
  try {
    return decide()
  } finally {
    if (held) rmSync(lock, { force: true })
  }
}

/** Google's own count of a request's tokens replaces the estimate. */
export function correctGeminiRequest(model: GeminiUsageModel, sentAt: number, estimated: number, actual: unknown, path = usageLogPath()): void {
  if (typeof actual === 'number' && Number.isFinite(actual) && actual >= 0 && Math.round(actual) !== Math.round(estimated)) {
    append({ t: sentAt, m: model, k: Math.round(actual) - Math.round(estimated), fix: 1 }, path)
  }
}

/** Drops lines older than three days, so the file each request reads stays small. Run once at start, before any job. */
export function pruneUsageLog(now = Date.now(), path = usageLogPath()): void {
  if (!existsSync(path)) return
  try {
    const kept = readFileSync(path, 'utf8').split(/\r?\n/).filter((line) => {
      try {
        const entry = JSON.parse(line) as Partial<Entry>
        return Number.isInteger(entry?.t) && entry.t! >= now - 3 * DAY_MS
      } catch { return false }
    })
    writeFileSync(path, kept.length ? kept.join('\n') + '\n' : '')
  } catch { /* Kept as it is; it is read the same way. */ }
}
