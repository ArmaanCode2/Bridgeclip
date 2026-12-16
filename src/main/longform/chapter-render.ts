import { lstatSync, readdirSync } from 'fs'
import { delimiter, dirname, isAbsolute, join } from 'path'
import { spawnCli } from '../assistant/cli-process'
import { getEnginePath, resolvePythonPath, runtimeEnvironment } from '../pipeline-runner'
import { isWithinDirectory, authorizeImage, authorizeVideo } from '../security'
import { loadSettings } from '../settings-store'
import { resolveBinary } from '../tools'
import { readJson } from './json-file'
import { readNoteHistory } from './chapter-notes'
import { chapterSource } from './hyperframes-cli'
import { isVideoBusy } from './runner'
import { skillFolder } from './skill'
import { findVideo, phaseState, tryReadProject, updateProject } from './videos'
import { formatOf } from './phases'
import { frameCountMismatch, type ChapterRenderView, type ChapterScan, type SheetImage } from '../../shared/longform-final'

/**
 * A chapter's render (docs/LONGFORM_PLAN.md § 3 Phase 7): BridgeClip's own all-frames glitch scan
 * (the skill's scripts/frame_scan.py), and the chapter's render view. The scan result is kept in
 * project.json `phases.<chNN>.scan`; the animate task's own report is read from logs/animate.json.
 */

const CHAPTER_ID = /^ch\d{2}$/
const SCAN_TIMEOUT_MS = 15 * 60 * 1000
const OUTPUT_LIMIT = 256 * 1024
const DETAIL_LIMIT = 2000
const MAX_SHEETS = 30
const MAX_JSON_BYTES = 4 * 1024 * 1024
const BUSY_MESSAGE = 'A phase of this video is running, queued or waiting to continue after a limit. Stop it first, then scan again.'

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function checkedChapter(raw: unknown): string {
  if (typeof raw !== 'string' || !CHAPTER_ID.test(raw)) throw new Error('Invalid chapter')
  return raw
}

function number(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function text(value: unknown, max = 2000): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null
}

/** A plain file inside the video's folder, or null (missing, a folder, or reached through a link). */
function plainFile(folder: string, path: string): { size: number; modified: number } | null {
  try {
    const info = lstatSync(path)
    if (!info.isFile() || !isWithinDirectory(path, folder)) return null
    return { size: info.size, modified: info.mtimeMs }
  } catch {
    return null
  }
}

/** The chapter's entry in video/chapters.json, tolerant of a missing or odd file. */
function chapterEntry(folder: string, chapter: string): Record<string, unknown> | null {
  const file = record(readJson(join(folder, 'video', 'chapters.json'), 2 * 1024 * 1024, folder))
  if (!file || !Array.isArray(file.chapters)) return null
  return file.chapters.map(record).find((entry) => entry?.id === chapter) ?? null
}

// ---- The scan -------------------------------------------------------------------------------------

/** Keeps the start and the end of a long output: the end holds the verdict or the traceback. */
function trimmed(output: string): string {
  const value = output.replace(/\r\n?/g, '\n').trim()
  if (value.length <= DETAIL_LIMIT) return value
  return `${value.slice(0, 800).trimEnd()}\n…\n${value.slice(-(DETAIL_LIMIT - 804)).trimStart()}`
}

function failed(detail: string, exitCode: number | null = null, frames: number | null = null): ChapterScan {
  return { ok: false, glitch: false, exitCode, frames, detail: trimmed(detail), scannedAt: new Date().toISOString() }
}

