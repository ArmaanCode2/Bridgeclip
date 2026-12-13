/** Google's Gemini quota day: a calendar day in Los Angeles. Shared by main (gemini-limits.ts) and the renderer. */

const pacific = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' })

/** The calendar date in Los Angeles, YYYY-MM-DD. */
export function pacificDate(ms: number): string {
  return pacific.format(new Date(ms))
}

/** When the quota day after `now` starts: midnight in Los Angeles, as epoch ms. */
export function nextPacificMidnight(now: number): number {
  const today = pacificDate(now)
  const [year, month, day] = today.split('-').map(Number)
  // Midnight is 07:00 UTC in daylight time and 08:00 UTC otherwise.
  for (const hour of [7, 8]) {
    const at = Date.UTC(year, month - 1, day + 1, hour)
    if (pacificDate(at) !== today && pacificDate(at - 1) === today) return at
  }
  return Date.UTC(year, month - 1, day + 1, 8)
}

/** "1:30 PM" or "1:30 PM tomorrow": when the day's limit resets, in this computer's time. */
export function resetTime(resetsAt: number, now = Date.now()): string {
  const time = new Date(resetsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  return new Date(resetsAt).toDateString() === new Date(now).toDateString() ? time : `${time} tomorrow`
}

/** The file in userData where every process counts its Gemini requests (src/main/gemini-limits.ts). */
export const GEMINI_USAGE_LOG_FILE = 'gemini-usage.log'

/** A limit as typed in Settings: a whole number from 1 up, or anything else as no limit (0). */
export function limitNumber(value: string | undefined): number {
  const number = Number((value ?? '').trim())
  return Number.isInteger(number) && number > 0 ? number : 0
}

/** Failure codes of a job stopped by the person's own Gemini daily limit (engine/clip_engine/error_policy.py). */
export const GEMINI_DAILY_LIMIT_CODES = ['transcription.daily_limit', 'review.daily_limit'] as const
