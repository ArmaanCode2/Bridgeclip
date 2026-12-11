import { createInterface } from 'readline'
import { once } from 'events'
import { spawnCli, type CliRun } from '../../assistant/cli-process'

/**
 * The voice task's Python children: Qwen's speak.py and the engine's voice_tools.py. Each runs in
 * its own process tree, which Stop kills at once (taskkill /T /F on Windows); spawnCli also kills
 * them when BridgeClip quits.
 */

const STDERR_LIMIT = 32 * 1024

export interface PythonResult {
  code: number | null
  /** Lines that start with `{`, parsed. speak.py prints warnings beside them. */
  json: Record<string, unknown>[]
  stderr: string
  stopped: boolean
}

export function runPython(options: {
  python: string
  args: string[]
  cwd: string
  env: Record<string, string>
  signal: AbortSignal
  /** Each JSON line as it arrives. */
  onJson?: (line: Record<string, unknown>) => void
  /** Each stderr line, for progress. */
  onStderr?: (line: string) => void
}): Promise<PythonResult> {
  if (options.signal.aborted) return Promise.resolve({ code: null, json: [], stderr: '', stopped: true })
  const run: CliRun = spawnCli({ command: options.python, prefixArgs: [], pathValue: options.env.PATH ?? '' }, options.args, { cwd: options.cwd, env: options.env })
  run.child.stdin?.on('error', () => {})
  run.child.stdin?.end()
  const stop = (): void => run.stop()
  options.signal.addEventListener('abort', stop, { once: true })

  const json: Record<string, unknown>[] = []
  let stderr = ''
  const errLines = run.child.stderr ? createInterface({ input: run.child.stderr, crlfDelay: Infinity }) : null
  errLines?.on('line', (line) => {
    stderr = `${stderr}${line}\n`.slice(-STDERR_LIMIT)
    options.onStderr?.(line)
  })
  const lines = run.child.stdout ? createInterface({ input: run.child.stdout, crlfDelay: Infinity }) : null
  lines?.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) return
    let value: unknown
    try { value = JSON.parse(trimmed) } catch { return }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    json.push(value as Record<string, unknown>)
    options.onJson?.(value as Record<string, unknown>)
  })
  const linesDone = lines ? once(lines, 'close').catch(() => undefined) : Promise.resolve()
  return run.exited.then(async ({ code }) => {
    await Promise.race([linesDone, new Promise((resolve) => setTimeout(resolve, 2000))])
    options.signal.removeEventListener('abort', stop)
    return { code, json, stderr, stopped: options.signal.aborted }
  })
}

/** What `voice_tools.py check` answered for one file. */
export type CheckAnswer =
  | { kind: 'match'; match: number; heard: string | null }
  | { kind: 'not-comparable' }
  | { kind: 'failed' }

/**
 * Reads the check's one JSON line. `match: null` means the engine could not compare the line with what
 * it heard, because the check reads Latin letters only (BUG-120): the take is "not checked", which is
 * neither a pass nor a Whisper failure.
 */
export function readCheckAnswer(code: number | null, line: Record<string, unknown> | undefined): CheckAnswer {
  if (code !== 0 || !line) return { kind: 'failed' }
  if (typeof line.match === 'number') return { kind: 'match', match: line.match, heard: typeof line.heard === 'string' ? line.heard : null }
  return line.match === null ? { kind: 'not-comparable' } : { kind: 'failed' }
}

/** The last useful stderr line, for a blocked reason. */
export function lastError(stderr: string): string {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const useful = lines.filter((line) => !/SoX could not be found|flash-attn|pad_token_id|warn/i.test(line))
  return (useful[useful.length - 1] ?? lines[lines.length - 1] ?? 'no output').slice(0, 400)
}

/** The last few stderr lines, for a blocked reason when one line does not say enough. */
export function lastLines(stderr: string, count = 3): string {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  return (lines.slice(-count).join(' | ') || 'no output').slice(-400)
}
