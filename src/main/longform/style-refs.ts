import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'fs'
import { rm } from 'fs/promises'
import { basename, dirname, extname, join } from 'path'
import { randomUUID } from 'crypto'
import { dialog, type BrowserWindow } from 'electron'
import { spawnCli } from '../assistant/cli-process'
import { getEnginePath, resolvePythonPath, runtimeEnvironment } from '../pipeline-runner'
import { authorizeImage, isWithinDirectory } from '../security'
import { loadSettings } from '../settings-store'
import { logger, errorSummary } from '../logger'
import { stopVideoToolsForQuit, videoFrames, frameTitle, videoLinkKind, type FileDownloader, type ToolRunner } from './board-video'
import { readJson, writeJsonAtomicAsync } from './json-file'
import { downloadPicture, imageType } from './review-notes'
import { longformDataFolder } from './settings'
import { captureSite, type SiteCapture } from './site-capture'
import { assertStyleWritable, holdStyle, markVideoLinkRunning } from './style-busy'
import { workspaceStyleFolder } from './styles'
import { STYLE_IMAGE_MAX_BYTES, STYLE_PICTURES_AT_ONCE, STYLE_STARRED_MAX, picturesLeftOut, type StyleBoardView, type StyleRef, type StyleRefColour } from '../../shared/longform-style-chat'
import { easeOn } from './pc-limit'

/**
 * A style's reference board (docs/LONGFORM_NEXT_PLAN.md Phase 3): `refs/inputs/` holds the pictures,
 * website captures and `board.json` (what each is, where it came from, its colours and fonts, starred
 * or not), plus `board.png`, one picture of the whole board for the chat to look at. The person adds
 * references through the page; the chat adds them through BridgeClip's tools (capture_site, fetch_image).
 */

const MAX_REFS = 60
const MAX_IMAGE_BYTES = STYLE_IMAGE_MAX_BYTES
const PALETTE_TIMEOUT_MS = 60_000
const REF_ID = /^[0-9a-f]{8}$/
const REF_NAME = /^(pic|site|link)-[0-9a-f]{8}(-full)?\.(png|jpg|webp|json)$/
const HEX = /^#[0-9a-f]{6}$/
const PICTURE_LINK = /\.(png|jpe?g|webp)(\?.*)?$/i

type Entry = Omit<StyleRef, 'file'>

const inputsFolder = (folder: string): string => join(folder, 'refs', 'inputs')
const boardPath = (folder: string): string => join(inputsFolder(folder), 'board.json')

function checkedColours(raw: unknown): StyleRefColour[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((entry): entry is StyleRefColour => !!entry && typeof entry === 'object' && typeof (entry as StyleRefColour).hex === 'string' && HEX.test((entry as StyleRefColour).hex))
    .slice(0, 40)
    .map((entry) => ({
      hex: entry.hex,
      share: typeof entry.share === 'number' && Number.isFinite(entry.share) ? Math.min(1, Math.max(0, entry.share)) : null,
      ...(typeof entry.role === 'string' ? { role: entry.role.slice(0, 60) } : {})
    }))
}

