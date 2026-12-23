import { lstatSync } from 'fs'
import { delimiter, dirname, isAbsolute, join } from 'path'
import { spawnCli } from '../assistant/cli-process'
import { getEnginePath, resolvePythonPath, runtimeEnvironment } from '../pipeline-runner'
import { isWithinDirectory } from '../security'
import { loadSettings } from '../settings-store'
import { resolveBinary } from '../tools'
import { easeOn } from './pc-limit'
import { skillFolder } from './skill'

/** Runs one of the armaan-longform skill's own Python scripts, with BridgeClip's Python and ffmpeg. */

const OUTPUT_LIMIT = 256 * 1024

export interface ScriptResult {
  /** The exit code; null when Python could not be started. */
  code: number | null
  stdout: string
  stderr: string
  /** Why it did not run to its end: missing, stopped, too long, or no Python. Null when it did. */
  problem: { kind: 'missing' | 'python' | 'stopped' | 'timeout'; detail: string } | null
}

/** The script's path when it is a plain file of the skill, or null. */
export function skillScript(name: string): string | null {
  const root = skillFolder()
  const path = join(root, 'scripts', name)
  try {
    return lstatSync(path).isFile() && isWithinDirectory(path, root) ? path : null
  } catch {
    return null
  }
}

export async function runSkillScript(name: string, args: string[], options: { cwd: string; timeoutMs: number; signal?: AbortSignal }): Promise<ScriptResult> {
  const none = { code: null, stdout: '', stderr: '' }
  const script = skillScript(name)
  if (!script) return { ...none, problem: { kind: 'missing', detail: `The armaan-longform skill’s scripts/${name} was not found (${join(skillFolder(), 'scripts', name)}).` } }
  if (options.signal?.aborted) return { ...none, problem: { kind: 'stopped', detail: 'Stopped.' } }
  let python: string
  try {
    python = resolvePythonPath(getEnginePath(), loadSettings().pythonPath)
  } catch (error) {
    return { ...none, problem: { kind: 'python', detail: `BridgeClip’s Python could not be found: ${error instanceof Error ? error.message : 'unknown error'}` } }
  }
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(runtimeEnvironment())) if (typeof value === 'string') env[key] = value
  // The scripts start `ffmpeg` by name, so BridgeClip’s own copy goes first on PATH.
  const ffmpeg = resolveBinary('ffmpeg')
  const path = env.PATH ?? ''
  env.PATH = isAbsolute(ffmpeg) ? `${dirname(ffmpeg)}${path ? delimiter : ''}${path}` : path
  env.PYTHONIOENCODING = 'utf-8'
  env.PYTHONDONTWRITEBYTECODE = '1'

  const run = spawnCli({ command: python, prefixArgs: [], pathValue: env.PATH }, [script, ...args], { cwd: options.cwd, env })
  easeOn(run.child)
  run.child.stdin?.on('error', () => {})
  run.child.stdin?.end()
  let stdout = ''
  let stderr = ''
  run.child.stdout?.setEncoding('utf8')
  run.child.stderr?.setEncoding('utf8')
  run.child.stdout?.on('data', (chunk: string) => { if (stdout.length < OUTPUT_LIMIT) stdout += chunk })
  run.child.stderr?.on('data', (chunk: string) => { if (stderr.length < OUTPUT_LIMIT) stderr += chunk })
  let timedOut = false
  const onAbort = (): void => run.stop()
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    run.stop()
  }, options.timeoutMs)
  const { code } = await run.exited
  clearTimeout(timer)
  options.signal?.removeEventListener('abort', onAbort)
  const problem = options.signal?.aborted ? { kind: 'stopped' as const, detail: 'Stopped.' }
    : timedOut ? { kind: 'timeout' as const, detail: `${name} took too long and was stopped.` }
    : code === null ? { kind: 'python' as const, detail: stderr.trim() || `Could not start Python (${python}).` }
    : null
  return { code, stdout, stderr, problem }
}
