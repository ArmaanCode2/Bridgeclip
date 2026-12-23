import { randomUUID } from 'crypto'
import { closeSync, existsSync, lstatSync, type Dirent, openSync, readSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, type Stats } from 'fs'
import { readdir, rm } from 'fs/promises'
import { homedir } from 'os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path'
import { claudeProjectFolder } from '../claude-plan/sessions'
import { logger } from '../logger'
import { agyDataFolder, agySubConversations, CONVERSATION_ID } from './agy-transcript'
import { agyRunActive } from './agy-gate'
import { readJson } from './json-file'
import { voiceChanging } from './qwen-turn'
import { landsInside } from './style-versions'
import { loadLongformSettings } from './settings'
import { forgetVideo, isVideoBusy } from './runner'
import { UUID, findVideo, loadRegistry, removeFromRegistry, tryReadProject, type VideoEntry } from './videos'
import type { ProjectFile } from './phases'
import type { DeletePreview, DeleteResult } from '../../shared/longform-videos'

/**
 * Deleting a video removes every file related to it (docs/LONGFORM_PHASE2.md § Deleting a video):
 * its folder, its Claude Code sessions and its agy conversations. Only well-formed ids recorded for
 * this video (or sessions whose own log ran in its folder), only inside Claude Code's and agy's own
 * folders, never through a link and never a parent folder. Whatever can't be removed is reported.
 */

const SKIPPED_CLAUDE_FOLDERS = new Set(['plugins', 'skills', 'projects'])
const HEAD_BYTES = 64 * 1024
const HEAD_LINES = 30
const MAX_CONVERSATIONS = 500

const claudeConfigFolder = (): string => process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')

function realOrNull(path: string): string | null {
  try { return realpathSync(path) } catch { return null }
}

/** True when `path` is `folder` or inside it, compared as text (the path may no longer exist). */
function isInside(path: string, folder: string): boolean {
  const fold = (value: string): string => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value))
  const rel = relative(fold(folder), fold(path))
  return rel === '' || (!isAbsolute(rel) && rel.split(/[\\/]/)[0] !== '..')
}

/** A real folder (not a link) whose parent really is `parent`. */
function isRealFolderIn(folder: string, parent: string | null): boolean {
  if (!parent) return false
  try {
    const info = lstatSync(folder)
    return info.isDirectory() && !info.isSymbolicLink() && realpathSync(dirname(folder)) === parent
  } catch {
    return false
  }
}

/** Removes one file or folder. A link is never followed or removed; it is reported instead. */
function removePath(path: string, failures: string[]): boolean {
  let info
  try {
    info = lstatSync(path)
  } catch {
    return false
  }
  if (info.isSymbolicLink()) {
    failures.push(path)
    return false
  }
  try {
    rmSync(path, { recursive: info.isDirectory(), maxRetries: 2 })
    return true
  } catch (error) {
    logger.warn('longform.delete.not_removed', { code: (error as NodeJS.ErrnoException).code ?? 'unknown' })
    failures.push(path)
    return false
  }
}

function listFolder(folder: string): string[] {
  try { return readdirSync(folder) } catch { return [] }
}

// ---- Recorded ids -------------------------------------------------------------------------------

function claudeSessionIds(project: ProjectFile | null): string[] {
  const ids = new Set<string>()
  for (const task of Object.values(project?.tasks ?? {})) {
    for (const id of Array.isArray(task.claudeSessions) ? task.claudeSessions : []) if (typeof id === 'string' && UUID.test(id)) ids.add(id)
  }
  return [...ids]
}

