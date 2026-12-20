import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { cliEnvironment, resolveCli, runCliCommand, type ResolvedCli } from '../assistant/cli-process'
import { logger } from '../logger'
import { agyPlanWorkspace } from './workspace'

/**
 * The agy conversations a Clips job started on the Google plan. The engine lists each one in the
 * job's agy-sessions.txt as soon as agy names it, before the run ends. Deleting the job deletes those
 * conversations with agy's own `agy conversations clean --yes <id...>`, then removes whatever is
 * still there (brain/<id>/, conversations/<id>.*, presence/<id>.*) from agy's one real data folder.
 * It deletes outside the app's folders, so it stays narrow: only well-formed ids from the job's own
 * list, never through a link.
 */

const CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** Far more than a job's runs, which fit in about 40 KB. */
const MAX_LIST_BYTES = 256 * 1024
const CLEAN_TIMEOUT_MS = 20_000
/** Ids per `agy conversations clean` call, well inside Windows' command-line limit. */
const CLEAN_BATCH = 100
const SESSIONS_FILE = 'agy-sessions.txt'

const dataFolder = (): string => join(homedir(), '.gemini', 'antigravity-cli')

/** The well-formed ids a job listed, once each. A list that is not a plain small file gives none. */
export function readAgySessionIds(runFolder: string): string[] {
  const file = join(runFolder, SESSIONS_FILE)
  try {
    const info = lstatSync(file)
    if (!info.isFile() || info.size > MAX_LIST_BYTES) return []
    return [...new Set(readFileSync(file, 'utf8').split('\n').map((line) => line.trim()).filter((line) => CONVERSATION_ID.test(line)))]
  } catch {
    return []
  }
}

/** A real folder directly inside agy's data folder, or null. A link in its place counts as missing. */
function realChild(data: string, name: string): string | null {
  const folder = join(data, name)
  try {
    if (!lstatSync(folder).isDirectory() || realpathSync(folder) !== join(realpathSync(data), name)) return null
    return folder
  } catch {
    return null
  }
}

function removePath(path: string): boolean {
  try {
    const info = lstatSync(path)
    if (info.isSymbolicLink()) return false
    rmSync(path, { recursive: info.isDirectory() })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.warn('agy_plan.session.not_removed', { code: (error as NodeJS.ErrnoException).code ?? 'unknown' })
    return false
  }
}

/** Removes what is left of these conversations in agy's data folder; returns how many had files removed. */
export function removeAgyConversationFiles(ids: readonly string[], data = dataFolder()): number {
  const brain = realChild(data, 'brain')
  const named = (['conversations', 'presence'] as const).map((name) => {
    const folder = realChild(data, name)
    let names: string[] = []
    try { names = folder ? readdirSync(folder) : [] } catch { /* unreadable: nothing to remove */ }
    return { folder, names }
  })
  let removed = 0
  for (const id of ids) {
    if (!CONVERSATION_ID.test(id)) continue
    let any = brain ? removePath(join(brain, id)) : false
    for (const { folder, names } of named) {
      if (!folder) continue
      for (const name of names) if (name.startsWith(`${id}.`) && removePath(join(folder, name))) any = true
    }
    if (any) removed++
  }
  return removed
}

/** Asks agy to delete the conversations it keeps for these ids. False when agy is missing or failed. */
async function cleanWithAgy(ids: readonly string[], cli: ResolvedCli | null, cwd: string): Promise<boolean> {
  if (!cli) return false
  let ok = true
  for (let i = 0; i < ids.length; i += CLEAN_BATCH) {
    const run = await runCliCommand(cli, ['conversations', 'clean', '--yes', ...ids.slice(i, i + CLEAN_BATCH)], cliEnvironment(cli.pathValue), CLEAN_TIMEOUT_MS, cwd)
    if (run.code !== 0) ok = false
  }
  return ok
}

export interface AgyCleanupDeps { cli?: ResolvedCli | null; data?: string; cwd?: string }

/**
 * Deletes these conversations: agy's own clean, run from the folder the runs started in (never the
 * folder being deleted, which a lingering agy would hold open), then whatever files are left.
 */
export async function deleteAgyConversations(ids: readonly string[], deps: AgyCleanupDeps = {}): Promise<{ cleanedByAgy: boolean; leftoverRemoved: number }> {
  const cli = deps.cli === undefined ? await resolveCli('agy') : deps.cli
  const cleanedByAgy = await cleanWithAgy(ids, cli, deps.cwd ?? agyPlanWorkspace()).catch(() => false)
  return { cleanedByAgy, leftoverRemoved: removeAgyConversationFiles(ids, deps.data) }
}

/** The cleanup for a run being deleted. Nothing here may stop the deletion. */
export async function removeAgyRunSessions(runFolder: string, deps: AgyCleanupDeps = {}): Promise<void> {
  try {
    const ids = readAgySessionIds(runFolder)
    if (ids.length === 0) return
    const done = await deleteAgyConversations(ids, deps)
    logger.info('agy_plan.sessions.removed', { listed: ids.length, ...done })
  } catch {
    logger.warn('agy_plan.sessions.cleanup_failed', {})
  }
}

// ---- Long-form's pacing must not count Clips' conversations as runs outside its gate -------------

/** Run folders of Clips jobs started on the Google plan this session, newest last. */
const recentRunFolders: string[] = []
const MAX_TRACKED = 50

export function trackAgyRunFolder(runFolder: string): void {
  const at = recentRunFolders.indexOf(runFolder)
  if (at !== -1) recentRunFolders.splice(at, 1)
  recentRunFolders.push(runFolder)
  if (recentRunFolders.length > MAX_TRACKED) recentRunFolders.shift()
}

/** Conversations of questions asked from main (Test connection, titles and captions), deleted right after. */
const mainConversations = new Set<string>()
const MAX_MAIN_CONVERSATIONS = 200

export function rememberMainConversation(id: string): void {
  if (!CONVERSATION_ID.test(id)) return
  mainConversations.delete(id)
  mainConversations.add(id)
  while (mainConversations.size > MAX_MAIN_CONVERSATIONS) {
    const oldest = mainConversations.values().next().value
    if (oldest === undefined) break
    mainConversations.delete(oldest)
  }
}

export function forgetMainConversation(id: string): void {
  mainConversations.delete(id)
}

export function agyConversationExists(id: string, data?: string): boolean {
  if (!CONVERSATION_ID.test(id)) return false
  const root = data ?? dataFolder()
  return existsSync(join(root, 'brain', id))
}

/** Every agy conversation Clips started this session (Long-form leaves these out of its untracked count). */
export function clipsAgyConversationIds(): Set<string> {
  return new Set([...mainConversations, ...recentRunFolders.flatMap((folder) => readAgySessionIds(folder))])
}
