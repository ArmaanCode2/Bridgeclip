import { randomUUID } from 'crypto'
import { existsSync, lstatSync, readdirSync, realpathSync, renameSync, rmSync, statSync, type Dirent } from 'fs'
import { readdir, rm } from 'fs/promises'
import { basename, dirname, join } from 'path'
import { shell } from 'electron'
import { readJson } from './json-file'
import { logger } from '../logger'
import { readTextFile } from './research'
import { styleChatBusy, videoLinkRunning } from './style-busy'
import { voiceChanging } from './qwen-turn'
import { isVideoBusy, runnerSnapshot, styleRunner } from './runner'
import { loadLongformSettings, longformDataFolder } from './settings'
import { savedClipAdvice } from './voice/clip-health'
import { STYLE_NAME, loadRegistry, styles, stylesBeingMade, tryReadProject } from './videos'
import { authorizeAudio, authorizeImage } from '../security'
import type { StyleCharacter, StylePaletteColour, StyleSummary } from '../../shared/longform-look'
import { checkedLook3d } from '../../shared/longform-look3d'

/**
 * Channel styles (docs/LONGFORM_PLAN.md § 3 Phase 5): read-only views of `<storage>/styles/<name>`
 * as contract § 6 describes them, and deleting one. style.json is read tolerantly: a field that is
 * missing or the wrong type is left out and reported, never an error. A video keeps its own copy of
 * its style, so deleting a style never touches a video.
 */

const MAX_STYLE_BYTES = 5 * 1024 * 1024
const MAX_PALETTE = 40
const MAX_FONTS = 12
const MAX_CHARACTERS = 20
const MAX_POSES = 30
const MAX_STYLES = 100
/** Most entries read from one folder: a big folder can't make the scan, or the authorized-file list, grow with it. */
const MAX_LISTED = 200
const MAX_REF_TEXT = 8 * 1024
const CHARACTER_ID = /^[A-Za-z0-9_-]{1,60}$/
const HEX = /^#[0-9a-f]{3,8}$/i
const POSE_ORDER = ['idle', 'point', 'walk-a', 'walk-b', 'surprised', 'worried', 'thinking', 'happy']
const BUSY_MESSAGE = 'A Style phase is running or waiting for a turn. Wait for it to finish, or stop it, then try again.'

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

// ---- Files --------------------------------------------------------------------------------------------

/**
 * A file inside the style folder, authorized for viewing or playback, or null when it is missing,
 * isn't a plain file, lies outside the folder (a link) or isn't a supported kind. `relative` comes
 * from style.json, which isn't trusted.
 */
function authorizedFile(folder: string, relativePath: string, kind: 'image' | 'audio'): string | null {
  const parts = relativePath.replace(/\\/g, '/').split('/')
  if (!relativePath || relativePath.length > 300 || relativePath.includes(':') || relativePath.startsWith('/') || parts.some((part) => !part || part === '.' || part === '..')) return null
  try {
    const path = join(folder, ...parts)
    if (!lstatSync(path).isFile()) return null
    return kind === 'image' ? authorizeImage(path, folder) : authorizeAudio(path, folder)
  } catch {
    return null
  }
}

function listFiles(folder: string, extension: string): string[] {
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(extension))
      .map((entry) => entry.name)
      .slice(0, MAX_LISTED)
  } catch {
    return []
  }
}

function listFolders(folder: string): string[] {
  try {
    return readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).slice(0, MAX_LISTED)
  } catch {
    return []
  }
}

// ---- style.json -----------------------------------------------------------------------------------------

function textList(value: unknown, max: number): string[] {
  const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : []
  return list.map((entry) => cleanText(entry, max)).filter(Boolean)
}

function paletteOf(raw: unknown, problems: string[]): StylePaletteColour[] {
  const palette = record(raw)
  if (!palette) return []
  const colours: StylePaletteColour[] = []
  let skipped = 0
  for (const [key, entry] of Object.entries(palette).slice(0, MAX_PALETTE)) {
    const value = record(entry)
    const hex = cleanText(value?.hex, 9)
    if (!value || !HEX.test(hex)) {
      skipped++
      continue
    }
    const shadow = cleanText(value.shadow, 9)
    colours.push({ key: key.slice(0, 40), role: cleanText(value.role, 100), hex, shadow: HEX.test(shadow) ? shadow : null, use: cleanText(value.use, 500) })
  }
  if (skipped) problems.push(`${plural(skipped, 'palette entry in style.json has', 'palette entries in style.json have')} no valid colour`)
  return colours
}

