import { createHash, randomUUID } from 'crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync } from 'fs'
import { rename, rm } from 'fs/promises'
import { dirname, join } from 'path'
import { shell } from 'electron'
import { flushFile, writeFlushed } from '../durable-file'
import { readJson, writeJsonAtomic, writeJsonAtomicAsync } from './json-file'
import { loadLongformSettings } from './settings'
import { wavSeconds } from './voice/audio'
import { savedClipAdvice } from './voice/clip-health'
import { authorizeAudio, isWithinDirectory } from '../security'
import { VOICE_LIMITS, type SavedVoice, type VoiceKind, type VoiceUse } from '../../shared/longform-voices'

/**
 * Saved narrator voices in `<storage>/voices/<name>/` (docs/LONGFORM_PLAN.md § 12): ref.wav,
 * ref.txt, voice.json and an optional preview.wav. A voice is copied wherever it is used, so
 * renaming or deleting one never changes a style or a video. Nothing here runs Qwen.
 */

export const VOICE_NAME = /^[a-z0-9-]{1,40}$/
const MAX_VOICES = 200
const MAX_META_BYTES = 64 * 1024
const MAX_TEXT_BYTES = 8 * 1024
const RETRY_CODES = ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']
/** Windows can't make a file or folder with one of these names (as in research.ts and sound-library.ts). */
const RESERVED_NAME = /^(con|prn|aux|nul|com\d|lpt\d)$/i

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

/** Windows refuses for a moment while the page plays the old file; a few tries usually get through. */
async function retry<T>(action: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await action()
    } catch (error) {
      if (attempt >= 8 || !RETRY_CODES.includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      await wait(attempt * 150)
    }
  }
}

function storageFolder(): string {
  const storage = loadLongformSettings().storageFolder
  if (!storage) throw new Error('Choose a storage folder in Long-form Settings first.')
  return storage
}

export function voicesRoot(storage: string): string {
  return join(storage, 'voices')
}

function isPlainFile(path: string): boolean {
  try { return lstatSync(path).isFile() } catch { return false }
}

function playable(path: string, folder: string): string | null {
  if (!isPlainFile(path)) return null
  try { return authorizeAudio(path, folder) } catch { return null }
}

/** The words in a ref.txt, or '' when it is missing, empty or over 8 KB. */
export function readWords(path: string, within: string): string {
  try {
    if (!isWithinDirectory(path, within)) return ''
    const info = lstatSync(path)
    if (!info.isFile() || info.size > MAX_TEXT_BYTES) return ''
    return readFileSync(path, 'utf8').replace(/^\uFEFF/, '').trim()
  } catch {
    return ''
  }
}

function summaryOf(root: string, name: string): SavedVoice {
  const folder = join(root, name)
  const meta = record(readJson(join(folder, 'voice.json'), MAX_META_BYTES, folder))
  const file = playable(join(folder, 'ref.wav'), folder)
  const kind: VoiceKind = meta.kind === 'copied' ? 'copied' : 'designed'
  return {
    name,
    title: cleanText(meta.title, VOICE_LIMITS.title) || name,
    kind,
    file,
    seconds: file ? wavSeconds(file) : null,
    text: readWords(join(folder, 'ref.txt'), folder),
    description: cleanText(meta.description, VOICE_LIMITS.description) || null,
    sourceName: cleanText(meta.sourceName, 200) || null,
    preview: playable(join(folder, 'preview.wav'), folder),
    previewText: cleanText(meta.previewText, VOICE_LIMITS.sentence) || null,
    createdAt: cleanText(meta.createdAt, 40) || null,
    advice: file ? savedClipAdvice(join(folder, 'ref.wav')) : null
  }
}

/** Every saved voice, newest first, with its clips authorized for playback. Empty when no storage folder is set. */
export function voiceLibrary(): SavedVoice[] {
  const storage = loadLongformSettings().storageFolder
  if (!storage) return []
  const root = voicesRoot(storage)
  let names: string[]
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && VOICE_NAME.test(entry.name))
      .map((entry) => entry.name)
      .slice(0, MAX_VOICES)
  } catch {
    return []
  }
  return names.map((name) => summaryOf(root, name))
    .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '') || a.title.localeCompare(b.title))
}

