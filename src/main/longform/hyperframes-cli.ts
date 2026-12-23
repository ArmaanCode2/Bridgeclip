import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'fs'
import { delimiter, isAbsolute, join } from 'path'
import { StringDecoder } from 'string_decoder'
import { runEnd, spawnCli, type CliRun, type ResolvedCli } from '../assistant/cli-process'
import { isWithinDirectory } from '../security'
import { readJson } from './json-file'
import { easeOn, easyOnPc, onEasyChange } from './pc-limit'
import { longformDataFolder } from './settings'
import { taskEnvironment } from './task-common'

/**
 * HyperFrames' own CLI for one chapter (docs/LONGFORM_NEXT_PLAN.md Phase 2): the live player Review
 * shows, and the render BridgeClip runs itself. Always the version the chapter pins in its
 * package.json, through npx and the storage folder's shared npm cache, as the animate task runs it.
 */

const CHAPTER_ID = /^ch\d{2}$/
/** `npx --yes hyperframes@0.9.65 preview` in the chapter's package.json scripts. */
const PINNED = /hyperframes@(\d{1,3}\.\d{1,3}\.\d{1,4})\b/
const RENDER_TIMEOUT_MINUTES = 90
/** With "Go easy on this PC" a render has half the processor and one worker. */
const EASY_RENDER_TIMEOUT_MINUTES = 240
/** What HyperFrames prints while another render on this computer has its turn (`--wait`, its default), and the line it adds. */
const WAITING = /Waiting for another render to finish/i
const PROGRESS = /^@hf-progress\b/
/** Lines of the two streams can be read this much out of order. */
const LATE_LINE_MS = 500
const OUTPUT_LIMIT = 8 * 1024
const MAX_WORKERS = 16
/** Terminal colour codes in the CLI's output. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g')

/**
 * Run by Node before HyperFrames itself: its servers listen on this computer only. `hyperframes play`
 * calls `server.listen(port)`, which listens on every address, and has no option for it, so other
 * devices on the network could open the chapter while Review is open. It covers child processes and
 * workers started from a file; a worker started from source text (`eval`) isn't covered, and `play` has none.
 */
const LOOPBACK_ONLY = `
import net from 'node:net'
const listen = net.Server.prototype.listen
const local = (host) => (host === '127.0.0.1' || host === '::1' || host === 'localhost' ? host : '127.0.0.1')
net.Server.prototype.listen = function (...args) {
  if (args.length === 0 || typeof args[0] === 'function') args.unshift(0)
  const [first, second] = args
  if (first !== null && typeof first === 'object') {
    if ('port' in first) args[0] = { ...first, port: first.port, host: local(first.host) }
  } else if (typeof first !== 'string' || Number(first) >= 0) {
    // A port. Any other string is a pipe's name.
    if (typeof second === 'function') args.splice(1, 0, local())
    else args[1] = local(second)
  }
  return listen.apply(this, args)
}`
/** Inside the option itself: no file to write, quote or change. */
const LOOPBACK_ONLY_OPTION = `--import=data:text/javascript,${encodeURIComponent(LOOPBACK_ONLY)}`
/** npx hands NODE_OPTIONS down to HyperFrames, but puts the person's own `node-options` from .npmrc in its place; the second name wins over that. */
const LOOPBACK_ONLY_ENV = { NODE_OPTIONS: LOOPBACK_ONLY_OPTION, npm_config_node_options: LOOPBACK_ONLY_OPTION }

/** The chapter's HyperFrames project folder (`video/<chapter>`), when it has an index.html of its own. */
export function chapterSource(videoFolder: string, chapter: string): string | null {
  if (!CHAPTER_ID.test(chapter)) return null
  const folder = join(videoFolder, 'video', chapter)
  const index = join(folder, 'index.html')
  try {
    return lstatSync(index).isFile() && isWithinDirectory(index, videoFolder) ? folder : null
  } catch {
    return null
  }
}

/** The HyperFrames version the chapter was built with, from its package.json scripts. */
export function hyperframesVersion(folder: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as { scripts?: Record<string, unknown> }
    for (const script of Object.values(raw.scripts ?? {})) {
      const match = typeof script === 'string' ? script.match(PINNED) : null
      if (match) return match[1]
    }
  } catch { /* no package.json, or not JSON */ }
  return null
}

