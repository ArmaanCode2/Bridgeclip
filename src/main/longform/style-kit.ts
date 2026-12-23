import { createHash } from 'crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { logger, errorSummary } from '../logger'
import { authorizeImage, isWithinDirectory } from '../security'
import { sendToWindow } from './events'
import { readJson, writeJsonAtomic } from './json-file'
import { runnerSnapshot } from './runner'
import { holdStyle, holdStyleForVideo } from './style-busy'
import { asVersion } from './style-versions'
import { styleFolder, workspaceStyleFolder } from './styles'
import { findVideo, loadRegistry, stylesBeingMade, tryReadProject, type VideoEntry } from './videos'
import { formatOf } from './phases'
import type { StyleKitPending, StyleKitPiece, StyleKitVideo, StyleKitView } from '../../shared/longform-style-chat'

/**
 * A style's motion kit (docs/LONGFORM_NEXT_PLAN.md Phase 5): `kit/kit.js` (the chapters' `window.KIT`
 * helpers, one file), `kit/kit.md` (the catalog: one `## K.<name>` section per piece) and
 * `kit/previews/`. A video's copy of the style carries the kit; the animate task starts each chapter's
 * kit from it and adds general pieces to the video's copy. When a chapter finishes, BridgeClip copies
 * the video's kit into the style, but only when the style's kit is still the one the video started
 * from and the copy keeps every piece the style has: otherwise nothing is overwritten and the Style
 * workspace offers the copy, saying which pieces it would drop.
 *
 * A kit may draw with an engine in folders beside kit.js (`kit/ricks3d/`, loaded as `assets/js/ricks3d/`).
 * Those files are compared one by one with what the video started from, because a style's engine is often
 * newer than its older videos' copies: an unchanged copy never replaces the style's file.
 */

const KIT_JS_MAX = 2 * 1024 * 1024
const KIT_MD_MAX = 1024 * 1024
const PREVIEW_MAX = 5 * 1024 * 1024
const PIECE = /^\s*K\.([A-Za-z_$][\w$]*)\s*=\s*function\s*\(([^)]*)\)/
/** Any other `K.<NAME> = …` (a constant a piece reads): not a piece, and it doesn't end the comment above. */
const MEMBER = /^\s*K\.[A-Za-z_$][\w$]*\s*=/
const NAMED = /^K\.([A-Za-z_$][\w$]*)\s*=(?!=)/
const PREVIEW_NAME = /^[A-Za-z0-9][\w.-]{0,79}\.png$/
const CHAPTER = /^ch\d{2}$/
/** An engine folder is one kit.js loads from the chapter (`assets/js/<name>/`); other folders (Python tools, map data) stay in the style. */
const ENGINE_FOLDER = /assets\/js\/([A-Za-z0-9][\w-]{0,39})\//g
const ENGINE_PATH = /^[A-Za-z0-9][\w-]{0,39}(?:\/[A-Za-z0-9_][\w.-]{0,99}){1,5}$/
const ENGINE_FILES = 300
const ENGINE_FILE_MAX = 8 * 1024 * 1024
const ENGINE_BYTES = 32 * 1024 * 1024
const MARKER_MAX = 256 * 1024
/** A heading that names a section ("ch04 drawings") rather than describing the piece under it. */
const SECTION = /^(?:ch(?:apter)?\s*\d+\s+(?:drawings|helpers|pieces)|text builders?\b.*)$/i
const SECTION_PREFIX = /^ch(?:apter)?\s*\d+\s+(?:drawings|helpers|pieces)\s*:\s*/i

interface KitMarker {
  /** The style's kit as this video knows it: what the video's copy started from, or what the last copy left in the style. Null: the style had none. */
  base: string | null
  /** The video's own kit when it was last copied into the style (or when the video started). */
  copied: string | null
  /** The engine files the video's copy had at that same moment, by path. Null: recorded before BridgeClip kept them. */
  engine: Record<string, string> | null
  pending: { reason: StyleKitPending['reason']; chapter: string | null; at: string } | null
}

const kitFolder = (root: string): string => join(root, 'kit')
const markerPath = (videoFolder: string): string => join(videoFolder, 'runner', 'style-kit.json')
const HASH = /^[0-9a-f]{64}$/
const REASONS: readonly StyleKitPending['reason'][] = ['changed', 'unknown', 'busy', 'missing']