function fontsOf(raw: unknown): StyleSummary['fonts'] {
  const fonts = record(raw)
  if (!fonts) return []
  const list: StyleSummary['fonts'] = []
  // "install", "files" and "notes" sit beside the fonts as plain text, so only objects count.
  for (const [role, entry] of Object.entries(fonts).slice(0, MAX_FONTS)) {
    const value = record(entry)
    const family = cleanText(value?.family, 100)
    if (!value || !family) continue
    const weights = Array.isArray(value.weights) ? value.weights.filter((weight): weight is number => typeof weight === 'number' && Number.isFinite(weight)).slice(0, 12) : []
    list.push({ role: role.slice(0, 40), family, weights })
  }
  return list
}

function posesOf(folder: string, id: string, order: string[]): { name: string; file: string }[] {
  const rank = (name: string): number => {
    const listed = order.indexOf(name)
    return listed >= 0 ? listed : POSE_ORDER.includes(name) ? order.length + POSE_ORDER.indexOf(name) : Number.MAX_SAFE_INTEGER
  }
  // Sort and cut first: only the poses that are shown are authorized, so a big folder can't push other files out of the list.
  const found = listFiles(join(folder, 'characters', id, 'cut'), '.png')
    .map((fileName) => ({ fileName, name: fileName.slice(0, -'.png'.length) }))
    .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name))
    .slice(0, MAX_POSES)
  const poses: { name: string; file: string }[] = []
  for (const { fileName, name } of found) {
    const file = authorizedFile(folder, `characters/${id}/cut/${fileName}`, 'image')
    if (file) poses.push({ name, file })
  }
  return poses
}

function charactersOf(folder: string, raw: unknown, problems: string[]): StyleCharacter[] {
  const listed = Array.isArray(raw) ? raw.slice(0, MAX_CHARACTERS) : []
  const characters: StyleCharacter[] = []
  const seen = new Set<string>()
  for (const entry of listed) {
    const value = record(entry)
    const id = cleanText(value?.id, 60)
    if (!value || !CHARACTER_ID.test(id) || seen.has(id)) {
      problems.push('A character in style.json has no usable id')
      continue
    }
    seen.add(id)
    const declared = Array.isArray(value.poses) ? value.poses.filter((pose): pose is string => typeof pose === 'string').slice(0, MAX_POSES * 2) : []
    const poses = posesOf(folder, id, declared)
    const name = cleanText(value.name, 100) || id
    const sheet = authorizedFile(folder, `characters/${id}/sheet.png`, 'image')
      ?? (typeof value.sheet === 'string' ? authorizedFile(folder, value.sheet, 'image') : null)
    if (!sheet) problems.push(`${name} has no character sheet (characters/${id}/sheet.png)`)
    const gone = declared.filter((pose) => !poses.some((found) => found.name === pose))
    if (gone.length) problems.push(`${name}’s ${plural(gone.length, 'pose', 'poses')} listed in style.json ${gone.length === 1 ? 'has' : 'have'} no cut-out image (${gone.slice(0, 4).join(', ')}${gone.length > 4 ? '…' : ''})`)
    characters.push({ id, name, role: cleanText(value.role, 500), sheet, poses })
  }
  // Characters whose files are on disk but that style.json doesn't list.
  for (const id of listFolders(join(folder, 'characters'))) {
    if (characters.length >= MAX_CHARACTERS) break
    if (seen.has(id) || !CHARACTER_ID.test(id)) continue
    const sheet = authorizedFile(folder, `characters/${id}/sheet.png`, 'image')
    const poses = posesOf(folder, id, [])
    if (!sheet && !poses.length) continue
    problems.push(`Character “${id}” has image files but isn’t listed in style.json`)
    characters.push({ id, name: id, role: '', sheet, poses })
  }
  return characters
}

function voiceOf(folder: string, raw: unknown, problems: string[]): StyleSummary['voice'] {
  const voice = record(raw)
  const file = authorizedFile(folder, 'voice/ref.wav', 'audio')
    ?? (typeof voice?.refAudio === 'string' ? authorizedFile(folder, voice.refAudio, 'audio') : null)
  const written = readTextFile(join(folder, 'voice', 'ref.txt'), MAX_REF_TEXT, folder)?.text.trim() ?? ''
  const text = written || cleanText(voice?.refText, MAX_REF_TEXT) || null
  if (!file) problems.push('The narrator’s voice sample is missing (voice/ref.wav)')
  else if (!written) problems.push('voice/ref.txt is missing, so the voice can’t be cloned')
  const presetName = cleanText(voice?.preset, 40)
  const preset = presetName ? { name: presetName, title: cleanText(voice?.presetTitle, 60) || presetName } : null
  let version: number | null = null
  try { version = file ? statSync(file).mtimeMs : null } catch { /* no clip */ }
  return { file, text, description: cleanText(voice?.instruct, 1000) || null, preset, version, advice: file ? savedClipAdvice(file) : null }
}

