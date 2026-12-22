import { JEV_DOCS_URL, JEV_CONFIDENCE_URL } from '../shared/jev-settings'
import { BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { constants, realpathSync, statSync } from 'fs'
import { open, type FileHandle } from 'fs/promises'
import { extname, isAbsolute, relative, resolve, sep } from 'path'
import { BRIDGEMIND_URL, DISCORD_URL, FREESOUND_KEY_URL, ISSUES_URL, PROVIDER_LINKS, RELEASES_URL, REPO_URL, ZERNIO_LINKS } from '../shared/brand'

export function assertTrustedSender(event: IpcMainInvokeEvent, window: BrowserWindow | null): void {
  if (!window || window.isDestroyed() || event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame) {
    throw new Error('Unauthorized application request')
  }
}

export function isWebUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
  } catch { return false }
}

const externalLinks = new Set([JEV_DOCS_URL, JEV_CONFIDENCE_URL, BRIDGEMIND_URL, DISCORD_URL, ISSUES_URL, RELEASES_URL, REPO_URL, FREESOUND_KEY_URL, ...Object.values(PROVIDER_LINKS), ...Object.values(ZERNIO_LINKS)])
export function isTrustedExternalUrl(value: unknown): value is string {
  return isWebUrl(value) && (externalLinks.has(value) || /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/.test(value))
}

export function isWithinDirectory(path: string, directory: string): boolean {
  try {
    const rel = relative(realpathSync(directory), realpathSync(path))
    return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
  } catch { return false }
}

const mediaExtensions = new Set(['.mp4', '.m4v', '.mkv', '.webm', '.avi', '.mov', '.flv', '.jpg', '.jpeg', '.png', '.webp'])
/** Whether a path has one of the file types authorizeMedia accepts. */
export function hasMediaExtension(path: string): boolean {
  return mediaExtensions.has(extname(path).toLowerCase())
}
/** Which file a path named when it was picked. BigInts: a Windows file index does not fit a Number, so two files could seem to be one (BUG-060). */
interface FileId { dev: bigint; ino: bigint }
const selectedMedia = new Map<string, FileId>()
export function authorizeMedia(path: string): string {
  const canonical = realpathSync(path)
  const file = statSync(canonical, { bigint: true })
  if (!mediaExtensions.has(extname(canonical).toLowerCase()) || !file.isFile()) {
    throw new Error('Choose a supported media file')
  }
  selectedMedia.set(canonical, { dev: file.dev, ino: file.ino })
  return canonical
}
export function assertMediaPath(path: unknown, outputDirectory: string): asserts path is string {
  if (typeof path !== 'string' || !isAbsolute(path) || !mediaExtensions.has(extname(path).toLowerCase())) {
    throw new Error('Invalid media path')
  }
  const canonical = realpathSync(path)
  const file = statSync(canonical, { bigint: true })
  const selected = selectedMedia.get(canonical)
  const isSelectedFile = selected?.dev === file.dev && selected.ino === file.ino
  if (!mediaExtensions.has(extname(canonical).toLowerCase()) || !file.isFile() || (!isSelectedFile && !isWithinDirectory(canonical, outputDirectory))) {
    throw new Error('Media file is outside the library')
  }
}

const MAX_CHAT_FILE_BYTES = 2 * 1024 ** 3
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isChatFileName = (path: string): boolean => /\.json(\.gz)?$/i.test(path)
const selectedChats = new Map<string, FileId>()
/** A Twitch chat file chosen in the native picker; a renderer-supplied path cannot grant access. */
export function authorizeChatFile(path: string): string {
  const canonical = realpathSync(path)
  const file = statSync(canonical, { bigint: true })
  if (!isChatFileName(canonical) || !file.isFile() || file.size > MAX_CHAT_FILE_BYTES) {
    throw new Error('Choose a TwitchDownloader chat .json or .json.gz file of 2 GB or less')
  }
  selectedChats.set(canonical, { dev: file.dev, ino: file.ino })
  return canonical
}
/** A chat file picked this session, or an earlier run's copy inside the library (Run again, Continue). */
export function assertChatFile(path: unknown, outputDirectory: string): string {
  if (typeof path !== 'string' || !isAbsolute(path) || !isChatFileName(path)) throw new Error('Invalid chat file')
  const canonical = realpathSync(path)
  const file = statSync(canonical, { bigint: true })
  const selected = selectedChats.get(canonical)
  const isSelectedFile = selected?.dev === file.dev && selected.ino === file.ino
  // Only <library>/<run id>/chat.json(.gz), the copy job start makes.
  let parts: string[] = []
  try { parts = relative(realpathSync(outputDirectory), canonical).split(sep) } catch { /* No library folder yet. */ }
  const isRunCopy = parts.length === 2 && RUN_ID.test(parts[0]) && ['chat.json', 'chat.json.gz'].includes(parts[1])
  if (!file.isFile() || file.size > MAX_CHAT_FILE_BYTES || !(isSelectedFile || isRunCopy)) throw new Error('Choose the chat file again')
  return canonical
}