function plainFile(path: string, max: number): boolean {
  try {
    const info = lstatSync(path)
    return info.isFile() && info.size <= max
  } catch {
    return false
  }
}

/** A real folder (not a link) inside `root`, or one that doesn't exist yet. */
function folderInside(path: string, root: string): boolean {
  try {
    const info = lstatSync(path)
    return info.isDirectory() && !info.isSymbolicLink() && isWithinDirectory(path, root)
  } catch {
    return !existsSync(path)
  }
}

/** One fingerprint for kit.js and kit.md together; null when there is no kit.js. */
export function kitHash(kit: string): string | null {
  const js = join(kit, 'kit.js')
  if (!plainFile(js, KIT_JS_MAX)) return null
  const hash = createHash('sha256').update(readFileSync(js))
  hash.update('\0')
  const md = join(kit, 'kit.md')
  if (plainFile(md, KIT_MD_MAX)) hash.update(readFileSync(md))
  return hash.digest('hex')
}

/** The files of the engine folders `js` loads, by their path from `folder`. Throws when one is a link or too big to copy. */
function engineFiles(js: string, folder: string, root: string): Map<string, string> {
  const files = new Map<string, string>()
  let bytes = 0
  const walk = (path: string): void => {
    for (const entry of readdirSync(join(folder, path), { withFileTypes: true })) {
      const inner = `${path}/${entry.name}`
      if (!ENGINE_PATH.test(inner)) continue
      const file = join(folder, inner)
      if (entry.isDirectory()) {
        if (!folderInside(file, root)) throw new Error(`The kit’s ${inner} is a link or reaches outside its folder.`)
        walk(inner)
        continue
      }
      if (!plainFile(file, ENGINE_FILE_MAX) || !isWithinDirectory(file, root)) throw new Error(`The kit’s ${inner} isn’t a plain file under 8 MB.`)
      bytes += lstatSync(file).size
      files.set(inner, file)
      if (files.size > ENGINE_FILES || bytes > ENGINE_BYTES) throw new Error(`The kit’s ${path.split('/')[0]} folder is too big to copy.`)
    }
  }
  for (const name of new Set([...js.matchAll(ENGINE_FOLDER)].map((match) => match[1]))) {
    if (name === 'previews' || !existsSync(join(folder, name))) continue
    if (!folderInside(join(folder, name), root)) throw new Error(`The kit’s ${name} folder is a link or reaches outside its folder.`)
    walk(name)
  }
  return files
}

const fileHash = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex')

/** What a kit's engine files hold now; null when they can't be read safely. */
function engineHashes(kit: string, root: string): Record<string, string> | null {
  try {
    return Object.fromEntries([...engineFiles(readText(join(kit, 'kit.js'), KIT_JS_MAX) ?? '', kit, root)].map(([path, file]) => [path, fileHash(file)]))
  } catch {
    return null
  }
}

interface EnginePlan {
  /** Files to copy into the style: new ones, and ones only the video changed. */
  copy: Map<string, string>
  /** Files both the video and the style changed: the style keeps its own. */
  kept: string[]
  /** What the video's engine files hold now. */
  now: Record<string, string>
}

/**
 * Which engine files a copy into the style brings. `base` is what the video started from; without it
 * (an older video, or a chapter's own folder) only files the style lacks are brought.
 */
function enginePlan(js: string, from: string, fromRoot: string, to: string, base: Record<string, string> | null): EnginePlan {
  const plan: EnginePlan = { copy: new Map(), kept: [], now: {} }
  for (const [path, file] of engineFiles(js, from, fromRoot)) {
    const hash = fileHash(file)
    plan.now[path] = hash
    const target = join(to, path)
    const theirs = plainFile(target, Number.MAX_SAFE_INTEGER) ? fileHash(target) : null
    if (theirs === hash) continue
    if (!base) {
      if (!existsSync(target)) plan.copy.set(path, file)
    } else if (hash !== base[path]) {
      if (theirs === (base[path] ?? null) && (theirs !== null || !existsSync(target))) plan.copy.set(path, file)
      else plan.kept.push(path)
    }
  }
  return plan
}