function checkedEntry(raw: unknown): Entry | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  if (typeof value.id !== 'string' || !REF_ID.test(value.id) || typeof value.name !== 'string' || !REF_NAME.test(value.name)) return null
  const kind = value.kind === 'site' || value.kind === 'link' ? value.kind : 'image'
  return {
    id: value.id,
    kind,
    name: value.name,
    source: typeof value.source === 'string' && /^https?:\/\//.test(value.source) ? value.source.slice(0, 2000) : null,
    title: typeof value.title === 'string' && value.title.trim() ? value.title.trim().slice(0, 200) : null,
    colours: checkedColours(value.colours),
    fonts: Array.isArray(value.fonts) ? value.fonts.filter((font): font is string => typeof font === 'string' && /^[\w .'-]{1,60}$/.test(font)).slice(0, 12) : [],
    starred: value.starred === true,
    addedAt: typeof value.addedAt === 'string' ? value.addedAt : new Date(0).toISOString()
  }
}

function loadBoard(folder: string): { refs: Entry[]; problem: string | null } {
  const file = boardPath(folder)
  if (!existsSync(file)) return { refs: [], problem: null }
  const raw = readJson(file, 2 * 1024 * 1024, folder)
  if (!Array.isArray(raw)) return { refs: [], problem: 'refs/inputs/board.json can’t be read, so nothing is saved over it. Fix it, or go back to an earlier version.' }
  return { refs: raw.map(checkedEntry).filter((entry): entry is Entry => !!entry).slice(0, MAX_REFS), problem: null }
}

/**
 * `refs/` and `refs/inputs/`, made when missing; refused when either is a link or reaches outside the
 * style, and when the style itself is gone (making them would bring back an empty style folder).
 */
function ensureInputs(folder: string): string {
  const inputs = inputsFolder(folder)
  if (!existsSync(folder)) throw new Error('This style is no longer in the styles folder.')
  mkdirSync(inputs, { recursive: true })
  for (const dir of [join(folder, 'refs'), inputs]) {
    if (!lstatSync(dir).isDirectory() || !isWithinDirectory(dir, folder)) throw new Error('The style’s refs folder is not a plain folder inside the style.')
  }
  return inputs
}

function refFile(folder: string, name: string): string | null {
  if (!REF_NAME.test(name)) return null
  const file = join(inputsFolder(folder), name)
  try {
    return lstatSync(file).isFile() && isWithinDirectory(file, folder) ? file : null
  } catch {
    return null
  }
}

function viewOf(folder: string, refs: Entry[], problem: string | null): StyleBoardView {
  return {
    refs: refs.map((ref) => {
      const file = refFile(folder, ref.name)
      let authorized: string | null = null
      if (file) {
        try { authorized = authorizeImage(file, folder) } catch { authorized = null }
      }
      return { ...ref, file: authorized }
    }),
    problem
  }
}

/** The style folder may hold board.json open for a moment (a scanner, the chat), so the write tries again. */
async function saveBoard(folder: string, refs: Entry[]): Promise<void> {
  ensureInputs(folder)
  await writeJsonAtomicAsync(boardPath(folder), refs)
}

// ---- The engine's colour finder ------------------------------------------------------------------

async function runPalette(args: string[]): Promise<unknown> {
  const python = resolvePythonPath(getEnginePath(), loadSettings().pythonPath)
  const script = join(getEnginePath(), 'longform', 'palette.py')
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(runtimeEnvironment())) if (typeof value === 'string') env[key] = value
  env.PYTHONIOENCODING = 'utf-8'
  env.PYTHONDONTWRITEBYTECODE = '1'
  const run = spawnCli({ command: python, prefixArgs: [], pathValue: env.PATH ?? '' }, [script, ...args], { cwd: dirname(script), env })
  easeOn(run.child)
  run.child.stdin?.end()
  let stdout = ''
  run.child.stdout?.on('data', (chunk: Buffer) => { if (stdout.length < 64 * 1024) stdout += chunk.toString('utf8') })
  const timer = setTimeout(() => run.stop(), PALETTE_TIMEOUT_MS)
  await run.exited
  clearTimeout(timer)
  const line = stdout.trim().split(/\r?\n/).pop() ?? ''
  try { return JSON.parse(line) } catch { return null }
}

/** A picture's main colours, most common first; empty when the finder can't read it. */
export async function findColours(file: string): Promise<StyleRefColour[]> {
  const result = await runPalette(['colours', file]) as { colours?: unknown } | null
  return checkedColours(result?.colours)
}

/**
 * board.png again, from every picture on the board. Best effort: the board works without it. Awaited
 * by every change, so it's drawn while that change still holds the style.
 */
async function redrawBoard(folder: string, refs: Entry[]): Promise<void> {
  try {
    // The starred ones first, then the newest: what the chat should see best.
    const inOrder = [...refs].reverse().sort((a, b) => Number(b.starred) - Number(a.starred))
    const pictures = inOrder.map((ref) => refFile(folder, ref.name)).filter((file): file is string => !!file && !file.endsWith('.json'))
    const out = join(inputsFolder(folder), 'board.png')
    if (!pictures.length) {
      await rm(out, { force: true })
      return
    }
    const result = await runPalette(['board', out, ...pictures]) as { ok?: unknown } | null
    if (result?.ok !== true) logger.warn('longform.style_board.not_drawn', {})
  } catch (error) {
    logger.warn('longform.style_board.not_drawn', errorSummary(error))
  }
}

// ---- Adding ----------------------------------------------------------------------------------------------

