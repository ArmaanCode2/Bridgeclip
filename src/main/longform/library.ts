import { execFile } from 'child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, type Stats } from 'fs'
import { join } from 'path'
import { promisify } from 'util'
import { resolveBinary } from '../tools'
import { authorizeImage, authorizeVideo, isWithinDirectory } from '../security'
import { readJson } from './json-file'
import { loadRegistry, tryReadProject, type VideoEntry } from './videos'
import type { ProjectFile } from './phases'
import type { LibraryEntry } from '../../shared/longform-final'

/**
 * The Library (docs/LONGFORM_PLAN.md § 3 Phase 8): every registered video whose renders/final.mp4
 * exists, newest first, with its length, a thumbnail and whether its YouTube files are ready.
 * Read only, except the one small frame taken for a video that has no thumbnail or sheet.
 */

const execFileAsync = promisify(execFile)

const MAX_REVIEW_BYTES = 4 * 1024 * 1024
const MAX_SHEET_NAMES = 2000
const PROBE_TIMEOUT_MS = 10_000
const FRAME_TIMEOUT_MS = 30_000
const THUMB_NAME = 'library-thumb.jpg'

/** The length of each final video already probed, by file path, size and modified time. */
const probed = new Map<string, number | null>()
const MAX_PROBED = 500
/** Frames being taken right now, so two Library loads never write the same file. */
const framing = new Map<string, Promise<string | null>>()

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/** A plain file (not a link) or null. */
function plainFile(path: string): Stats | null {
  try {
    const info = lstatSync(path)
    return info.isFile() ? info : null
  } catch {
    return null
  }
}

function validDate(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value)) ? value : null
}

async function probeSeconds(path: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(resolveBinary('ffprobe'), [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', path
    ], { timeout: PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024, windowsHide: true })
    const value = Number.parseFloat(stdout.trim())
    return Number.isFinite(value) && value > 0 ? Math.round(value * 1000) / 1000 : null
  } catch {
    return null
  }
}

/** logs/review.json `final.durationS`, else ffprobe. */
async function secondsOf(folder: string, finalPath: string, info: Stats): Promise<number | null> {
  const reviewed = record(record(readJson(join(folder, 'logs', 'review.json'), MAX_REVIEW_BYTES, folder))?.final)?.durationS
  if (typeof reviewed === 'number' && Number.isFinite(reviewed) && reviewed > 0 && reviewed < 1e6) return reviewed
  const key = `${finalPath}|${info.size}|${info.mtimeMs}`
  if (probed.has(key)) return probed.get(key) ?? null
  const seconds = await probeSeconds(finalPath)
  // A failed probe is not remembered: the file may have been busy.
  if (seconds !== null) {
    probed.set(key, seconds)
    while (probed.size > MAX_PROBED) probed.delete(probed.keys().next().value as string)
  }
  return seconds
}

/** review/sheets: the first `final-*.png`, else the first sheet of any kind. */
function sheetPath(folder: string): string | null {
  try {
    const names = readdirSync(join(folder, 'review', 'sheets')).slice(0, MAX_SHEET_NAMES)
      .filter((name) => /\.png$/i.test(name)).sort()
    const name = names.find((candidate) => /^final-.+\.png$/i.test(candidate)) ?? names[0]
    return name ? join(folder, 'review', 'sheets', name) : null
  } catch {
    return null
  }
}

/** A frame at about 10% of the video, made once and again only when final.mp4 changes. */
function frameThumbnail(folder: string, finalPath: string, finalInfo: Stats, seconds: number | null): Promise<string | null> {
  const out = join(folder, '.work', THUMB_NAME)
  const current = plainFile(out)
  if (current && current.size > 0 && current.mtimeMs >= finalInfo.mtimeMs) return Promise.resolve(out)
  const running = framing.get(out)
  if (running) return running
  const job = (async (): Promise<string | null> => {
    const work = join(folder, '.work')
    const temp = join(work, 'library-thumb.tmp.jpg')
    let safe = false
    try {
      // ffmpeg writes and renames here, so .work must be a real folder inside the video's folder: a
      // link could send the frame anywhere. Otherwise this video just has no frame thumbnail.
      mkdirSync(work, { recursive: true })
      if (!lstatSync(work).isDirectory() || !isWithinDirectory(work, folder)) return null
      safe = true
      const at = seconds ? Math.max(0, seconds * 0.1) : 1
      await execFileAsync(resolveBinary('ffmpeg'), [
        '-v', 'error', '-ss', at.toFixed(2), '-i', finalPath, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', '-y', temp
      ], { timeout: FRAME_TIMEOUT_MS, maxBuffer: 256 * 1024, windowsHide: true })
      if (!plainFile(temp)?.size) return null
      renameSync(temp, out)
      return out
    } catch {
      return null
    } finally {
      if (safe) try { rmSync(temp, { force: true }) } catch { /* left for the next try */ }
    }
  })()
  framing.set(out, job)
  void job.then(() => framing.delete(out), () => framing.delete(out))
  return job
}

function authorized(path: string | null, folder: string): string | null {
  if (!path) return null
  try {
    return authorizeImage(path, folder)
  } catch {
    return null
  }
}

async function thumbnailOf(folder: string, finalPath: string, finalInfo: Stats, seconds: number | null): Promise<string | null> {
  const uploaded = join(folder, 'upload', 'thumbnail.png')
  const candidates = [plainFile(uploaded) ? uploaded : null, sheetPath(folder)]
  for (const candidate of candidates) {
    const file = authorized(candidate && plainFile(candidate) ? candidate : null, folder)
    if (file) return file
  }
  return authorized(await frameThumbnail(folder, finalPath, finalInfo, seconds), folder)
}

function hasYoutubeFiles(folder: string): boolean {
  return ['title-options.md', 'description.md'].some((name) => !!plainFile(join(folder, 'upload', name)))
}

async function entryOf(video: VideoEntry, project: ProjectFile): Promise<LibraryEntry | null> {
  const folder = video.folder
  const finalPath = join(folder, 'renders', 'final.mp4')
  const info = plainFile(finalPath)
  if (!info) return null
  const file = authorizeVideo(finalPath, folder)
  const seconds = await secondsOf(folder, file, info)
  const approval = project.approvals.final
  return {
    id: video.id,
    title: project.workingTitle || video.title,
    topic: project.topic || video.title,
    folder,
    createdAt: video.createdAt,
    finishedAt: validDate(approval?.at) ?? info.mtime.toISOString(),
    final: file,
    seconds,
    thumbnail: await thumbnailOf(folder, file, info, seconds),
    approved: approval !== null,
    youtube: { enabled: project.youtube.enabled, ready: hasYoutubeFiles(folder) }
  }
}

/** Finished videos, newest first. A video that can't be read is left out, never failing the list. */
export async function libraryEntries(): Promise<LibraryEntry[]> {
  const entries: LibraryEntry[] = []
  for (const video of loadRegistry()) {
    if (!existsSync(video.folder)) continue
    const project = tryReadProject(video.folder)
    if (!project) continue
    try {
      const entry = await entryOf(video, project)
      if (entry) entries.push(entry)
    } catch {
      // Unreadable or moved while reading: skip it.
    }
  }
  const time = (entry: LibraryEntry): number => Date.parse(entry.finishedAt ?? '') || Date.parse(entry.createdAt) || 0
  return entries.sort((a, b) => time(b) - time(a))
}
