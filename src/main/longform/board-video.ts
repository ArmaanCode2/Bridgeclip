import { execFile, spawn, type ChildProcess } from 'child_process'
import { endTreesForQuit } from '../assistant/cli-process'
import { closeSync, createWriteStream, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, rmSync } from 'fs'
import { dirname, join } from 'path'
import type { Agent } from 'undici'
import { logger } from '../logger'
import { assertPublicWebUrl } from '../network-policy'
import { resolveBinary } from '../tools'
import { ytDlpEnvironment } from '../yt-dlp-env'
import { videoLinkKind, youtubeSourceUrl } from '../../shared/video-source'
import { publicOnlyAgent } from './quote-check'
import { easeOn } from './pc-limit'

export { videoLinkKind }

/**
 * Frames from a video link for a style's reference board (docs/LONGFORM_NEXT_PLAN.md Phase 9). A YouTube
 * link goes through the engine's yt-dlp command line (its YouTube extractor only; no config, cookies,
 * playlists or proxies, and a short list of environment variables); a direct link to a video file is
 * downloaded here (public addresses only, each redirect checked). At most 60 minutes and 300 MB, at most
 * 720p from YouTube and 4K from a file. ffmpeg only ever reads the downloaded file, as the container its
 * first bytes name, and takes frames spread over the video. Stop ends each tool with everything it started.
 */

export const VIDEO_MAX_SECONDS = 60 * 60
export const VIDEO_MAX_BYTES = 300 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000
const STEP_TIMEOUT_MS = 60_000
const MAX_REDIRECTS = 3
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const VIDEO_TYPES = new Set(['video/mp4', 'video/webm', 'video/quicktime', 'video/x-m4v', 'application/octet-stream', 'binary/octet-stream'])
const FRAME_WIDTH = 1280
// A direct file larger than 4K isn't decoded.
const MAX_FILE_SIDE = 4096
const MAX_FILE_PIXELS = 3840 * 2160
const MAX_TOOL_OUTPUT = 4 * 1024 * 1024
const YT_DLP_BASE = ['--ignore-config', '--no-playlist', '--no-warnings', '--no-cache-dir', '--use-extractors', 'youtube', '--proxy', '', '--socket-timeout', '20', '--retries', '2', '--extractor-retries', '1']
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

/** The folder of the bundled ffmpeg, when BridgeClip has one (not the system's). */
function bundledToolFolder(): string | null {
  const ffmpeg = resolveBinary('ffmpeg')
  return ffmpeg.includes('/') || ffmpeg.includes('\\') ? dirname(ffmpeg) : null
}

/** What the tools get from BridgeClip's environment: the system's basics only (no proxies, no keys), the bundled tools first on PATH. */
export function toolEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {}
  for (const key of ['PATH', 'Path', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'WINDIR', 'COMSPEC', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
    const value = process.env[key]
    if (value) environment[key] = value
  }
  const path = environment.PATH ?? environment.Path ?? ''
  delete environment.Path
  const bundled = bundledToolFolder()
  environment.PATH = bundled ? [bundled, path].filter(Boolean).join(process.platform === 'win32' ? ';' : ':') : path
  return ytDlpEnvironment(environment)
}

function yt(): string[] {
  const bundled = bundledToolFolder()
  return [...YT_DLP_BASE, ...(bundled ? ['--ffmpeg-location', bundled] : [])]
}

/** Ends a tool and everything it started (engine-bin's yt-dlp.exe is a launcher with a Python child); resolves when that's done. */
function stopTree(pid: number | undefined): Promise<void> {
  if (!pid) return Promise.resolve()
  if (process.platform !== 'win32') {
    try { process.kill(-pid, 'SIGKILL') } catch { /* Already gone. */ }
    return Promise.resolve()
  }
  return new Promise((resolve) => { execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 5000, windowsHide: true }, () => resolve()) })
}

/** Tools running now, with everything they started, for a quit. */
const running = new Set<ChildProcess>()

/** will-quit: an abort alone starts a taskkill that ends with BridgeClip, before it has reached the Python child. */
export function stopVideoToolsForQuit(): void {
  endTreesForQuit(running)
}

function namedError(name: string, message: string, stderr = ''): Error {
  return Object.assign(new Error(message), { name, stderr })
}

/**
 * Runs a program and resolves to its output. Stop and the time limit end it with everything it started
 * before the promise settles, so its files can be removed right after.
 */