/** Folder name → how many registered videos were made with that style. */
function usageCounts(): Map<string, number> {
  const counts = new Map<string, number>()
  let registry
  try { registry = loadRegistry() } catch { return counts }
  for (const video of registry) {
    const style = tryReadProject(video.folder)?.style
    if (style) counts.set(style, (counts.get(style) ?? 0) + 1)
  }
  return counts
}

function summaryOf(root: string, name: string, usedBy: number, madeBy: string | null): StyleSummary {
  const folder = join(root, name)
  const problems: string[] = []
  const style = record(readJson(join(folder, 'style.json'), MAX_STYLE_BYTES, folder))
  if (!style) problems.push('style.json couldn’t be read (it may be damaged or over 5 MB)')

  const palette = paletteOf(style?.palette, problems)
  if (style && !palette.length) problems.push('style.json has no palette')
  const fonts = fontsOf(style?.fonts)
  if (style && !fonts.length) problems.push('style.json names no fonts')

  if (!existsSync(join(folder, 'frame.md'))) problems.push('frame.md is missing')
  const images = record(style?.images)
  const declared = typeof record(images?.styleSample)?.file === 'string' ? record(images?.styleSample)!.file as string : ''
  const sample = authorizedFile(folder, 'refs/style-sample.png', 'image') ?? (declared ? authorizedFile(folder, declared, 'image') : null)
  if (!sample) problems.push('The style sample image is missing (refs/style-sample.png)')

  const characters = charactersOf(folder, style?.characters, problems)
  const voice = voiceOf(folder, style?.voice, problems)
  // Optional: its problems don't make the style incomplete, they only show in its 3D look panel.
  const look3d = checkedLook3d(style?.look3d, palette.map((colour) => ({ key: colour.key, shadow: colour.shadow !== null })))
  return {
    name,
    title: cleanText(style?.title, 200) || name,
    direction: textList(style?.direction, 2000).join('\n\n'),
    createdAt: cleanText(style?.createdAt, 40) || null,
    palette,
    fonts,
    sample,
    characters,
    voice,
    usedBy,
    madeBy,
    complete: problems.length === 0,
    problems: problems.slice(0, 30),
    look3d: look3d.look,
    look3dProblems: look3d.problems.slice(0, 20),
    test3d: authorizedFile(folder, 'refs/3d-test.png', 'image')
  }
}

// ---- Public -------------------------------------------------------------------------------------------------

/** A style.json's palette and fonts, read as the Styles page reads them (Compare versions, Next plan Phase 8). */
export function styleLookOf(raw: unknown): { title: string; palette: StylePaletteColour[]; fonts: StyleSummary['fonts'] } {
  const style = record(raw)
  return { title: cleanText(style?.title, 200), palette: paletteOf(style?.palette, []), fonts: fontsOf(style?.fonts) }
}

/** Every style in the storage folder (an empty list when none is set), with its images and voice authorized for viewing. */
export function styleLibrary(): StyleSummary[] {
  const storage = loadLongformSettings().storageFolder
  if (!storage) return []
  const root = join(storage, 'styles')
  const usage = usageCounts()
  const makers = stylesBeingMade()
  return [...styles(), ...brokenWorkspaceStyles(root)].sort().slice(0, MAX_STYLES)
    .map((name) => summaryOf(root, name, usage.get(name) ?? 0, (styleRunner(name) ?? makers.get(name))?.title ?? null))
}

/**
 * Styles whose style.json is gone but that have versions to go back to (the workspace chat removed it):
 * listed on the Styles page as damaged, so the workspace can still open them. New videos never see them.
 */
function brokenWorkspaceStyles(root: string): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && STYLE_NAME.test(entry.name) && !existsSync(join(root, entry.name, 'style.json')) && existsSync(join(root, entry.name, '.versions', 'index.json')))
      .map((entry) => entry.name)
  } catch {
    return []
  }
}

function checkedStyleFolder(name: unknown, holds: (folder: string) => boolean): string {
  if (typeof name !== 'string' || !STYLE_NAME.test(name)) throw new Error('Invalid style')
  const storage = loadLongformSettings().storageFolder
  if (!storage) throw new Error('Choose a storage folder in Long-form Settings first.')
  const root = join(storage, 'styles')
  const folder = join(root, name)
  try {
    const info = lstatSync(folder)
    // A real folder (not a link) that really sits in the styles folder.
    if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(dirname(folder)) !== realpathSync(root) || !holds(folder)) throw new Error('not a style')
  } catch {
    throw new Error('That style is no longer in the styles folder.')
  }
  return folder
}