/** Open the authorized inode once so a later path replacement cannot change the bytes we read. */
export async function openAuthorizedMedia(path: string, outputDirectory: string): Promise<{ handle: FileHandle; size: number; canonical: string }> {
  assertMediaPath(path, outputDirectory)
  const canonical = realpathSync(path)
  const handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = await handle.stat({ bigint: true })
    const currentPath = realpathSync(canonical)
    const current = statSync(currentPath, { bigint: true })
    assertMediaPath(currentPath, outputDirectory)
    if (!opened.isFile() || currentPath !== canonical || opened.dev !== current.dev || opened.ino !== current.ino) {
      throw new Error('Media changed while opening')
    }
    return { handle, size: Number(opened.size), canonical }
  } catch (error) {
    await handle.close()
    throw error
  }
}

/**
 * Long-form files the main process chose to show: audio (narration, sound effects, music) and
 * images (styles, generated pictures), for viewing only. They are never job inputs and never go
 * through openAuthorizedMedia: only the local-file handler calls openAuthorizedAudio, which serves
 * a file authorized here, still the same file and still inside the folder it was authorized for.
 * The map is its own and keeps the last MAX_AUDIO files.
 */
const audioExtensions = new Set(['.wav', '.mp3', '.m4a', '.ogg', '.flac'])
const longformImageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const longformVideoExtensions = new Set(['.mp4', '.webm'])
// Big enough for a whole library page (every style's images and voices) at once; each entry is tiny.
const MAX_AUDIO = 5000
const selectedAudio = new Map<string, FileId & { folders: string[] }>()
export function isAudioPath(path: string): boolean {
  return audioExtensions.has(extname(path).toLowerCase())
}
function isLongformFile(path: string): boolean {
  const extension = extname(path).toLowerCase()
  return isAudioPath(path) || longformImageExtensions.has(extension) || longformVideoExtensions.has(extension)
}
function authorizeLongformFile(path: string, folders: string | string[], kind: (path: string) => boolean): string {
  const canonical = realpathSync(path)
  const file = statSync(canonical, { bigint: true })
  if (!kind(canonical) || !file.isFile()) throw new Error('Not a supported file')
  const allowed = (Array.isArray(folders) ? folders : [folders]).filter((folder) => isWithinDirectory(canonical, folder))
  if (!allowed.length) throw new Error('The file is outside its Long-form folder')
  selectedAudio.delete(canonical)
  selectedAudio.set(canonical, { dev: file.dev, ino: file.ino, folders: allowed })
  while (selectedAudio.size > MAX_AUDIO) selectedAudio.delete(selectedAudio.keys().next().value as string)
  return canonical
}
/** The file's real path, authorized for playback when it lies inside one of the folders. */
export function authorizeAudio(path: string, folders: string | string[]): string {
  return authorizeLongformFile(path, folders, isAudioPath)
}
/** The same for a Long-form image (.png, .jpg, .webp) shown on a page. */
export function authorizeImage(path: string, folders: string | string[]): string {
  return authorizeLongformFile(path, folders, (file) => longformImageExtensions.has(extname(file).toLowerCase()))
}
/** The same for a Long-form render (.mp4, .webm): a chapter or the final video. */
export function authorizeVideo(path: string, folders: string | string[]): string {
  return authorizeLongformFile(path, folders, (file) => longformVideoExtensions.has(extname(file).toLowerCase()))
}
/** True when this exact file was authorized for Long-form, so the local-file handler serves it from here. */
export function isLongformAuthorized(path: string): boolean {
  // The extension first: no filesystem lookup (or network share lookup) for a path that can't be one.
  if (!isLongformFile(path)) return false
  try {
    return isAbsolute(path) && selectedAudio.has(realpathSync(path))
  } catch {
    return false
  }
}
/**
 * True when this file is one Long-form authorised, checked as strictly as when it is served (the same
 * file, still in its folder). Show in folder uses it for finished videos outside the Library (BUG-100).
 */
export function longformFileAuthorized(path: unknown): boolean {
  try {
    assertAuthorizedAudio(path)
    return true
  } catch {
    return false
  }
}
function assertAuthorizedAudio(path: unknown): asserts path is string {
  if (typeof path !== 'string' || !isAbsolute(path) || !isLongformFile(path)) throw new Error('Invalid media path')
  const canonical = realpathSync(path)
  const file = statSync(canonical, { bigint: true })
  const selected = selectedAudio.get(canonical)
  if (!isLongformFile(canonical) || !file.isFile() || !selected || selected.dev !== file.dev || selected.ino !== file.ino ||
      !selected.folders.some((folder) => isWithinDirectory(canonical, folder))) {
    throw new Error('File was not authorized')
  }
}
export async function openAuthorizedAudio(path: string): Promise<{ handle: FileHandle; size: number; canonical: string }> {
  assertAuthorizedAudio(path)
  const canonical = realpathSync(path)
  const handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const opened = await handle.stat({ bigint: true })
    const currentPath = realpathSync(canonical)
    const current = statSync(currentPath, { bigint: true })
    assertAuthorizedAudio(currentPath)
    if (!opened.isFile() || currentPath !== canonical || opened.dev !== current.dev || opened.ino !== current.ino) {
      throw new Error('Media changed while opening')
    }
    return { handle, size: Number(opened.size), canonical }
  } catch (error) {
    await handle.close()
    throw error
  }
}
export function assertAbsolutePath(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || !isAbsolute(resolve(value)) || !isAbsolute(value)) {
    throw new Error('An absolute path is required')
  }
}
