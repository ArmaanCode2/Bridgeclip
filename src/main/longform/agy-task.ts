import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { resolveCli, spawnCli, type ResolvedCli } from '../assistant/cli-process'
import { checkAgy, parseAgyEmail } from './agy'
import { acquireAgyRun, agyRunActive, onAgyGateChange, type AgyTicket } from './agy-gate'
import { CONVERSATION_ID, findAgyLimit, readAgyLimit } from './agy-transcript'
import { accountLabel } from './settings'
import { skillFolder } from './skill'
import { NO_LOG, clip, interruptedOutcome, outcome, readTaskLog, taskEnvironment, taskPrompt, type TaskContext, type TaskOutcome } from './task-common'

/**
 * Runs research or fact-check on Gemini through `agy -p` (docs/LONGFORM_PHASE2.md § agy task).
 * Every run goes through the pacing gate, and a run is never cut short: Stop only ends the waits
 * before and between runs. A limit pauses the phase until its reset; any other error is retried
 * once after five minutes; an account change blocks it.
 */

const GATE_WAIT_MS = 15 * 60 * 1000
const RETRY_WAIT_MS = 5 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
const OUTPUT_LIMIT = 4 * 1024 * 1024
const STDERR_LIMIT = 16 * 1024

/** agy's allow-rules take folders with forward slashes and a trailing slash. */
function agyFolder(path: string): string {
  const forward = path.replace(/\\/g, '/')
  return forward.endsWith('/') ? forward : `${forward}/`
}

/** `<video>/runner/<task>.agy.json`: read and write the video, read the skill, and the web. */
function writeAgySettings(context: TaskContext): string {
  const gemini = join(homedir(), '.gemini')
  const settings = {
    permissions: {
      allow: [
        `read_file(${agyFolder(context.videoFolder)})`,
        `write_file(${agyFolder(context.videoFolder)})`,
        `read_file(${agyFolder(skillFolder())})`,
        `read_file(${agyFolder(join(gemini, 'skills', 'armaan-longform'))})`,
        `read_file(${agyFolder(join(gemini, 'antigravity', 'skills', 'armaan-longform'))})`,
        'search_web',
        'read_url_content'
      ]
    }
  }
  const folder = join(context.videoFolder, 'runner')
  mkdirSync(folder, { recursive: true })
  const file = join(folder, `${context.task}.agy.json`)
  writeFileSync(file, JSON.stringify(settings, null, 2), 'utf8')
  return file
}

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false)
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(true) }, ms)
    const onAbort = (): void => { clearTimeout(timer); resolve(false) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** checkAgy shows an old status while another agy run is going, so the account is read between runs. */
function agyIdle(signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false)
    if (!agyRunActive()) return resolve(true)
    const done = (value: boolean): void => {
      off()
      signal.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onAbort = (): void => done(false)
    const off = onAgyGateChange(() => { if (!agyRunActive()) done(true) })
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

interface AgyOutput {
  conversationId: string | null
  status: string | null
  tokens: number
  error: string | null
}

/** `--output-format json`: `conversation_id`, `status`, `usage.total_tokens`, `error`. Null when stdout isn't JSON. */
export function parseAgyOutput(stdout: string): AgyOutput | null {
  const text = stdout.trim()
  let value: unknown = null
  try {
    value = JSON.parse(text)
  } catch {
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try { value = JSON.parse(text.slice(start, end + 1)) } catch { /* not JSON */ }
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const json = value as Record<string, unknown>
  const usage = json.usage && typeof json.usage === 'object' ? json.usage as Record<string, unknown> : {}
  const rawError = json.error
  const error = typeof rawError === 'string' && rawError.trim()
    ? rawError
    : rawError && typeof rawError === 'object' && typeof (rawError as { message?: unknown }).message === 'string' ? (rawError as { message: string }).message : null
  return {
    conversationId: typeof json.conversation_id === 'string' && CONVERSATION_ID.test(json.conversation_id) ? json.conversation_id : null,
    status: typeof json.status === 'string' ? json.status : null,
    tokens: typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens) && usage.total_tokens > 0 ? usage.total_tokens : 0,
    error
  }
}

type RunEnd = { kind: 'ok' } | { kind: 'account' } | { kind: 'limit'; resumeAfter: string; reason: string } | { kind: 'error'; reason: string }

/** One agy run with a ticket from the gate. The ticket is always finished, exactly once. */
async function oneRun(cli: ResolvedCli, context: TaskContext, prompt: string, settingsFile: string, email: string, account: string, ticket: AgyTicket): Promise<RunEnd> {
  const started = new Date()
  const work = join(context.videoFolder, '.work')
  const logFile = join(work, `agy-${context.task}-${started.toISOString().replace(/[:.]/g, '-')}.log`)
  let conversationId: string | null = null
  const report = (result: 'ok' | 'limit' | 'error', detail: string | null): void => {
    context.onAgyRun({ conversationId, images: 0, result, account, startedAt: started.toISOString(), endedAt: new Date().toISOString(), detail }, 'task')
  }
  try {
    // Inside the try, so a missing or locked video folder still finishes the ticket.
    mkdirSync(work, { recursive: true })
    const run = spawnCli(cli, [
      '-p', prompt,
      '--model', context.choice.model,
      '--effort', context.choice.effort,
      '--output-format', 'json',
      '--settings', settingsFile,
      '--log-file', logFile
    ], { cwd: context.videoFolder, env: taskEnvironment(cli.pathValue, context) })
    run.child.stdin?.on('error', () => {})
    run.child.stdin?.end()
    let stdout = ''
    let stderr = ''
    run.child.stdout?.on('data', (chunk: Buffer) => { if (stdout.length < OUTPUT_LIMIT) stdout += chunk.toString('utf8') })
    run.child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_LIMIT) })
    // Never stopped from here: Stop and Quit wait for this.
    const { code } = await run.exited

    const output = parseAgyOutput(stdout)
    conversationId = output?.conversationId ?? null
    if (conversationId) context.onConversation(conversationId)
    if (output?.tokens) context.onTokens(output.tokens)

    // The run's JSON can say it went well while the transcript holds a 429.
    const fromTranscript = conversationId ? readAgyLimit(conversationId) : null
    const limit = fromTranscript?.limited ? fromTranscript : findAgyLimit(`${output?.error ?? ''}\n${stderr}`)
    if (limit.limited) {
      ticket.finish({ result: 'limit', conversationId, blockedUntil: limit.resetAt })
      report('limit', limit.message)
      return { kind: 'limit', resumeAfter: limit.resetAt ?? new Date(Date.now() + HOUR_MS).toISOString(), reason: limit.message ?? 'agy reported a limit.' }
    }

    const failed = code !== 0 || !output || !!output.error || /error|fail|cancel/i.test(output.status ?? '')
    const detail = output?.error ? clip(output.error, 400) : !output ? clip(stderr || 'agy printed no result.', 400) : code !== 0 ? `agy exited with code ${code}.` : null
    let after: string | null = null
    try { after = parseAgyEmail(readFileSync(logFile, 'utf8')) } catch { /* no log */ }
    ticket.finish({ result: failed ? 'error' : 'ok', conversationId })
    report(failed ? 'error' : 'ok', detail)
    if (after && after.toLowerCase() !== email.toLowerCase()) return { kind: 'account' }
    if (failed) return { kind: 'error', reason: detail ?? 'agy reported an error.' }
    return { kind: 'ok' }
  } finally {
    // Already finished on every normal path; this covers an unexpected throw.
    ticket.finish({ result: 'error', conversationId })
  }
}