function newId(refs: Entry[]): string {
  for (;;) {
    const id = randomUUID().replace(/-/g, '').slice(0, 8)
    if (!refs.some((ref) => ref.id === id)) return id
  }
}

/**
 * Adds a checked picture (bytes) to the board. No busy check: callers check, the chat's own tools don't
 * need to. `redraw` false leaves board.png for the caller (several pictures at once).
 */
export async function addPictureToBoard(folder: string, bytes: Buffer, kind: 'image' | 'link', source: string | null, title: string | null, redraw = true): Promise<StyleRef> {
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error('Pictures can be up to 15 MB.')
  const type = imageType(bytes)
  if (!type) throw new Error('Only PNG, JPG and WebP pictures can be added.')
  const { refs, problem } = loadBoard(folder)
  if (problem) throw new Error(problem)
  if (refs.length >= MAX_REFS) throw new Error(`A board holds ${MAX_REFS} references. Remove some first.`)
  const id = newId(refs)
  const name = `${kind === 'link' ? 'link' : 'pic'}-${id}.${type}`
  const file = join(ensureInputs(folder), name)
  writeFileSync(file, bytes)
  const entry: Entry = { id, kind, name, source, title, colours: await findColours(file), fonts: [], starred: false, addedAt: new Date().toISOString() }
  const next = [...loadBoard(folder).refs, entry]
  await saveBoard(folder, next)
  if (redraw) await redrawBoard(folder, next)
  return viewOf(folder, [entry], null).refs[0]
}

/** Adds a website capture: its screenshot, full page, declared colours plus the screenshot's own, and font names. */
export async function addSiteToBoard(folder: string, capture: SiteCapture): Promise<StyleRef> {
  const { refs, problem } = loadBoard(folder)
  if (problem) throw new Error(problem)
  if (refs.length >= MAX_REFS) throw new Error(`A board holds ${MAX_REFS} references. Remove some first.`)
  const id = newId(refs)
  const inputs = ensureInputs(folder)
  const name = `site-${id}.png`
  if (capture.screenshot.length > MAX_IMAGE_BYTES) throw new Error('That page’s screenshot is over 15 MB.')
  writeFileSync(join(inputs, name), capture.screenshot)
  // The full page is extra: an oversized one is left out rather than failing the capture.
  if (capture.fullPage && capture.fullPage.length <= MAX_IMAGE_BYTES) writeFileSync(join(inputs, `site-${id}-full.png`), capture.fullPage)
  const pictured = await findColours(join(inputs, name))
  const colours = [...capture.colours, ...pictured.filter((colour) => !capture.colours.some((declared) => declared.hex === colour.hex))].slice(0, 40)
  writeFileSync(join(inputs, `site-${id}.json`), JSON.stringify({ url: capture.url, title: capture.title, colours, fonts: capture.fonts, capturedAt: new Date().toISOString() }, null, 2))
  const entry: Entry = { id, kind: 'site', name, source: capture.url, title: capture.title, colours, fonts: capture.fonts, starred: false, addedAt: new Date().toISOString() }
  const next = [...loadBoard(folder).refs, entry]
  await saveBoard(folder, next)
  await redrawBoard(folder, next)
  return viewOf(folder, [entry], null).refs[0]
}

/** A web address: a picture link (.png, .jpg, .webp) is downloaded, any other page is captured. */
export async function addLinkToBoard(folder: string, url: string, signal?: AbortSignal): Promise<StyleRef> {
  let path = ''
  try { path = new URL(url).pathname } catch { throw new Error('Paste a full web address, starting with https://.') }
  if (PICTURE_LINK.test(path)) return addPictureToBoard(folder, await downloadPicture(url), 'link', url, null)
  return addSiteToBoard(folder, await captureSite(url, signal))
}

// ---- From the page -----------------------------------------------------------------------------------------

export function styleBoard(name: unknown): StyleBoardView {
  const folder = workspaceStyleFolder(name)
  const { refs, problem } = loadBoard(folder)
  return viewOf(folder, refs, problem)
}

