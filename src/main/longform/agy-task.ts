import { mkdirSync, readFileSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { resolveCli, spawnCli, type ResolvedCli } from '../assistant/cli-process'
import { parseAgyEmail } from './agy'
import { AGY_RUN_LIMIT_MS, acquireAgyRun, agyRunActive, onAgyGateChange, sleep, waitForAgyRun, type AgyTicket } from './agy-gate'
import { agyIsBusy, agyNotReady, agyReady } from './agy-ready'
import { findAgyLimit, parseAgyOutput, readAgyLimit, type AgyLimitFound } from './agy-transcript'
import { easeOn } from './pc-limit'
import { accountLabel } from './settings'
import { skillFolder } from './skill'
import { NO_LOG, clip, finishedEarlier, interruptedOutcome, outcome, readTaskLog, taskEnvironment, taskPrompt, type TaskContext, type TaskOutcome } from './task-common'

/**
 * Runs research or fact-check on Gemini through `agy -p` (docs/LONGFORM_PHASE2.md § agy task).
 * Every run goes through the pacing gate. Stop doesn't cut a run short, it ends the waits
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

/** Ended by BridgeClip: `timeout` past AGY_RUN_LIMIT_MS, `ended` by the quit dialog (BUG-026). */
type RunEnd = { kind: 'ok' } | { kind: 'account' } | { kind: 'limit'; resumeAfter: string; reason: string; guessed?: boolean } | { kind: 'error'; reason: string } | { kind: 'timeout' } | { kind: 'ended' }

const TIMED_OUT = `agy didn’t finish within its time limit (${AGY_RUN_LIMIT_MS / HOUR_MS} hours), so BridgeClip ended it. Start the phase again when you’re ready.`

export type AgyRunVerdict = { kind: 'ok'; recovered: boolean } | { kind: 'limit'; resumeAfter: string; reason: string; guessed?: boolean } | { kind: 'error' }

/**
 * How one agy run ended (BUG-022). `failed`: its exit code or JSON said so; `finished`: it wrote this run's
 * task log as done. A run whose own log says done did its work, even if agy's last turn failed, so a
 * limit in the transcript only counts for a run that didn't finish: agy can get past a 429 inside a run,
 * as the image run already allows (agy-images.ts). A reset time already past is no reason to wait, so
 * the run then counts as it ended.
 */
export function agyRunVerdict(run: { failed: boolean; finished: boolean; limit: AgyLimitFound }, now = Date.now()): AgyRunVerdict {
  const { limit } = run
  if (run.finished) return { kind: 'ok', recovered: limit.limited }
  const resetPassed = limit.resetAt !== null && Date.parse(limit.resetAt) <= now
  if (limit.limited && !resetPassed) {
    const reason = limit.message ?? 'agy reported a limit.'
    // No reset time: an hour is BridgeClip's guess, marked so a run of guesses can be limited (BUG-090).
    return limit.resetAt ? { kind: 'limit', resumeAfter: limit.resetAt, reason } : { kind: 'limit', resumeAfter: new Date(now + HOUR_MS).toISOString(), reason, guessed: true }
  }
  return run.failed ? { kind: 'error' } : { kind: 'ok', recovered: false }
}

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
    easeOn(run.child)
    run.child.stdin?.on('error', () => {})
    run.child.stdin?.end()
    // The end is kept: the result is the last thing agy prints (BUG-062).
    let stdout = ''
    let stderr = ''
    run.child.stdout?.on('data', (chunk: Buffer) => { stdout = (stdout + chunk.toString('utf8')).slice(-OUTPUT_LIMIT) })
    run.child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_LIMIT) })
    // Stop waits for this; only the time limit or the quit dialog ends it (BUG-026).
    const { code, ended } = await waitForAgyRun(run, context.agyRunLimitMs)

    const output = parseAgyOutput(stdout)
    conversationId = output?.conversationId ?? null
    if (conversationId) context.onConversation(conversationId)
    if (output?.tokens) context.onTokens(output.tokens)
    // A run whose own log says done did its work, even if it then hung on its way out (as for BUG-022).
    if (ended === 'limit' && readTaskLog(context, started.getTime())?.status === 'done') {
      ticket.finish({ result: 'ok', conversationId })
      report('ok', 'agy wrote its log as done but didn’t exit, so BridgeClip ended it at the time limit.')
      return { kind: 'ok' }
    }
    if (ended) {
      ticket.finish({ result: 'error', conversationId })
      report('error', ended === 'limit' ? TIMED_OUT : 'Ended from the quit dialog so BridgeClip could quit.')
      return { kind: ended === 'limit' ? 'timeout' : 'ended' }
    }

    // The run's JSON can say it went well while the transcript holds a 429: the run's own result decides
    // whether that 429 stopped it (BUG-022).
    const fromTranscript = conversationId ? readAgyLimit(conversationId) : null
    const limit = fromTranscript?.limited ? fromTranscript : findAgyLimit(`${output?.error ?? ''}\n${stderr}`)
    const failed = code !== 0 || !output || !!output.error || /error|fail|cancel/i.test(output.status ?? '')
    const finished = readTaskLog(context, started.getTime())?.status === 'done'
    const verdict = agyRunVerdict({ failed, finished, limit })
    if (verdict.kind === 'limit') {
      ticket.finish({ result: 'limit', conversationId, blockedUntil: verdict.guessed ? undefined : verdict.resumeAfter })
      report('limit', limit.message)
      return verdict
    }

    const failure = output?.error ? clip(output.error, 400) : !output ? clip(stderr || 'agy printed no result.', 400) : code !== 0 ? `agy exited with code ${code}.` : null
    const ok = verdict.kind === 'ok'
    const detail = ok && failed ? `${failure ?? 'agy reported an error.'} Its log already said done, so the run counts.`
      : verdict.kind === 'ok' && verdict.recovered ? 'agy hit a rate limit during the run and got past it.'
        : failure
    let after: string | null = null
    try { after = parseAgyEmail(readFileSync(logFile, 'utf8')) } catch { /* no log */ }
    ticket.finish({ result: ok ? 'ok' : 'error', conversationId })
    report(ok ? 'ok' : 'error', detail)
    if (after && after.toLowerCase() !== email.toLowerCase()) return { kind: 'account' }
    if (!ok) return { kind: 'error', reason: failure ?? 'agy reported an error.' }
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
  const status = await agyReady(context.signal, context.agyCheckWaitsMs)
  if (!status.email) {
    if (context.signal.aborted) return interruptedOutcome(context)
    if (agyIsBusy(status)) return outcome('interrupted', status.detail)
    return outcome('blocked', `${agyNotReady(status)} Check the internet connection, and the sign-in under Long-form Settings → Accounts.`)
  }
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
    if (end.kind === 'limit') return { ...outcome('paused', end.reason, end.resumeAfter), resumeGuessed: end.guessed === true }
    // A run that hung once would likely hang again: no automatic retry.
    // Stop pressed while it ran: the person asked for it to end, so it reads as stopped.
    if (end.kind === 'timeout') return context.signal.aborted ? interruptedOutcome(context) : outcome('blocked', TIMED_OUT)
    if (end.kind === 'ended') return outcome('interrupted', 'You ended this agy run to quit BridgeClip. Continue when you’re ready.')
    if (end.kind === 'account') return outcome('blocked', 'account changed during the task')
    if (end.kind === 'error') {
      if (attempt >= 2) return outcome('blocked', `agy failed twice. ${end.reason}`)
      // One retry after five minutes, through the gate again. Stop ends the wait.
      if (!(await sleep(RETRY_WAIT_MS, context.signal))) return interruptedOutcome(context)
      continue
    }
    return readTaskLog(context, startedAt) ?? finishedEarlier(context) ?? outcome('blocked', NO_LOG)
  }
}