/** Every target is checked before the first file is written. */
function copyEngine(files: Map<string, string>, to: string, toRoot: string): void {
  const targets = [...files].map(([path, file]) => {
    const parts = path.split('/')
    for (let i = 1; i < parts.length; i++) {
      if (!folderInside(join(to, ...parts.slice(0, i)), toRoot)) throw new Error(`The style’s kit/${parts.slice(0, i).join('/')} is a link or reaches outside the style.`)
    }
    const target = join(to, path)
    if (existsSync(target) && !plainFile(target, Number.MAX_SAFE_INTEGER)) throw new Error(`The style’s kit/${path} isn’t a plain file.`)
    return { file, target }
  })
  for (const { file, target } of targets) {
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(file, target)
  }
}

function readMarker(videoFolder: string): { marker: KitMarker; known: boolean } {
  const raw = readJson(markerPath(videoFolder), MARKER_MAX, videoFolder) as Record<string, unknown> | null
  if (!raw || typeof raw !== 'object' || !('base' in raw)) return { marker: { base: null, copied: null, engine: null, pending: null }, known: false }
  const hash = (value: unknown): string | null => (typeof value === 'string' && HASH.test(value) ? value : null)
  const engine = raw.engine && typeof raw.engine === 'object' && !Array.isArray(raw.engine)
    ? Object.fromEntries(Object.entries(raw.engine).filter((entry): entry is [string, string] => ENGINE_PATH.test(entry[0]) && hash(entry[1]) !== null).slice(0, ENGINE_FILES))
    : null
  const wait = raw.pending && typeof raw.pending === 'object' ? raw.pending as Record<string, unknown> : null
  const pending = wait && REASONS.includes(wait.reason as StyleKitPending['reason'])
    ? {
        reason: wait.reason as StyleKitPending['reason'],
        chapter: typeof wait.chapter === 'string' && CHAPTER.test(wait.chapter) ? wait.chapter : null,
        at: typeof wait.at === 'string' && Number.isFinite(Date.parse(wait.at)) ? wait.at : new Date(0).toISOString()
      }
    : null
  return { marker: { base: hash(raw.base), copied: hash(raw.copied), engine, pending }, known: true }
}

function writeMarker(videoFolder: string, marker: KitMarker): void {
  mkdirSync(join(videoFolder, 'runner'), { recursive: true })
  writeJsonAtomic(markerPath(videoFolder), marker)
}

/**
 * Pieces this video's chapters added to its kit that aren't in the style yet: a copy back that waits for
 * the person, or one that didn't happen. Replacing the video's style copy would leave them behind.
 */
export function kitWaiting(videoFolder: string): boolean {
  const { marker, known } = readMarker(videoFolder)
  if (marker.pending) return true
  const kit = kitFolder(join(videoFolder, 'style'))
  return known && (kitHash(kit) !== marker.copied || engineChanged(engineHashes(kit, videoFolder), marker.engine))
}

/** The video added or changed an engine file since its kit was last recorded. */
function engineChanged(now: Record<string, string> | null, base: Record<string, string> | null): boolean {
  return !!now && !!base && Object.keys(now).some((path) => now[path] !== base[path])
}

/** When a video's style copy is made: which kit it starts from, so a later copy back knows nothing was overwritten. */
export function recordKitBase(videoFolder: string): void {
  const kit = kitFolder(join(videoFolder, 'style'))
  const start = kitHash(kit)
  writeMarker(videoFolder, { base: start, copied: start, engine: engineHashes(kit, videoFolder), pending: null })
}

// ---- The catalog -----------------------------------------------------------------------------------

interface Entry { use: string; settings: string; addedIn: string | null; preview: string | null }

/** At most `max` characters, cut at a word. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:]+$/, '')}…`
}

/** Strings and comments of one line of kit.js: a bracket in "// 1) first" opens and closes nothing (BUG-262). */
const NOT_CODE = /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|(?<![^\s;,{}()[\]])\/\/.*$/g

/** How many more brackets a line of kit.js opens than it closes. */
function balance(line: string): number {
  const code = line.replace(NOT_CODE, '')
  return (code.match(/[[{(]/g)?.length ?? 0) - (code.match(/[\]})]/g)?.length ?? 0)
}

