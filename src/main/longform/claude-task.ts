import { createInterface } from 'readline'
import { once } from 'events'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { resolveCli, runEnd, spawnCli } from '../assistant/cli-process'
import { MCP_SERVER_NAME } from '../assistant/providers'
import { CLAUDE_LIMIT, describeCliFailure } from '../assistant/stream-parsers'
import { checkAgy, lastAgyStatus } from './agy'
import { countUntrackedAgyRuns } from './agy-gate'
import { logger, errorSummary } from '../logger'
import { IMAGE_TASKS, openTaskTools } from './mcp-tools'
import { easeOn } from './pc-limit'
import { accountLabel, loadLongformSettings } from './settings'
import { NO_LOG, clip, finishedEarlier, interruptedOutcome, outcome, readTaskLog, taskEnvironment, taskLogText, taskPrompt, type TaskContext, type TaskOutcome } from './task-common'
import type { SkillTask } from '../../shared/longform-videos'

/**
 * Runs one skill task in Claude Code (docs/LONGFORM_PHASE2.md § Running a task). Write and Edit
 * reach only the video folder and the storage folder, and the task asks for images and sounds
 * through BridgeClip's own MCP tools. Bash can't be fenced: a task can run any command as the
 * person, and `Bash(agy:*)` only stops a command that starts with agy. So only the tasks that need
 * the web get WebSearch and WebFetch, and after each task any agy conversation BridgeClip didn't
 * start is counted against the agy pacing limits and shown in Activity (BUG-019).
 */

/** A tool call (an image run waiting on the agy gate) may take this long. */
const MCP_TOOL_TIMEOUT_MS = 3 * 60 * 60 * 1000
const STDERR_LIMIT = 16 * 1024
/** Claude Code's wording for a session it can't resume (the Style chat matches the same, style-chat.ts). */
const STALE_RESUME = /no conversation found|session .*not found|could not find (?:session|conversation)/i

export const CLAUDE_TASK_TOOLS = ['Bash', 'Read', 'Glob', 'Grep', 'Skill', 'WebSearch', 'WebFetch', 'TodoWrite', 'Agent', `mcp__${MCP_SERVER_NAME}`]

/** The tasks whose skill steps search and read the web (tasks/research.md, tasks/factcheck.md). */
export const WEB_TASKS: readonly SkillTask[] = ['research', 'factcheck']

/** A task's allowed tools: every task's, plus web search and fetch only where the task needs them. */
export function claudeTaskTools(task: SkillTask): string[] {
  return CLAUDE_TASK_TOOLS.filter((tool) => WEB_TASKS.includes(task) || (tool !== 'WebSearch' && tool !== 'WebFetch'))
}

/**
 * A Claude Code run's connection to BridgeClip's tools, in a file it reads at start-up. The token used
 * to travel in the run's environment, which every command a task runs through Bash inherits. It stays
 * out of the command line too. The file is removed once Claude Code is up, and again at the end; while
 * it exists, a program running as the same Windows user could read it (BUG-019).
 */
