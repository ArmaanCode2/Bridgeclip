import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync, statSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

/**
 * Reading what agy left in its own folder after a run. A run's JSON can say SUCCESS while the real
 * result, such as a 429 with its reset time, is only in the conversation's transcript.
 */

export const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** How much of a transcript's end is read for a limit. */
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024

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

export interface AgyOutput {
  conversationId: string | null
  status: string | null
  tokens: number
  error: string | null
}

/**
 * What `agy -p --output-format json` printed: `conversation_id` (or `conversationId`), `status`,
 * `usage.total_tokens`, `error`. The whole output is tried first, then each line that starts with
 * `{`, last first, then the span from the first `{` to the last `}`. Null when none is a JSON object.
 */
export function parseAgyOutput(stdout: string): AgyOutput | null {
  const text = stdout.trim()
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  const candidates = [
    text,
    ...text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith('{')).reverse(),
    ...(start >= 0 && end > start ? [text.slice(start, end + 1)] : [])
  ]
  for (const candidate of candidates) {
    let value: unknown
    try { value = JSON.parse(candidate) } catch { continue }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const json = value as Record<string, unknown>
    const usage = json.usage && typeof json.usage === 'object' ? json.usage as Record<string, unknown> : {}
    const id = json.conversation_id ?? json.conversationId
    const rawError = json.error
    const error = typeof rawError === 'string' && rawError.trim()
      ? rawError
      : rawError && typeof rawError === 'object' && typeof (rawError as { message?: unknown }).message === 'string' ? (rawError as { message: string }).message : null
    return {
      conversationId: typeof id === 'string' && CONVERSATION_ID.test(id) ? id : null,
      status: typeof json.status === 'string' ? json.status : null,
      tokens: typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens) && usage.total_tokens > 0 ? usage.total_tokens : 0,
      error
    }
  }
  return null
}

/**
 * The file, or only its last `maxBytes` when it is bigger: a limit is reported at the end of a run,
 * and a long conversation's transcript can be far too big to read whole on the main process.
 */
function readTail(file: string, maxBytes: number): string {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const length = Math.min(size, maxBytes)
    const buffer = Buffer.alloc(length)
    readSync(fd, buffer, 0, length, size - length)
    return buffer.toString('utf8')
  } finally {
    closeSync(fd)
  }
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
      const limit = findAgyLimit(readTail(file, MAX_TRANSCRIPT_BYTES))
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

/** agy conversations whose folder was made at or after `sinceMs`, oldest first, with that time. */
export function agyConversationsSince(sinceMs: number): { id: string; startedAt: number }[] {
  const brain = join(agyDataFolder(), 'brain')
  let names: string[] = []
  try { names = readdirSync(brain) } catch { return [] }
  return names.filter((name) => CONVERSATION_ID.test(name)).flatMap((id) => {
    try {
      const info = statSync(join(brain, id))
      const startedAt = info.birthtimeMs || info.ctimeMs
      return info.isDirectory() && startedAt >= sinceMs ? [{ id, startedAt }] : []
    } catch {
      return []
    }
  }).sort((a, b) => a.startedAt - b.startedAt)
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
