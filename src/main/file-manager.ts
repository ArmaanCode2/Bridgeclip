import { execFile } from 'child_process'
import { createHash, randomUUID } from 'crypto'
import { app } from 'electron'
import { promisify } from 'util'
const execFileAsync = promisify(execFile)
import { constants, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { open, readdir } from 'fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { resolveBinary } from './tools'
import { parseJobOutput, shownRunCost, type JobOutput } from '../shared/job-output'
import { readRunRecord, savedRun } from './run-history'

export interface JobHistoryEntry {
  editorProject?: boolean
  candidateCount?: number
  favorite?: boolean
  jobId: string
  date: string
  videoTitle: string
  clipCount: number
  status: 'completed' | 'failed' | 'cancelled' | 'running' | 'interrupted' | 'incomplete'
  outputDir: string
  totalCostUsd: number | null
  finishedAt: string | null
  durationMs: number | null
  errorMessage: string | null
  /** A stopped run whose folder saved its options: Jobs can start it again after a restart (BUG-006). */
  canRunAgain?: boolean
  /** ...and it saved a transcript to continue from. */
  canContinue?: boolean
}

export const LIBRARY_FAVORITE_FILE = '.bridgeclip-favorite'
/** A run renamed for deletion; never listed, and removed at startup if a deletion was interrupted. */
export const DELETING_RUN_PREFIX = '.deleting-'
export const manualPostedFile = (clipIndex: number): string => `.bridgeclip-posted-${clipIndex}`
export function isManuallyPosted(outputDir: string, clipIndex: number): boolean {
  try {
    const marker = lstatSync(join(outputDir, manualPostedFile(clipIndex)))
    return marker.isFile() && !marker.isSymbolicLink() && marker.size === 0
  } catch { return false }
}

export function isRunFavorite(outputDir: string): boolean {
  try {
    const marker = lstatSync(join(outputDir, LIBRARY_FAVORITE_FILE))
    return marker.isFile() && !marker.isSymbolicLink() && marker.size === 0
  } catch { return false }
}

const MAX_JOB_OUTPUT_BYTES = 20 * 1024 * 1024

interface FileIdentity { dev: number; ino: number; size: number; mtimeMs: number }

/** The path, with any links followed, stays inside the library and is the file `file` describes. */
function insideLibrary(outputPath: string, libraryDir: string, file: { dev: number; ino: number }): boolean {
  const canonical = realpathSync(outputPath)
  const rel = relative(realpathSync(libraryDir), canonical)
  const current = statSync(canonical)
  return !(isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) && file.dev === current.dev && file.ino === current.ino
}

const filePath = (url: string): string => url.replace(/^file:\/\//, '')

/**
 * A run's clips lie beside its job_output.json, but each is written there with its full path. In a
 * library that was moved, renamed or got another drive letter those paths lead nowhere, so a clip is
 * its run's folder and its own file name (BUG-233). Nothing on disk is changed.
 */
export function clipsInRun(output: JobOutput, runDir: string): JobOutput {
  const key = (path: string): string => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
  return { ...output, clips: output.clips.map((clip) => {
    const saved = filePath(clip.s3_url), name = saved.split(/[\\/]/).pop() ?? ''
    if (!name || name === '.' || name === '..' || key(dirname(saved)) === key(runDir)) return clip
    return { ...clip, s3_url: `file://${join(runDir, name)}`, moved_from: saved }
  }) }
}

async function readJobOutput(outputPath: string, libraryDir: string): Promise<{ data: JobOutput; modified: Date; identity: FileIdentity } | null> {
  const entry = lstatSync(outputPath)
  if (!entry.isFile() || entry.isSymbolicLink()) return null
  const handle = await open(outputPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const file = await handle.stat()
    if (!file.isFile() || file.size > MAX_JOB_OUTPUT_BYTES) return null
    // Windows has no O_NOFOLLOW. Check the name again after opening, then
    // compare it with the file descriptor so a swapped link is not accepted.
    const currentEntry = lstatSync(outputPath)
    if (!currentEntry.isFile() || currentEntry.isSymbolicLink() ||
        file.dev !== currentEntry.dev || file.ino !== currentEntry.ino) return null
    if (!insideLibrary(outputPath, libraryDir, file)) return null
    const data = parseJobOutput(JSON.parse(await handle.readFile('utf-8')))
    return data ? { data: clipsInRun(data, dirname(outputPath)), modified: file.mtime, identity: { dev: file.dev, ino: file.ino, size: file.size, mtimeMs: file.mtimeMs } } : null
  } finally {
    await handle.close()
  }
}

/** What Jobs lists from a run's job_output.json. */
interface RunSummary {
  videoTitle: string
  clipCount: number
  editorProject: boolean
  candidateCount: number | undefined
  totalCostUsd: number | null
  processingMs: number | null
  modified: string
}

const summaries = new Map<string, FileIdentity & { summary: RunSummary }>()

/**
 * A run's summary, kept until its job_output.json changes (BUG-061), as readEditorProgress keeps
 * the editor project's counts. A kept summary is used only when the file is still a regular file
 * inside the library with the same identity; otherwise the file is opened and checked as before.
 */
async function readRunSummary(outputPath: string, libraryDir: string): Promise<RunSummary | null> {
  const entry = lstatSync(outputPath)
  if (!entry.isFile() || entry.isSymbolicLink()) return null
  const kept = summaries.get(outputPath)
  if (kept && kept.dev === entry.dev && kept.ino === entry.ino && kept.size === entry.size && kept.mtimeMs === entry.mtimeMs &&
      insideLibrary(outputPath, libraryDir, entry)) return kept.summary
  summaries.delete(outputPath)
  const result = await readJobOutput(outputPath, libraryDir)
  if (!result) return null
  const { data } = result
  const summary: RunSummary = {
    videoTitle: data.source_video_title,
    clipCount: data.clips.length,
    editorProject: data.editor_project === true,
    candidateCount: data.editor_project && typeof data.metrics?.planned_clip_count === 'number' ? data.metrics.planned_clip_count : undefined,
    totalCostUsd: shownRunCost(data.metrics?.api_costs),
    processingMs: typeof data.processing_time_seconds === 'number' ? Math.round(data.processing_time_seconds * 1000) : null,
    modified: result.modified.toISOString()
  }
  summaries.set(outputPath, { ...result.identity, summary })
  if (summaries.size > 1000) summaries.delete(summaries.keys().next().value!)
  return summary
}

export function ensureOutputDir(baseDir: string): void {
  if (!existsSync(baseDir)) {
    mkdirSync(baseDir, { recursive: true })
  }
}

/** Kept in BridgeClip's own data once the default output folder has held something. */
const defaultUsedNote = (): string => join(app.getPath('userData'), 'default-output-used')

/**
 * An output folder that is gone (its drive isn't connected, or it was renamed) must not look like an
 * empty Library (BUG-251). Only a default folder that was never used may be missing: the first job makes it.
 */
export function assertLibraryFolder(baseDir: string, defaultDir: string): void {
  const standard = resolve(baseDir) === resolve(defaultDir)
  if (existsSync(baseDir)) {
    if (standard && !existsSync(defaultUsedNote())) {
      try { if (readdirSync(baseDir).length) writeFileSync(defaultUsedNote(), '') } catch { /* noted the next time */ }
    }
    return
  }
  if (standard && !existsSync(defaultUsedNote())) return
  throw new Error(`Your output folder can’t be found: ${baseDir}. Connect its drive, or choose the folder’s new place in Settings. Your clips are not deleted.`)
}

export async function getJobHistory(baseDir: string, activeJobIds: ReadonlySet<string> = new Set()): Promise<JobHistoryEntry[]> {
  if (!existsSync(baseDir)) return []

  const entries: JobHistoryEntry[] = []

  try {
    const dirs = (await readdir(baseDir, { withFileTypes: true })).filter((d) => d.isDirectory() && !d.name.startsWith(DELETING_RUN_PREFIX))

    for (const dir of dirs) {
      const outputPath = join(baseDir, dir.name, 'job_output.json')
      const record = readRunRecord(baseDir, dir.name)
      const durationMs = record?.finishedAt
        ? Math.max(0, Date.parse(record.finishedAt) - Date.parse(record.startedAt)) : null
      try {
        const summary = await readRunSummary(outputPath, baseDir)
        if (!summary) throw new Error('Unsupported result file')
        entries.push({
          favorite: isRunFavorite(join(baseDir, dir.name)),
          jobId: dir.name,
          date: record?.startedAt ?? summary.modified,
          videoTitle: summary.videoTitle,
          clipCount: summary.clipCount,
          editorProject: summary.editorProject,
          candidateCount: summary.candidateCount,
          status: 'completed',
          outputDir: join(baseDir, dir.name),
          totalCostUsd: summary.totalCostUsd,
          finishedAt: record?.finishedAt ?? summary.modified,
          durationMs: durationMs ?? summary.processingMs,
          errorMessage: null
        })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          // Desktop jobs use UUIDs. Keep interrupted runs visible without treating
          // unrelated folders in the selected output directory as clip jobs.
          if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(dir.name)) {
            const runDir = join(baseDir, dir.name)
            try {
              const stat = lstatSync(runDir)
              if (stat.isDirectory() && !stat.isSymbolicLink()) {
                const status = record?.status === 'running'
                  ? (activeJobIds.has(dir.name) ? 'running' : 'interrupted')
                  : record?.status === 'failed' || record?.status === 'cancelled'
                    ? record.status : 'incomplete'
                const saved = status === 'interrupted' || status === 'failed' || status === 'cancelled' ? savedRun(baseDir, dir.name) : null
                entries.push({ jobId: dir.name, date: record?.startedAt ?? stat.mtime.toISOString(),
                  videoTitle: record?.sourceLabel ?? 'Unfinished run', clipCount: 0,
                  status, outputDir: runDir, totalCostUsd: null,
                  finishedAt: record?.finishedAt ?? null, durationMs,
                  errorMessage: record?.errorMessage ?? null,
                  ...(saved ? { canRunAgain: !saved.pickedFile, canContinue: !saved.pickedFile && saved.transcript !== null } : {}) })
              }
            } catch { /* The run directory was removed during the scan. */ }
          }
          continue
        }
        entries.push({ jobId: dir.name, date: record?.startedAt ?? new Date(0).toISOString(), videoTitle: record?.sourceLabel ?? 'Unreadable run', clipCount: 0,
          status: 'failed', outputDir: join(baseDir, dir.name), totalCostUsd: null,
          finishedAt: record?.finishedAt ?? null, durationMs,
          errorMessage: record?.errorMessage ?? 'The saved result could not be read.' })
      }
    }
  } catch {
    throw new Error('Could not read the clip library')
  }

  return entries.sort((a, b) => b.date.localeCompare(a.date))
}