const isPlainFile = (path: string): boolean => {
  try { return statSync(path).isFile() } catch { return false }
}

/** The style's folder, or an error when the name is invalid or no such style (with a style.json) is in the storage folder. */
export function styleFolder(name: unknown): string {
  return checkedStyleFolder(name, (folder) => isPlainFile(join(folder, 'style.json')))
}

/** For the Style workspace: also a style whose style.json is gone but that has versions to go back to. */
export function workspaceStyleFolder(name: unknown): string {
  return checkedStyleFolder(name, (folder) => isPlainFile(join(folder, 'style.json')) || isPlainFile(join(folder, '.versions', 'index.json')))
}

/** Refuses while the style may be in use: a video using it runs, or a Style phase runs or waits. */
export function assertStyleIdle(name: string): void {
  // A damaged video list is an error here: reading it as empty could let a style in use go.
  // A video whose project.json can't be read might be using the style too, so it counts as using it.
  const blocking = loadRegistry().find((video) => {
    const project = tryReadProject(video.folder)
    return (!project || project.style === name) && isVideoBusy(video.id)
  })
  if (blocking) throw new Error(`The video “${blocking.title}” may be using this style and is running or waiting on a phase. Wait for it to finish, or stop it, then try again.`)
  const snapshot = runnerSnapshot()
  if ([...snapshot.running, ...snapshot.queued].some((run) => run.phaseId === 'style')) throw new Error(BUSY_MESSAGE)
}

/** Removes the style's folder from the storage folder. Videos made with it keep their own copies. Returns the new list. */
/** A style folder being deleted: renamed beside itself first, so a delete is all-or-nothing (BUG-098). */
const DELETING_STYLE = /^\.deleting-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/**
 * All or nothing (BUG-098): the style folder is renamed aside in one step first (style names can't
 * start with ".", so nothing lists it). If that fails (a file in it is open), nothing has changed.
 * Then its files go; any still in use are removed later by sweepDeletingStyles.
 */
export function deleteStyle(name: unknown): StyleSummary[] {
  const folder = workspaceStyleFolder(name)
  if (voiceChanging(`style:${name as string}`)) throw new Error('This style’s voice is being changed. Try again in a moment.')
  if (styleChatBusy(name as string)) throw new Error('The Style workspace is changing this style right now. Wait for its reply to finish, or stop it.')
  if (videoLinkRunning(name as string)) throw new Error('A video link is being read for this style’s reference board. Stop it first, then delete the style.')
  assertStyleIdle(name as string)
  const trash = join(dirname(folder), `.deleting-${randomUUID()}`)
  void sweepDeletingStyles(new Set([basename(trash)]))
  try {
    renameSync(folder, trash)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown'
    if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') throw new Error('A file in this style is open in another program. Close it, then delete the style again.')
    throw new Error(`The style couldn’t be moved aside to delete it (${code}).`)
  }
  try {
    rmSync(trash, { recursive: true, maxRetries: 2 })
  } catch (error) {
    logger.warn('longform.style.delete_deferred', { code: (error as NodeJS.ErrnoException).code ?? 'unknown' })
  }
  // The chat's image-run settings, logs and temp files for this style.
  try {
    rmSync(join(longformDataFolder(), 'style-work', name as string), { recursive: true, force: true, maxRetries: 2 })
  } catch (error) {
    logger.warn('longform.style.work_not_removed', { code: (error as NodeJS.ErrnoException).code ?? 'unknown' })
  }
  return styleLibrary()
}

/**
 * Finishes style deletes a locked file or a crash left part-way (BUG-098): only real folders named
 * .deleting-<uuid> directly inside the styles folder. Runs in the background and never throws.
 */
export async function sweepDeletingStyles(exclude?: Set<string>): Promise<void> {
  try {
    const storage = loadLongformSettings().storageFolder
    if (!storage) return
    const root = join(storage, 'styles')
    let entries: Dirent[]
    try { entries = await readdir(root, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!DELETING_STYLE.test(entry.name) || exclude?.has(entry.name) || !entry.isDirectory()) continue
      const path = join(root, entry.name)
      try {
        const info = lstatSync(path)
        if (!info.isDirectory() || info.isSymbolicLink()) continue
        await rm(path, { recursive: true, maxRetries: 2 })
      } catch (error) {
        logger.warn('longform.style.sweep_failed', { code: (error as NodeJS.ErrnoException).code ?? 'unknown' })
      }
    }
  } catch (error) {
    logger.warn('longform.style.sweep_failed', { message: error instanceof Error ? error.message : 'unknown' })
  }
}

export async function openStyleFolder(name: unknown): Promise<boolean> {
  const folder = styleFolder(name)
  return (await shell.openPath(folder)) === ''
}