/** The voice's folder, or an error when the name is invalid or no such voice is in the storage folder. */
export function voiceFolder(name: unknown): string {
  if (typeof name !== 'string' || !VOICE_NAME.test(name)) throw new Error('Invalid voice')
  const root = voicesRoot(storageFolder())
  const folder = join(root, name)
  try {
    const info = lstatSync(folder)
    if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(dirname(folder)) !== realpathSync(root)) throw new Error('not a voice')
  } catch {
    throw new Error('That voice is no longer in the voices folder.')
  }
  return folder
}

/** A saved voice that can be copied: its clip and its words must both be there. */
export function usableVoice(name: unknown): { folder: string; use: VoiceUse; text: string; description: string | null; seed: number | null } {
  const folder = voiceFolder(name)
  const text = readWords(join(folder, 'ref.txt'), folder)
  if (!isPlainFile(join(folder, 'ref.wav')) || !text) throw new Error('That voice has no clip or no words (ref.wav, ref.txt), so it can’t be used.')
  const meta = record(readJson(join(folder, 'voice.json'), MAX_META_BYTES, folder))
  const seed = typeof meta.seed === 'number' && Number.isInteger(meta.seed) ? meta.seed : null
  return {
    folder,
    use: { name: name as string, title: cleanText(meta.title, VOICE_LIMITS.title) || (name as string) },
    text,
    description: cleanText(meta.description, VOICE_LIMITS.description) || null,
    seed
  }
}

/**
 * Moves the voice out of the list in one rename, then removes it best effort. A clip still open in
 * the page can stop the rename (nothing changes) or the removal (`.trash-*` is cleared at the next start).
 */
export async function deleteVoice(name: unknown): Promise<SavedVoice[]> {
  const folder = voiceFolder(name)
  const trash = join(dirname(folder), `.trash-${randomUUID()}`)
  try {
    await retry(() => rename(folder, trash))
  } catch {
    throw new Error('The voice couldn’t be deleted because one of its files is in use. Stop the player, then try again.')
  }
  try { rmSync(trash, { recursive: true, force: true, maxRetries: 3 }) } catch { /* cleared at the next start */ }
  return voiceLibrary()
}

export function renameVoice(name: unknown, title: unknown): SavedVoice[] {
  const folder = voiceFolder(name)
  const clean = checkedTitle(title)
  const file = join(folder, 'voice.json')
  writeJsonAtomic(file, { ...record(readJson(file, MAX_META_BYTES, folder)), title: clean })
  return voiceLibrary()
}

export async function openVoicesFolder(): Promise<boolean> {
  const root = voicesRoot(storageFolder())
  mkdirSync(root, { recursive: true })
  return (await shell.openPath(root)) === ''
}

export function checkedTitle(value: unknown): string {
  const title = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  if (!title) throw new Error('Give the voice a name.')
  if (title.length > VOICE_LIMITS.title) throw new Error(`Keep the name under ${VOICE_LIMITS.title} characters.`)
  return title
}

/** The folder a new voice gets under `root`. Exported for tests. */
export function folderNameFor(title: string, root: string): string {
  const slug = title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 34).replace(/-+$/, '') || 'voice'
  // Windows keeps these names for devices; a folder by one can't be made or opened normally (BUG-122).
  const base = RESERVED_NAME.test(slug) ? `voice-${slug}` : slug
  for (let n = 1; n < 1000; n++) {
    const name = n === 1 ? base : `${base}-${n}`
    if (!existsSync(join(root, name))) return name
  }
  throw new Error('Too many voices share this name. Choose another name.')
}

export interface NewVoice {
  title: string
  kind: VoiceKind
  /** The clip to save as ref.wav. */
  clip: string
  text: string
  description: string | null
  seed: number | null
  sourceName: string | null
  preview: { file: string; text: string } | null
}

