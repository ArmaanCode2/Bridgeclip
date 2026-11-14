import { existsSync, readFileSync, readdirSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

/**
 * Reading what agy left in its own folder after a run. A run's JSON can say SUCCESS while the real
 * result, such as a 429 with its reset time, is only in the conversation's transcript.
 */

export const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024

export function agyDataFolder(): string {
  return join(homedir(), '.gemini', 'antigravity-cli')
}

export function agyConversationFolder(conversationId: string): string | null {
  return CONVERSATION_ID.test(conversationId) ? join(agyDataFolder(), 'brain', conversationId) : null
}

export interface AgyLimitFound {
  limited: boolean
  /** ISO time the quota resets, when agy said. */
  resetAt: string | null
  message: string | null
}

/** "4h53m24.4s", "53m", "90s" → milliseconds. */
export function parseDuration(text: string): number | null {
  const match = text.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/)
  if (!match || !match[0]) return null
  const [, h, m, s] = match
  return ((Number(h ?? 0) * 60 + Number(m ?? 0)) * 60 + Number(s ?? 0)) * 1000
}

/** Looks for a quota or rate limit in transcript text and works out when it resets. */
export function findAgyLimit(text: string, now = Date.now()): AgyLimitFound {
  if (!/RESOURCE_EXHAUSTED|"code":\s*429|\\"code\\":\s*429|quota will reset|exhausted your capacity/i.test(text)) {
    return { limited: false, resetAt: null, message: null }
  }
  const message = text.match(/(You have exhausted your capacity[^"\\]{0,200})/)?.[1] ?? 'agy reported a quota or rate limit.'
  const stamp = text.match(/quotaResetTimeStamp\\?"\s*:\s*\\?"(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/)?.[1]
  if (stamp && Number.isFinite(Date.parse(stamp))) return { limited: true, resetAt: new Date(stamp).toISOString(), message }
  const delay = text.match(/quotaResetDelay\\?"\s*:\s*\\?"([\dhms.]+)/)?.[1] ?? text.match(/reset after ([\dhms.]+)/i)?.[1]
  const ms = delay ? parseDuration(delay.replace(/\.$/, '')) : null
  return { limited: true, resetAt: ms !== null ? new Date(now + ms).toISOString() : null, message }
}

/** The limit, if any, in a conversation's transcript (and its sub-agents' transcripts). */
export function readAgyLimit(conversationId: string): AgyLimitFound {
  const found: AgyLimitFound = { limited: false, resetAt: null, message: null }
  for (const id of [conversationId, ...agySubConversations(conversationId)]) {
    const folder = agyConversationFolder(id)
    if (!folder) continue
    const file = join(folder, '.system_generated', 'logs', 'transcript.jsonl')
    try {
      if (!existsSync(file)) continue
      const text = readFileSync(file, 'utf8')
      if (text.length > MAX_TRANSCRIPT_BYTES) continue
      const limit = findAgyLimit(text)
      if (limit.limited) {
        found.limited = true
        found.message = found.message ?? limit.message
        // The latest reset wins: no run until every limit has passed.
        if (limit.resetAt && (!found.resetAt || limit.resetAt > found.resetAt)) found.resetAt = limit.resetAt
      }
    } catch { /* an unreadable transcript is not a limit */ }
  }
  return found
}

/** Conversations agy handed work to (for example its image sub-agent), from `.system_generated/subagents/<id>.json`. */
export function agySubConversations(conversationId: string): string[] {
  const folder = agyConversationFolder(conversationId)
  if (!folder) return []
  try {
    return readdirSync(join(folder, '.system_generated', 'subagents'))
      .map((name) => name.replace(/\.json$/, ''))
      .filter((id) => CONVERSATION_ID.test(id) && id !== conversationId)
  } catch {
    return []
  }
}