/** What `onLine` gets while another render on this computer has its turn. */
export const RENDER_WAITS = 'waiting for another render to finish'

/** HyperFrames 0.9.65 and later let one render at a time run on the computer; an older one starts at once. True when the version isn't known yet: a new chapter gets the newest. */
export function rendersTakeTurns(videoFolder: string, chapter: string): boolean {
  const folder = chapterSource(videoFolder, chapter)
  const version = folder ? hyperframesVersion(folder)?.split('.').map(Number) : null
  if (!version) return true
  const [major, minor, patch] = version
  return major > 0 || minor > 9 || (minor === 9 && patch >= 65)
}

/** npx. On Windows it is node.exe with npm's npx-cli.js: npx.cmd can't start without a shell. */
export function resolveNpx(): ResolvedCli | null {
  const entries = (process.env.PATH ?? '').split(delimiter).filter((entry) => entry && isAbsolute(entry))
  if (process.platform === 'win32') {
    const installs = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter((root): root is string => !!root).map((root) => join(root, 'nodejs'))
    for (const dir of [...entries, ...installs]) {
      const node = join(dir, 'node.exe')
      const cli = join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js')
      if (existsSync(node) && existsSync(cli)) return { command: node, prefixArgs: [cli], pathValue: [dir, ...entries].join(delimiter) }
    }
    return null
  }
  for (const dir of entries) {
    const npx = join(dir, 'npx')
    if (existsSync(npx)) return { command: npx, prefixArgs: [], pathValue: entries.join(delimiter) }
  }
  return null
}

/**
 * Starts `npx --yes hyperframes@<pinned> <command> <chapter folder> <options>`. npx runs from BridgeClip's
 * own folder, so an `.npmrc` or `node_modules` a task left in the chapter is never picked up. Throws a
 * readable error when it can't start.
 */
export function startHyperframes(options: { videoFolder: string; storageFolder: string; chapter: string; args: string[]; env?: Record<string, string> }): CliRun {
  const folder = chapterSource(options.videoFolder, options.chapter)
  if (!folder) throw new Error(`This chapter has no HyperFrames project yet (video/${options.chapter}/index.html). Run the chapter first.`)
  const version = hyperframesVersion(folder)
  if (!version) throw new Error(`video/${options.chapter}/package.json doesn’t say which HyperFrames version built this chapter.`)
  const npx = resolveNpx()
  if (!npx) throw new Error('Node.js (npx) was not found. HyperFrames needs it; install Node.js, then try again.')
  const [command, ...rest] = options.args
  const env = taskEnvironment(npx.pathValue, { videoFolder: options.videoFolder, storageFolder: options.storageFolder },
    { ...options.env, ...(command === 'play' ? LOOPBACK_ONLY_ENV : {}) })
  const cwd = join(longformDataFolder(), 'hyperframes')
  mkdirSync(cwd, { recursive: true })
  const run = spawnCli(npx, ['--yes', `hyperframes@${version}`, command, folder, ...rest], { cwd, env })
  if (command !== 'play') easeOn(run.child)
  run.child.stdin?.on('error', () => {})
  run.child.stdin?.end()
  return run
}

/** The last lines a CLI printed, without colour codes: what to show when it fails. */
export function outputTail(output: string, lines = 6): string {
  return output.replace(ANSI, '').split(/\r?\n|\r/).map((line) => line.trim()).filter(Boolean).slice(-lines).join('\n')
}

/**
 * Workers for a chapter with flat 3D shots (Next plan, Phase 6): with a WebGL canvas on the page
 * HyperFrames picks one worker by itself, and a 3D chapter took 1.8× as long; two rendered it in the
 * 2D chapter's time, the frames the same to the eye.
 */
const THREE_D_WORKERS = 2