/** Pictures chosen in main's own file picker (at most 6). Null when the picker was cancelled. */
export async function addBoardPictures(window: BrowserWindow | null, name: unknown): Promise<StyleBoardView | null> {
  const folder = workspaceStyleFolder(name)
  assertStyleWritable(name as string)
  if (!window) return null
  const result = await dialog.showOpenDialog(window, {
    title: 'Add pictures to the reference board',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
  })
  if (result.canceled || result.filePaths.length === 0) return null
  // All of them are checked before the first is added, so one bad picture adds nothing (BUG-274).
  const chosen = result.filePaths.filter((file) => ['.png', '.jpg', '.jpeg', '.webp'].includes(extname(file).toLowerCase())).slice(0, STYLE_PICTURES_AT_ONCE)
  const pictures = chosen.map((file) => {
    const info = statSync(file)
    if (!info.isFile() || info.size > MAX_IMAGE_BYTES) throw new Error(`${basename(file)} is over 15 MB, so nothing was added. Pictures can be up to 15 MB.`)
    const bytes = readFileSync(file)
    if (!imageType(bytes)) throw new Error(`${basename(file)} isn’t a PNG, JPG or WebP picture, so nothing was added.`)
    return bytes
  })
  const board = loadBoard(folder)
  if (board.problem) throw new Error(board.problem)
  const room = MAX_REFS - board.refs.length
  if (pictures.length > room) throw new Error(`A board holds ${MAX_REFS} references, and this one has room for ${room} more, so nothing was added. Remove some first.`)
  await holdStyle(name as string, 'board', async () => {
    try {
      for (const bytes of pictures) await addPictureToBoard(folder, bytes, 'image', null, null, false)
    } finally {
      await redrawBoard(folder, loadBoard(folder).refs)
    }
  })
  const leftOut = picturesLeftOut(result.filePaths.length - pictures.length)
  return { ...styleBoard(name), ...(leftOut ? { leftOut } : {}) }
}

/** A pasted or dropped picture: its bytes, checked here (type from the bytes themselves, 15 MB). */
export async function addBoardPictureBytes(name: unknown, raw: unknown): Promise<StyleBoardView> {
  const folder = workspaceStyleFolder(name)
  if (!(raw instanceof Uint8Array) && !(raw instanceof ArrayBuffer)) throw new Error('That isn’t a picture.')
  const length = raw.byteLength
  if (length === 0) throw new Error('That isn’t a picture.')
  if (length > MAX_IMAGE_BYTES) throw new Error('Pictures can be up to 15 MB.')
  const bytes = raw instanceof Uint8Array ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength) : Buffer.from(raw)
  await holdStyle(name as string, 'board', () => addPictureToBoard(folder, bytes, 'image', null, null))
  return styleBoard(name)
}

export async function addBoardLink(name: unknown, rawUrl: unknown): Promise<StyleBoardView> {
  const folder = workspaceStyleFolder(name)
  if (typeof rawUrl !== 'string' || rawUrl.length > 2000) throw new Error('Paste a web address.')
  const url = rawUrl.trim()
  if (videoLinkKind(url)) return addBoardVideo(name, url)
  await holdStyle(name as string, 'board', () => addLinkToBoard(folder, url))
  return styleBoard(name)
}

// ---- Video links (Next plan, Phase 9) -------------------------------------------------------------------

const VIDEO_FRAMES = 6
/** The video link being read for each style; `adding` once its frames go on the board, when Stop no longer can. */
const videoRuns = new Map<string, { controller: AbortController; adding: boolean }>()

/** Whether a video link is being read for this style, and whether Stop can still stop it. */
export function boardVideoState(name: unknown): { running: boolean; stoppable: boolean } {
  const run = typeof name === 'string' ? videoRuns.get(name) : undefined
  return { running: Boolean(run), stoppable: Boolean(run && !run.adding) }
}

