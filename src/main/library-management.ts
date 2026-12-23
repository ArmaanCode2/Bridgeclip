import { editorBusy, restoreEditorProject } from './clip-editor'
import { isJsonObject, lastGoodPath, readJsonFile, writeFlushed, type JsonRules } from './durable-file'
import { randomUUID } from 'crypto'
import { closeSync, constants, type Dirent, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'fs'
import { readdir, rm } from 'fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'path'
import { clipsInRun, DELETING_RUN_PREFIX, getJobOutput, isManuallyPosted, isRunFavorite, LIBRARY_FAVORITE_FILE, manualPostedFile, removeRunThumbnails } from './file-manager'
import { logger } from './logger'
import { removeRunSessions } from './claude-plan/sessions'
import { removeAgyRunSessions } from './agy-plan/sessions'
import { parseJobOutput, type JobOutput } from '../shared/job-output'
import { parseEditorProject } from '../shared/clip-editor'
import { dismissJob, foldersInUse, liveJobIds, liveResumeFolders } from './job-manager'
import { readRunRecord } from './run-history'
import { loadSettings } from './settings-store'

interface CheckedRun<Output> { check: () => string; output: Output; library: string; identity: { dev: number; ino: number } }

/**
 * Only a completed, immediate child of the configured Library can be changed. With `unfinished`, also a
 * run a job left without a result (failed, cancelled or interrupted), known by its own run record (BUG-032).
 */
async function checkedRun(raw: unknown): Promise<CheckedRun<JobOutput>>
async function checkedRun(raw: unknown, unfinished: true): Promise<CheckedRun<JobOutput | null>>
async function checkedRun(raw: unknown, unfinished = false): Promise<CheckedRun<JobOutput | null>> {
  const librarySetting = loadSettings().outputDirectory
  if (typeof raw !== 'string' || !isAbsolute(raw) || raw.includes('\0')) throw new Error('Choose a run in your Library.')
  const library = realpathSync(librarySetting)
  const path = resolve(raw)
  const original = lstatSync(path)
  const canonical = realpathSync(path)
  const check = (): string => {
    const current = lstatSync(path)
    if (loadSettings().outputDirectory !== librarySetting || realpathSync(librarySetting) !== library ||
        !current.isDirectory() || current.isSymbolicLink() || realpathSync(path) !== canonical ||
        dirname(canonical) !== library || realpathSync(dirname(path)) !== library ||
        current.dev !== original.dev || current.ino !== original.ino) throw new Error('The Library run changed. Refresh and try again.')
    if (editorBusy(path)) throw new Error('Wait for the editor to finish before changing this run.')
    if (liveJobIds().has(basename(path))) throw new Error('Wait for this run to finish before changing it.')
    const resumes = liveResumeFolders()
    if (resumes.has(path) || resumes.has(canonical)) throw new Error('A job is continuing from this run. Wait for it to finish before changing it.')
    return path
  }
  check()
  const output = await getJobOutput(path, library)
  // The record names its own job and folder; live jobs were refused above, so 'running' means interrupted.
  if (!output && !(unfinished && readRunRecord(library, basename(path)))) {
    throw new Error(unfinished ? 'This run is no longer available in your Library.' : 'This completed run is no longer available in your Library.')
  }
  check()
  return { check, output, library, identity: { dev: original.dev, ino: original.ino } }
}

/** Files go only once no job's process works in the folder any more: one just cancelled may still be ending (BUG-306). */
function assertNoProcess(run: string): void {
  if (foldersInUse().has(run)) throw new Error('The job of this run is still stopping. Try again in a moment.')
}

export async function setLibraryFavorite(outputDir: unknown, favorite: unknown): Promise<boolean> {
  if (typeof favorite !== 'boolean') throw new Error('Choose a valid favorite value.')
  const { check } = await checkedRun(outputDir)
  const path = check()
  const marker = join(path, LIBRARY_FAVORITE_FILE)
  if (favorite) {
    if (!isRunFavorite(path)) writeFileSync(marker, '', { flag: 'wx', mode: 0o600 })
  } else {
    try { unlinkSync(marker) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  return favorite
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const isDeletingRun = (name: string): boolean => name.startsWith(DELETING_RUN_PREFIX) && UUID.test(name.slice(DELETING_RUN_PREFIX.length))

export async function deleteLibraryRun(outputDir: unknown): Promise<void> {
  const { check, output, library, identity } = await checkedRun(outputDir, true)
  assertNoProcess(check())
  if (output) removeRunThumbnails(check(), output)
  // Rename right after the final check (no await in between), then delete.
  // The Library never lists a half-deleted run, a locked file on Windows
  // fails the rename before anything is removed, and a crash leaves a hidden
  // folder that the next startup finishes removing.
  const path = check()
  assertNoProcess(path)
  const trash = join(library, `${DELETING_RUN_PREFIX}${randomUUID()}`)
  renameSync(path, trash)
  const moved = lstatSync(trash)
  if (!moved.isDirectory() || moved.isSymbolicLink() || moved.dev !== identity.dev || moved.ino !== identity.ino) {
    try { renameSync(trash, path) } catch { /* Best effort: it is still a folder directly inside the Library. */ }
    throw new Error('The Library run changed. Refresh and try again.')
  }
  dismissJob(basename(path))
  // Before the files go: the run's lists say which Claude sessions and agy conversations were its own.
  removeRunSessions(trash)
  await removeAgyRunSessions(trash)
  // Never follow the manifest's media paths. Remove only this validated run
  // directory; recursive rm unlinks internal symlinks rather than their targets.
  try { rmSync(trash, { recursive: true }) } catch {
    logger.warn('library.delete.cleanup_deferred', { note: 'Some run files could not be removed; they will be removed at the next start.' })
  }
}

/**
 * Finish run deletions interrupted by a crash or a locked file. Only real
 * directories named .deleting-<uuid> directly inside the Library are removed.
 */
export async function sweepDeletingRuns(): Promise<void> {
  let library: string
  try { library = realpathSync(loadSettings().outputDirectory) } catch { return }
  let entries: Dirent[]
  try { entries = await readdir(library, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    if (!isDeletingRun(entry.name) || !entry.isDirectory()) continue
    const path = join(library, entry.name)
    try {
      const stat = lstatSync(path)
      if (!stat.isDirectory() || stat.isSymbolicLink() || dirname(realpathSync(path)) !== library) continue
      removeRunSessions(path)
      await removeAgyRunSessions(path)
      await rm(path, { recursive: true })
    } catch {
      logger.warn('library.delete.sweep_failed', { note: 'A run left from an interrupted deletion could not be removed yet.' })
    }
  }
}

/** Holds what "Delete clips" moves away until the run's lists no longer name it. */
const CLIP_STAGING_PREFIX = '.delete-clips-'
const STAGED_CLIP_FILE = /^(?:clip_(\d{2,3})\.(?:mp4|framing\.json|srt|youtube\.txt)|\.bridgeclip-posted-(\d{1,3}))$/
const STAGED_LISTS = ['editor-project.json', 'job_output.json'] as const
const STAGED_JSON: JsonRules = { maxBytes: 32 * 1024 * 1024, valid: isJsonObject }

/**
 * "Delete clips" that a crash or a power cut stopped half-way (BUG-307). The run's own job_output.json decides: when
 * it no longer lists the moved clips, only the clean-up was left; otherwise every file goes back where it was.
 * A folder with anything else in it, or whose lists can't be read now, is left for the next start.
 */
function settleDeletedClips(run: string, staging: string): 'finished' | 'undone' | 'left' {
  const names = readdirSync(staging, { withFileTypes: true })
  const lists: readonly string[] = STAGED_LISTS
  if (!names.every((entry) => entry.isFile() && (STAGED_CLIP_FILE.test(entry.name) || lists.includes(entry.name.replace(/^new-/, ''))))) return 'left'
  const files = names.map((entry) => entry.name)
  const staged = new Set(files.flatMap((name) => {
    const match = STAGED_CLIP_FILE.exec(name)
    return match ? [Number(match[1] ?? match[2])] : []
  }))
  const current = readJsonFile(join(run, 'job_output.json'), STAGED_JSON)
  if (current.state === 'unreadable') return 'left'
  /** Which of the moved clips go back: those the run still lists, and all of them when its list went with them. */
  let back = staged
  if (current.state === 'ok') {
    const clips = (current.value as { clips?: unknown }).clips
    if (!Array.isArray(clips)) return 'left'
    const listed = new Set(clips.map((clip) => (clip as { clip_index?: unknown } | null)?.clip_index))
    back = new Set([...staged].filter((index) => listed.has(index)))
    // With no clip file moved, the new list still waiting here says that the run's own list was not replaced yet.
    if (staged.size ? !back.size : !files.includes('new-job_output.json')) {
      rmSync(staging, { recursive: true })
      return 'finished'
    }
    // Without a list in the run, only the deletion that was replacing it has the right one, and its new list is still
    // here then. The old list of an earlier deletion, whose clean-up failed, must not take its place.
  } else if (!files.includes('job_output.json') || (current.state === 'missing' && !files.includes('new-job_output.json'))) return 'left'
  for (const name of files) {
    const match = STAGED_CLIP_FILE.exec(name)
    if (!match || !back.has(Number(match[1] ?? match[2]))) continue
    if (existsSync(join(run, name))) {
      // Marked as posted again meanwhile: the same mark. A clip's file is never written over.
      if (match[2] !== undefined) continue
      return 'left'
    }
    renameSync(join(staging, name), join(run, name))
  }
  // The project the deletion wrote is one revision on. Anything newer was edited since, and stays.
  if (files.includes('editor-project.json')) {
    // Damaged by a power cut since, it comes back from its own copy first: that is newer than what is staged here.
    restoreEditorProject(run)
    const [now, before] = [readJsonFile(join(run, 'editor-project.json'), STAGED_JSON), readJsonFile(join(staging, 'editor-project.json'), STAGED_JSON)]
    if (now.state === 'unreadable' || before.state !== 'ok') return 'left'
    const revision = (value: unknown): unknown => (value as { revision?: unknown }).revision
    if (now.state !== 'ok' || revision(now.value) === (revision(before.value) as number) + 1) renameSync(join(staging, 'editor-project.json'), join(run, 'editor-project.json'))
  }
  if (current.state !== 'ok') renameSync(join(staging, 'job_output.json'), join(run, 'job_output.json'))
  rmSync(staging, { recursive: true })
  return 'undone'
}

/** Finishes or undoes every "Delete clips" that was cut off. Runs a job or the editor works in are left alone. */
export async function sweepDeletedClips(): Promise<void> {
  let library: string
  try { library = realpathSync(loadSettings().outputDirectory) } catch { return }
  let runs: Dirent[]
  try { runs = await readdir(library, { withFileTypes: true }) } catch { return }
  for (const entry of runs) {
    if (!entry.isDirectory() || isDeletingRun(entry.name)) continue
    const run = join(library, entry.name)
    let inside: Dirent[]
    try { inside = await readdir(run, { withFileTypes: true }) } catch { continue }
    for (const folder of inside) {
      if (!folder.isDirectory() || !folder.name.startsWith(CLIP_STAGING_PREFIX)) continue
      let result: ReturnType<typeof settleDeletedClips> | 'failed' = 'left'
      // No await from here on, so nothing in this process can change the run meanwhile.
      try {
        const staging = join(run, folder.name)
        if (dirname(realpathSync(staging)) !== run || editorBusy(run) || liveJobIds().has(entry.name)) continue
        result = settleDeletedClips(run, staging)
      } catch { result = 'failed' }
      logger.info('library.clips.interruptedDelete', { result })
    }
  }
}

export async function setLibraryPosted(outputDir: unknown, clipIndex: unknown, posted: unknown): Promise<boolean> {
  if (!Number.isSafeInteger(clipIndex) || (clipIndex as number) < 0 || (clipIndex as number) > 999 || typeof posted !== 'boolean') {
    throw new Error('Choose a clip and a valid posted status.')
  }
  const { check } = await checkedRun(outputDir)
  const run = check()
  const output = parseJobOutput(readRunJson(run, 'job_output.json'))
  if (!output?.clips.some((clip) => clip.clip_index === clipIndex)) throw new Error('This clip is no longer in the run.')
  const marker = join(run, manualPostedFile(clipIndex as number))
  if (posted) {
    if (!isManuallyPosted(run, clipIndex as number)) writeFileSync(marker, '', { flag: 'wx', mode: 0o600 })
  } else {
    try { unlinkSync(marker) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  return posted
}

/** Keep the complete persisted metadata, including fields not exposed to React. */
function readRunJson(run: string, name: string): Record<string, unknown> {
  const path = join(run, name)
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const file = fstatSync(fd), current = lstatSync(path)
    if (!file.isFile() || current.isSymbolicLink() || file.dev !== current.dev || file.ino !== current.ino ||
        file.size > 32 * 1024 * 1024 || dirname(realpathSync(path)) !== realpathSync(run)) throw new Error('Invalid Library metadata.')
    const bytes = Buffer.alloc(file.size + 1)
    let used = 0, count = 0
    do { count = readSync(fd, bytes, used, bytes.length - used, null); used += count } while (count && used < bytes.length)
    if (used !== file.size) throw new Error('Library metadata changed. Refresh and retry.')
    const data = JSON.parse(bytes.subarray(0, used).toString('utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid Library metadata.')
    return data
  } finally { closeSync(fd) }
}

export async function deleteLibraryClips(outputDir: unknown, indices: unknown): Promise<JobOutput> {
  if (!Array.isArray(indices) || indices.length === 0 || indices.length > 1000 ||
      indices.some((id) => !Number.isSafeInteger(id) || id < 0 || id > 999) || new Set(indices).size !== indices.length) {
    throw new Error('Select clips from this Library run to delete.')
  }
  const { check } = await checkedRun(outputDir)
  const run = check(), canonical = realpathSync(run)
  assertNoProcess(run)
  // No awaits below: re-read after validation so overlapping requests cannot
  // overwrite a newer manifest or race an editor operation in this process.
  const raw = readRunJson(run, 'job_output.json'), parsed = parseJobOutput(raw)
  if (!parsed) throw new Error('Invalid Library metadata.')
  const output = clipsInRun(parsed, run)
  const selected = new Set<number>(indices)
  const picked = output.clips.filter((clip) => selected.has(clip.clip_index))
  if (picked.length !== selected.size) throw new Error('Some selected clips are no longer in this run. Refresh and retry.')
  const files: string[] = []
  const include = (file: string): void => {
    try {
      const stat = lstatSync(file)
      if (!stat.isFile() || stat.isSymbolicLink() || dirname(realpathSync(file)) !== canonical) throw new Error('The selected clip has an unsafe file path.')
      files.push(file)
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
  for (const clip of picked) {
    const file = resolve(clip.s3_url.replace(/^file:\/\//, ''))
    const name = `clip_${String(clip.clip_index).padStart(2, '0')}`
    // Derive the allowed filename from its ID; a forged manifest cannot delete
    // source media, editor previews, metadata or another run's files.
    if (basename(file) !== `${name}.mp4` || realpathSync(dirname(file)) !== canonical) throw new Error('The selected clip is outside its Library run.')
    include(file)
    // Sidecars written next to each clip: framing, captions and upload notes.
    for (const suffix of ['.framing.json', '.srt', '.youtube.txt']) include(join(run, `${name}${suffix}`))
    include(join(run, manualPostedFile(clip.clip_index)))
  }
  const changes: [string, Record<string, unknown>][] = []
  if (output.editor_project) {
    restoreEditorProject(run)
    const project = readRunJson(run, 'editor-project.json')
    parseEditorProject(project)
    for (const c of project.candidates as Record<string, unknown>[]) {
      const previous = c.exports as number[]
      c.exports = previous.filter((id) => !selected.has(id))
      // Earlier exports may describe older edits. Removing the latest bake
      // means the current edit needs rendering again, even if older copies remain.
      if (c.status === 'baked' && previous.length && selected.has(previous[previous.length - 1])) c.status = 'ready'
    }
    project.revision = (project.revision as number) + 1
    changes.push(['editor-project.json', project])
  }
  // IDs are permanent provenance for posts and automation bank copies. Never
  // recycle a deleted export's ID, even after deleting every clip in a run.
  raw.next_clip_index = Math.max(Number.isSafeInteger(raw.next_clip_index) ? raw.next_clip_index as number : 0,
    ...output.clips.map((clip) => clip.clip_index + 1))
  raw.clips = (raw.clips as { clip_index: number }[]).filter((clip) => !selected.has(clip.clip_index))
  raw.total_clips = (raw.clips as unknown[]).length
  changes.push(['job_output.json', raw])
  check()
  removeRunThumbnails(run, { ...output, clips: picked })
  // The editor's good copy still names the clips that go: put back later, it would bring them back.
  rmSync(lastGoodPath(join(run, 'editor-project.json')), { force: true })
  const staging = mkdtempSync(join(run, CLIP_STAGING_PREFIX))
  const moved: [string, string][] = [], installed: string[] = []
  try {
    for (const [name, value] of changes) writeFlushed(join(staging, `new-${name}`), JSON.stringify(value), { mode: 0o600 })
    for (const file of files) {
      const destination = join(staging, basename(file))
      renameSync(file, destination); moved.push([file, destination])
    }
    for (const [name] of changes) {
      const path = join(run, name), backup = join(staging, name)
      renameSync(path, backup); moved.push([path, backup])
      renameSync(join(staging, `new-${name}`), path); installed.push(path)
    }
  } catch (error) {
    try {
      for (const path of installed.reverse()) unlinkSync(path)
      for (const [path, backup] of moved.reverse()) renameSync(backup, path)
      rmSync(staging, { recursive: true })
    } catch { throw new Error('Deletion failed and could not be fully restored. The recovery files remain in the run folder. Reopen the Library to check its files.') }
    throw error
  }
  // Metadata now references only the retained clips. Do not roll back after
  // cleanup starts, since some deleted files may already have been removed.
  try { rmSync(staging, { recursive: true }) } catch { throw new Error('Clips were removed from the Library, but some files could not be cleaned up in the run folder.') }
  return clipsInRun(parseJobOutput(raw)!, run)
}
