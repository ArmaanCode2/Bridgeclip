import { spawn, type ChildProcess } from 'child_process'
import { constants, setPriority } from 'os'
import { join } from 'path'
import { StringDecoder } from 'string_decoder'
import { errorSummary, logger } from '../logger'
import { getEnginePath, resolvePythonPath, runtimeEnvironment } from '../pipeline-runner'
import { loadSettings } from '../settings-store'

/**
 * "Go easy on this PC" (Long-form settings). On Windows one helper (engine/longform/pc_limit.py) keeps
 * everything Long-form starts, and whatever those programs start, under one shared processor limit, and
 * lowers it while the PC is hot. Elsewhere the programs only get a lower priority. Without the helper
 * (no Python, a refused program) the work runs as it does with the setting off, and Settings says so.
 */

/** Of the whole processor, for everything Long-form runs together. */
const PERCENT = 50

let on = false
let helper: ChildProcess | null = null
/** Everything started and not ended yet, so that turning the setting on reaches what already runs. */
const live = new Set<number>()
/** A helper that ended by itself is started again after these pauses, and then with the next program (BUG-239). */
const RESTART_AFTER_MS = [2_000, 15_000, 60_000]
/** A helper that ran this long was fine: the pauses begin again. */
const STEADY_MS = 10 * 60_000
let restarts = 0
let restartTimer: NodeJS.Timeout | null = null
const easyChanged = new Set<() => void>()

let hot: number | null = null
let heatChanged: () => void = () => {}

export function easyOnPc(): boolean {
  return on
}

/** What a run is told while the setting is on: one render worker, and a slower start of the page isn't taken for a hang. */
export function easyEnvironment(): Record<string, string> {
  return on ? { PRODUCER_MAX_WORKERS: '1', PRODUCER_PLAYER_READY_TIMEOUT_MS: '180000' } : {}
}

/** The temperature that made it slow down, or null while it isn't. */
export function pcHot(): number | null {
  return live.size > 0 ? hot : null
}

/** The setting is on, but the helper that holds the limit isn't running. */
export function limitInactive(): boolean {
  return on && process.platform === 'win32' && helper === null
}

/** Called when the setting is turned on or off. Returns how to stop listening. */
export function onEasyChange(listener: () => void): () => void {
  easyChanged.add(listener)
  return () => { easyChanged.delete(listener) }
}

/** `pcHot` or `limitInactive` has changed. */
export function onPcHeat(listener: () => void): void {
  heatChanged = listener
}

function setHot(value: number | null): void {
  if (hot === value) return
  hot = value
  heatChanged()
}

function send(line: string): void {
  try { helper?.stdin?.write(`${line}\n`) } catch { /* it ended, and is started again */ }
}

function startHelper(): void {
  if (helper) return
  let child: ChildProcess
  try {
    child = spawn(resolvePythonPath(getEnginePath(), loadSettings().pythonPath), ['-I', '-B', join(getEnginePath(), 'longform', 'pc_limit.py'), String(PERCENT)], {
      env: runtimeEnvironment(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
    })
  } catch (error) {
    logger.warn('longform.pc_limit.not_started', errorSummary(error))
    startAgainLater()
    return
  }
  const startedAt = Date.now()
  helper = child
  heatChanged()
  const decoder = new StringDecoder('utf8')
  let rest = ''
  child.stdin?.on('error', () => {})
  child.stdout?.on('data', (chunk: Buffer) => {
    const lines = (rest + decoder.write(chunk)).split(/\r?\n/)
    rest = (lines.pop() ?? '').slice(-1000)
    for (const line of lines) {
      let said: Record<string, unknown>
      try { said = JSON.parse(line) as Record<string, unknown> } catch { continue }
      if (typeof said.hot === 'number') setHot(said.hot)
      else if ('cool' in said) setHot(null) // null when the PC stopped telling its temperature
      else if (typeof said.refused === 'number' && said.refused > 0) logger.warn('longform.pc_limit.refused', { programs: said.refused })
      else if (typeof said.failed === 'number' && live.has(said.failed)) logger.warn('longform.pc_limit.refused', { why: String(said.why).slice(0, 200) })
    }
  })
  const gone = (): void => {
    if (helper !== child) return
    helper = null
    hot = null
    heatChanged()
    if (Date.now() - startedAt > STEADY_MS) restarts = 0
    logger.warn('longform.pc_limit.ended', { ranSeconds: Math.round((Date.now() - startedAt) / 1000), restarts })
    startAgainLater()
  }
  child.once('error', (error) => { logger.warn('longform.pc_limit.failed', errorSummary(error)); gone() })
  child.once('exit', gone)
  // A program that ends right after its start leaves the pid to nobody: the helper just answers that it is gone.
  for (const pid of live) send(`add ${pid}`)
}

function startAgainLater(): void {
  if (!on || restartTimer || restarts >= RESTART_AFTER_MS.length) return
  restartTimer = setTimeout(() => {
    restartTimer = null
    if (on && !helper) startHelper()
  }, RESTART_AFTER_MS[restarts++])
  restartTimer.unref?.()
}

function stopRestarting(): void {
  if (restartTimer) clearTimeout(restartTimer)
  restartTimer = null
  restarts = 0
}

/** Call it with every program Long-form starts, right after its start. */
export function easeOn(child: ChildProcess): void {
  const { pid } = child
  if (!pid) return
  live.add(pid)
  child.once('exit', () => live.delete(pid))
  if (on) ease(pid)
}

function ease(pid: number): void {
  if (process.platform !== 'win32') {
    try { setPriority(pid, constants.priority.PRIORITY_BELOW_NORMAL) } catch { /* it has ended */ }
    return
  }
  // A helper started here reads the whole list, this one included.
  if (helper) send(`add ${pid}`)
  else startHelper()
}

/** The setting, at start-up and when it changes. Turned off, everything that runs is free again at once. */
export function setEasyOnPc(value: boolean): void {
  if (value === on) return
  on = value
  stopRestarting()
  for (const listener of [...easyChanged]) listener()
  if (on) {
    // At once, not with the first program: it needs half a second, and a program is limited best from its first moment.
    if (process.platform === 'win32') startHelper()
    else for (const pid of live) ease(pid)
    return
  }
  const child = helper
  helper = null
  hot = null
  heatChanged()
  try { child?.stdin?.end('off\n') } catch { /* it has ended */ }
}

/** will-quit: the helper ends when its input closes. */
export function stopPcLimit(): void {
  stopRestarting()
  on = false
  const child = helper
  helper = null
  try { child?.stdin?.end() } catch { /* it has ended */ }
}