export function runProcess(command: string, args: string[], { timeout, signal, env }: { timeout: number; signal?: AbortSignal; env?: Record<string, string> }): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(namedError('AbortError', 'Stopped.'))
    const child = spawn(command, args, { env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] })
    easeOn(child)
    running.add(child)
    child.once('close', () => running.delete(child))
    child.once('error', () => running.delete(child))
    let stdout = ''
    let stderr = ''
    let closed = false
    let settled = false
    const finish = (error: Error | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (!error) return resolve(stdout)
      // Still running: end the whole tree first, then report.
      if (closed) return reject(error)
      void stopTree(child.pid).then(() => reject(error))
    }
    const onAbort = (): void => finish(namedError('AbortError', 'Stopped.'))
    const timer = setTimeout(() => finish(namedError('TimeoutError', `it took longer than ${Math.max(1, Math.round(timeout / 60_000))} minute${timeout > 90_000 ? 's' : ''}`)), timeout)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
      if (stdout.length > MAX_TOOL_OUTPUT) finish(new Error('it printed too much'))
    })
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8000) })
    child.on('error', (error) => { closed = true; finish(error) })
    child.on('close', (code) => {
      closed = true
      finish(code === 0 ? null : namedError('Error', `it stopped with code ${code}`, stderr))
    })
  })
}

export const runTool: ToolRunner = (tool, args, { timeout, signal }) => runProcess(resolveBinary(tool), args, { timeout, signal, env: toolEnvironment() })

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
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || (error instanceof Error && /lookup timed out/i.test(error.message))) {
          throw new Error('BridgeClip couldn’t find that web address. Check the link and your connection.')
        }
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
            if (!sink.write(part.value)) {
              // Both listeners go once either fires, so nothing piles up over a long download.
              await new Promise<void>((resolve) => {
                const done = (): void => { sink.off('drain', done); sink.off('error', done); resolve() }
                sink.on('drain', done)
                sink.on('error', done)
              })
            }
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
      info = JSON.parse(lastLine(await run('yt-dlp', [...yt(), '--skip-download', '--print', '{"title":%(title)j,"duration":%(duration)j,"is_live":%(is_live)j,"live_status":%(live_status)j}', '--', source], { timeout: STEP_TIMEOUT_MS, signal })))
    } catch (error) {
      throw toolError(error, 'YouTube didn’t give BridgeClip that video. It may be private, age-restricted or removed.')
    }
    if (info.is_live === true || info.live_status === 'is_live' || info.live_status === 'is_upcoming') throw new Error('Live and upcoming videos can’t be added. Use a finished video.')
    if (typeof info.duration !== 'number' || !Number.isFinite(info.duration)) throw new Error('YouTube didn’t say how long the video is.')
    if (info.duration > VIDEO_MAX_SECONDS) throw new Error('Videos can be up to 60 minutes long.')
    title = typeof info.title === 'string' ? info.title.trim().slice(0, 150) : ''
    try {
      await run('yt-dlp', [...yt(), '--quiet', '--no-progress', '--no-part', '--no-mtime', '--max-filesize', '300M', '-S', YT_SORT, '-f', YT_FORMAT, '-o', join(work, 'source.%(ext)s'), '--', source], { timeout: DOWNLOAD_TIMEOUT_MS, signal })
    } catch (error) {
      throw toolError(error, 'The video couldn’t be downloaded.')
    }
    // --max-filesize skips a file that's too large without failing: nothing downloaded means just that.
    const name = readdirSync(work).find((entry) => entry.startsWith('source.'))
    if (!name) throw new Error('The video is over 300 MB at the quality BridgeClip picks (up to 720p). Try a shorter video.')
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
  let width = 0
  let height = 0
  try {
    const probe = JSON.parse(await run('ffprobe', ['-v', 'error', ...input, '-select_streams', 'v:0', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', '-i', file], { timeout: STEP_TIMEOUT_MS, signal })) as { format?: { duration?: unknown }; streams?: { codec_type?: unknown; width?: unknown; height?: unknown }[] }
    seconds = Number(probe.format?.duration)
    if (probe.streams?.[0]?.codec_type !== 'video') throw new Error('no video')
    width = Number(probe.streams[0].width) || 0
    height = Number(probe.streams[0].height) || 0
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new Error('Stopped.')
    throw new Error('The download has no picture BridgeClip can read.')
  }
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('BridgeClip couldn’t tell how long the video is.')
  if (seconds > VIDEO_MAX_SECONDS) throw new Error('Videos can be up to 60 minutes long.')
  if (Math.max(width, height) > MAX_FILE_SIDE || width * height > MAX_FILE_PIXELS) throw new Error('Video files can be up to 4K (3840 × 2160).')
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