/** The pieces kit.js defines, in order, with their arguments and the comment just above each (when it describes it). */
function piecesOf(js: string): { name: string; settings: string; comment: string }[] {
  const pieces: { name: string; settings: string; comment: string }[] = []
  let comment: string[] = []
  let fresh = false
  // Open brackets of a constant written over several lines (K.FOG = [ … ];): its lines keep the heading too.
  let depth = 0
  for (const line of js.split(/\r?\n/)) {
    if (depth > 0) {
      depth = Math.max(0, depth + balance(line))
      continue
    }
    const note = /^\s*\/\/\s?(.*)$/.exec(line)
    if (note) {
      const header = /^\s*\/\/\s*-{2,}/.test(line)
      const text = note[1].replace(/^-{2,}\s*/, '').replace(/\s*-{2,}\s*$/, '').trim()
      // A heading line starts a new block; a section heading ("ch05 drawings") describes no piece.
      if (header || !fresh) comment = header && SECTION.test(text) ? [] : [header ? text.replace(SECTION_PREFIX, '') : text]
      else comment.push(text)
      fresh = true
      continue
    }
    const piece = PIECE.exec(line)
    if (piece) {
      const text = comment.join(' ').replace(/\s+/g, ' ').trim()
      pieces.push({ name: piece[1], settings: clip(piece[2].replace(/\s+/g, ' ').trim(), 200), comment: fresh ? clip(text, 300) : '' })
    }
    // A constant between a heading and its function (K.CHR = {…}) leaves the heading in place.
    if (!piece && MEMBER.test(line)) {
      depth = Math.max(0, balance(line))
      continue
    }
    if (line.trim()) {
      comment = []
      fresh = false
    }
  }
  const seen = new Set<string>()
  return pieces.filter((piece) => !seen.has(piece.name) && seen.add(piece.name))
}

/** What kit.js says for each of its members (pieces, and the constants they read), without comments and spacing. */
function codeOf(js: string): Map<string, string> {
  const code = new Map<string, string>()
  let name: string | null = null
  let depth = 0
  // How deep the kit's members are: kit.js wraps them all in one function.
  let base: number | null = null
  for (const raw of js.split(/\r?\n/)) {
    const line = raw.trim()
    const named = NAMED.exec(line)?.[1]
    const starts = named && (base === null || depth <= base) ? named : undefined
    if (starts) {
      name = starts
      base ??= depth
    }
    if (!line || line.startsWith('//')) continue
    if (name && base !== null && (starts || depth > base)) code.set(name, `${starts ? '' : code.get(name) ?? ''}${line}\n`)
    depth = Math.max(0, depth + balance(line))
  }
  return code
}

const SECTION_LINE = /^##\s+K\.([A-Za-z_$][\w$]*)\s*$/

/** kit.md as its heading text and one raw section per piece, in order. */
function sectionsOf(md: string): { head: string; sections: Map<string, string> } {
  const lines = md.split(/\r?\n/)
  const sections = new Map<string, string>()
  const head: string[] = []
  let current: { name: string; lines: string[] } | null = null
  const close = (): void => {
    if (current && !sections.has(current.name)) sections.set(current.name, current.lines.join('\n').replace(/\s+$/, ''))
  }
  for (const line of lines) {
    const start = SECTION_LINE.exec(line)
    if (start) {
      close()
      current = { name: start[1], lines: [line] }
    } else if (current) current.lines.push(line)
    else head.push(line)
  }
  close()
  return { head: head.join('\n').replace(/\s+$/, ''), sections }
}

function catalogOf(md: string): Map<string, Entry> {
  const entries = new Map<string, Entry>()
  for (const [name, body] of sectionsOf(md).sections) {
    const field = (label: string): string | null => {
      const match = new RegExp(`^-\\s*${label}:\\s*(.*)$`, 'mi').exec(body)
      return match ? match[1].trim().slice(0, 300) : null
    }
    entries.set(name, { use: field('Use') ?? '', settings: field('Settings') ?? '', addedIn: field('Added in'), preview: field('Preview') })
  }
  return entries
}

const CATALOG_INTRO = 'One section per piece of `kit/kit.js`: what it is for, its settings (the function\'s arguments), where it was first made, and a preview picture when there is one (`previews/<name>.png`). The animate task adds a section for each new general piece; BridgeClip copies the kit into the style.'

