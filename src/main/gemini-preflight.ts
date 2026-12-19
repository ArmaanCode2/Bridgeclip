import { statSync } from 'fs'
import { getVideoDurationSeconds } from './file-manager'
import { limitNumber, nextPacificMidnight, resetTime, usedToday } from './gemini-limits'
import { loadSettings, type AppSettings } from './settings-store'

/**
 * Before a clip job starts: whether today's Gemini Decision requests are used up (the review is on, so the job would
 * stop at its first clip), and whether the person's Gemini transcription requests left today cover the video.
 * Only a local file's length is known before the job starts; a link's is checked by the engine, which stops
 * when the day's requests are used and keeps the transcript so far.
 */

/** As the engine cuts Gemini's audio (GEMINI_CHUNK_SECONDS): one request per two-minute part. */
const PART_SECONDS = 120
/** As the engine pads a chosen range on each side (TRANSCRIPTION_RANGE_PAD_SECONDS). */
const RANGE_PAD_SECONDS = 5

export interface GeminiPreflight {
  /** Which daily limit: Gemini transcription's, or Gemini Decision's (then needed is 1 and remaining 0). */
  model: 'transcribe' | 'decision'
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
  // The review is on and today's Decision requests are used: the job would transcribe and plan, then stop at its first clip.
  const decisionLimit = limitNumber(settings.geminiDecisionRpd)
  if (settings.geminiDecisionReview === 'on' && decisionLimit && usedToday('decision', now, deps.usagePath) >= decisionLimit) {
    const resetsAt = nextPacificMidnight(now)
    return { model: 'decision', needed: 1, remaining: 0, limit: decisionLimit, resetsAt, resetTime: resetTime(resetsAt) }
  }
  const limit = limitNumber(settings.geminiTranscriptionRpd)
  if (settings.transcriptionSource !== 'gemini' || !limit) return null
  const request = raw as PreflightRequest
  // Continuing from a saved transcript transcribes only what is left, or nothing.
  if (typeof request.resumeTranscriptPath === 'string' && request.resumeTranscriptPath) return null
  const source = typeof request.videoUrl === 'string' ? request.videoUrl : ''
  try {
    if (!source || /^https?:/i.test(source) || !statSync(source).isFile()) return null
  } catch {
    return null
  }
  const length = await (deps.duration ?? getVideoDurationSeconds)(source)
  if (!length || length <= 0) return null
  // A reviewed run transcribes the whole source for context; otherwise only the chosen range.
  const reviews = request.workflow === 'review' || settings.jevEnabled === 'on'
  const start = typeof request.startTimeSeconds === 'number' ? request.startTimeSeconds : 0
  const end = typeof request.endTimeSeconds === 'number' ? request.endTimeSeconds : length
  const seconds = reviews ? length : Math.max(0, Math.min(length, end + RANGE_PAD_SECONDS) - Math.max(0, start - RANGE_PAD_SECONDS))
  const needed = Math.max(1, Math.ceil(seconds / PART_SECONDS))
  const remaining = Math.max(0, limit - usedToday('transcribe', now, deps.usagePath))
  if (needed <= remaining) return null
  const resetsAt = nextPacificMidnight(now)
  return { model: 'transcribe', needed, remaining, limit, resetsAt, resetTime: resetTime(resetsAt) }
}
