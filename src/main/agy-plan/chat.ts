import { StringDecoder } from 'string_decoder'
import { cliEnvironment, resolveCli, spawnCli, type ResolvedCli } from '../assistant/cli-process'
import { acquireAgyLock, isAgyHeldForQuit, setAgyPlanRunning, setAgyPlanStop } from '../agy-lock'
import { agyPlanWorkspace } from './workspace'
import { agyConversationExists, deleteAgyConversations, forgetMainConversation, rememberMainConversation, type AgyCleanupDeps } from './sessions'

/**
 * One question to the person's Google plan from the main process, for metadata writing and Test
 * connection. A clip job asks from the engine instead (engine/clip_engine/services/agy_plan.py); both
 * run agy the same way: print mode with one stream-json text message on stdin, no tool allowed, an
 * empty folder and an allowlisted environment. agy's print mode takes text only, so there is no
 * picture. Messages are fixed sentences, because agy's own text can echo the request. agy saves
 * every run as a conversation; these belong to no job, so each is deleted as soon as it has answered.
 */

export interface AgyPlanQuestion {
  system: string
  prompt: string
  schema: object
  /** An id agy lists. It carries its thinking level, so no separate effort is sent. */
  model: string
  timeoutMs: number
}

export type AgyPlanAnswer = { ok: true; content: string } | { ok: false; message: string }

interface ResultEvent {
  status?: unknown
  response?: unknown
  error?: unknown
  finished_reason?: unknown
}

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024
/** Every tool soft-denied: a question needs none, and agy may not read or change files. */
const NO_TOOLS = JSON.stringify({ permissions: { allow: [] } })

const NOT_INSTALLED = 'Your Google plan needs the Antigravity CLI (agy), which is not installed on this computer.'
const TOO_LONG = 'Your Google plan took too long to answer. Try again, or use a faster model.'
const NO_ANSWER = 'Your Google plan could not answer. Try again.'
const LIMIT = 'Your Google plan reached its usage limit. Try again after it resets.'

const NOT_SIGNED_IN = 'Your Google plan is not available: agy is not signed in. Open a terminal, run agy and sign in.'
const MODEL = 'Your Google plan cannot use this model. Pick another in Settings.'
const MODEL_WORDS = /(?:unknown|invalid|unsupported) model|model[^.\n]{0,60}not (?:found|supported)/i

/**
 * agy's words -> the sentence shown, as the engine's agy_plan.py does. Without agy's structured
 * AGY_ERROR line only exact phrases count: an offline error that merely names Google's sign-in host
 * is not a signed-out agy.
 */
const FAILURES: readonly { words: RegExp; message: string }[] = [
  { words: /RESOURCE_EXHAUSTED|exhausted your capacity|quota will reset/i, message: LIMIT },
  { words: /\bunauthenticated\b|invalid authentication credentials|\bnot (?:signed|logged) in\b|\bplease (?:sign|log) in\b/i, message: NOT_SIGNED_IN },
  { words: MODEL_WORDS, message: MODEL }
]

/** Every string and number in agy's `AGY_ERROR: {...}` line, or null when it printed none. */
function structuredError(stderr: string): (string | number)[] | null {
  for (const line of stderr.split(/\r?\n/)) {
    const at = line.indexOf('AGY_ERROR:')
    if (at === -1) continue
    try {
      const values: (string | number)[] = []
      const walk = (value: unknown): void => {
        if (typeof value === 'string' || typeof value === 'number') values.push(value)
        else if (value && typeof value === 'object') Object.values(value).forEach(walk)
      }
      walk(JSON.parse(line.slice(at + 'AGY_ERROR:'.length)))
      return values
    } catch { /* not JSON: keep looking */ }
  }
  return null
}

/** The conversation agy named in its first event, if any. */
export function agyConversationId(stdout: string): string | null {
  for (const line of stdout.split('\n')) {
    try {
      const event = JSON.parse(line) as { event?: unknown; conversation_id?: unknown }
      if (event && event.event === 'init' && typeof event.conversation_id === 'string') return event.conversation_id
    } catch { /* not an event */ }
  }
  return null
}

/** The one message a run takes, as stdin. agy has no system prompt flag, so the instructions lead the text. */
export function agyPlanMessage(question: AgyPlanQuestion): string {
  const content = question.system ? `${question.system}\n\n${question.prompt}` : question.prompt
  return `${JSON.stringify({ event: 'user', message: { role: 'user', content } })}\n`
}

export function agyPlanArgs(question: AgyPlanQuestion): string[] {
  return [
    // An empty prompt flag: the message comes on stdin, so its length is not limited by the command line.
    '-p=',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    // No --effort: agy refuses one that disagrees with the level in the model id.
    '--model', question.model,
    '--disable-slash-commands',
    '--settings', NO_TOOLS,
    '--json-schema', JSON.stringify(question.schema)
  ]
}

