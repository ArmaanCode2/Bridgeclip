import { execFile } from 'child_process'
import { basename } from 'path'
import { CLI_SESSION, cliLedgerPath, readCliLedger, updateCliLedger, type CliLedgerEntry } from './assistant/cli-ledger'
import { logger } from './logger'

/**
 * Ends CLI processes a crash or a forced quit left running (BUG-091), at the next start and before
 * Long-form restarts anything. Only processes proven to be BridgeClip's own are ended; the rest are left
 * alone. The proof never rests on a process id alone, since ids are reused:
 *
 * - nothing created after this BridgeClip started is ever a leftover (that includes its own processes);
 * - the CLI itself: its id, a creation time inside the moment it was started, the same program, and the
 *   run's own path on its command line when it had one;
 * - a process the CLI started: its parent was a recorded CLI and it was created while that CLI was ours
 *   (from its start to its exit, or its last sign of life), and before any other program took the id;
 *   or its parent is a live process already proven ours and it was created after it;
 * - on macOS and Linux the CLI leads its own process group: the group is ours when its leader is proven
 *   or was created when the CLI was started, or when a member was created while the leader was ours
 *   (a group lives while any member does). BridgeClip's own group is never touched.
 *
 * On Windows a process whose parent already exited, and wasn't a recorded CLI, can't be traced; it is
 * left running. Full coverage there would need a job object, which Node can't create.
 */

export interface ProcessRow {
  pid: number
  ppid: number
  /** Process group (macOS and Linux). */
  pgid?: number
  /** Creation time, epoch ms (Windows: to the millisecond; ps: to the second). */
  created: number
  /** The program's full path (Windows), or null. */
  exe: string | null
  command: string | null
}

/** A recorded window may be off by this much: a process's own start time and the clock read around starting it differ slightly. */
const START_SLACK_MS = { win32: 1000, other: 1500 }
/** How long a running CLI may have gone unseen after its last sign of life (the ledger's heartbeat). */
const AFTER_LAST_SEEN_MS = 10_000
const LIST_TIMEOUT_MS = 15_000
const KEEP_UNCHECKED_MS = 7 * 24 * 60 * 60 * 1000

/**
 * The processes and groups to end, from the ledger entries of other sessions and the process list.
 * `notAfter`: when this BridgeClip started; nothing created later can be an earlier session's.
 */
export function leftoverPids(ledger: CliLedgerEntry[], table: ProcessRow[], platform: string, session: string, notAfter = Number.POSITIVE_INFINITY): { pids: number[]; groups: number[] } {
  const slack = platform === 'win32' ? START_SLACK_MS.win32 : START_SLACK_MS.other
  // ps reports whole seconds, so a child can read as up to a second before its parent's recorded start.
  const childSlack = platform === 'win32' ? 0 : 1000
  const entries = ledger.filter((entry) => entry.session !== session)
  const byPid = new Map(table.map((row) => [row.pid, row]))
  // A known exit ends the window exactly; a CLI still running at the crash may have run on unseen until its next heartbeat.
  const lifetimeEnd = (entry: CliLedgerEntry): number => entry.exitedAt ?? entry.aliveAt + AFTER_LAST_SEEN_MS
  const sameProgram = (row: ProcessRow, entry: CliLedgerEntry): boolean => platform === 'win32'
    ? !!row.exe && row.exe.toLowerCase() === entry.exe.toLowerCase()
    : !!row.command && row.command.includes(entry.exe)
  const safe = (row: ProcessRow): boolean => row.pid > 4 && row.pid !== process.pid && row.created <= notAfter
  const proven = new Map<number, ProcessRow>()
  const startedAsRecorded = (row: ProcessRow, entry: CliLedgerEntry): boolean => row.created >= entry.spawnedAfter - slack && row.created <= entry.spawnedBefore + slack

  /** The end of the time a process with this parent id can be the CLI's: before another program took the id. */
  const parentWindowEnd = (entry: CliLedgerEntry, cliIsOurs: boolean): number => {
    const holder = byPid.get(entry.pid)
    return holder && !cliIsOurs ? Math.min(lifetimeEnd(entry), holder.created - 1) : lifetimeEnd(entry)
  }

  const cliOurs = new Set<number>()
  for (const entry of entries) {
    const row = byPid.get(entry.pid)
    if (row && safe(row) && startedAsRecorded(row, entry) && sameProgram(row, entry) && (!entry.token || (row.command ?? '').includes(entry.token))) {
      proven.set(row.pid, row)
      cliOurs.add(entry.pid)
    }
    const end = parentWindowEnd(entry, cliOurs.has(entry.pid))
    // Started by the CLI while it was ours, even if the CLI is gone (Windows keeps the parent's id).
    for (const child of table) {
      if (child.ppid === entry.pid && safe(child) && child.created >= entry.spawnedAfter - childSlack && child.created <= end) proven.set(child.pid, child)
    }
  }
  // Started by a live process already proven ours, after it.
  for (let grew = true; grew;) {
    grew = false
    for (const row of table) {
      const parent = proven.get(row.ppid)
      if (!proven.has(row.pid) && parent && safe(row) && row.created >= parent.created) {
        proven.set(row.pid, row)
        grew = true
      }
    }
  }
  const groups: number[] = []
  if (platform !== 'win32') {
    const ownGroup = byPid.get(process.pid)?.pgid
    for (const entry of entries) {
      if (entry.pid === ownGroup) continue
      const leaderRow = byPid.get(entry.pid)
      const leader = cliOurs.has(entry.pid) || (!!leaderRow && safe(leaderRow) && leaderRow.pgid === entry.pid && startedAsRecorded(leaderRow, entry))
      const end = parentWindowEnd(entry, leader)
      const member = table.some((row) => row.pid !== entry.pid && row.pgid === entry.pid && safe(row) && row.created >= entry.spawnedAfter - childSlack && row.created <= end)
      if (leader || member) groups.push(entry.pid)
    }
  }
  return { pids: [...proven.keys()], groups }
}