function catalogText(title: string, pieces: { name: string; settings: string; use: string; addedIn: string | null }[]): string {
  const lines = [`# Motion kit: ${title}`, '', CATALOG_INTRO, '']
  for (const piece of pieces) {
    lines.push(`## K.${piece.name}`, `- Use: ${piece.use || '(not described yet)'}`, `- Settings: ${piece.settings || '(none)'}`)
    if (piece.addedIn) lines.push(`- Added in: ${piece.addedIn}`)
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * The catalog for a kit.js that defines `names`: each piece's section from the incoming kit.md, or,
 * when that has none, the one the style already had, so a short incoming catalog never wipes entries.
 */
function mergedCatalog(incoming: string | null, existing: string | null, names: string[]): string {
  const from = sectionsOf(incoming ?? '')
  const kept = sectionsOf(existing ?? '')
  const head = from.head || kept.head || `# Motion kit\n\n${CATALOG_INTRO}`
  const parts = names.map((name) => from.sections.get(name) ?? kept.sections.get(name)).filter((part): part is string => !!part)
  return `${[head, ...parts].join('\n\n')}\n`
}

function previewFile(kit: string, given: string | null, name: string, root: string): string | null {
  const candidate = given?.replace(/\\/g, '/').replace(/^previews\//, '') || `${name}.png`
  if (!PREVIEW_NAME.test(candidate)) return null
  const file = join(kit, 'previews', candidate)
  if (!plainFile(file, PREVIEW_MAX) || !isWithinDirectory(file, root)) return null
  try { return authorizeImage(file, root) } catch { return null }
}

const readText = (path: string, max: number): string | null => (plainFile(path, max) ? readFileSync(path, 'utf8') : null)
const pieceNames = (kit: string): string[] => piecesOf(readText(join(kit, 'kit.js'), KIT_JS_MAX) ?? '').map((piece) => piece.name)

/** Pieces the style's kit has that `incoming` doesn't: what replacing the style's kit with it would drop. */
function droppedPieces(styleKit: string, incomingFile: string): string[] {
  const incoming = new Set(piecesOf(readText(incomingFile, KIT_JS_MAX) ?? '').map((piece) => piece.name))
  return pieceNames(styleKit).filter((name) => !incoming.has(name))
}

/** What both kits have under one name but not alike: replacing the style's kit would undo the style's version (BUG-262). */
export function replacedPieces(styleKit: string, incomingFile: string): string[] {
  const mine = codeOf(readText(join(styleKit, 'kit.js'), KIT_JS_MAX) ?? '')
  const theirs = codeOf(readText(incomingFile, KIT_JS_MAX) ?? '')
  return [...mine].filter(([name, code]) => theirs.has(name) && theirs.get(name) !== code).map(([name]) => name)
}

// ---- The view ----------------------------------------------------------------------------------------

/** The chapters of a video that have their own kit, oldest first. */
function chapterKits(videoFolder: string): { chapter: string; file: string }[] {
  let names: string[] = []
  try { names = readdirSync(join(videoFolder, 'video')).filter((name) => CHAPTER.test(name)).sort() } catch { return [] }
  return names
    .map((chapter) => ({ chapter, file: join(videoFolder, 'video', chapter, 'assets', 'js', 'kit.js') }))
    .filter((entry) => plainFile(entry.file, KIT_JS_MAX) && isWithinDirectory(entry.file, videoFolder))
}

/** Videos in BridgeClip's list that use this style. */
function videosUsing(name: string): VideoEntry[] {
  return loadRegistry().filter((video) => tryReadProject(video.folder)?.style === name)
}

/** The video's own kit folder, when it is a real folder inside the video. */
function videoKitFolder(video: VideoEntry): string | null {
  const kit = kitFolder(join(video.folder, 'style'))
  return folderInside(kit, video.folder) && existsSync(kit) ? kit : null
}

/** The engine files this video and the style both changed; none when they can't be compared. */
function keptEngine(videoKit: string, videoFolder: string, styleKitFolder: string, base: Record<string, string> | null): string[] {
  try { return enginePlan(readText(join(videoKit, 'kit.js'), KIT_JS_MAX) ?? '', videoKit, videoFolder, styleKitFolder, base).kept } catch { return [] }
}

export function styleKit(name: unknown): StyleKitView {
  const folder = workspaceStyleFolder(name)
  const kit = kitFolder(folder)
  const js = join(kit, 'kit.js')
  const users = videosUsing(name as string)
  // A vertical short is never offered: its pieces are sized for a tall frame (shorts plan D9).
  const candidates: StyleKitVideo[] = users
    .filter((video) => formatOf(tryReadProject(video.folder)) !== 'vertical')
    .flatMap((video) => {
      const kits = chapterKits(video.folder)
      const newest = kits[kits.length - 1]
      return newest ? [{ videoId: video.id, title: video.title, chapters: kits.length, drops: droppedPieces(kit, newest.file).slice(0, 60), replaces: replacedPieces(kit, newest.file).slice(0, 60) }] : []
    })
  const pending: StyleKitPending[] = users.flatMap((video) => {
    const { marker, known } = readMarker(video.folder)
    const own = videoKitFolder(video)
    if (!marker.pending || !own) return []
    // The style's kit is still the one the video started from: what differs is the video's own newer work.
    const replaces = known && marker.base !== null && marker.base === kitHash(kit) ? [] : replacedPieces(kit, join(own, 'kit.js'))
    return [{ videoId: video.id, title: video.title, reason: marker.pending.reason, chapter: marker.pending.chapter, at: marker.pending.at, drops: droppedPieces(kit, join(own, 'kit.js')).slice(0, 60), replaces: replaces.slice(0, 60), keeps: keptEngine(own, video.folder, kit, marker.engine).slice(0, 60) }]
  })
  if (!existsSync(js)) return { hasKit: false, pieces: [], problem: null, candidates, pending }
  if (!plainFile(js, KIT_JS_MAX) || !isWithinDirectory(js, folder)) return { hasKit: true, pieces: [], problem: 'kit/kit.js isn’t a plain file under 2 MB, so it can’t be shown.', candidates, pending }
  const md = readText(join(kit, 'kit.md'), KIT_MD_MAX)
  const catalog = md ? catalogOf(md) : new Map<string, Entry>()
  const pieces: StyleKitPiece[] = piecesOf(readFileSync(js, 'utf8')).map((piece) => {
    const entry = catalog.get(piece.name)
    return {
      name: piece.name,
      use: entry?.use && entry.use !== '(not described yet)' ? entry.use : piece.comment,
      settings: entry?.settings && entry.settings !== '(none)' ? entry.settings : piece.settings,
      addedIn: entry?.addedIn ?? null,
      preview: previewFile(kit, entry?.preview ?? null, piece.name, folder)
    }
  })
  return { hasKit: true, pieces, problem: null, candidates, pending }
}

// ---- Copying a kit into the style --------------------------------------------------------------------

/**
 * A video's kit into the style's: kit.js replaced, kit.md merged (a section for each piece of the new
 * kit.js, the incoming one first), previews added or replaced, never removed. Every source file is a
 * plain file inside the video, and nothing is written through a link. The engine files kit.js needs go
 * first, so the style never holds a kit.js whose engine is missing.
 */
function copyKit(from: string, fromRoot: string, to: string, toRoot: string, engine: Map<string, string>): void {
  if (!folderInside(from, fromRoot) || !folderInside(to, toRoot)) throw new Error('A kit folder is a link or reaches outside its video or style.')
  const js = join(from, 'kit.js')
  if (!plainFile(js, KIT_JS_MAX) || !isWithinDirectory(js, fromRoot)) throw new Error('The video’s kit/kit.js isn’t a plain file under 2 MB.')
  const incomingMd = readText(join(from, 'kit.md'), KIT_MD_MAX)
  const existingMd = readText(join(to, 'kit.md'), KIT_MD_MAX)
  const names = piecesOf(readFileSync(js, 'utf8')).map((piece) => piece.name)
  mkdirSync(to, { recursive: true })
  for (const target of [join(to, 'kit.js'), join(to, 'kit.md')]) {
    if (existsSync(target) && !plainFile(target, Number.MAX_SAFE_INTEGER)) throw new Error('The style’s kit files aren’t plain files.')
  }
  copyEngine(engine, to, toRoot)
  copyFileSync(js, join(to, 'kit.js'))
  writeFileSync(join(to, 'kit.md'), mergedCatalog(incomingMd, existingMd, names))
  const previews = join(from, 'previews')
  if (!folderInside(previews, fromRoot) || !existsSync(previews)) return
  const target = join(to, 'previews')
  if (!folderInside(target, toRoot)) return
  const files = readdirSync(previews).filter((name) => PREVIEW_NAME.test(name)).slice(0, 500)
  if (files.length) mkdirSync(target, { recursive: true })
  for (const name of files) {
    const file = join(previews, name)
    const out = join(target, name)
    if (!plainFile(file, PREVIEW_MAX) || !isWithinDirectory(file, fromRoot)) continue
    if (existsSync(out) && !plainFile(out, Number.MAX_SAFE_INTEGER)) continue
    copyFileSync(file, out)
  }
}

/** An open Style workspace reads the style again. */
function announce(style: string): void {
  sendToWindow('longform:styleChat', { type: 'done', style })
}

/** Another video's Style phase is making this style, or stopped partway: a kit copied in would land halfway through it. */
function styleBeingMade(name: string): boolean {
  const running = runnerSnapshot().running.some((run) => {
    if (run.phaseId !== 'style') return false
    try { return tryReadProject(findVideo(run.videoId).folder)?.style === name } catch { return true }
  })
  return running || stylesBeingMade().has(name)
}

/**
 * After a chapter of a video finished: its kit into the style, when the style's kit is still the one
 * the video knows (or the style has none) and the copy keeps every piece the style has. Otherwise the
 * video's kit waits for the person, in the Style workspace. Never throws: a failure here never fails
 * the chapter.
 */
export async function syncKitAfterChapter(video: VideoEntry, chapter: string): Promise<void> {
  try {
    const project = tryReadProject(video.folder)
    if (!project?.style) return
    // A vertical short's pieces are sized for its 1080-wide frame; the style's kit is shared with 16:9 videos (shorts plan D9).
    if (formatOf(project) === 'vertical') {
      logger.info('longform.style_kit.vertical_kept', { chapter })
      return
    }
    const videoKit = videoKitFolder(video)
    const videoHash = videoKit ? kitHash(videoKit) : null
    if (!videoKit || !videoHash || !isWithinDirectory(join(videoKit, 'kit.js'), video.folder)) return
    const { marker, known } = readMarker(video.folder)
    const engineNew = engineChanged(engineHashes(videoKit, video.folder), marker.engine)
    if (known && marker.copied === videoHash && !marker.pending && !engineNew) return
    let folder: string
    try { folder = styleFolder(project.style) } catch { return }
    const styleKitFolder = kitFolder(folder)
    const styleHash = kitHash(styleKitFolder)
    const wait = (reason: StyleKitPending['reason']): void => {
      writeMarker(video.folder, { ...marker, pending: { reason, chapter, at: new Date().toISOString() } })
      logger.info('longform.style_kit.waiting', { why: reason })
      announce(project.style)
    }
    const plan = enginePlan(readFileSync(join(videoKit, 'kit.js'), 'utf8'), videoKit, video.folder, styleKitFolder, marker.engine)
    // The same kit.js on both sides, and no engine file of the video's to bring: only the record changes.
    if (styleHash === videoHash && !plan.kept.length && (!engineNew || !plan.copy.size)) {
      writeMarker(video.folder, { base: videoHash, copied: videoHash, engine: plan.now, pending: null })
      return
    }
    if (plan.kept.length) return wait('changed')
    if (styleHash !== null && styleHash !== videoHash && !(known && styleHash === marker.base)) return wait(known ? 'changed' : 'unknown')
    if (styleHash !== null && droppedPieces(styleKitFolder, join(videoKit, 'kit.js')).length) return wait('missing')
    if (styleBeingMade(project.style)) return wait('busy')
    const copied = await holdStyleForVideo(project.style, () => asVersion(folder, `Kit from “${video.title.slice(0, 80)}” ${chapter}`, () => copyKit(videoKit, video.folder, styleKitFolder, folder, plan.copy)))
    if (copied === null) return wait('busy')
    writeMarker(video.folder, { base: kitHash(styleKitFolder), copied: videoHash, engine: plan.now, pending: null })
    announce(project.style)
  } catch (error) {
    logger.warn('longform.style_kit.sync_failed', errorSummary(error))
  }
}

/**
 * The person's choice in the Style workspace: this video's kit becomes the style's. Refused when it
 * would drop pieces the style has, unless `allowDrop` (the page asked first, naming them). Engine files
 * both sides changed stay as the style has them; the page names those too (`keeps`).
 */
export async function addVideoKitToStyle(name: unknown, videoId: unknown, allowDrop: unknown): Promise<StyleKitView> {
  const folder = workspaceStyleFolder(name)
  const video = findVideo(videoId)
  const project = tryReadProject(video.folder)
  if (!project || project.style !== name) throw new Error('That video doesn’t use this style.')
  if (formatOf(project) === 'vertical') throw new Error('A vertical short’s kit is sized for its tall frame, so it stays in the short. The style’s kit is shared with 16:9 videos.')
  const videoKit = videoKitFolder(video)
  const videoHash = videoKit ? kitHash(videoKit) : null
  if (!videoKit || !videoHash) throw new Error('That video has no motion kit in its style copy.')
  const dropped = droppedPieces(kitFolder(folder), join(videoKit, 'kit.js'))
  if (dropped.length && allowDrop !== true) throw new Error(`That video’s kit doesn’t have ${dropped.length} of the style’s pieces (${dropped.slice(0, 8).map((piece) => `K.${piece}`).join(', ')}${dropped.length > 8 ? ', …' : ''}). Confirm to replace the style’s kit anyway.`)
  const plan = enginePlan(readText(join(videoKit, 'kit.js'), KIT_JS_MAX) ?? '', videoKit, video.folder, kitFolder(folder), readMarker(video.folder).marker.engine)
  await holdStyle(name as string, 'kit', () => asVersion(folder, `Kit from “${video.title.slice(0, 80)}”`, () => copyKit(videoKit, video.folder, kitFolder(folder), folder, plan.copy)))
  writeMarker(video.folder, { base: kitHash(kitFolder(folder)), copied: videoHash, engine: plan.now, pending: null })
  return styleKit(name)
}

/**
 * The first fill: the newest chapter kit of a video that uses the style becomes the style's kit, and
 * the catalog is written from the comments above each piece, with the chapter that first had it. No
 * tokens. Refused when the style has a kit, unless `replace`. Engine files the style lacks come with it.
 */
export async function fillStyleKit(name: unknown, videoId: unknown, replace: unknown): Promise<StyleKitView> {
  const folder = workspaceStyleFolder(name)
  const video = findVideo(videoId)
  const project = tryReadProject(video.folder)
  if (!project || project.style !== name) throw new Error('That video doesn’t use this style.')
  if (formatOf(project) === 'vertical') throw new Error('A vertical short’s kit is sized for its tall frame, so it can’t fill the style’s kit. Choose a 16:9 video.')
  const kits = chapterKits(video.folder)
  if (!kits.length) throw new Error('That video has no chapter with a kit yet (video/chNN/assets/js/kit.js).')
  const kit = kitFolder(folder)
  if (!folderInside(kit, folder)) throw new Error('The style’s kit folder is a link or reaches outside the style.')
  if (existsSync(join(kit, 'kit.js')) && replace !== true) throw new Error('This style already has a motion kit. Confirm to replace it.')
  const newest = kits[kits.length - 1]
  const js = readFileSync(newest.file, 'utf8')
  const sources = kits.map((entry) => ({ chapter: entry.chapter, text: readFileSync(entry.file, 'utf8') }))
  const pieces = piecesOf(js).map((piece) => {
    const first = sources.find((source) => new RegExp(`^\\s*K\\.${piece.name.replace(/\$/g, '\\$')}\\s*=`, 'm').test(source.text))
    return { name: piece.name, settings: piece.settings, use: piece.comment, addedIn: first ? `${first.chapter} of ${video.title.slice(0, 120)}` : null }
  })
  if (!pieces.length) throw new Error(`${newest.chapter}'s kit.js has no pieces BridgeClip can read (K.<name> = function …).`)
  const engine = enginePlan(js, dirname(newest.file), video.folder, kit, null).copy
  const title = (() => {
    const style = readJson(join(folder, 'style.json'), 5 * 1024 * 1024, folder) as { title?: unknown } | null
    return typeof style?.title === 'string' && style.title.trim() ? style.title.trim().slice(0, 80) : (name as string)
  })()
  await holdStyle(name as string, 'kit', () => asVersion(folder, `Kit filled from “${video.title.slice(0, 80)}” (${pieces.length} pieces)`, () => {
    mkdirSync(kit, { recursive: true })
    for (const target of [join(kit, 'kit.js'), join(kit, 'kit.md')]) {
      if (existsSync(target) && !plainFile(target, Number.MAX_SAFE_INTEGER)) throw new Error('The style’s kit files aren’t plain files.')
    }
    copyEngine(engine, kit, folder)
    writeFileSync(join(kit, 'kit.js'), js)
    writeFileSync(join(kit, 'kit.md'), catalogText(title, pieces))
  }))
  // A copy this video was waiting on is about its own style copy, not the chapter kit just filled from.
  const { marker, known } = readMarker(video.folder)
  if (known && marker.pending) writeMarker(video.folder, { ...marker, pending: null })
  return styleKit(name)
}
