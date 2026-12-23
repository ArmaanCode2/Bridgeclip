import { randomUUID } from 'crypto'
import { copyFileSync, readFileSync } from 'fs'
import { writeFileDurable } from '../durable-file'
import { logger } from '../logger'

/**
 * A record of the CLI processes BridgeClip starts through spawnCli (Claude Code, Codex, agy and the
 * Long-form tools run that way), so the next start can find what a crash or a forced quit left running
 * (BUG-091; the reaper is ../cli-reaper.ts). Each entry says when the process was started and when it
 * was last known alive, which is what proves a process is ours: while BridgeClip holds a child, its
 * process id can't go to another program. Recording never blocks a spawn: a ledger that can't be
 * written is skipped, and one that can't be read right now is never written over. One that is damaged
 * (a power cut left it full of zeros) names nothing any more, so it is kept aside and a new one starts:
 * refusing it for good had turned the whole check off (BUG-220).
 */

export interface CliLedgerEntry {
  /** The BridgeClip run that started it: a fresh id each start, so the current run is never reaped. */
  session: string
  pid: number
  /** Just before and just after the process was started, in epoch ms: it was created between them. */
  spawnedAfter: number
  spawnedBefore: number
  /** The program started (its full path), as the process list shows it. */
  exe: string
  /** A file path unique to this run on its command line (--mcp-config or --log-file), when it has one. */
  token: string | null
  /** Last known alive (refreshed while it runs); with exitedAt, the end of its lifetime as far as we know. */
  aliveAt: number
  exitedAt: number | null
}

export const CLI_SESSION = randomUUID()
const HEARTBEAT_MS = 10_000
const TOKEN_FLAGS = new Set(['--mcp-config', '--log-file'])

let ledgerPath: string | null = null
/** Runs of this session still running, by pid and spawn time: only these are refreshed. */
const live = new Set<string>()
let heartbeat: ReturnType<typeof setInterval> | null = null

/** Where the ledger lives (userData/cli-runs.json), set once at start-up; null turns recording off. */
export function setCliLedgerPath(path: string | null): void {
  ledgerPath = path
}

export function cliLedgerPath(): string | null {
  return ledgerPath
}

const isEntry = (value: unknown): value is CliLedgerEntry => {
  if (!value || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  const time = (key: string): boolean => typeof entry[key] === 'number' && Number.isFinite(entry[key])
  return typeof entry.session === 'string' && Number.isInteger(entry.pid) && (entry.pid as number) > 0
    && time('spawnedAfter') && time('spawnedBefore') && time('aliveAt') && typeof entry.exe === 'string'
    && (entry.token === null || typeof entry.token === 'string') && (entry.exitedAt === null || time('exitedAt'))
}

/** The entries, [] when there is no ledger, 'damaged' when it was read and isn't one, or null when it can't be read now. */
function readEntries(path: string): CliLedgerEntry[] | 'damaged' | null {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null
  }
  try {
    const raw: unknown = JSON.parse(text)
    return Array.isArray(raw) ? raw.filter(isEntry) : 'damaged'
  } catch {
    return 'damaged'
  }
}

export function readCliLedger(path: string | null = ledgerPath): CliLedgerEntry[] {
  const entries = path ? readEntries(path) : null
  return Array.isArray(entries) ? entries : []
}

/**
 * Read, change and write the ledger in one synchronous step, so writers in this process never interleave.
 * A ledger that can't be read now is left as it is, so a passing read error never drops its entries.
 */
export function updateCliLedger(change: (entries: CliLedgerEntry[]) => CliLedgerEntry[], path: string | null = ledgerPath): void {
  if (!path) return
  const entries = readEntries(path)
  if (entries === null) return
  try {
    if (entries === 'damaged') {
      // One copy is enough to look at later; it holds nothing BridgeClip can use.
      copyFileSync(path, `${path.replace(/\.json$/i, '')}.damaged.json`)
      logger.warn('cli_ledger.damaged', { note: 'A new record of started AI programs was begun; the damaged one is kept beside it.' })
    }
    writeFileDurable(path, JSON.stringify(change(entries === 'damaged' ? [] : entries)), { mode: 0o600 })
  } catch { /* never in the way of the run it records */ }
}

/** The run's own file path from its command line, which no other process has (inline JSON is not one). */
export function runToken(args: string[]): string | null {
  for (let index = 0; index < args.length - 1; index++) {
    if (TOKEN_FLAGS.has(args[index]) && !args[index + 1].trimStart().startsWith('{')) return args[index + 1]
  }
  return null
}

const keyOf = (pid: number, spawnedAfter: number): string => `${pid}:${spawnedAfter}`

function sameRun(entry: CliLedgerEntry, pid: number, spawnedAfter: number): boolean {
  return entry.session === CLI_SESSION && entry.pid === pid && entry.spawnedAfter === spawnedAfter
}

/**
 * Records a run spawnCli just started. `exited` marks its end of life (the 'exit' event); `closed` forgets
 * it (the 'close' event, which can come later while processes it started still hold its output).
 */
export function recordCliRun(pid: number | undefined, exe: string, args: string[], spawnedAfter: number, spawnedBefore: number): { exited: () => void; closed: () => void } {
  const path = ledgerPath
  if (!path || !pid) return { exited: () => {}, closed: () => {} }
  const key = keyOf(pid, spawnedAfter)
  live.add(key)
  updateCliLedger((entries) => [...entries, { session: CLI_SESSION, pid, spawnedAfter, spawnedBefore, exe, token: runToken(args), aliveAt: Date.now(), exitedAt: null }], path)
  if (!heartbeat) {
    heartbeat = setInterval(() => {
      const now = Date.now()
      // Only runs still running: one whose exit couldn't be written must not look alive for hours.
      updateCliLedger((entries) => entries.map((entry) => (entry.session === CLI_SESSION && live.has(keyOf(entry.pid, entry.spawnedAfter)) ? { ...entry, aliveAt: now } : entry)), ledgerPath)
    }, HEARTBEAT_MS)
    heartbeat.unref?.()
  }
  let done = false
  return {
    exited: () => {
      live.delete(key)
      updateCliLedger((entries) => entries.map((entry) => (sameRun(entry, pid, spawnedAfter) ? { ...entry, exitedAt: Date.now() } : entry)), path)
    },
    closed: () => {
      if (done) return
      done = true
      live.delete(key)
      updateCliLedger((entries) => entries.filter((entry) => !sameRun(entry, pid, spawnedAfter)), path)
      if (live.size === 0 && heartbeat) {
        clearInterval(heartbeat)
        heartbeat = null
      }
    }
  }
}