/** A finished run's answer, or why there is none. */
export function readAgyRun(stdout: string, stderr: string): AgyPlanAnswer {
  let result: ResultEvent | null = null
  for (const line of stdout.split('\n')) {
    try {
      const event = JSON.parse(line) as { event?: unknown; result?: unknown }
      if (event && event.event === 'result' && event.result && typeof event.result === 'object') result = event.result as ResultEvent
    } catch { /* Not every line agy prints is an event. */ }
  }
  if (result && result.status === 'SUCCESS' && result.finished_reason === undefined) {
    const content = typeof result.response === 'string' ? result.response.trim() : ''
    return content ? { ok: true, content } : { ok: false, message: NO_ANSWER }
  }
  if (result?.finished_reason === 'print_timeout') return { ok: false, message: TOO_LONG }
  const text = `${typeof result?.error === 'string' ? result.error : ''} ${stderr}`
  const structured = structuredError(stderr)
  if (structured) {
    const named = (code: number, status: string): boolean => structured.some((value) => value === code || (typeof value === 'string' && value.toUpperCase() === status))
    if (named(429, 'RESOURCE_EXHAUSTED')) return { ok: false, message: LIMIT }
    if (named(401, 'UNAUTHENTICATED')) return { ok: false, message: NOT_SIGNED_IN }
    return { ok: false, message: MODEL_WORDS.test(text) ? MODEL : NO_ANSWER }
  }
  return { ok: false, message: FAILURES.find(({ words }) => words.test(text))?.message ?? NO_ANSWER }
}

export async function askAgyPlan(question: AgyPlanQuestion, deps: { cli?: ResolvedCli | null; cwd?: string; cleanup?: AgyCleanupDeps } = {}): Promise<AgyPlanAnswer> {
  if (isAgyHeldForQuit()) return { ok: false, message: NO_ANSWER }
  const cli = deps.cli === undefined ? await resolveCli('agy') : deps.cli
  if (!cli) return { ok: false, message: NOT_INSTALLED }
  const deadline = Date.now() + question.timeoutMs
  const waitAbort = new AbortController()
  const waitTimer = setTimeout(() => waitAbort.abort(), question.timeoutMs)
  const release = await acquireAgyLock(waitAbort.signal)
  clearTimeout(waitTimer)
  if (!release) return { ok: false, message: TOO_LONG }
  if (isAgyHeldForQuit()) {
    release()
    return { ok: false, message: NO_ANSWER }
  }
  const remainingMs = Math.max(100, deadline - Date.now())
  setAgyPlanRunning(1)
  try {
    const run = spawnCli(cli, agyPlanArgs(question), { cwd: deps.cwd ?? agyPlanWorkspace(), env: cliEnvironment(cli.pathValue) })
    let stoppedByUser = false
    let timedOut = false
    let graceTimer: NodeJS.Timeout | undefined
    let resolveGrace: (() => void) | null = null
    const stop = (): void => {
      run.stop()
      if (!graceTimer) graceTimer = setTimeout(() => resolveGrace?.(), 30_000)
    }
    setAgyPlanStop(() => { stoppedByUser = true; stop() })
    const initDecoder = new StringDecoder('utf8')
    let lineBuf = ''
    let skipUntilNewline = false
    let seenConversation: string | null = null
    const collect = (stream: NodeJS.ReadableStream | null, watchInit: boolean): (() => string) => {
      const chunks: Buffer[] = []
      let size = 0
      stream?.on('data', (chunk: Buffer) => {
        size += chunk.byteLength
        if (size <= MAX_OUTPUT_BYTES) chunks.push(chunk)
        if (watchInit && !seenConversation) {
          const text = initDecoder.write(chunk)
          for (const piece of text.split(/(?<=\n)/)) {
            if (skipUntilNewline) {
              if (piece.endsWith('\n')) skipUntilNewline = false
              continue
            }
            if (piece.endsWith('\n')) {
              const id = agyConversationId(lineBuf + piece)
              lineBuf = ''
              if (id) {
                seenConversation = id
                rememberMainConversation(id)
                break
              }
            } else if (lineBuf.length + piece.length <= 256 * 1024) {
              lineBuf += piece
            } else {
              lineBuf = ''
              skipUntilNewline = true
            }
          }
        }
      })
      return () => Buffer.concat(chunks).toString('utf-8')
    }
    const stdout = collect(run.child.stdout, true)
    const stderr = collect(run.child.stderr, false)
    // Writing to a program that failed to start reports the same failure again.
    run.child.stdin?.on('error', () => {})
    run.child.stdin?.end(agyPlanMessage(question))
    const exitOrGrace = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      resolveGrace = () => resolve({ code: null, signal: 'SIGKILL' })
      const timer = setTimeout(() => {
        timedOut = true
        stop()
      }, remainingMs)
      void run.exited.then((res) => { clearTimeout(timer); clearTimeout(graceTimer); resolve(res) })
    })
    const { code, signal } = await exitOrGrace
    clearTimeout(graceTimer)
    setAgyPlanStop(null)
    // No exit code and no signal: the program never started.
    if (code === null && signal === null) return { ok: false, message: NOT_INSTALLED }
    // Answered, failed or stopped: the conversation agy saved for this question goes now. Until it is
    // gone it stays out of Long-form's count of agy runs outside its pacing.
    const conversation = seenConversation ?? agyConversationId(stdout())
    if (conversation) {
      rememberMainConversation(conversation)
      await deleteAgyConversations([conversation], { cli, ...deps.cleanup }).catch(() => null)
      if (!agyConversationExists(conversation, deps.cleanup?.data)) forgetMainConversation(conversation)
    }
    if (timedOut || stoppedByUser) return { ok: false, message: TOO_LONG }
    return readAgyRun(stdout(), stderr())
  } finally {
    setAgyPlanStop(null)
    setAgyPlanRunning(-1)
    release()
  }
}