export async function getJobOutput(outputDir: string, libraryDir = outputDir): Promise<JobOutput | null> {
  const outputPath = join(outputDir, 'job_output.json')
  try {
    return (await readJobOutput(outputPath, libraryDir))?.data ?? null
  } catch {
    return null
  }
}

/** A local video's length in seconds (ffprobe), or null. */
export async function getVideoDurationSeconds(videoPath: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      resolveBinary('ffprobe'),
      ['-v', 'error', '-protocol_whitelist', 'file,pipe,fd', '-format_whitelist', 'mov,matroska,webm,avi,flv', '-show_entries', 'format=duration', '-of', 'csv=p=0', videoPath],
      { timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true }
    )
    const raw = stdout.trim()
    const dur = parseFloat(raw)
    return Number.isFinite(dur) ? dur : null
  } catch {
    return null
  }
}

/**
 * Generate a thumbnail for a video clip using ffmpeg.
 * Seeks to the middle of the clip for a representative frame.
 * If seekSeconds is provided, uses that instead.
 */
export async function generateThumbnail(videoPath: string, seekSeconds?: number): Promise<string | null> {
  if (!/\.(mp4|m4v|mkv|webm|mov|avi|flv)$/i.test(videoPath)) return null
  if (seekSeconds !== undefined && (!Number.isFinite(seekSeconds) || seekSeconds < 0 || seekSeconds > 10 * 60 * 60)) return null
  let source: string
  let sourceStat: ReturnType<typeof statSync>
  try {
    source = realpathSync(videoPath)
    sourceStat = statSync(source)
    if (!sourceStat.isFile()) return null
  } catch { return null }

  const thumbnailDir = join(app.getPath('userData'), 'thumbnails')
  mkdirSync(thumbnailDir, { recursive: true, mode: 0o700 })
  if (!lstatSync(thumbnailDir).isDirectory() || lstatSync(thumbnailDir).isSymbolicLink()) return null
  const identity = `${source}:${sourceStat.dev}:${sourceStat.ino}:${sourceStat.size}:${sourceStat.mtimeMs}:${seekSeconds ?? 'middle'}`
  const thumbPath = join(thumbnailDir, `${createHash('sha256').update(identity).digest('hex')}.jpg`)
  if (existsSync(thumbPath) && lstatSync(thumbPath).isFile() && !lstatSync(thumbPath).isSymbolicLink()) return thumbPath
  const tempPath = join(thumbnailDir, `${randomUUID()}.jpg`)

  let seekTo = seekSeconds ?? null

  if (seekTo === null) {
    const duration = await getVideoDurationSeconds(source)
    if (duration !== null && duration > 10 * 60 * 60) return null
    if (duration && duration > 0.5) {
      seekTo = Math.min(duration * 0.5, duration - 0.1)
    } else {
      seekTo = 0
    }
  }

  const ffmpeg = resolveBinary('ffmpeg')
  const frameArgs = ['-protocol_whitelist', 'file,pipe,fd', '-format_whitelist', 'mov,matroska,webm,avi,flv', '-i', source, '-frames:v', '1', '-q:v', '2', '-vf', 'scale=640:-2', tempPath]

  try {
    await execFileAsync(
      ffmpeg,
      seekTo > 0 ? ['-n', '-ss', seekTo.toFixed(2), ...frameArgs] : ['-n', ...frameArgs],
      { timeout: 15000, windowsHide: true }
    )
    if (existsSync(tempPath) && sameSource()) {
      renameSync(tempPath, thumbPath)
      return thumbPath
    }
  } catch {
    // Fallback: grab first frame
    try { unlinkSync(tempPath) } catch { /* The first attempt may not have written a frame. */ }
    try {
      await execFileAsync(ffmpeg, ['-n', ...frameArgs], { timeout: 15000, windowsHide: true })
      if (existsSync(tempPath) && sameSource()) {
        renameSync(tempPath, thumbPath)
        return thumbPath
      }
    } catch {
      // ignore
    }
  } finally {
    try { unlinkSync(tempPath) } catch { /* No partial thumbnail remains. */ }
  }
  return null

  function sameSource(): boolean {
    if (!sourceStat) return false
    try {
      const current = statSync(source)
      return current.dev === sourceStat.dev && current.ino === sourceStat.ino && current.size === sourceStat.size && current.mtimeMs === sourceStat.mtimeMs
    } catch { return false }
  }
}

/** Remove the preview variants used by Library cards and the Posts page. */
export function removeRunThumbnails(outputDir: string, output: JobOutput): void {
  const thumbnailDir = join(app.getPath('userData'), 'thumbnails')
  if (!existsSync(thumbnailDir)) return
  const cache = lstatSync(thumbnailDir)
  if (!cache.isDirectory() || cache.isSymbolicLink()) return
  const run = realpathSync(outputDir)
  for (const clip of output.clips) {
    let source: string
    let file: ReturnType<typeof statSync>
    try {
      source = realpathSync(clip.s3_url.replace(/^file:\/\//, ''))
      const rel = relative(run, source)
      if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) continue
      file = statSync(source)
      if (!file.isFile()) continue
    } catch { continue }
    for (const seek of ['middle', clip.duration_ms > 0 ? clip.duration_ms / 2000 : 'middle']) {
      const identity = `${source}:${file.dev}:${file.ino}:${file.size}:${file.mtimeMs}:${seek}`
      const thumbnail = join(thumbnailDir, `${createHash('sha256').update(identity).digest('hex')}.jpg`)
      try { unlinkSync(thumbnail) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
  }
}