/** True when a shot of the chapter imports the skill's three-kit.js (a file left by a redo that dropped its 3D shot doesn't count). */
function hasThreeDShot(folder: string): boolean {
  if (!existsSync(join(folder, 'assets', 'js', 'three-kit.js'))) return false
  try {
    return readdirSync(join(folder, 'compositions')).filter((name) => name.endsWith('.html')).slice(0, 200).some((name) => {
      const file = join(folder, 'compositions', name)
      return lstatSync(file).isFile() && lstatSync(file).size < 1024 * 1024 && readFileSync(file, 'utf8').includes('three-kit.js')
    })
  } catch {
    return false
  }
}

/**
 * `logs/animate.json` chapters.<chapter>.renderWorkers: the worker count the animate task chose.
 * Without one, a chapter with 3D shots renders with two.
 */
export function renderWorkers(videoFolder: string, chapter: string): number | null {
  if (easyOnPc()) return 1
  const log = readJson(join(videoFolder, 'logs', 'animate.json'), 4 * 1024 * 1024, videoFolder) as { chapters?: Record<string, { renderWorkers?: unknown }> } | null
  const value = log?.chapters?.[chapter]?.renderWorkers
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_WORKERS) return value
  const folder = chapterSource(videoFolder, chapter)
  return folder && hasThreeDShot(folder) ? THREE_D_WORKERS : null
}

/**
 * The render arguments: the command tasks/animate.md documents, built here rather than read from a
 * file, so nothing a task wrote is ever run as a command. Only a checked worker count is taken over.
 */
export function renderArgs(quality: 'delivery' | 'draft', output: string, workers: number | null, options: { part?: { start: string; end: string } | null; keyFrames?: boolean; continues?: boolean } = {}): string[] {
  if (!isAbsolute(output)) throw new Error('Invalid render output')
  const args = ['render', '--fps', '30', '--quality', quality, '--output', output]
  if (workers !== null && Number.isInteger(workers) && workers >= 1 && workers <= MAX_WORKERS) args.push('--workers', String(workers))
  // A key frame each second, so that a later change renders only the seconds it touches.
  if (options.keyFrames) args.push('--keyframe-interval', '1')
  if (options.part) {
    if (!/^\d{1,5}\.\d{6}$/.test(options.part.start) || !/^\d{1,5}\.\d{6}$/.test(options.part.end)) throw new Error('Invalid part of a chapter')
    args.push('--start', options.part.start, '--end', options.part.end)
  } else if (options.continues) args.push('--resume')
  return args
}

/**
 * A whole delivery render is made in pieces of ten seconds, HyperFrames' own way (its default, 100 s, is longer
 * than a Short), so one that is cut short goes on after the last finished piece. A fresh browser comes after as many
 * frames as by default. HyperFrames names its pieces by length and not by place, so a part never uses them.
 */
const PIECES = { HF_SEGMENTED_CAPTURE: 'true', HF_SEGMENT_FRAMES: '300', HF_SEGMENT_BROWSER_RECYCLE: '30' }

/** HyperFrames 0.9.65 and later can render a part of a film, render in pieces, and set how often a key frame comes. */
const PARTS_SINCE = [0, 9, 65]

export function canRenderParts(videoFolder: string, chapter: string): boolean {
  const folder = chapterSource(videoFolder, chapter)
  const version = folder ? hyperframesVersion(folder)?.split('.').map(Number) : null
  if (!version) return false
  const at = version.findIndex((value, index) => value !== PARTS_SINCE[index])
  return at < 0 || version[at] > PARTS_SINCE[at]
}

export interface RenderResult {
  ok: boolean
  /** The CLI's last lines when it failed, or how it was stopped. */
  detail: string
}

