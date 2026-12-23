import { writeFileDurable } from './durable-file'
import { twitchVodId } from '../shared/video-source'
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'path'

export type StoredRunStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export interface RunRecord {
  jobId: string
  startedAt: string
  finishedAt: string | null
  sourceLabel: string
  status: StoredRunStatus
  errorMessage: string | null
  failureCode?: string | null
  failureStage?: string | null
  httpStatus?: number | null
}

const RUN_FILE = 'run-history.json'
const MAX_RECORD_BYTES = 16 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function runDirectory(baseDir: string, jobId: string): string {
  if (!UUID.test(jobId)) throw new Error('Invalid run identifier')
  return join(baseDir, jobId)
}

function checkedDirectory(baseDir: string, jobId: string): string {
  const dir = runDirectory(baseDir, jobId)
  const stat = lstatSync(dir)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid run directory')
  const rel = relative(realpathSync(baseDir), realpathSync(dir))
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) throw new Error('Run is outside the output folder')
  return dir
}

function sourceLabel(source: string): string {
  const twitchId = twitchVodId(source)
  if (twitchId) return `Twitch VOD · ${twitchId}`.slice(0, 160)
  let label: string
  try {
    const url = new URL(source)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Local source')
    const host = url.hostname.toLowerCase()
    const videoId = (host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com') && url.pathname === '/watch'
      ? url.searchParams.get('v') : null
    label = videoId && /^[a-zA-Z0-9_-]{11}$/.test(videoId) ? `YouTube · ${videoId}` : host
  } catch {
    label = basename(source)
  }
  return Array.from(label, (character) => {
    const code = character.charCodeAt(0)
    return code < 32 || code === 127 ? ' ' : character
  }).join('').trim().slice(0, 160) || 'Video source'
}

function validDate(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value))
}