/** Slack for a file system whose modified times are coarse, or a clock a little behind the phase's start. */
const STALE_SLACK_MS = 5000
/** frame_scan.py's last line when it finds a glitch. Its other failures also exit 1 (sys.exit with a message). */
const GLITCH_VERDICT = /^verdict:\s*GLITCH\b/im
/** frame_scan.py's line for each single-frame glitch: "  frame 822  diff to previous 3.30, …". */
const FLAGGED_FRAME = /^\s*frame (\d+)\s+diff to previous/gm
/** The skill renders chapters at 30 fps (references/project-contract.md). */
const CHAPTER_FPS = 30
/** frame_scan.py's count line ("single-frame glitches: 3"); it lists at most 40 of them. */
const GLITCH_COUNT = /^single-frame glitches:\s*(\d+)/im
/** frame_scan.py's dark-frame line: "very dark frames (mean < 8): 291-292, 548" or "none". */
const DARK_FRAMES = /^very dark frames \(mean < [\d.]+\):\s*(.*)$/im
/** A chapter plans a few one-frame pops; a long list would excuse too much. */
const MAX_FLASHES = 20

/** The frames in frame_scan.py's "very dark frames" line. */
function darkFrames(output: string): Set<number> {
  const listed = output.match(DARK_FRAMES)?.[1]?.trim() ?? 'none'
  const frames = new Set<number>()
  if (listed === 'none') return frames
  for (const part of listed.split(',').slice(0, 2000)) {
    const [from, to] = part.trim().split('-').map(Number)
    if (!Number.isInteger(from)) continue
    for (let frame = from; frame <= (Number.isInteger(to) ? Math.min(to, from + 10_000) : from); frame++) frames.add(frame)
  }
  return frames
}

/**
 * logs/animate.json chapters.<chapter>.flashes: the frames the animate task means to "pop" for one
 * frame (an impact, a star), chapter-local. Whole numbers only; anything else is left out.
 */
function plannedFlashes(videoFolder: string, chapter: string): number[] {
  const log = record(readJson(join(videoFolder, 'logs', 'animate.json'), 4 * 1024 * 1024, videoFolder))
  const entry = record(record(log?.chapters)?.[chapter])
  if (!Array.isArray(entry?.flashes)) return []
  return entry.flashes.filter((frame): frame is number => typeof frame === 'number' && Number.isInteger(frame) && frame >= 0 && frame < 10_000_000).slice(0, MAX_FLASHES)
}

/**
 * The flagged frames, when the scan's only complaint is one-frame changes that each sit within ±1
 * frame of a planned flash. Null otherwise: a frame count mismatch, a repeating pattern, a flag the
 * output doesn't list, a flagged frame that is very dark, or one that wasn't planned is never accepted.
 */
function acceptedFlashes(output: string, planned: number[]): number[] | null {
  if (!planned.length || /^FRAME COUNT:/im.test(output) || /PERIODIC GLITCH/.test(output)) return null
  const count = Number(output.match(GLITCH_COUNT)?.[1])
  const flagged = [...output.matchAll(FLAGGED_FRAME)].map((match) => Number(match[1]))
  if (!Number.isInteger(count) || count === 0 || count !== flagged.length) return null
  // A planned pop is bright; a lost image is dark. A flagged frame that is also very dark is never excused.
  const dark = darkFrames(output)
  return flagged.every((frame) => !dark.has(frame) && planned.some((flash) => Math.abs(flash - frame) <= 1)) ? flagged : null
}