/** `tasks.*.agyConversations`, plus `agyRuns[].conversationId` from every task log. */
function agyConversationIds(folder: string, project: ProjectFile | null): string[] {
  const ids = new Set<string>()
  const add = (id: unknown): void => { if (typeof id === 'string' && CONVERSATION_ID.test(id)) ids.add(id) }
  for (const task of Object.values(project?.tasks ?? {})) {
    for (const id of Array.isArray(task.agyConversations) ? task.agyConversations : []) add(id)
  }
  try { if (lstatSync(folder).isSymbolicLink()) return [...ids] } catch { return [...ids] }
  const logs = join(folder, 'logs')
  if (!landsInside(logs, folder)) return [...ids]
  for (const name of listFolder(logs)) {
    if (!name.endsWith('.json')) continue
    const log = readJson(join(logs, name), 4 * 1024 * 1024, folder)
    const runs = log && typeof log === 'object' ? (log as { agyRuns?: unknown }).agyRuns : null
    if (Array.isArray(runs)) for (const run of runs) add(run && typeof run === 'object' ? (run as { conversationId?: unknown }).conversationId : null)
  }
  return [...ids]
}

/** The recorded conversations and every sub-agent conversation they handed work to. */
function withSubConversations(ids: string[]): string[] {
  const found = new Set(ids)
  const pending = [...ids]
  while (pending.length && found.size < MAX_CONVERSATIONS) {
    for (const sub of agySubConversations(pending.shift()!)) {
      if (!found.has(sub)) {
        found.add(sub)
        pending.push(sub)
      }
    }
  }
  return [...found]
}

// ---- Claude Code ------------------------------------------------------------------------------------

