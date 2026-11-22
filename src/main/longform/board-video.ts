import { execFile } from 'child_process'
import { closeSync, createWriteStream, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, rmSync } from 'fs'
import { join } from 'path'
import { promisify } from 'util'
import type { Agent } from 'undici'
import { logger } from '../logger'
import { assertPublicWebUrl } from '../network-policy'
import { resolveBinary } from '../tools'
import { youtubeSourceUrl } from '../../shared/video-source'
import { publicOnlyAgent } from './quote-check'

/**
 * Frames from a video link for a style's reference board (docs/LONGFORM_NEXT_PLAN.md Phase 9). A YouTube
 * link goes through the engine's yt-dlp with the clip maker's limits (its YouTube extractor only; no
 * config, cookies or playlists); a direct link to a video file is downloaded here (public addresses
 * only, each redirect checked). At most 60 minutes and 300 MB, at most 720p. ffmpeg only ever reads the
 * downloaded file, as the container its first bytes name, and takes frames spread over the video.
 */

const execFileAsync = promisify(execFile)

export const VIDEO_MAX_SECONDS = 60 * 60
export const VIDEO_MAX_BYTES = 300 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000
const STEP_TIMEOUT_MS = 60_000
const MAX_REDIRECTS = 3
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const VIDEO_FILE = /\.(mp4|m4v|webm|mov)$/i
const VIDEO_TYPES = new Set(['video/mp4', 'video/webm', 'video/quicktime', 'video/x-m4v', 'application/octet-stream', 'binary/octet-stream'])
const FRAME_WIDTH = 1280
const YT_DLP = ['--ignore-config', '--no-playlist', '--no-warnings', '--no-cache-dir', '--use-extractors', 'youtube', '--socket-timeout', '20', '--retries', '2', '--extractor-retries', '1']
// At most 720p and H.264 when there is a choice; never over 300 MB when YouTube says the size.
const YT_SORT = 'res:720,vcodec:h264'
const YT_FORMAT = 'bv*[filesize<?300M]/b[filesize<?300M]/wv*/w'

export interface VideoFrames {
  /** The address the pictures say they came from (a YouTube link in its usual form). */
  source: string
  title: string
  seconds: number
  frames: { bytes: Buffer; at: number }[]
}

/** How a tool runs; tests pass their own. Resolves to its output. */
export type ToolRunner = (tool: 'yt-dlp' | 'ffmpeg' | 'ffprobe', args: string[], options: { timeout: number; signal?: AbortSignal }) => Promise<string>
export type FileDownloader = (url: string, file: string, signal?: AbortSignal) => Promise<void>

export const runTool: ToolRunner = async (tool, args, { timeout, signal }) => {
  const { stdout } = await execFileAsync(resolveBinary(tool), args, { timeout, signal, maxBuffer: 4 * 1024 * 1024, windowsHide: true, encoding: 'utf8' })
  return stdout
}

/** A YouTube link, a direct link to a video file (.mp4, .m4v, .webm, .mov), or neither. */
export function videoLinkKind(url: string): 'youtube' | 'file' | null {
  if (youtubeSourceUrl(url)) return 'youtube'
  try {
    const parsed = new URL(url)
    return ['http:', 'https:'].includes(parsed.protocol) && VIDEO_FILE.test(parsed.pathname) ? 'file' : null
  } catch {
    return null
  }
}