/** A download folder, removed in the background with retries (a tool that just ended may still hold its file). */
async function removeVideoWork(work: string): Promise<void> {
  try {
    await rm(work, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
  } catch (error) {
    // The next start sweeps what is left.
    logger.warn('longform.board_video.work_not_removed', errorSummary(error))
  }
}

/** At start: downloads a quit or a crash left behind in style-work/<style>/video-*. */
export function sweepBoardVideoWork(): void {
  const root = join(longformDataFolder(), 'style-work')
  let styles: string[] = []
  try { styles = readdirSync(root) } catch { return }
  for (const style of styles) {
    let entries: string[] = []
    try { entries = readdirSync(join(root, style)) } catch { continue }
    for (const entry of entries) {
      if (/^video-[0-9a-f]{12}$/.test(entry)) void removeVideoWork(join(root, style, entry))
    }
  }
}

/**
 * A YouTube or video-file link: the video is downloaded into the app's own style-work folder (never the
 * style), 6 frames spread over it go on the board as pictures with the link and their time, and the
 * download is deleted. The style is held only while the frames are added.
 */
export async function addBoardVideo(name: unknown, url: string, run?: ToolRunner, download?: FileDownloader): Promise<StyleBoardView> {
  const folder = workspaceStyleFolder(name)
  const style = name as string
  assertStyleWritable(style)
  const { refs, problem } = loadBoard(folder)
  if (problem) throw new Error(problem)
  if (refs.length + VIDEO_FRAMES > MAX_REFS) throw new Error(`A video adds ${VIDEO_FRAMES} pictures and the board has room for ${MAX_REFS - refs.length}. Remove some first.`)
  if (videoRuns.has(style)) throw new Error('A video link is already being read for this style.')
  const entry = { controller: new AbortController(), adding: false }
  videoRuns.set(style, entry)
  markVideoLinkRunning(style, true)
  const work = join(longformDataFolder(), 'style-work', style, `video-${randomUUID().replace(/-/g, '').slice(0, 12)}`)
  try {
    mkdirSync(work, { recursive: true })
    const found = await videoFrames(url, work, VIDEO_FRAMES, entry.controller.signal, run, download)
    entry.adding = true
    await holdStyle(style, 'board', async () => {
      // The board may have filled while the video downloaded: all the frames go on, or none.
      const now = loadBoard(folder)
      if (now.problem) throw new Error(now.problem)
      if (now.refs.length + found.frames.length > MAX_REFS) {
        throw new Error(`The board filled up while the video was read: it has room for ${Math.max(0, MAX_REFS - now.refs.length)} of its ${found.frames.length} frames. Remove some pictures, then add the link again.`)
      }
      for (const frame of found.frames) await addPictureToBoard(folder, frame.bytes, 'link', found.source, frameTitle(frame.at, found.title), false)
      await redrawBoard(folder, loadBoard(folder).refs)
    })
  } finally {
    videoRuns.delete(style)
    markVideoLinkRunning(style, false)
    // Never throws: a file still held is retried, and the next start sweeps what's left.
    await removeVideoWork(work)
  }
  return styleBoard(name)
}

/** Stop on the page: the download or frame-taking for this style's video link stops. */
export function stopBoardVideo(name: unknown): void {
  if (typeof name === 'string') videoRuns.get(name)?.controller.abort()
}

export function stopBoardVideosForQuit(): void {
  for (const run of videoRuns.values()) run.controller.abort()
  stopVideoToolsForQuit()
}

export async function starBoardRef(name: unknown, id: unknown, starred: unknown): Promise<StyleBoardView> {
  const folder = workspaceStyleFolder(name)
  return holdStyle(name as string, 'board', async () => {
    const { refs, problem } = loadBoard(folder)
    if (problem) throw new Error(problem)
    const ref = refs.find((entry) => entry.id === id)
    if (!ref) throw new Error('That reference is no longer on the board.')
    if (starred === true && !ref.starred && refs.filter((entry) => entry.starred).length >= STYLE_STARRED_MAX) {
      throw new Error(`Star at most ${STYLE_STARRED_MAX} references: they go to the image maker, which takes 3.`)
    }
    ref.starred = starred === true
    await saveBoard(folder, refs)
    return viewOf(folder, refs, null)
  })
}

export async function removeBoardRef(name: unknown, id: unknown): Promise<StyleBoardView> {
  const folder = workspaceStyleFolder(name)
  return holdStyle(name as string, 'board', async () => {
    const { refs, problem } = loadBoard(folder)
    if (problem) throw new Error(problem)
    const ref = refs.find((entry) => entry.id === id)
    if (!ref) throw new Error('That reference is no longer on the board.')
    const left = refs.filter((entry) => entry !== ref)
    await saveBoard(folder, left)
    const prefix = ref.name.split('-')[0]
    for (const file of [ref.name, `${prefix}-${ref.id}-full.png`, `${prefix}-${ref.id}.json`]) {
      const path = refFile(folder, file)
      if (path) await rm(path, { force: true })
    }
    await redrawBoard(folder, left)
    return viewOf(folder, left, null)
  })
}
