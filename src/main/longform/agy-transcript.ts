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

/** "1d2h", "4h53m24.4s", "53m", "90s" → milliseconds. */
export function parseDuration(text: string): number | null {
  const match = text.match(/^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/)
  if (!match || !match[0]) return null
  const [, d, h, m, s] = match
  return (((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(m ?? 0)) * 60 + Number(s ?? 0)) * 1000
}

const LIMIT_SIGNAL = /RESOURCE_EXHAUSTED|"code":\s*429|\\"code\\":\s*429|quota will reset|exhausted your capacity/i
const STAMP_PATTERN = /quotaResetTimeStamp\\?"\s*:\s*\\?"(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))/g
const DELAY_PATTERN = /quotaResetDelay\\?"\s*:\s*\\?"([\ddhms.]+)/g
const RESET_AFTER_PATTERN = /reset after ([\ddhms.]+)/gi
const MESSAGE_PATTERN = /(You have exhausted your capacity[^"\\]{0,200})/g

function lastMatch(text: string, pattern: RegExp): string | undefined {
  let found: string | undefined
  for (const match of text.matchAll(pattern)) found = match[1]
  return found
}

function parseLimitFromText(text: string, now: number): AgyLimitFound {
  if (!LIMIT_SIGNAL.test(text)) return { limited: false, resetAt: null, message: null }
  const message = lastMatch(text, MESSAGE_PATTERN) ?? 'agy reported a quota or rate limit.'
  const stamp = lastMatch(text, STAMP_PATTERN)
  if (stamp && Number.isFinite(Date.parse(stamp))) return { limited: true, resetAt: new Date(stamp).toISOString(), message }
  const delay = lastMatch(text, DELAY_PATTERN) ?? lastMatch(text, RESET_AFTER_PATTERN)
  const ms = delay ? parseDuration(delay.replace(/\.$/, '')) : null
  return { limited: true, resetAt: ms !== null ? new Date(now + ms).toISOString() : null, message }
}

function isNonLimitErrorObject(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
  const obj = payload as Record<string, unknown>
  const hasCode = typeof obj.code === 'number'
  const rawStatus = typeof obj.status === 'string' ? obj.status.trim() : ''
  const upperStatus = rawStatus.toUpperCase()
  const hasSpecificStatus = rawStatus.length > 0 && upperStatus !== 'ERROR' && upperStatus !== 'FAILED'
  if (!hasCode && !hasSpecificStatus) return false
  return obj.code !== 429 && upperStatus !== 'RESOURCE_EXHAUSTED'
}

function structuredErrorPayload(record: Record<string, unknown>): unknown[] {
  const kind = typeof record.type === 'string' ? record.type.toUpperCase() : ''
  if (kind === 'USER_INPUT' || kind === 'TOOL_RESULT' || kind === 'FUNCTION_RESPONSE') return []
  const payloads: unknown[] = []
  if (record.error !== undefined && !isNonLimitErrorObject(record.error)) payloads.push(record.error)
  if (Array.isArray(record.errors)) {
    for (const entry of record.errors) {
      if (!isNonLimitErrorObject(entry)) payloads.push(entry)
    }
  }
  if (record.event === 'error' || record.code === 429 || record.status === 'RESOURCE_EXHAUSTED') {
    const top = { status: record.status, code: record.code, message: record.message, details: record.details }
    if (!isNonLimitErrorObject(top)) payloads.push(top)
  }
  return payloads
}

/** Parses transcript JSONL line-by-line, ignoring prompts/tool outputs and returning the latest structured limit. */
export function findAgyLimitInTranscript(text: string, now = Date.now()): AgyLimitFound {
  let latest: AgyLimitFound = { limited: false, resetAt: null, message: null }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || !line.startsWith('{')) continue
    let parsed: unknown
    try { parsed = JSON.parse(line) } catch { continue }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const payloads = structuredErrorPayload(parsed as Record<string, unknown>)
    if (!payloads.length) continue
    for (const payload of payloads) {
      const candidate = parseLimitFromText(JSON.stringify(payload), now)
      if (candidate.limited) {
        const carryReset = latest.resetAt !== null && Date.parse(latest.resetAt) > now ? latest.resetAt : null
        latest = { limited: true, resetAt: candidate.resetAt ?? carryReset, message: candidate.message }
      }
    }
  }
  return latest
}

/** Looks for a quota or rate limit in transcript JSONL (or plain stderr/stdout text), returning the latest match. */
export function findAgyLimit(text: string, now = Date.now()): AgyLimitFound {
  let latest: AgyLimitFound = { limited: false, resetAt: null, message: null }
  const plainLines: string[] = []
  let hasJsonObjectLine = false
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('{')) {
      let parsed: unknown = null
      try { parsed = JSON.parse(line) } catch { parsed = null }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        hasJsonObjectLine = true
        const payloads = structuredErrorPayload(parsed as Record<string, unknown>)
        for (const payload of payloads) {
          const candidate = parseLimitFromText(JSON.stringify(payload), now)
          if (candidate.limited) {
            const carryReset = latest.resetAt !== null && Date.parse(latest.resetAt) > now ? latest.resetAt : null
            latest = { limited: true, resetAt: candidate.resetAt ?? carryReset, message: candidate.message }
          }
        }
        continue
      }
    }
    plainLines.push(line.replace(/^AGY_ERROR:\s*/i, ''))
  }
  if (!hasJsonObjectLine) return parseLimitFromText(text, now)
  if (plainLines.length > 0) {
    const plain = parseLimitFromText(plainLines.join('\n'), now)
    if (plain.limited) {
      const carryReset = latest.resetAt !== null && Date.parse(latest.resetAt) > now ? latest.resetAt : null
      latest = { limited: true, resetAt: plain.resetAt ?? carryReset, message: plain.message }
    }
  }
  return latest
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
    const text = buffer.toString('utf8')
    if (size > maxBytes) {
      const nl = text.indexOf('\n')
      return nl >= 0 ? text.slice(nl + 1) : ''
    }
    return text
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
      const limit = findAgyLimitInTranscript(readTail(file, MAX_TRANSCRIPT_BYTES))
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
