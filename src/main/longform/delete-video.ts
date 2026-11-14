import { closeSync, existsSync, lstatSync, type Dirent, openSync, readSync, readdirSync, realpathSync, rmSync, rmdirSync } from 'fs'
import { homedir } from 'os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path'
import { claudeProjectFolder } from '../claude-plan/sessions'
import { logger } from '../logger'
import { agyDataFolder, agySubConversations, CONVERSATION_ID } from './agy-transcript'
import { agyRunActive } from './agy-gate'
import { readJson } from './json-file'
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
  const logs = join(folder, 'logs')
  for (const name of listFolder(logs)) {
    if (!name.endsWith('.json')) continue
    const log = readJson(join(logs, name))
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

/** Returns how many sessions had files removed. */
function removeClaudeSessions(video: VideoEntry, recorded: string[], failures: string[]): number {
  const config = claudeConfigFolder()
  const projects = realOrNull(join(config, 'projects'))
  const videoFolders = [video.folder, realOrNull(video.folder)].filter((path): path is string => !!path)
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

/** Only a real, registered video folder that holds no other video and isn't the storage folder. */
function removeVideoFolder(video: VideoEntry, failures: string[]): boolean {
  let info
  try {
    info = lstatSync(video.folder)
  } catch {
    // Already gone.
    return false
  }
  const storage = loadLongformSettings().storageFolder
  const holdsOthers = loadRegistry().some((other) => other.id !== video.id && isInside(other.folder, video.folder))
  // A video folder is always `<storage>/projects/<slug>/` with a project.json, so a hand-edited
  // registry entry pointing anywhere else is refused.
  const looksLikeVideo = basename(dirname(video.folder)).toLowerCase() === 'projects' && existsSync(join(video.folder, 'project.json'))
  if (!info.isDirectory() || info.isSymbolicLink() || !looksLikeVideo || dirname(video.folder) === video.folder || holdsOthers || (storage && isInside(storage, video.folder))) {
    failures.push(video.folder)
    return false
  }
  try {
    rmSync(video.folder, { recursive: true, maxRetries: 2 })
    return true
  } catch (error) {
    logger.warn('longform.delete.folder_not_removed', { code: (error as NodeJS.ErrnoException).code ?? 'unknown' })
    failures.push(video.folder)
    return false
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

export function deleteVideo(id: unknown): DeleteResult {
  const video = findVideo(id)
  if (isVideoBusy(video.id)) throw new Error('A phase of this video is running, queued or waiting to continue after a limit. Stop it first, then delete the video.')
  // An image run started by a stopped task can still be going, writing into this folder and agy's.
  if (agyRunActive()) throw new Error('An agy run is going. Delete the video when it finishes.')
  const project = tryReadProject(video.folder)
  const failures: string[] = []
  // Without a readable project.json the recorded sessions are unknown: say so instead of skipping quietly.
  if (!project && existsSync(video.folder)) failures.push(`${join(video.folder, 'project.json')} (unreadable, so its Claude and agy sessions were not found)`)
  // Read what the folder records before it goes.
  const agyIds = withSubConversations(agyConversationIds(video.folder, project))
  const claudeSessions = removeClaudeSessions(video, claudeSessionIds(project), failures)
  const agyConversations = removeAgyConversations(agyIds, failures)
  const removedFolder = removeVideoFolder(video, failures)
  // Keep the entry when the folder is still there, so Delete can be tried again.
  if (removedFolder || !existsSync(video.folder)) {
    removeFromRegistry(video.id)
    forgetVideo(video.id)
  }
  logger.info('longform.video.deleted', { claudeSessions, agyConversations, failures: failures.length })
  return { removedFolder, claudeSessions, agyConversations, failures }
}