/** Where a scan's glitch is, in plain words: "frame 822 (about 0:27)", or a count and the first one. */
export function glitchWhere(scan: ChapterScan): string {
  const frames = [...scan.detail.matchAll(FLAGGED_FRAME)].map((match) => Number(match[1]))
  if (!frames.length) return /PERIODIC GLITCH/.test(scan.detail) ? 'a repeating pattern of odd frames' : 'a frame'
  const at = (frame: number): string => {
    const seconds = Math.floor(frame / CHAPTER_FPS)
    return `about ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  }
  return frames.length === 1
    ? `frame ${frames[0]} (${at(frames[0])})`
    : `${frames.length} frames, the first at frame ${frames[0]} (${at(frames[0])})`
}

/**
 * Why a chapter whose scan found a glitch is blocked, in plain words (BUG-097). A render of the wrong
 * length is said as that, with both counts: there is no moment to watch, and keeping it would carry
 * the wrong length into the final video. Flagged frames come after it.
 */
export function glitchReason(scan: ChapterScan): string {
  const mismatch = frameCountMismatch(scan.detail)
  if (mismatch) {
    const frames = Math.abs(mismatch.expected - mismatch.got)
    const gap = frames < CHAPTER_FPS ? `${frames} frame${frames === 1 ? '' : 's'}` : `${(frames / CHAPTER_FPS).toFixed(1)} s`
    const flagged = [...scan.detail.matchAll(FLAGGED_FRAME)].length ? ` The scan also flagged ${glitchWhere(scan)}.` : ''
    return `The render has ${mismatch.got} frames, but video/chapters.json says ${mismatch.expected} (${gap} ${mismatch.got < mismatch.expected ? 'short' : 'long'}).${flagged} Redo the chapter, or correct chapters.json and Continue to scan again.`
  }
  return `BridgeClip’s frame scan flagged ${glitchWhere(scan)}. A fast move or a one-frame flash can look like a lost frame. Open the chapter and watch that moment: if it looks right, Keep this render; if a picture is missing or broken, Redo the chapter.`
}

/**
 * Runs frame_scan.py on renders/chapters/<chapter>.mp4 with BridgeClip's engine Python (it has numpy)
 * and ffmpeg first on PATH. Exit 0 is clean; exit 1 is a glitch only when the output carries the
 * script's glitch verdict (a missing numpy or ffmpeg, or a decode failure, also exit 1). A frame count
 * mismatch carries the verdict too, and frameCountMismatch tells it apart. `notBefore` (epoch ms) is when the animate task started: an older render wasn't made by it.
 * A scan that can't run, is stopped or times out comes back as a failed scan; it never throws.
 */
export async function scanChapterRender(videoFolder: string, chapter: string, signal?: AbortSignal, notBefore?: number): Promise<ChapterScan> {
  const id = checkedChapter(chapter)
  const relative = `renders/chapters/${id}.mp4`
  const render = join(videoFolder, 'renders', 'chapters', `${id}.mp4`)
  const rendered = plainFile(videoFolder, render)
  if (!rendered) return failed(`${relative} is missing`)
  if (notBefore !== undefined && rendered.modified < notBefore - STALE_SLACK_MS) {
    return { ...failed(`${relative} is older than this run, so the animate task didn’t render it again.`), stale: true }
  }
  if (signal?.aborted) return failed('The scan was stopped.')

  const script = join(skillFolder(), 'scripts', 'frame_scan.py')
  if (!plainFile(skillFolder(), script)) return failed(`The armaan-longform skill’s scripts/frame_scan.py was not found (${script}).`)

  let python: string
  try {
    python = resolvePythonPath(getEnginePath(), loadSettings().pythonPath)
  } catch (error) {
    return failed(`BridgeClip’s Python could not be found: ${error instanceof Error ? error.message : 'unknown error'}`)
  }

  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(runtimeEnvironment())) if (typeof value === 'string') env[key] = value
  // frame_scan.py starts `ffmpeg` by name, so BridgeClip’s own copy goes first on PATH.
  const ffmpeg = resolveBinary('ffmpeg')
  const path = env.PATH ?? ''
  env.PATH = isAbsolute(ffmpeg) ? `${dirname(ffmpeg)}${path ? delimiter : ''}${path}` : path
  env.PYTHONIOENCODING = 'utf-8'
  env.PYTHONDONTWRITEBYTECODE = '1'

  const frames = number(chapterEntry(videoFolder, id)?.frames)
  // A vertical short is scanned at its own shape (9:16); a 16:9 video keeps the script's default, 240x135.
  const vertical = formatOf(tryReadProject(videoFolder)) === 'vertical'
  const args = [script, relative, ...(frames !== null && Number.isInteger(frames) && frames > 0 ? ['--frames', String(frames)] : []), ...(vertical ? ['--size', '135x240'] : [])]
  const run = spawnCli({ command: python, prefixArgs: [], pathValue: env.PATH }, args, { cwd: videoFolder, env })
  run.child.stdin?.on('error', () => {})
  run.child.stdin?.end()

  let stdout = ''
  let stderr = ''
  run.child.stdout?.setEncoding('utf8')
  run.child.stderr?.setEncoding('utf8')
  run.child.stdout?.on('data', (chunk: string) => { if (stdout.length < OUTPUT_LIMIT) stdout += chunk })
  run.child.stderr?.on('data', (chunk: string) => { if (stderr.length < OUTPUT_LIMIT) stderr += chunk })

  let timedOut = false
  const onAbort = (): void => run.stop()
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    run.stop()
  }, SCAN_TIMEOUT_MS)
  const { code } = await run.exited
  clearTimeout(timer)
  signal?.removeEventListener('abort', onAbort)

  if (signal?.aborted) return failed('The scan was stopped.')
  if (timedOut) return failed('The scan took longer than 15 minutes and was stopped.')
  const counted = Number(stdout.match(/frames decoded:\s*(\d+)/i)?.[1])
  const framesSeen = Number.isFinite(counted) ? counted : null
  if (code === null) return failed(stderr.trim() || `Could not start Python (${python}).`)
  // A clean scan's stderr can hold ffmpeg or numpy warnings; it is only the explanation when something went wrong.
  const detail = code === 0 ? stdout : [stdout.trim(), stderr.trim()].filter(Boolean).join('\n')
  const glitch = code === 1 && GLITCH_VERDICT.test(stdout)
  const scannedAt = new Date().toISOString()
  // A flash the animate task planned (a one-frame star or impact) renders the same every time: it is not a glitch.
  const accepted = glitch ? acceptedFlashes(stdout, plannedFlashes(videoFolder, id)) : null
  if (accepted) return { ok: true, glitch: false, exitCode: code, frames: framesSeen, detail: trimmed(detail), scannedAt, plannedFlashes: accepted }
  return { ok: code === 0, glitch, exitCode: code, frames: framesSeen, detail: trimmed(detail || `frame_scan.py exited with code ${code} and printed nothing.`), scannedAt }
}

// ---- The view -------------------------------------------------------------------------------------

/** What the animate task wrote about the scan: a sentence, or an object turned into one line. */
function scanText(value: unknown): string | null {
  const direct = text(value)
  if (direct) return direct
  const object = record(value)
  if (!object) return null
  const parts = Object.entries(object)
    .filter(([, entry]) => ['string', 'number', 'boolean'].includes(typeof entry))
    .map(([key, entry]) => `${key}: ${String(entry)}`)
  return parts.length ? parts.join(', ').slice(0, 2000) : null
}

function errorCount(value: unknown): number | null {
  if (Array.isArray(value)) return value.length
  const count = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : number(value)
  return count !== null && count >= 0 ? Math.floor(count) : null
}

/** project.json phases.<id>.scan, checked: it is written by the app, but the file can be edited by hand. */
function savedScan(raw: unknown): ChapterScan | null {
  const value = record(raw)
  if (!value || typeof value.ok !== 'boolean' || typeof value.detail !== 'string') return null
  const exitCode = number(value.exitCode)
  const frames = number(value.frames)
  return {
    ok: value.ok,
    // Scans saved before the field existed: exit 1 with the verdict in the saved words.
    glitch: typeof value.glitch === 'boolean' ? value.glitch : !value.ok && exitCode === 1 && GLITCH_VERDICT.test(value.detail),
    exitCode: exitCode !== null && Number.isInteger(exitCode) ? exitCode : null,
    frames: frames !== null && Number.isInteger(frames) && frames >= 0 ? frames : null,
    detail: value.detail.slice(0, DETAIL_LIMIT),
    scannedAt: typeof value.scannedAt === 'string' ? value.scannedAt : '',
    ...(value.kept === true ? { kept: true } : {}),
    ...(Array.isArray(value.plannedFlashes) && value.ok === true
      ? { plannedFlashes: value.plannedFlashes.filter((frame): frame is number => typeof frame === 'number' && Number.isInteger(frame) && frame >= 0).slice(0, MAX_FLASHES) }
      : {})
  }
}

function chapterSheets(folder: string, chapter: string): SheetImage[] {
  const sheets = join(folder, 'review', 'sheets')
  let names: string[]
  try {
    names = readdirSync(sheets, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().startsWith(`${chapter}-`) && entry.name.toLowerCase().endsWith('.png'))
      .map((entry) => entry.name)
      .sort()
      .slice(0, MAX_SHEETS)
  } catch {
    return []
  }
  return names.map((name) => {
    try {
      return { name, file: authorizeImage(join(sheets, name), folder) }
    } catch {
      return { name, file: null }
    }
  })
}

export function chapterRenderView(id: unknown, chapter: unknown): ChapterRenderView {
  const video = findVideo(id)
  const ch = checkedChapter(chapter)
  const folder = video.folder
  const entry = chapterEntry(folder, ch)

  const renderPath = join(folder, 'renders', 'chapters', `${ch}.mp4`)
  const rendered = plainFile(folder, renderPath)
  let render: string | null = null
  if (rendered) {
    try { render = authorizeVideo(renderPath, folder) } catch { render = null }
  }

  const log = record(readJson(join(folder, 'logs', 'animate.json'), MAX_JSON_BYTES, folder))
  const task = record(record(log?.chapters)?.[ch])

  return {
    id: ch,
    title: text(entry?.title, 200) ?? ch,
    start: number(entry?.start),
    end: number(entry?.end),
    frames: number(entry?.frames),
    render,
    renderBytes: rendered ? rendered.size : null,
    taskStatus: text(task?.status, 100),
    // The contract names the key `scan`; the sample's animate task wrote `frameScan`.
    taskScan: scanText(task?.scan) ?? scanText(task?.frameScan),
    checkErrors: errorCount(task?.checkErrors),
    appScan: savedScan((tryReadProject(folder)?.phases[ch] as Record<string, unknown> | undefined)?.scan),
    sheets: chapterSheets(folder, ch),
    noteHistory: readNoteHistory(folder, ch),
    hasSource: chapterSource(folder, ch) !== null
  }
}

/** Hand scans running now, by video id and chapter, so Stop and quit can reach them and a second click joins the first. */
const rescans = new Map<string, { abort: AbortController; done: Promise<ChapterRenderView> }>()

/** True while a hand scan of one of the video's chapters runs. The runner counts it as busy. */
export function rescanInFlight(videoId: string): boolean {
  return [...rescans.keys()].some((key) => key.startsWith(`${videoId}:`))
}

/** How many hand scans run now, for Restart to update (BUG-050). */
export function rescansRunning(): number {
  return rescans.size
}

/** Stops every hand scan (quit). Each one ends without saving. */
export function stopRescans(): void {
  for (const { abort } of rescans.values()) abort.abort()
}

/** Scans again by hand and keeps the result where the phase's own scan is kept. Refused while the video is busy. */
export function rescanChapter(id: unknown, chapter: unknown): Promise<ChapterRenderView> {
  const video = findVideo(id)
  const ch = checkedChapter(chapter)
  const key = `${video.id}:${ch}`
  const running = rescans.get(key)
  if (running) return running.done
  if (isVideoBusy(video.id)) return Promise.reject(new Error(BUSY_MESSAGE))
  const abort = new AbortController()
  const done = (async (): Promise<ChapterRenderView> => {
    const scan = await scanChapterRender(video.folder, ch, abort.signal)
    if (abort.signal.aborted) throw new Error('The scan was stopped.')
    // Checked again after the wait: a phase started meanwhile may be rendering this chapter, and its own scan wins.
    // This scan leaves the list first, since the runner counts hand scans as busy and would count this one.
    let saved = false
    await updateProject(video, (project) => {
      rescans.delete(key)
      if (abort.signal.aborted || isVideoBusy(video.id)) return
      phaseState(project, ch).scan = scan
      saved = true
    })
    if (!saved) throw new Error(abort.signal.aborted ? 'The scan was stopped.' : 'A phase of this video started while the scan ran, so the scan result was not saved. Scan again when it has finished.')
    return chapterRenderView(video.id, ch)
  })()
  rescans.set(key, { abort, done })
  const forget = (): void => { if (rescans.get(key)?.done === done) rescans.delete(key) }
  done.then(forget, forget)
  return done
}