export async function runAgyTask(context: TaskContext): Promise<TaskOutcome> {
  const cli = await resolveCli('agy')
  if (!cli) return outcome('blocked', 'The Antigravity CLI (agy) is not installed. Install it, then sign in under Long-form Settings → Accounts.')
  if (!(await agyIdle(context.signal))) return interruptedOutcome(context)
  const status = await checkAgy()
  if (!status.email) return outcome('blocked', 'agy is not signed in. Sign in under Long-form Settings → Accounts.')
  const email = status.email
  const account = accountLabel(email) ?? email
  context.onAccount(account)
  const settingsFile = writeAgySettings(context)
  const prompt = taskPrompt(context, account)

  for (let attempt = 1; ; attempt++) {
    const answer = await acquireAgyRun({ videoId: context.videoId, images: 0, maxWaitMs: GATE_WAIT_MS, signal: context.signal })
    if (!answer.ok) return context.signal.aborted ? interruptedOutcome(context) : outcome('paused', answer.reason, answer.resumeAfter)
    const startedAt = Date.now()
    const end = await oneRun(cli, context, prompt, settingsFile, email, account, answer.ticket)
    if (end.kind === 'limit') return outcome('paused', end.reason, end.resumeAfter)
    if (end.kind === 'account') return outcome('blocked', 'account changed during the task')
    if (end.kind === 'error') {
      if (attempt >= 2) return outcome('blocked', `agy failed twice. ${end.reason}`)
      // One retry after five minutes, through the gate again. Stop ends the wait.
      if (!(await sleep(RETRY_WAIT_MS, context.signal))) return interruptedOutcome(context)
      continue
    }
    return readTaskLog(context, startedAt) ?? outcome('blocked', NO_LOG)
  }
}