/** The `cwd` in the first lines of a session transcript is inside the video folder (a hand run). */
function sessionRanIn(file: string, folders: string[]): boolean {
  let text = ''
  let fd: number | undefined
  try {
    if (!lstatSync(file).isFile()) return false
    fd = openSync(file, 'r')
    const buffer = Buffer.alloc(HEAD_BYTES)
    text = buffer.subarray(0, readSync(fd, buffer, 0, HEAD_BYTES, 0)).toString('utf8')
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  for (const line of text.split('\n').slice(0, HEAD_LINES)) {
    try {
      const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd
      if (typeof cwd === 'string' && cwd) return folders.some((folder) => isInside(cwd, folder))
    } catch { /* a partial last line */ }
  }
  return false
}

/** Returns how many sessions had files removed. `videoFolders`: the video's folder as registered and as it really was. */
function removeClaudeSessions(videoFolders: string[], recorded: string[], failures: string[]): number {
  const config = claudeConfigFolder()
  const projects = realOrNull(join(config, 'projects'))
  const ids = new Set(recorded)
  const removed = new Set<string>()

  // Claude Code names the folder after the working folder; the registered and real paths may differ.
  for (const projectFolder of new Set(videoFolders.map((folder) => claudeProjectFolder(folder, config)))) {
    if (!isRealFolderIn(projectFolder, projects)) continue
    const names = listFolder(projectFolder)
    for (const name of names) {
      const id = name.endsWith('.jsonl') ? name.slice(0, -'.jsonl'.length) : name
      if (!UUID.test(id)) continue
      const path = join(projectFolder, name)
      const ours = ids.has(id) || (name.endsWith('.jsonl') && sessionRanIn(path, videoFolders))
      if (!ours) continue
      ids.add(id)
      if (removePath(path, failures)) removed.add(id)
    }
    // A hand run's session folder sits beside its transcript.
    for (const name of listFolder(projectFolder)) {
      if (ids.has(name) && removePath(join(projectFolder, name), failures)) removed.add(name)
    }
    if (listFolder(projectFolder).length === 0) {
      try { rmdirSync(projectFolder) } catch { failures.push(projectFolder) }
    }
  }

  // Other per-session files Claude Code keeps by id (session-env/<id>, .caveman-sessions/<id>.mode).
  if (ids.size) {
    let entries: Dirent[] = []
    try { entries = readdirSync(config, { withFileTypes: true }) } catch { /* no Claude Code folder */ }
    for (const entry of entries) {
      if (!entry.isDirectory() || SKIPPED_CLAUDE_FOLDERS.has(entry.name)) continue
      const folder = join(config, entry.name)
      for (const name of listFolder(folder)) {
        const id = [...ids].find((value) => name.includes(value))
        if (id && removePath(join(folder, name), failures)) removed.add(id)
      }
    }
  }
  return removed.size
}

// ---- agy ------------------------------------------------------------------------------------------------

/** `brain/<id>/` and `conversations/<id>.*`. Returns how many conversations had files removed. */
function removeAgyConversations(ids: string[], failures: string[]): number {
  const data = realOrNull(agyDataFolder())
  if (!data) return 0
  const brain = join(data, 'brain')
  const conversations = join(data, 'conversations')
  const brainOk = isRealFolderIn(brain, data)
  const conversationsOk = isRealFolderIn(conversations, data)
  const conversationFiles = conversationsOk ? listFolder(conversations) : []
  let removed = 0
  for (const id of ids) {
    if (!CONVERSATION_ID.test(id)) continue
    let any = false
    if (brainOk && removePath(join(brain, id), failures)) any = true
    for (const name of conversationFiles) {
      if (name.startsWith(`${id}.`) && removePath(join(conversations, name), failures)) any = true
    }
    if (any) removed++
  }
  return removed
}

// ---- The video folder ------------------------------------------------------------------------------------

/** A video folder being deleted: renamed beside itself first, so a delete is all-or-nothing (BUG-086). */
const DELETING = /^\.deleting-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const sameFolder = (a: string, b: string): boolean => isInside(a, b) && isInside(b, a)

/**
 * Only a real, registered video folder that holds no other video and isn't the storage folder. A
 * video folder is always `<storage>/projects/<slug>/` with a project.json, so a hand-edited registry
 * entry pointing anywhere else is refused. A folder the old delete left without its project.json
 * (BUG-086) is accepted only directly inside the storage folder's own projects folder.
 */
function deletableFolder(video: VideoEntry, info: Stats): boolean {
  const storage = loadLongformSettings().storageFolder
  const holdsOthers = loadRegistry().some((other) => other.id !== video.id && isInside(other.folder, video.folder))
  const parent = dirname(video.folder)
  const looksLikeVideo = basename(parent).toLowerCase() === 'projects'
    && (existsSync(join(video.folder, 'project.json')) || (!!storage && sameFolder(parent, join(storage, 'projects'))))
  return info.isDirectory() && !info.isSymbolicLink() && looksLikeVideo && parent !== video.folder && !holdsOthers && !(storage && isInside(storage, video.folder))
}

/**
 * Finishes video deletes a locked file or a crash left part-way (BUG-086): only real folders named
 * .deleting-<uuid> directly inside a folder named projects that holds videos (the storage folder's,
 * and each registered video's). Runs in the background and never throws.
 */
export async function sweepDeletingVideos(parents?: string[], exclude?: Set<string>): Promise<void> {
  try {
    const storage = loadLongformSettings().storageFolder
    const folders = new Set(parents ?? [...(storage ? [join(storage, 'projects')] : []), ...loadRegistry().map((video) => dirname(video.folder))])
    for (const parent of folders) {
      if (basename(parent).toLowerCase() !== 'projects') continue
      let entries: Dirent[]
      try { entries = await readdir(parent, { withFileTypes: true }) } catch { continue }
      for (const entry of entries) {
        if (!DELETING.test(entry.name) || exclude?.has(entry.name) || !entry.isDirectory()) continue
        const path = join(parent, entry.name)
        try {
          const info = lstatSync(path)
          if (!info.isDirectory() || info.isSymbolicLink()) continue
          await rm(path, { recursive: true, maxRetries: 2 })
        } catch (error) {
          logger.warn('longform.delete.sweep_failed', { code: (error as NodeJS.ErrnoException).code ?? 'unknown' })
        }
      }
    }
  } catch (error) {
    logger.warn('longform.delete.sweep_failed', { message: error instanceof Error ? error.message : 'unknown' })
  }
}

// ---- Public ----------------------------------------------------------------------------------------------

export function deletePreview(id: unknown): DeletePreview {
  const video = findVideo(id)
  const project = tryReadProject(video.folder)
  return {
    folder: video.folder,
    claudeSessions: claudeSessionIds(project).length,
    agyConversations: agyConversationIds(video.folder, project).length
  }
}

/**
 * All or nothing (BUG-086): the folder is renamed aside in one step first. If that fails (a file in
 * it is open), nothing has changed and Delete can be tried again. Once it is aside, the video leaves
 * the list, its sessions and conversations go, then its files; files still in use are removed later.
 */
export function deleteVideo(id: unknown): DeleteResult {
  const video = findVideo(id)
  if (isVideoBusy(video.id)) throw new Error('A phase of this video is running, queued or waiting to continue after a limit. Stop it first, then delete the video.')
  if (voiceChanging(`video:${video.id}`)) throw new Error('This video’s voice, style or music is being changed. Try again in a moment.')
  // An image run started by a stopped task can still be going, writing into this folder and agy's.
  if (agyRunActive()) throw new Error('An agy run is going. Delete the video when it finishes.')
  const project = tryReadProject(video.folder)
  const failures: string[] = []
  // Read what the folder records, and where it really is, before it moves.
  const agyIds = withSubConversations(agyConversationIds(video.folder, project))
  const recorded = claudeSessionIds(project)
  const videoFolders = [video.folder, realOrNull(video.folder)].filter((path): path is string => !!path)
  let info: Stats | null = null
  try { info = lstatSync(video.folder) } catch { /* Already gone. */ }
  const notes: string[] = []
  let trash: string | null = null
  if (info) {
    if (!deletableFolder(video, info)) {
      failures.push(video.folder)
      logger.info('longform.video.deleted', { claudeSessions: 0, agyConversations: 0, failures: failures.length })
      return { removedFolder: false, claudeSessions: 0, agyConversations: 0, failures, notes }
    }
    // Leftovers of an earlier delete beside it go now, in the background (never the folder we are moving).
    trash = join(dirname(video.folder), `.deleting-${randomUUID()}`)
    void sweepDeletingVideos([dirname(video.folder)], new Set([basename(trash)]))
    try {
      renameSync(video.folder, trash)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
      logger.warn('longform.delete.folder_busy', { code })
      // Nothing has changed: a locked file (Windows refuses the rename) means close it and try again.
      if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') return { removedFolder: false, claudeSessions: 0, agyConversations: 0, failures, notes, folderInUse: true }
      failures.push(`${video.folder} (couldn’t be moved aside to delete it: ${code})`)
      return { removedFolder: false, claudeSessions: 0, agyConversations: 0, failures, notes }
    }
  }
  // Without a readable project.json the recorded sessions are unknown: say so instead of skipping quietly.
  if (!project && info) notes.push('Its project.json was missing or unreadable, so its Claude and agy sessions weren’t found.')
  // Remove from the registry BEFORE deleting external sessions: if saving videos.json fails,
  // restoring the folder leaves the video and all of its Claude/agy sessions intact.
  try {
    removeFromRegistry(video.id)
  } catch (error) {
    if (trash) {
      try { renameSync(trash, video.folder) } catch { logger.warn('longform.delete.restore_failed', {}) }
    }
    throw error
  }
  const claudeSessions = removeClaudeSessions(videoFolders, recorded, failures)
  const agyConversations = removeAgyConversations(agyIds, failures)
  forgetVideo(video.id)
  let cleanupLater = false
  if (trash) {
    try {
      rmSync(trash, { recursive: true, maxRetries: 2 })
    } catch (error) {
      logger.warn('longform.delete.cleanup_deferred', { code: (error as NodeJS.ErrnoException).code ?? 'unknown' })
      cleanupLater = true
    }
  }
  logger.info('longform.video.deleted', { claudeSessions, agyConversations, failures: failures.length })
  return { removedFolder: trash !== null, claudeSessions, agyConversations, failures, notes, cleanupLater }
}