function run(command: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: LIST_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

const POWERSHELL = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']
/** Output as UTF-8, so paths with letters outside the console's code page read right. */
const PS_UTF8 = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; '
/** Creation time as epoch ms, the same way in the list and in the check before ending. */
const PS_CREATED = '$(if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() } else { 0 })'

async function listProcesses(platform: string): Promise<ProcessRow[]> {
  if (platform === 'win32') {
    const script = `${PS_UTF8}Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p = $_.ProcessId; pp = $_.ParentProcessId; c = ${PS_CREATED}; x = $_.ExecutablePath; l = $_.CommandLine } } | ConvertTo-Json -Compress`
    const raw: unknown = JSON.parse(await run('powershell.exe', [...POWERSHELL, script]))
    const rows = (Array.isArray(raw) ? raw : [raw]) as { p: number; pp: number; c: number; x: string | null; l: string | null }[]
    return rows.filter((row) => Number.isInteger(row?.p)).map((row) => ({ pid: row.p, ppid: row.pp, created: row.c, exe: row.x ?? null, command: row.l ?? null }))
  }
  const out = await run('ps', ['-A', '-ww', '-o', 'pid=,ppid=,pgid=,lstart=,command='], { ...process.env, LC_ALL: 'C', TZ: 'UTC' })
  const rows: ProcessRow[] = []
  for (const line of out.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3} \w{3}\s+\d{1,2} \d\d:\d\d:\d\d \d{4})\s+(.*)$/.exec(line)
    if (!match) continue
    const created = Date.parse(`${match[4].replace(/\s+/g, ' ')} UTC`)
    if (Number.isFinite(created)) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), created, exe: null, command: match[5] })
  }
  return rows
}

/** Ends the proven processes, checking each one's creation time again just before (the id may have moved on). */
async function endProcesses(platform: string, table: ProcessRow[], pids: number[], groups: number[]): Promise<void> {
  const created = new Map(table.map((row) => [row.pid, row.created]))
  if (platform === 'win32') {
    if (!pids.length) return
    // Numbers only: nothing from the process list reaches the script as text.
    const targets = pids.map((pid) => `@{p=${Math.trunc(pid)};c=${Math.trunc(created.get(pid) ?? -1)}}`).join(',')
    const script = `foreach ($t in @(${targets})) { $x = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $t.p); if ($x) { $c = $x | ForEach-Object { ${PS_CREATED} }; if ($c -eq $t.c) { Stop-Process -Id $t.p -Force -ErrorAction SilentlyContinue } } }`
    await run('powershell.exe', [...POWERSHELL, script])
    return
  }
  // Checked against a fresh list: a group is ended only while a member proven ours is still in it.
  const now = await listProcesses(platform)
  const still = new Map(now.map((row) => [row.pid, row.created]))
  const provenStill = new Set(pids.filter((pid) => still.get(pid) === created.get(pid)))
  for (const group of groups) {
    const members = now.filter((row) => row.pgid === group)
    if (!members.length || !members.some((row) => provenStill.has(row.pid) || (created.has(row.pid) && created.get(row.pid) === row.created))) continue
    try { process.kill(-group, 'SIGKILL') } catch { /* the group is already gone */ }
  }
  for (const pid of provenStill) {
    try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
  }
}

/**
 * Looks for processes earlier BridgeClip sessions left running and ends the ones proven to be ours. It
 * never throws: if the process list can't be read, or ending fails, the entries are kept for the next
 * start. `notAfter` defaults to when this BridgeClip started.
 */
export async function reapLeftoverCliRuns(options: { ledgerPath?: string | null; session?: string; platform?: string; notAfter?: number } = {}): Promise<void> {
  const path = options.ledgerPath ?? cliLedgerPath()
  const session = options.session ?? CLI_SESSION
  const platform = options.platform ?? process.platform
  const notAfter = options.notAfter ?? Date.now() - process.uptime() * 1000
  if (!path) return
  const earlier = readCliLedger(path).filter((entry) => entry.session !== session)
  if (!earlier.length) return
  const keepForLater = (): void => {
    // Tried again next start; very old entries can't prove anything any more.
    const cutoff = Date.now() - KEEP_UNCHECKED_MS
    updateCliLedger((entries) => entries.filter((entry) => entry.session === session || entry.aliveAt > cutoff), path)
  }
  let table: ProcessRow[]
  try {
    table = await listProcesses(platform)
  } catch (error) {
    logger.warn('cli.reap.list_failed', { message: error instanceof Error ? error.message.slice(0, 200) : 'unknown' })
    keepForLater()
    return
  }
  const { pids, groups } = leftoverPids(earlier, table, platform, session, notAfter)
  if (pids.length || groups.length) {
    const rows = new Map(table.map((row) => [row.pid, row]))
    const programOf = (pid: number): string => {
      const row = rows.get(pid)
      return basename(row?.exe ?? row?.command?.split(' ')[0] ?? 'unknown')
    }
    try {
      await endProcesses(platform, table, pids, groups)
      logger.warn('cli.reap.ended', { processes: pids.map((pid) => `${pid} ${programOf(pid)}`), groups })
    } catch (error) {
      logger.warn('cli.reap.end_failed', { message: error instanceof Error ? error.message.slice(0, 200) : 'unknown' })
      keepForLater()
      return
    }
  }
  // Done with: what wasn't proven now can't be proven later either.
  updateCliLedger((entries) => entries.filter((entry) => entry.session === session), path)
}