/** Renders the chapter to `output`. Never throws: a render that can't start, fails, is stopped or times out says why. */
export async function renderChapterVideo(options: {
  videoFolder: string
  storageFolder: string
  chapter: string
  quality: 'delivery' | 'draft'
  output: string
  workers: number | null
  /** Only these seconds of the chapter; all of it without one. */
  part?: { start: string; end: string } | null
  /** A render of exactly these sources was cut short: go on after its last finished piece (part-render.ts noteSources). */
  continues?: boolean
  signal: AbortSignal
  onLine?: (line: string) => void
}): Promise<RenderResult> {
  let run: CliRun
  try {
    const newer = options.quality === 'delivery' && canRenderParts(options.videoFolder, options.chapter)
    run = startHyperframes({
      ...options,
      args: renderArgs(options.quality, options.output, options.workers, { part: options.part, keyFrames: newer, continues: newer && options.continues }),
      env: !newer ? {} : options.part ? { HF_SEGMENTED_CAPTURE: 'false' } : PIECES
    })
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : 'The render could not start.' }
  }
  let output = ''
  let minutes = easyOnPc() ? EASY_RENDER_TIMEOUT_MINUTES : RENDER_TIMEOUT_MINUTES
  let timedOut = false
  let timer: NodeJS.Timeout | null = null
  let renderingSince = 0
  const tooLong = new AbortController()
  const stopIn = (ms: number): void => { timer = setTimeout(() => { timedOut = true; run.stop(); tooLong.abort() }, ms) }
  const clock = (on: boolean): void => {
    if (timer) clearTimeout(timer)
    timer = null
    if (!on) return
    renderingSince = Date.now()
    stopIn(minutes * 60 * 1000)
  }
  clock(true)
  // "Go easy on this PC" turned on meanwhile slows this render too, so it gets that setting's time. Turned off, it
  // keeps the longer one: a part of it was made slowly (BUG-239).
  const stopListening = onEasyChange(() => {
    if (!easyOnPc() || minutes === EASY_RENDER_TIMEOUT_MINUTES) return
    minutes = EASY_RENDER_TIMEOUT_MINUTES
    if (!timer) return
    clearTimeout(timer)
    stopIn(renderingSince + minutes * 60 * 1000 - Date.now())
  })
  // Waiting for its turn, which has no limit: the page says so, and Stop works. It waits once, before it renders.
  let turn: 'before' | 'waiting' | 'mine' = 'before'
  let waitingSince = 0
  const line = (text: string, errors: boolean): void => {
    if (turn === 'before' && WAITING.test(text)) {
      turn = 'waiting'
      waitingSince = Date.now()
      clock(false)
      options.onLine?.(RENDER_WAITS)
      return
    }
    if (turn === 'waiting') {
      // The wait is told on one stream and the render's progress on the other. A warning, or a line that was
      // printed before the wait and read after it, doesn't mean the turn has come.
      if (!PROGRESS.test(text) && (errors || Date.now() - waitingSince < LATE_LINE_MS)) return
      turn = 'mine'
      clock(true)
    }
    options.onLine?.(text.slice(0, 200))
  }
  /** Whole lines of one stream: a line can arrive in pieces, and progress is redrawn after a bare carriage return. */
  const reader = (errors: boolean): ((chunk: Buffer) => void) => {
    const decoder = new StringDecoder('utf8')
    let rest = ''
    return (chunk) => {
      const text = decoder.write(chunk)
      output = (output + text).slice(-OUTPUT_LIMIT)
      const parts = (rest + text).split(/\r?\n|\r/)
      rest = (parts.pop() ?? '').slice(-OUTPUT_LIMIT)
      for (const part of parts) {
        const clean = part.replace(ANSI, '').trim()
        if (clean) line(clean, errors)
      }
    }
  }
  run.child.stdout?.on('data', reader(false))
  run.child.stderr?.on('data', reader(true))
  const stop = (): void => run.stop()
  options.signal.addEventListener('abort', stop, { once: true })
  if (options.signal.aborted) run.stop()
  // A program the render left behind can hold its output open for good (BUG-268).
  const code = await runEnd(run, AbortSignal.any([options.signal, tooLong.signal]))
  clock(false)
  stopListening()
  options.signal.removeEventListener('abort', stop)
  if (code === 0 && !options.signal.aborted && !timedOut && existsSync(options.output)) return { ok: true, detail: '' }
  // A render that didn't finish leaves no half-written file behind.
  try { rmSync(options.output, { force: true }) } catch { /* in use: the next render replaces it */ }
  if (options.signal.aborted) return { ok: false, detail: 'The render was stopped.' }
  if (timedOut) return { ok: false, detail: `The render took longer than ${minutes} minutes and was stopped.` }
  return { ok: false, detail: outputTail(output) || `HyperFrames exited with code ${code ?? 'unknown'} and printed nothing.` }
}
