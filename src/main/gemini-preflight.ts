import { statSync } from 'fs'
import { getVideoDurationSeconds } from './file-manager'
import { DECISION_USAGE_KEYS, limitNumber, nextPacificMidnight, resetTime, usedToday } from './gemini-limits'
import { loadSettings, type AppSettings } from './settings-store'

/**
 * Before a clip job starts: whether today's Gemini Decision requests are used up (the review is on, so the job would
 * stop at its first clip, or with Both its clips would be made without Gemini's review), and whether the person's
 * Gemini transcription requests left today cover the video.
 * Only a local file's length is known before the job starts; a link's is checked by the engine, which stops
 * when the day's requests are used and keeps the transcript so far.
 */

/** As the engine cuts Gemini's audio (GEMINI_CHUNK_SECONDS): one request per two-minute part. */
const PART_SECONDS = 120
/** As the engine pads a chosen range on each side (TRANSCRIPTION_RANGE_PAD_SECONDS). */
const RANGE_PAD_SECONDS = 5

export interface GeminiPreflight {
  /** Which daily limit: Gemini transcription's, or Gemini Decision's (then needed is 1 and remaining 0): decision for
   *  the one chosen model (the job would stop), decision-both when Both's two models are used (clips made without review). */
  model: 'transcribe' | 'decision' | 'decision-both'
  needed: number
  remaining: number
  limit: number
  resetsAt: number
  /** "1:30 PM", in this computer's time. */
  resetTime: string
}

interface PreflightRequest {
  videoUrl?: unknown
  workflow?: unknown
  startTimeSeconds?: unknown
  endTimeSeconds?: unknown
  resumeTranscriptPath?: unknown
}

export async function geminiPreflight(raw: unknown, deps: {
  settings?: AppSettings; duration?: (path: string) => Promise<number | null>; now?: number; usagePath?: string
} = {}): Promise<GeminiPreflight | null> {
  const settings = deps.settings ?? loadSettings()
  if (!raw || typeof raw !== 'object') return null
  const now = deps.now ?? Date.now()
  // The review is on and today's Decision requests are used (each model has its own count): with one model the job would
  // transcribe and plan, then stop at its first clip. With Both and both models used, its clips would be made without
  // review; that is said only when transcription has nothing to flag, since a transcription shortfall stops the job.
  const decisionLimit = limitNumber(settings.geminiDecisionRpd)
  let unreviewed: GeminiPreflight | null = null
  if (settings.geminiDecisionReview === 'on' && decisionLimit) {
    const used = (model: keyof typeof DECISION_USAGE_KEYS): boolean => usedToday(DECISION_USAGE_KEYS[model], now, deps.usagePath) >= decisionLimit
    const resetsAt = nextPacificMidnight(now)
    const flag = (model: 'decision' | 'decision-both'): GeminiPreflight =>
      ({ model, needed: 1, remaining: 0, limit: decisionLimit, resetsAt, resetTime: resetTime(resetsAt) })
    if (settings.geminiDecisionModel === 'both') {
      if (used('gemini-decision-2') && used('gemini-decision-1')) unreviewed = flag('decision-both')
    } else if (used(settings.geminiDecisionModel === 'gemini-decision-2' ? 'gemini-decision-2' : 'gemini-decision-1')) {
      return flag('decision')
    }
  }
  const limit = limitNumber(settings.geminiTranscriptionRpd)
  if (settings.transcriptionSource !== 'gemini' || !limit) return unreviewed
  const request = raw as PreflightRequest
  // Continuing from a saved transcript transcribes only what is left, or nothing.
  if (typeof request.resumeTranscriptPath === 'string' && request.resumeTranscriptPath) return unreviewed
  const source = typeof request.videoUrl === 'string' ? request.videoUrl : ''
  try {
    if (!source || /^https?:/i.test(source) || !statSync(source).isFile()) return unreviewed
  } catch {
    return unreviewed
  }
  const length = await (deps.duration ?? getVideoDurationSeconds)(source)
  if (!length || length <= 0) return unreviewed
  // A reviewed run transcribes the whole source for context; otherwise only the chosen range.
  const reviews = request.workflow === 'review' || settings.jevEnabled === 'on'
  const start = typeof request.startTimeSeconds === 'number' ? request.startTimeSeconds : 0
  const end = typeof request.endTimeSeconds === 'number' ? request.endTimeSeconds : length
  const seconds = reviews ? length : Math.max(0, Math.min(length, end + RANGE_PAD_SECONDS) - Math.max(0, start - RANGE_PAD_SECONDS))
  const needed = Math.max(1, Math.ceil(seconds / PART_SECONDS))
  const remaining = Math.max(0, limit - usedToday('transcribe', now, deps.usagePath))
  if (needed <= remaining) return unreviewed
  const resetsAt = nextPacificMidnight(now)
  return { model: 'transcribe', needed, remaining, limit, resetsAt, resetTime: resetTime(resetsAt) }
}