/** A video file from a public address: each redirect checked, 300 MB, 10 minutes, streamed to `file`. */
export const downloadVideoFile: FileDownloader = async (url, file, signal) => {
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
  const both = signal ? AbortSignal.any([signal, timeout]) : timeout
  let blocked = false
  const agent: Agent = publicOnlyAgent(() => { blocked = true })
  try {
    let current = url
    for (let redirects = 0; ; redirects++) {
      try {
        await assertPublicWebUrl(current)
      } catch {
        throw new Error(redirects ? 'The link sends BridgeClip to an address that isn’t a public website.' : 'Only public web addresses can be added.')
      }
      const response = await fetch(current, {
        redirect: 'manual',
        signal: both,
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; BridgeClip style board)', accept: 'video/mp4,video/webm,video/*;q=0.8' },
        dispatcher: agent
      } as RequestInit & { dispatcher: Agent })
      if (REDIRECTS.has(response.status)) {
        const location = response.headers.get('location')
        await response.body?.cancel().catch(() => {})
        if (!location || redirects >= MAX_REDIRECTS) throw new Error('The link redirects too often.')
        current = new URL(location, current).href
        continue
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`The site answered ${response.status}.`)
      }
      const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
      if (!VIDEO_TYPES.has(type)) {
        await response.body?.cancel().catch(() => {})
        throw new Error('The link isn’t a video file (MP4, WebM or MOV).')
      }
      const declared = Number(response.headers.get('content-length'))
      if (Number.isFinite(declared) && declared > VIDEO_MAX_BYTES) {
        await response.body?.cancel().catch(() => {})
        throw new Error('The video is larger than 300 MB.')
      }
      const sink = createWriteStream(file)
      let failure: Error | null = null
      sink.on('error', (error) => { failure = error })
      const reader = response.body?.getReader()
      let size = 0
      try {
        if (reader) {
          for (let part = await reader.read(); !part.done; part = await reader.read()) {
            size += part.value.length
            if (size > VIDEO_MAX_BYTES) {
              await reader.cancel().catch(() => {})
              throw new Error('The video is larger than 300 MB.')
            }
            if (!sink.write(part.value)) await new Promise<void>((resolve) => { sink.once('drain', () => resolve()); sink.once('error', () => resolve()) })
            if (failure) throw failure
          }
        }
      } finally {
        await new Promise<void>((resolve) => { sink.once('error', () => resolve()); sink.end(() => resolve()) })
      }
      if (failure) throw failure
      return
    }
  } catch (error) {
    if (blocked) throw new Error('The link’s address isn’t a public website.')
    if (error instanceof Error && error.name === 'TimeoutError') throw new Error('The video took longer than 10 minutes to download.')
    if (error instanceof Error && error.name === 'AbortError') throw new Error('Stopped.')
    throw error
  } finally {
    await agent.close().catch(() => {})
  }
}

/** The container a file's first bytes name: MP4 or MOV, WebM or Matroska; null for anything else (a playlist, a page). */
export function containerOf(file: string): 'mov' | 'matroska' | null {
  const head = Buffer.alloc(12)
  const fd = openSync(file, 'r')
  try { readSync(fd, head, 0, 12, 0) } finally { closeSync(fd) }
  if (head.readUInt32BE(0) === 0x1a45dfa3) return 'matroska'
  return ['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(head.toString('latin1', 4, 8)) ? 'mov' : null
}

const lastLine = (text: string): string => text.trim().split(/\r?\n/).pop() ?? ''

function toolError(error: unknown, what: string): Error {
  if (error instanceof Error && error.name === 'AbortError') return new Error('Stopped.')
  const stderr = error && typeof error === 'object' && 'stderr' in error ? String((error as { stderr: unknown }).stderr) : ''
  // yt-dlp's own words when it said any; otherwise what failed around it (a missing tool, a timeout, odd output).
  const reason = (lastLine(stderr).replace(/^ERROR:\s*/, '') || (error instanceof Error ? error.message.split(/\r?\n/)[0] : '')).slice(0, 200)
  logger.warn('longform.board_video.failed', { what, reason })
  return new Error(reason ? `${what} (${reason})` : what)
}

const clockOf = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`

export function frameTitle(at: number, title: string): string {
  return `${clockOf(at)} · ${title}`.slice(0, 200)
}

/**
 * Downloads the video into `work` (an empty folder the caller removes) and takes `count` frames spread
 * over it, each as a JPG at most 1280 px wide.
 */
export async function videoFrames(url: string, work: string, count: number, signal?: AbortSignal, run: ToolRunner = runTool, download: FileDownloader = downloadVideoFile): Promise<VideoFrames> {
  const kind = videoLinkKind(url)
  if (!kind) throw new Error('That isn’t a YouTube link or a link to a video file.')
  let source = url
  let title = ''
  let file: string
  if (kind === 'youtube') {
    source = youtubeSourceUrl(url) as string
    let info: { title?: unknown; duration?: unknown; is_live?: unknown; live_status?: unknown }
    try {
      info = JSON.parse(lastLine(await run('yt-dlp', [...YT_DLP, '--skip-download', '--print', '{"title":%(title)j,"duration":%(duration)j,"is_live":%(is_live)j,"live_status":%(live_status)j}', '--', source], { timeout: STEP_TIMEOUT_MS, signal })))
    } catch (error) {
      throw toolError(error, 'YouTube didn’t give BridgeClip that video. It may be private, age-restricted or removed.')
    }
    if (info.is_live === true || info.live_status === 'is_live' || info.live_status === 'is_upcoming') throw new Error('Live and upcoming videos can’t be added. Use a finished video.')
    if (typeof info.duration !== 'number' || !Number.isFinite(info.duration)) throw new Error('YouTube didn’t say how long the video is.')
    if (info.duration > VIDEO_MAX_SECONDS) throw new Error('Videos can be up to 60 minutes long.')
    title = typeof info.title === 'string' ? info.title.trim().slice(0, 150) : ''
    try {
      await run('yt-dlp', [...YT_DLP, '--quiet', '--no-progress', '--no-part', '--no-mtime', '--max-filesize', '300M', '-S', YT_SORT, '-f', YT_FORMAT, '-o', join(work, 'source.%(ext)s'), '--', source], { timeout: DOWNLOAD_TIMEOUT_MS, signal })
    } catch (error) {
      throw toolError(error, 'The video couldn’t be downloaded.')
    }
    // --max-filesize skips a file that's too large without failing: nothing downloaded means just that.
    const name = readdirSync(work).find((entry) => entry.startsWith('source.'))
    if (!name) throw new Error('Even at its lowest quality the video is over 300 MB.')
    file = join(work, name)
  } else {
    file = join(work, 'source.video')
    await download(url, file, signal)
    try { title = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '').slice(0, 150) } catch { title = '' }
  }
  if (!existsSync(file) || !lstatSync(file).isFile()) throw new Error('The video couldn’t be downloaded.')
  if (lstatSync(file).size > VIDEO_MAX_BYTES) throw new Error('The video is larger than 300 MB.')
  const container = containerOf(file)
  if (!container) throw new Error('The download isn’t an MP4, MOV or WebM video.')
  // Only the local file, read as that container: a disguised playlist can't make ffmpeg fetch anything.
  const input = ['-protocol_whitelist', 'file', '-f', container]
  let seconds: number
  try {
    const probe = JSON.parse(await run('ffprobe', ['-v', 'error', ...input, '-select_streams', 'v:0', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', '-i', file], { timeout: STEP_TIMEOUT_MS, signal })) as { format?: { duration?: unknown }; streams?: { codec_type?: unknown }[] }
    seconds = Number(probe.format?.duration)
    if (probe.streams?.[0]?.codec_type !== 'video') throw new Error('no video')
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('Stopped.')
    throw new Error('The download has no picture BridgeClip can read.')
  }
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('BridgeClip couldn’t tell how long the video is.')
  if (seconds > VIDEO_MAX_SECONDS) throw new Error('Videos can be up to 60 minutes long.')
  if (!title) title = 'Video'

  const frames: VideoFrames['frames'] = []
  for (let index = 0; index < count; index++) {
    const at = (seconds * (index + 0.5)) / count
    const out = join(work, `frame-${index}.jpg`)
    try {
      await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', ...input, '-ss', at.toFixed(3), '-i', file, '-frames:v', '1', '-vf', `scale='min(${FRAME_WIDTH},iw)':-2`, '-q:v', '3', '-y', out], { timeout: STEP_TIMEOUT_MS, signal })
    } catch (error) {
      throw toolError(error, 'BridgeClip couldn’t take frames from the video.')
    }
    if (existsSync(out)) frames.push({ bytes: readFileSync(out), at })
  }
  if (!frames.length) throw new Error('BridgeClip couldn’t take frames from the video.')
  rmSync(file, { force: true })
  return { source, title, seconds, frames }
}