export function writeMcpConfigFile(mcpUrl: string, token: string): { path: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'bridgeclip-mcp-'))
  const path = join(dir, 'mcp.json')
  writeFileSync(path, JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${token}` } } } }),
    { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  // A virus scanner can hold a new file for a moment: retry the delete before giving up.
  return { path, remove: () => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }) } catch { /* The system cleans its temp folder. */ } } }
}

/**
 * Every way to write "by program name" at the start of a taskkill: either slash style, each flag in either case,
 * with /F and /T before it or not. Rules match the text as written, so each spelling needs its own.
 */
const BY_NAME_FLAGS = ['//', '/'].flatMap((slash) => ['IM', 'im', 'Im'].flatMap((name) => ['F', 'f'].flatMap((force) => ['T', 't'].flatMap((tree) =>
  [[name], [force, name], [tree, name], [force, tree, name], [tree, force, name]].map((flags) => flags.map((flag) => slash + flag).join(' '))))))
  .filter((flags, index, all) => all.indexOf(flags) === index)

/** Ending programs by name would end another video's too (OTHER_RUNS in task-common.ts says so in words). Git Bash doubles the slash. */
export const END_BY_NAME = [
  ...['taskkill', 'taskkill.exe'].flatMap((name) => BY_NAME_FLAGS.map((flags) => `Bash(${name} ${flags}:*)`)),
  'Bash(pkill:*)', 'Bash(killall:*)'
]

/** `mcpConfig`: the path writeMcpConfigFile returned. */
export function claudeTaskArgs(options: { task: SkillTask; prompt: string; model: string; effort: string; storageFolder: string; mcpConfig: string; resumeSession: string | null }): string[] {
  const args = [
    '-p', options.prompt,
    '--model', options.model,
    '--effort', options.effort,
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-mode', 'acceptEdits',
    '--add-dir', options.storageFolder,
    '--allowedTools', claudeTaskTools(options.task).join(','),
    // A prefix rule: it stops `agy …`, not a full path, a shell or a script. runClaudeTask counts those afterwards.
    '--disallowedTools', 'Bash(agy:*)', 'Bash(agy.exe:*)', ...END_BY_NAME,
    '--setting-sources', 'user',
    '--strict-mcp-config',
    '--mcp-config', options.mcpConfig
  ]
  if (options.resumeSession) args.push('--resume', options.resumeSession)
  return args
}

/** The account label for tasks that may make images. Uses this session's last agy check when there is one. */
async function imageAccount(task: SkillTask): Promise<string | null> {
  if (!IMAGE_TASKS.includes(task)) return null
  const status = lastAgyStatus() ?? await checkAgy().catch(() => null)
  return status?.email ? accountLabel(status.email) ?? status.email : null
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/** Tokens a `result` line reports: input, output and cache writes (cache reads are left out). */
function resultTokens(event: Record<string, unknown>): number {
  const usage = record(event.usage)
  if (!usage) return 0
  const count = (key: string): number => (typeof usage[key] === 'number' && Number.isFinite(usage[key]) ? usage[key] as number : 0)
  return count('input_tokens') + count('output_tokens') + count('cache_creation_input_tokens')
}

/**
 * agy the task ran itself (a full path, a shell, a script), past the `Bash(agy:*)` rule: each agy
 * conversation that no gate run started while the task ran is counted against the pacing limits and
 * shown in Activity. It might be the person's own agy use, so it is not filed under the video.
 */
function countUntrackedAgy(context: TaskContext, startedAt: number): void {
  try {
    const found = countUntrackedAgyRuns(startedAt, context.videoId)
    for (const conversation of found) {
      const at = new Date(conversation.startedAt).toISOString()
      // No conversation id: it may be the person's own agy use elsewhere, so it is never filed under the
      // video (Delete video removes the video's conversations); it is only counted and shown.
      context.onAgyRun({
        conversationId: null, images: 0, result: 'ok', account: null, startedAt: at, endedAt: at,
        detail: 'agy ran outside BridgeClip’s pacing while this task ran (by the task, or elsewhere on this computer). Counted against your agy limits.'
      }, 'images')
    }
  } catch (error) {
    logger.warn('longform.claude_task.untracked_agy_check_failed', errorSummary(error))
  }
}

/** What Claude Code says about the plan with a request: whether paid extra usage pays for it, and when the limit resets (ms). */
export function planUse(event: Record<string, unknown>): { refused: boolean; extra: boolean; resetsAt?: number } | null {
  if (event.type !== 'rate_limit_event') return null
  const info = record(event.rate_limit_info)
  const extra = info?.isUsingOverage === true
  // In seconds.
  const at = typeof info?.resetsAt === 'number' && Number.isFinite(info.resetsAt) ? info.resetsAt : null
  return { refused: info?.status === 'rejected' && !extra, extra, ...(at === null ? {} : { resetsAt: at < 1e12 ? at * 1000 : at }) }
}

export const PLAN_LIMIT = 'Your Claude plan reached its usage limit. Continue this phase after it resets.'
const EXTRA_OFF = 'Your Claude plan reached its usage limit, and going on would cost paid extra usage, which is off in Long-form Settings. Continue this phase after the limit resets.'

/** False when the settings can't be read: money is only spent when the person said so. */
export function extraUsageAllowed(): boolean {
  try { return loadLongformSettings().extraUsage } catch { return false }
}

/** Steps and style replies that go on with paid extra usage now, each with how to end it. */
const onExtra = new Set<() => void>()

/** `end` stops this run when extra usage is switched off while it pays (BUG-248). Calling the result takes it out again. */
export function whileOnExtra(end: () => void): () => void {
  onExtra.add(end)
  return () => { onExtra.delete(end) }
}

export function endExtraUsage(): void {
  for (const end of [...onExtra]) end()
}

export async function runClaudeTask(context: TaskContext): Promise<TaskOutcome> {
  const cli = await resolveCli('claude')
  if (!cli) return outcome('blocked', 'Claude Code is not installed. Install it, sign in once in a terminal, then start the phase again.')
  if (context.signal.aborted) return interruptedOutcome(context)
  const account = await imageAccount(context.task)
  const tools = await openTaskTools({
    videoId: context.videoId,
    videoFolder: context.videoFolder,
    storageFolder: context.storageFolder,
    task: context.task,
    onAgyRun: (run) => context.onAgyRun(run, 'images')
  })
  let mcpConfig: ReturnType<typeof writeMcpConfigFile> | null = null
  try {
    mcpConfig = writeMcpConfigFile(tools.url, tools.token)
    const args = claudeTaskArgs({
      task: context.task,
      prompt: taskPrompt(context, account),
      model: context.choice.model,
      effort: context.choice.effort,
      storageFolder: context.storageFolder,
      mcpConfig: mcpConfig.path,
      resumeSession: context.resumeSession
    })
    // No MCP token here: commands the task runs inherit this environment (BUG-019).
    const env = taskEnvironment(cli.pathValue, context, { MCP_TOOL_TIMEOUT: String(MCP_TOOL_TIMEOUT_MS) })
    const startedAt = Date.now()
    const logBefore = taskLogText(context)
    const run = spawnCli(cli, args, { cwd: context.videoFolder, env })
    easeOn(run.child)
    run.child.stdin?.on('error', () => {})
    run.child.stdin?.end()
    const stop = (): void => run.stop()
    context.signal.addEventListener('abort', stop, { once: true })
    if (context.signal.aborted) run.stop()

    let usageLimited = false
    // Claude Code's own word that the plan refused the last request, and when it takes them again.
    let refused: { resetsAt?: number } | null = null
    // It would go on with paid extra usage, which the person hasn't allowed: ended by BridgeClip.
    let extraRefused = false
    const ended = new AbortController()
    /** Set while it pays. */
    let offExtra: (() => void) | null = null
    let resetsAt: number | undefined
    const refuseExtra = (): void => {
      extraRefused = true
      refused = { resetsAt }
      ended.abort()
      run.stop()
    }
    let sawAssistant = false
    let resultError: string | null = null
    let stderr = ''
    run.child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_LIMIT) })
    const lines = run.child.stdout ? createInterface({ input: run.child.stdout, crlfDelay: Infinity }) : null
    lines?.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) return
      let event: Record<string, unknown> | null
      try { event = record(JSON.parse(trimmed)) } catch { return }
      if (!event || typeof event.parent_tool_use_id === 'string') return
      const plan = planUse(event)
      if (plan && !extraRefused) {
        resetsAt = plan.resetsAt
        refused = plan.refused ? { resetsAt } : null
        if (!plan.extra) {
          offExtra?.()
          offExtra = null
        } else if (!extraUsageAllowed()) refuseExtra()
        else {
          offExtra ??= whileOnExtra(refuseExtra)
          context.onExtraUsage?.()
        }
      }
      if (event.type === 'assistant') {
        sawAssistant = true
        // Claude Code writes its own messages (a limit, an error) as an answer from the model "<synthetic>".
        const model = record(event.message)?.model
        if (typeof model === 'string' && !model.startsWith('<') && !extraRefused) context.onAnswer?.()
      }
      // Saved at once, so a crash right after still leaves a session to continue or delete.
      if (event.type === 'system' && event.subtype === 'init') {
        // Claude Code has read its connection settings by now.
        mcpConfig?.remove()
        if (typeof event.session_id === 'string') context.onSession(event.session_id)
      }
      if (event.type === 'result') {
        if (typeof event.session_id === 'string') context.onSession(event.session_id)
        const tokens = resultTokens(event)
        if (tokens > 0) context.onTokens(tokens)
        const isError = event.is_error === true || (typeof event.subtype === 'string' && event.subtype !== 'success')
        if (isError) {
          const message = typeof event.result === 'string' && event.result.trim() ? event.result : String(event.subtype ?? 'error').replace(/_/g, ' ')
          resultError = clip(message, 400)
          if (CLAUDE_LIMIT.test(message)) usageLimited = true
        } else if (!extraRefused) context.onAnswer?.()
      }
    })
    const linesDone = lines ? once(lines, 'close').catch(() => undefined) : Promise.resolve()
    const code = await runEnd(run, AbortSignal.any([context.signal, ended.signal]))
    ;(offExtra as (() => void) | null)?.()
    // The last line may still be in the reader; a spawn failure, or a program left behind, may never close it.
    await Promise.race([linesDone, new Promise((resolve) => setTimeout(resolve, 2000))])
    lines?.close()
    run.child.stdout?.resume()
    context.signal.removeEventListener('abort', stop)
    countUntrackedAgy(context, startedAt)

    if (context.signal.aborted) return interruptedOutcome(context)
    const refusal = refused as { resetsAt?: number } | null
    if (usageLimited || extraRefused || (refusal && (resultError || code !== 0)) || (!resultError && code !== 0 && CLAUDE_LIMIT.test(stderr))) {
      const limit = { planLimit: true, limitResetsAt: refusal?.resetsAt }
      // Only its closing words were refused: the work is done, and the log this run wrote says so (BUG-269).
      const own = taskLogText(context) !== logBefore ? readTaskLog(context, startedAt) : null
      if (own?.status === 'done') return { ...own, ...limit }
      return { ...outcome('paused', extraRefused ? EXTRA_OFF : PLAN_LIMIT, null, true), ...limit }
    }
    // The saved session is gone (Claude Code cleaned it up, or it was deleted): resuming it fails the same
    // way every time, so the runner runs the task once more in a new session (BUG-021).
    if (context.resumeSession && !sawAssistant && STALE_RESUME.test(`${stderr}\n${resultError ?? ''}`)) {
      return { ...outcome('blocked', `Claude Code couldn’t continue this phase’s session: ${clip(resultError ?? stderr, 300)}`), sessionLost: true }
    }
    const log = readTaskLog(context, startedAt) ?? (code === 0 && !resultError ? finishedEarlier(context) : null)
    if (log) return log
    const reason = resultError
      ? `Claude Code stopped: ${resultError}`
      : code !== 0 && stderr.trim() ? describeCliFailure('claude', stderr, code) : NO_LOG
    return outcome('blocked', reason, null, true)
  } finally {
    mcpConfig?.remove()
    tools.close()
  }
}