export function readRunRecord(baseDir: string, jobId: string): RunRecord | null {
  let fd: number | null = null
  try {
    const dir = checkedDirectory(baseDir, jobId)
    const file = join(dir, RUN_FILE)
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return null
    const fileStat = lstatSync(file)
    if (fileStat.isSymbolicLink() || fileStat.dev !== stat.dev || fileStat.ino !== stat.ino) return null
    const data: unknown = JSON.parse(readFileSync(fd, 'utf8'))
    if (!data || typeof data !== 'object') return null
    const record = data as Partial<RunRecord>
    if (record.jobId !== jobId || !validDate(record.startedAt) ||
        (record.finishedAt !== null && !validDate(record.finishedAt)) ||
        typeof record.sourceLabel !== 'string' || record.sourceLabel.length > 160 ||
        !['running', 'completed', 'failed', 'cancelled'].includes(record.status ?? '') ||
        (record.errorMessage !== null && (typeof record.errorMessage !== 'string' || record.errorMessage.length > 300)) ||
        (record.failureCode != null && (typeof record.failureCode !== 'string' || !/^[a-z]+(?:[._][a-z]+)*$/.test(record.failureCode) || record.failureCode.length > 64)) ||
        (record.failureStage != null && !['setup', 'download', 'transcription', 'planning', 'rendering', 'saving', 'uploading'].includes(record.failureStage)) ||
        (record.httpStatus != null && (!Number.isInteger(record.httpStatus) || record.httpStatus < 100 || record.httpStatus > 599))) return null
    return record as RunRecord
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

function writeRunRecord(baseDir: string, record: RunRecord): void {
  writeFileDurable(join(checkedDirectory(baseDir, record.jobId), RUN_FILE), JSON.stringify(record), { mode: 0o600 })
}

export function createRunRecord(baseDir: string, jobId: string, source: string): void {
  mkdirSync(runDirectory(baseDir, jobId), { recursive: true, mode: 0o700 })
  writeRunRecord(baseDir, {
    jobId,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    sourceLabel: sourceLabel(source),
    status: 'running',
    errorMessage: null
  })
}

export function finishRunRecord(baseDir: string, jobId: string, status: Exclude<StoredRunStatus, 'running'>, errorMessage: string | null = null,
  details: Pick<RunRecord, 'failureCode' | 'failureStage' | 'httpStatus'> = {}): void {
  const previous = readRunRecord(baseDir, jobId)
  if (!previous || previous.status !== 'running') return
  writeRunRecord(baseDir, { ...previous, status, finishedAt: new Date().toISOString(), errorMessage, ...details })
}

const REQUEST_FILE = 'job-request.json'
const MAX_REQUEST_FILE_BYTES = 64 * 1024

/**
 * Saves the options a run was submitted with in its folder, so Run again and Continue still work
 * after BridgeClip quits, crashes or restarts to update (BUG-006). `resumeTranscript` is the earlier
 * run's transcript that a continued run started from.
 */
export function saveRunRequest(baseDir: string, jobId: string, saved: { request: object; resumeTranscript: string | null }): void {
  writeFileDurable(join(checkedDirectory(baseDir, jobId), REQUEST_FILE), JSON.stringify(saved), { mode: 0o600 })
}

function readRunRequest(baseDir: string, jobId: string): { request: object; resumeTranscript: string | null } | null {
  let fd: number | null = null
  try {
    const file = join(checkedDirectory(baseDir, jobId), REQUEST_FILE)
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_REQUEST_FILE_BYTES) return null
    const fileStat = lstatSync(file)
    if (fileStat.isSymbolicLink() || fileStat.dev !== stat.dev || fileStat.ino !== stat.ino) return null
    const data: unknown = JSON.parse(readFileSync(fd, 'utf8'))
    if (!data || typeof data !== 'object') return null
    const { request, resumeTranscript } = data as { request?: unknown; resumeTranscript?: unknown }
    if (!request || typeof request !== 'object' || Array.isArray(request)) return null
    return { request, resumeTranscript: typeof resumeTranscript === 'string' ? resumeTranscript : null }
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

function regularFile(path: string): string | null {
  try { return lstatSync(path).isFile() ? path : null } catch { return null }
}

function insideLibrary(baseDir: string, path: string): boolean {
  const rel = relative(baseDir, path)
  return isAbsolute(path) && rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)
}

/**
 * A run's file that was saved with the full path of an output folder that has moved or been renamed since: the same
 * run and file name in the Library as it is now (BUG-233). Null when there is none.
 */
function movedFile(baseDir: string, path: string): string | null {
  const run = basename(dirname(path))
  return UUID.test(run) ? regularFile(join(baseDir, run, basename(path))) : null
}

/** The transcript a continued run was given: only another run's transcript inside the Library. */
function earlierTranscript(baseDir: string, path: string | null): string | null {
  if (!path || !['transcript.json', 'transcript.partial.json'].includes(basename(path))) return null
  return (insideLibrary(baseDir, path) ? regularFile(path) : null) ?? movedFile(baseDir, path)
}

/**
 * A run stopped by a failure, Cancel, a quit, a crash or an update, as its folder records it: the
 * options it was submitted with, and the transcript it can continue from, if any. Null for a
 * finished run and for a run saved before runs kept their options. The caller makes sure this
 * session is not still running it.
 *
 * `pickedFile`: its video is a file chosen in the picker from outside the Library. That choice
 * allows the file for the session that made it only (security.ts), so after a restart the job
 * can't open it again by itself.
 */
export function savedRun(baseDir: string, jobId: string): { request: object; transcript: string | null; pickedFile: boolean } | null {
  const record = readRunRecord(baseDir, jobId)
  if (!record || record.status === 'completed') return null
  const saved = readRunRequest(baseDir, jobId)
  if (!saved) return null
  const dir = join(baseDir, jobId)
  // The whole transcript, else the part saved mid-transcription (job-manager's PARTIAL_TRANSCRIPT),
  // else the one a continued run was given.
  const transcript = regularFile(join(dir, 'transcript.json')) ?? regularFile(join(dir, 'transcript.partial.json')) ??
    earlierTranscript(baseDir, saved.resumeTranscript)
  const request: { videoUrl?: unknown; chatPath?: unknown } = { ...saved.request }
  const local = typeof request.videoUrl === 'string' && !/^https?:\/\//i.test(request.videoUrl) ? request.videoUrl : null
  // A clip of the Library, and the run's own copy of the chat, moved with their folders.
  if (local && !(insideLibrary(baseDir, local) && regularFile(local))) request.videoUrl = movedFile(baseDir, local) ?? local
  if (typeof request.chatPath === 'string' && /^chat\.json(?:\.gz)?$/.test(basename(request.chatPath))) {
    request.chatPath = regularFile(join(dir, basename(request.chatPath))) ?? request.chatPath
  }
  return { request, transcript, pickedFile: local !== null && !insideLibrary(baseDir, String(request.videoUrl)) }
}