/** Saves a new voice under a folder named after its title. Written in a hidden folder first, so a voice is whole or not there. */
export async function createVoice(input: NewVoice): Promise<{ name: string; list: SavedVoice[] }> {
  const root = voicesRoot(storageFolder())
  mkdirSync(root, { recursive: true })
  const temp = join(root, `.saving-${randomUUID()}`)
  try {
    mkdirSync(temp)
    copyFileSync(input.clip, join(temp, 'ref.wav'))
    flushFile(join(temp, 'ref.wav'))
    writeFlushed(join(temp, 'ref.txt'), `${input.text}\n`)
    if (input.preview) {
      copyFileSync(input.preview.file, join(temp, 'preview.wav'))
      flushFile(join(temp, 'preview.wav'))
    }
    writeJsonAtomic(join(temp, 'voice.json'), {
      title: input.title,
      kind: input.kind,
      description: input.description,
      seed: input.seed,
      sourceName: input.sourceName,
      previewText: input.preview?.text ?? null,
      language: 'English',
      createdAt: new Date().toISOString()
    })
    const name = folderNameFor(input.title, root)
    // A folder written a moment ago is often held briefly by the virus scanner.
    await retry(() => rename(temp, join(root, name)))
    return { name, list: voiceLibrary() }
  } finally {
    try { rmSync(temp, { recursive: true, force: true }) } catch { /* cleared at the next start */ }
  }
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

/** Hashes of a clip and its words, so a copy whose files don't belong together is noticed. */
function fingerprint(wav: string, words: string): { clipHash: string; wordsHash: string } {
  return { clipHash: sha256(readFileSync(wav)), wordsHash: sha256(words) }
}

/** Copies one file over another through a temp file beside it, so the target is the old file or the new one. */
export async function replaceFile(from: string, to: string): Promise<void> {
  const temp = `${to}.${randomUUID()}.tmp`
  try {
    copyFileSync(from, temp)
    flushFile(temp)
    await retry(() => rename(temp, to))
  } finally {
    try { rmSync(temp, { force: true }) } catch { /* best effort */ }
  }
}

// ---- A video's own saved voice: `<video>/voice/` ------------------------------------------------------

export function videoVoiceFolder(videoFolder: string): string {
  return join(videoFolder, 'voice')
}

export interface VideoVoice extends VoiceUse {
  wav: string
  txt: string
  description: string | null
  /** The clip and words don't match what voice.json recorded: a change of voice didn't finish. */
  broken: boolean
}

/** The saved voice picked for this video, when `<video>/voice/ref.wav` is there. The Voice phase clones it instead of the style's. */
export function videoVoice(videoFolder: string): VideoVoice | null {
  const folder = videoVoiceFolder(videoFolder)
  const wav = join(folder, 'ref.wav')
  if (!isPlainFile(wav)) return null
  const txt = join(folder, 'ref.txt')
  const meta = record(readJson(join(folder, 'voice.json'), MAX_META_BYTES, videoFolder))
  let broken = typeof meta.clipHash !== 'string' || typeof meta.wordsHash !== 'string'
  if (!broken) {
    try {
      const found = fingerprint(wav, readWords(txt, videoFolder))
      broken = found.clipHash !== meta.clipHash || found.wordsHash !== meta.wordsHash
    } catch {
      broken = true
    }
  }
  return {
    name: cleanText(meta.name, 40),
    title: cleanText(meta.title, VOICE_LIMITS.title) || 'a saved voice',
    description: cleanText(meta.description, VOICE_LIMITS.description) || null,
    wav,
    txt,
    broken
  }
}

/**
 * The video's copy is another clip, or has other words, than the saved voice of that name today: it was deleted
 * and made again (BUG-258). False when that voice is gone; there is nothing to change to then.
 */
export function videoVoiceOutdated(voice: VideoVoice, videoFolder: string): boolean {
  if (voice.broken) return false
  try {
    const saved = usableVoice(voice.name)
    const mine = fingerprint(voice.wav, readWords(voice.txt, videoFolder)), theirs = fingerprint(join(saved.folder, 'ref.wav'), saved.text)
    return mine.clipHash !== theirs.clipHash || mine.wordsHash !== theirs.wordsHash
  } catch {
    return false
  }
}

/**
 * Puts a copy of the saved voice in `<video>/voice/`, or removes that copy when `name` is null.
 * The clip goes first (the page may hold it open, and a failure there changes nothing), then the
 * words, and voice.json last with the hashes of both. Until voice.json is written, the files don't
 * match the hashes it holds, so a change that stops halfway is seen as unfinished, never as a voice.
 */
export async function setVideoVoiceFiles(videoFolder: string, name: string | null): Promise<VoiceUse | null> {
  const folder = videoVoiceFolder(videoFolder)
  const workFolder = join(videoFolder, '.work')
  for (const dir of [folder, workFolder]) {
    let stat
    try { stat = lstatSync(dir) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || !isWithinDirectory(dir, videoFolder)) {
      throw new Error('This video’s voice folder goes through a link, so BridgeClip won’t change it.')
    }
  }
  const names = ['ref.wav', 'ref.txt', 'voice.json'] as const
  const folderExisted = existsSync(folder)
  let backupDir: string | null = null
  let started = false
  let restoreFailed = false
  const backedUp = new Set<string>()
  const touched = new Set<string>()
  const snapshotExisting = (): void => {
    if (!folderExisted) return
    const dir = join(workFolder, `voice-backup-${randomUUID()}`)
    for (const file of names) {
      const target = join(folder, file)
      let isFile = false
      try { isFile = lstatSync(target).isFile() } catch { continue }
      if (!isFile) continue
      if (!backupDir) {
        mkdirSync(dir, { recursive: true })
        backupDir = dir
      }
      copyFileSync(target, join(dir, file))
      backedUp.add(file)
    }
  }
  const restoreBackup = async (): Promise<void> => {
    for (const file of names) {
      if (!touched.has(file)) continue
      const target = join(folder, file)
      if (backupDir && backedUp.has(file)) {
        const temp = `${target}.${randomUUID()}.restore`
        try {
          mkdirSync(folder, { recursive: true })
          copyFileSync(join(backupDir, file), temp)
          await retry(() => rename(temp, target))
        } catch {
          restoreFailed = true
        } finally {
          try { rmSync(temp, { force: true }) } catch { /* best effort */ }
        }
      } else {
        await retry(() => rm(target, { force: true })).catch(() => {})
      }
    }
    if (!folderExisted) {
      try { rmdirSync(folder) } catch { /* non-empty or already removed */ }
    }
  }
  try {
    if (name === null) {
      snapshotExisting()
      started = true
      // The clip first: once it is gone the Voice phase no longer sees a saved voice, whatever is left.
      for (const file of names) {
        touched.add(file)
        await retry(() => rm(join(folder, file), { force: true }))
      }
      try { await retry(() => rm(folder, { recursive: true, force: true })) } catch { /* an empty leftover folder means nothing */ }
      return null
    }
    const voice = usableVoice(name)
    const source = join(voice.folder, 'ref.wav')
    const meta = {
      ...record(readJson(join(voice.folder, 'voice.json'), MAX_META_BYTES, voice.folder)),
      name: voice.use.name,
      title: voice.use.title,
      ...fingerprint(source, voice.text)
    }
    snapshotExisting()
    mkdirSync(folder, { recursive: true })
    started = true
    touched.add('ref.wav')
    await replaceFile(source, join(folder, 'ref.wav'))
    touched.add('ref.txt')
    const words = join(folder, `ref.txt.${randomUUID()}.new`)
    try {
      writeFlushed(words, `${voice.text}\n`)
      await retry(() => rename(words, join(folder, 'ref.txt')))
    } finally {
      try { rmSync(words, { force: true }) } catch { /* best effort */ }
    }
    touched.add('voice.json')
    await writeJsonAtomicAsync(join(folder, 'voice.json'), meta)
    return voice.use
  } catch (error) {
    if (started) await restoreBackup()
    throw error
  } finally {
    if (backupDir && !restoreFailed) {
      try { rmSync(backupDir, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  }
}

/** Removes what a lab run, a save or a delete left behind: `.draft`, `.saving-*` and `.trash-*`. */
export function clearVoiceScratch(storage: string, keepDraft: boolean): void {
  const root = voicesRoot(storage)
  let entries: string[]
  try { entries = readdirSync(root) } catch { return }
  for (const entry of entries) {
    if (!entry.startsWith('.saving-') && !entry.startsWith('.trash-') && (keepDraft || entry !== '.draft')) continue
    try { rmSync(join(root, entry), { recursive: true, force: true }) } catch { /* tried again next time */ }
  }
}
