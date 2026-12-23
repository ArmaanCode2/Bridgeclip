import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync, unlinkSync } from 'fs'
import { basename, extname, join } from 'path'
import { randomUUID } from 'crypto'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { dialog, shell, type BrowserWindow, type OpenDialogOptions } from 'electron'
import { flushFile } from '../durable-file'
import { errorSummary, logger } from '../logger'
import { authorizeAudio, isAudioPath } from '../security'
import { resolveBinary } from '../tools'
import { BPM_MAX, BPM_MIN } from '../../shared/longform-look'
import type { FreesoundMusicPage, FreesoundResult, LibrarySound, MusicEdit, MusicMood, MusicTrack, SoundLibraryView, StarterMusic } from '../../shared/longform-look'
import { cachePreview, downloadSound, FreesoundError, safeKindFolder, searchSounds, withIndexLock, type SoundSummary } from './freesound'
import { readJson, writeJsonAtomic } from './json-file'
import { runnerSnapshot } from './runner'
import { loadLongformSettings, longformDataFolder } from './settings'

/**
 * The shared sound library (`<storage>/library`): sound effects from Freesound (CC0 only) and the
 * user's own music. The index files are the skill's (contract § 7), so unknown fields in an entry
 * are kept when BridgeClip rewrites one. Names only come from the renderer, never paths, and every
 * file it can play is authorized with the library folder as its only allowed place.
 */

const execFileAsync = promisify(execFile)

const MAX_MUSIC_BYTES = 200 * 1024 * 1024
const MAX_MUSIC_PICKED = 50
const MAX_TEXT = 200
const MAX_MOOD_TAGS = 12
const MAX_MOOD_LENGTH = 30
const MAX_PROBLEMS = 12
const ENTRY_ID = /^[\w.-]{1,60}$/
const RESERVED_NAME = /^(con|prn|aux|nul|com\d|lpt\d)$/i
const MUSIC_EXTENSIONS = ['mp3', 'wav', 'm4a', 'ogg', 'flac']
const activeMusicClaims = new Set<string>()
const STALE_PLACEHOLDER_MS = 5 * 60 * 1000
const NO_STORAGE = 'Choose the Long-form storage folder in Long-form Settings first.'
const NO_KEY = 'Enter your Freesound key in Long-form Settings → Freesound.'
const UNREADABLE_KEY = 'Your saved Freesound key couldn’t be unlocked on this computer. Unlock your keychain, or replace or remove it in Long-form Settings → Freesound.'
const MUSIC_EDIT_FIELDS = ['title', 'author', 'source', 'license', 'mood', 'bpm']

type Kind = 'sfx' | 'music'
type Raw = Record<string, unknown>

// ---- Small checks ----------------------------------------------------------------------------------

function record(value: unknown): Raw | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : null
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\p{Cc}/gu, ' ').trim().slice(0, max) : ''
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function textList(value: unknown, count: number, max: number): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string').map((item) => cleanText(item, max)).filter(Boolean).slice(0, count) : []
}

/** A plain file name inside a library folder: no folder part, no characters Windows refuses. */
export function safeFileName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TEXT) return null
  if (value !== basename(value) || value === '.' || value === '..' || /[\\/:*?"<>|\p{Cc}]/u.test(value)) return null
  return value
}

function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

function stemOf(file: string): string {
  return file.slice(0, file.length - extname(file).length)
}

function addProblem(problems: string[], text: string): void {
  if (problems.length < MAX_PROBLEMS) problems.push(text)
  else if (problems.length === MAX_PROBLEMS) problems.push('There are more problems than are listed here.')
}

// ---- Folders and index files -------------------------------------------------------------------------

function storageFolder(): string {
  const folder = loadLongformSettings().storageFolder
  if (!folder) throw new Error(NO_STORAGE)
  return folder
}

function libraryFolder(storage: string): string {
  return join(storage, 'library')
}

/**
 * Opens `<storage>/library` in the file manager. Its own call because the general open-path channel only
 * accepts media files outside the Clips output folder (BUG-101). Made first when it isn't there yet.
 */
export async function openSoundLibraryFolder(): Promise<boolean> {
  const library = libraryFolder(storageFolder())
  mkdirSync(library, { recursive: true })
  return (await shell.openPath(library)) === ''
}

function kindFolder(storage: string, kind: Kind): string {
  return join(libraryFolder(storage), kind)
}

function indexPath(storage: string, kind: Kind): string {
  return join(kindFolder(storage, kind), 'index.json')
}

/** The index file inside the checked, real kind folder: the one place a change may read, write or lock. */
function indexFileForWrite(storage: string, kind: Kind): string {
  return join(safeKindFolder(storage, kind), 'index.json')
}

/** For showing the library: a missing index is an empty list, an unreadable one is a problem. */
function readIndexForView(storage: string, kind: Kind, problems: string[]): unknown[] {
  const path = indexPath(storage, kind)
  if (!existsSync(path)) return []
  const parsed = readJson(path)
  if (!Array.isArray(parsed)) {
    addProblem(problems, `library/${kind}/index.json can’t be read (it may be damaged), so its ${kind === 'sfx' ? 'sounds' : 'tracks'} are not listed.`)
    return []
  }
  return parsed
}

/** For changing the library: an unreadable index is never replaced, because that would drop every entry. */
function readIndexForWrite(storage: string, kind: Kind): unknown[] {
  const path = indexFileForWrite(storage, kind)
  if (!existsSync(path)) return []
  const parsed = readJson(path)
  if (!Array.isArray(parsed)) {
    throw new Error(`library/${kind}/index.json can’t be read, so it was left alone. Fix or remove that file, then try again.`)
  }
  return parsed
}

function writeIndex(storage: string, kind: Kind, entries: unknown[]): void {
  writeJsonAtomic(indexFileForWrite(storage, kind), entries)
}

function authorized(path: string, folder: string): string | null {
  try {
    return authorizeAudio(path, folder)
  } catch {
    return null
  }
}

// ---- Reading the library ------------------------------------------------------------------------------

interface SfxEntry {
  file: string
  sound: Omit<LibrarySound, 'file'>
}

function parseSfx(raw: unknown): SfxEntry | null {
  const entry = record(raw)
  if (!entry) return null
  const file = safeFileName(entry.file)
  if (!file || !isAudioPath(file)) return null
  const id = typeof entry.id === 'string' && ENTRY_ID.test(entry.id) ? entry.id : stemOf(file)
  const duration = numberOrNull(entry.duration)
  return {
    file,
    sound: {
      id,
      name: cleanText(entry.name, MAX_TEXT) || file,
      tags: textList(entry.tags, 30, 40),
      duration: duration !== null && duration >= 0 ? duration : null,
      license: cleanText(entry.license, MAX_TEXT) || 'unknown',
      author: cleanText(entry.author, MAX_TEXT),
      source: cleanText(entry.source, 500),
      query: cleanText(entry.query, MAX_TEXT),
      addedAt: cleanText(entry.addedAt, 40) || null
    }
  }
}

interface MusicEntry {
  file: string
  track: Omit<MusicTrack, 'file'>
}

function parseMusic(raw: unknown): MusicEntry | null {
  const entry = record(raw)
  if (!entry) return null
  const file = safeFileName(entry.file)
  if (!file || !isAudioPath(file)) return null
  const bpm = numberOrNull(entry.bpm)
  const duration = numberOrNull(entry.duration)
  return {
    file,
    track: {
      name: file,
      title: cleanText(entry.title, MAX_TEXT) || titleFromFile(file),
      author: cleanText(entry.author, MAX_TEXT),
      source: cleanText(entry.source, 500),
      license: cleanText(entry.license, MAX_TEXT) || 'unknown',
      mood: textList(entry.mood, MAX_MOOD_TAGS, MAX_MOOD_LENGTH),
      bpm: bpm !== null && bpm >= BPM_MIN && bpm <= BPM_MAX ? bpm : null,
      duration: duration !== null && duration >= 0 ? duration : null
    }
  }
}

function titleFromFile(file: string): string {
  return cleanText(stemOf(file).replace(/_+/g, ' ').replace(/\s+/g, ' '), MAX_TEXT) || file
}

function isPlainFile(path: string): boolean {
  try {
    const info = lstatSync(path)
    return info.isFile() && !info.isSymbolicLink()
  } catch {
    return false
  }
}

/** Audio files in library/music that no index entry lists. */
function untrackedMusic(folder: string, listed: Set<string>): string[] {
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter((item) => {
        if (!item.isFile() || !isAudioPath(item.name) || listed.has(item.name.toLowerCase())) return false
        try {
          const info = lstatSync(join(folder, item.name))
          return info.isFile() && !info.isSymbolicLink() && info.size > 0
        } catch {
          return false
        }
      })
      .map((item) => item.name)
      .sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

function emptyView(problems: string[], freesoundKeySaved: boolean, folder = '', freesoundKeyUnreadable = false): SoundLibraryView {
  return { folder, sfx: [], music: [], freesoundKeySaved, freesoundKeyUnreadable, problems }
}

export function soundLibraryView(): SoundLibraryView {
  let storage: string
  let keySaved: boolean
  let keyUnreadable: boolean
  try {
    const settings = loadLongformSettings()
    storage = settings.storageFolder
    keySaved = settings.freesoundKey.length > 0
    keyUnreadable = settings.freesoundKeyUnreadable
  } catch (error) {
    return emptyView([error instanceof Error ? error.message : 'Could not read the Long-form settings.'], false)
  }
  const problems: string[] = []
  if (keyUnreadable) addProblem(problems, UNREADABLE_KEY)
  if (!storage) return emptyView([...problems, NO_STORAGE], keySaved, '', keyUnreadable)

  const library = libraryFolder(storage)
  const sfx: LibrarySound[] = []
  const seenSfx = new Set<string>()
  for (const raw of readIndexForView(storage, 'sfx', problems)) {
    const entry = parseSfx(raw)
    if (!entry || seenSfx.has(entry.file.toLowerCase())) continue
    seenSfx.add(entry.file.toLowerCase())
    const path = join(kindFolder(storage, 'sfx'), entry.file)
    const file = existsSync(path) ? authorized(path, library) : null
    if (!file) addProblem(problems, `The sound file ${entry.file} is missing from library/sfx, so “${entry.sound.name}” can’t be played.`)
    sfx.push({ ...entry.sound, file })
  }

  const musicFolder = kindFolder(storage, 'music')
  const music: MusicTrack[] = []
  const seenMusic = new Set<string>()
  for (const raw of readIndexForView(storage, 'music', problems)) {
    const entry = parseMusic(raw)
    if (!entry || seenMusic.has(entry.file.toLowerCase())) continue
    seenMusic.add(entry.file.toLowerCase())
    const path = join(musicFolder, entry.file)
    const file = existsSync(path) ? authorized(path, library) : null
    if (!file) addProblem(problems, `The music file ${entry.file} is missing from library/music, so “${entry.track.title}” can’t be played.`)
    music.push({ ...entry.track, file })
  }
  for (const name of untrackedMusic(musicFolder, seenMusic)) {
    music.push({
      name, file: authorized(join(musicFolder, name), library), title: titleFromFile(name), author: '', source: '',
      license: 'unknown', mood: [], bpm: null, duration: null
    })
  }
  return { folder: library, sfx, music, freesoundKeySaved: keySaved, freesoundKeyUnreadable: keyUnreadable, problems }
}

/** For a video's sound view: library names by file stem, without authorizing any file. */
export function libraryNames(): { sfx: Map<string, string>; music: Map<string, string> } {
  const names = { sfx: new Map<string, string>(), music: new Map<string, string>() }
  let storage = ''
  try { storage = loadLongformSettings().storageFolder } catch { /* no names then */ }
  if (!storage) return names
  const ignored: string[] = []
  for (const raw of readIndexForView(storage, 'sfx', ignored)) {
    const entry = parseSfx(raw)
    if (entry) names.sfx.set(stemOf(entry.file).toLowerCase(), entry.sound.name)
  }
  for (const raw of readIndexForView(storage, 'music', ignored)) {
    const entry = parseMusic(raw)
    if (entry) names.music.set(stemOf(entry.file).toLowerCase(), entry.track.title)
  }
  return names
}

// ---- Freesound ---------------------------------------------------------------------------------------

function seconds(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 3600) {
    throw new Error(`${label} must be a number of seconds between 0 and 3600.`)
  }
  return value
}

function inLibraryIds(storage: string, kinds: ('sfx' | 'music')[] = ['sfx', 'music']): Set<string> {
  const ids = new Set<string>()
  if (!storage) return ids
  const ignored: string[] = []
  if (kinds.includes('sfx')) for (const raw of readIndexForView(storage, 'sfx', ignored)) {
    const entry = parseSfx(raw)
    if (entry) {
      ids.add(entry.sound.id)
      ids.add(stemOf(entry.file))
    }
  }
  for (const raw of readIndexForView(storage, 'music', ignored)) {
    const entry = parseMusic(raw)
    if (entry) ids.add(stemOf(entry.file))
  }
  return ids
}

/** Moods the page offers for music, with the words Freesound is searched for. */
const MOODS: Record<MusicMood, string> = {
  mystery: 'mystery ambient', calm: 'calm ambient', tense: 'suspense tension', funny: 'funny comedy',
  curious: 'curious playful', happy: 'happy upbeat', sad: 'sad piano', epic: 'epic cinematic'
}
/** Shorter pieces repeat too often under a video; longer ones are over the 20 MB a download may have. */
const MUSIC_SECONDS = { min: 30, max: 480 }
const STARTER_PER_MOOD = 2
const MAX_PREVIEWS = 40

const isMood = (value: unknown): value is MusicMood => typeof value === 'string' && Object.hasOwn(MOODS, value)

function checkedKey(): { storage: string } {
  const settings = loadLongformSettings()
  if (settings.freesoundKeyUnreadable) throw new Error(UNREADABLE_KEY)
  if (!settings.freesoundKey) throw new Error(NO_KEY)
  return { storage: storageFolder() }
}

const asResult = (sound: SoundSummary, known: Set<string>): FreesoundResult => ({
  id: sound.id, name: sound.name, duration: sound.duration, tags: sound.tags, author: sound.author, url: sound.url, license: sound.license,
  inLibrary: known.has(`fs-${sound.id}`)
})

/** Free music on Freesound, by mood or in the person's own words, 15 at a time. */
export async function searchFreesoundMusic(raw: unknown): Promise<FreesoundMusicPage> {
  const value = record(raw)
  const mood = isMood(value?.mood) ? value.mood : null
  const text = mood ? MOODS[mood] : cleanText(value?.query, 100)
  if (!text) throw new Error('Type a search of 1–100 characters, or pick a mood.')
  const page = numberOrNull(value?.page) ?? 1
  if (!Number.isInteger(page) || page < 1 || page > 100) throw new Error('Invalid page')
  const { storage } = checkedKey()
  const search = { query: text, minDuration: MUSIC_SECONDS.min, maxDuration: MUSIC_SECONDS.max, limit: 15, page }
  let broad = value?.broad === true && page > 1
  let found = await searchSounds(broad ? search : { ...search, tag: 'music' })
  if (page === 1 && found.count === 0) {
    // Words nobody tagged as music: everything long enough is better than nothing.
    broad = true
    found = await searchSounds(search)
  }
  const known = inLibraryIds(storage, ['music'])
  return { results: found.results.map((sound) => asResult(sound, known)), count: found.count, page, broad }
}

/** Fetches a sound's preview so it can be heard before it is added. Only the last few are kept. */
export async function listenFreesound(id: unknown): Promise<string> {
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new Error('That is not a Freesound sound number.')
  checkedKey()
  const folder = join(longformDataFolder(), 'freesound-previews')
  const file = await cachePreview(id, folder)
  try {
    const old = readdirSync(folder).filter((name) => /^fs-\d+\.mp3$/.test(name)).map((name) => ({ path: join(folder, name), time: statSync(join(folder, name)).mtimeMs }))
      .sort((a, b) => b.time - a.time).slice(MAX_PREVIEWS)
    for (const { path } of old) if (path !== file) rmSync(path, { force: true })
  } catch { /* the next one tries again */ }
  return authorizeAudio(file, folder)
}

let fillingStarter = false

/**
 * A first set of music: for each mood, the most downloaded of Freesound's best matches the library doesn't
 * have. Stops at the first limit or lost connection and keeps what it added.
 */
const SOUND_ADDS = 'A video’s Sound phase is running, and it may add to the library too. Add the starter set when it has finished.'
/** That task writes the library's lists itself, so many adds beside it could lose one of its sounds. */
const soundRuns = (): boolean => runnerSnapshot().running.some((run) => run.phaseId === 'sound')

export async function addStarterMusic(): Promise<StarterMusic> {
  const { storage } = checkedKey()
  if (fillingStarter) throw new Error('The starter set is already being added.')
  if (soundRuns()) throw new Error(SOUND_ADDS)
  fillingStarter = true
  let added = 0
  let problem: string | null = null
  try {
    for (const mood of Object.keys(MOODS) as MusicMood[]) {
      let taken = soundLibraryView().music.filter((track) => track.mood.some((word) => word.toLowerCase() === mood)).length
      if (taken >= STARTER_PER_MOOD) continue
      const found = await searchSounds({ query: MOODS[mood], tag: 'music', minDuration: MUSIC_SECONDS.min, maxDuration: MUSIC_SECONDS.max, limit: 15 })
      const known = inLibraryIds(storage, ['music'])
      const best = found.results.filter((sound) => !known.has(`fs-${sound.id}`)).sort((a, b) => b.downloads * (b.rating || 2.5) - a.downloads * (a.rating || 2.5))
      for (const sound of best) {
        if (taken >= STARTER_PER_MOOD) break
        if (soundRuns()) throw new Error(SOUND_ADDS)
        try {
          await downloadSound({ id: sound.id, kind: 'music', mood: [mood], storageFolder: storage })
          taken++
          added++
        } catch (error) {
          // One unusable sound is skipped; anything else (the key, a limit, no connection, the library's files) would fail for every sound.
          if (!(error instanceof FreesoundError) || !error.thisSound) throw error
        }
      }
    }
  } catch (error) {
    if (!added) throw error
    problem = error instanceof Error ? error.message : 'Freesound stopped answering.'
  } finally {
    fillingStarter = false
  }
  return { library: soundLibraryView(), added, problem }
}

export async function searchLibraryFreesound(query: unknown, minDuration: unknown, maxDuration: unknown): Promise<FreesoundResult[]> {
  const text = typeof query === 'string' ? query.replace(/\p{Cc}/gu, ' ').trim() : ''
  if (text.length < 1 || text.length > 100) throw new Error('Type a search of 1–100 characters.')
  const min = seconds(minDuration, 'The shortest length')
  const max = seconds(maxDuration, 'The longest length')
  if (min !== undefined && max !== undefined && max < min) throw new Error('The longest length can’t be shorter than the shortest.')
  const settings = loadLongformSettings()
  if (settings.freesoundKeyUnreadable) throw new Error(UNREADABLE_KEY)
  if (!settings.freesoundKey) throw new Error(NO_KEY)

  const found = await searchSounds({ query: text, minDuration: min, maxDuration: max, limit: 15 })
  const known = inLibraryIds(settings.storageFolder)
  return found.results.map((sound) => asResult(sound, known))
}

function checkedKind(kind: unknown): Kind {
  if (kind !== 'sfx' && kind !== 'music') throw new Error('Choose sound effects or music.')
  return kind
}

export async function addFreesound(id: unknown, kind: unknown, mood?: unknown): Promise<SoundLibraryView> {
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new Error('That is not a Freesound sound number.')
  const checked = checkedKind(kind)
  const storage = storageFolder()
  const settings = loadLongformSettings()
  if (settings.freesoundKeyUnreadable) throw new Error(UNREADABLE_KEY)
  if (!settings.freesoundKey) throw new Error(NO_KEY)
  await downloadSound({ id, kind: checked, mood: isMood(mood) ? [mood] : undefined, storageFolder: storage })
  return soundLibraryView()
}

// ---- The user's music -----------------------------------------------------------------------------------

async function probeDuration(path: string): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(resolveBinary('ffprobe'), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', path], {
      timeout: 10_000, maxBuffer: 64 * 1024, windowsHide: true
    })
    const value = Number.parseFloat(stdout.trim())
    return Number.isFinite(value) && value > 0 ? Math.round(value * 1000) / 1000 : null
  } catch {
    return null
  }
}

/** A name that is safe on Windows and in the index: letters, digits and a few marks, never starting with a dot or dash. */
function cleanFileName(base: string): string {
  const ext = extname(base).toLowerCase()
  let stem = base.slice(0, base.length - extname(base).length)
    .replace(/[^\p{L}\p{N} ._()+&'-]+/gu, '-')
    .replace(/^[\s.-]+|[\s.]+$/g, '')
    .slice(0, 80)
    .trim()
  if (!stem) stem = 'track'
  else if (RESERVED_NAME.test(stem)) stem = `track-${stem}`
  return `${stem}${ext}`
}

function uniqueName(folder: string, wanted: string, taken: Set<string>): string {
  const ext = extname(wanted)
  const stem = stemOf(wanted)
  for (let number = 1; number <= 99; number += 1) {
    const candidate = number === 1 ? wanted : `${stem} (${number})${ext}`
    if (!taken.has(candidate.toLowerCase()) && !existsSync(join(folder, candidate))) return candidate
  }
  throw new Error(`There are too many tracks named “${wanted}” in the library. Rename the file, then add it again.`)
}

function checkedSource(path: unknown): { path: string; size: number } {
  if (typeof path !== 'string') throw new Error('Choose music files with the file picker.')
  const name = basename(path)
  const ext = extname(name).slice(1).toLowerCase()
  if (!MUSIC_EXTENSIONS.includes(ext)) throw new Error(`“${name}” is not a music file. Add MP3, WAV, M4A, OGG or FLAC files.`)
  let info
  try { info = statSync(path) } catch { throw new Error(`“${name}” could not be read. Pick it again.`) }
  if (!info.isFile()) throw new Error(`“${name}” is a folder, not a file.`)
  if (info.size === 0) throw new Error(`“${name}” is empty.`)
  if (info.size > MAX_MUSIC_BYTES) throw new Error(`“${name}” is over 200 MB. Add a smaller file.`)
  return { path, size: info.size }
}

/** Copies (never links) the picked files into library/music and lists them with the license “unknown”. Null when cancelled. */
export async function addMusic(window: BrowserWindow | null): Promise<SoundLibraryView | null> {
  const storage = storageFolder()
  const options: OpenDialogOptions = {
    title: 'Add music to the library',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Music', extensions: MUSIC_EXTENSIONS }]
  }
  const picked = window && !window.isDestroyed() ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
  if (picked.canceled || picked.filePaths.length === 0) return null
  if (picked.filePaths.length > MAX_MUSIC_PICKED) throw new Error(`Add up to ${MAX_MUSIC_PICKED} tracks at a time.`)
  const sources = picked.filePaths.map(checkedSource)

  const folder = safeKindFolder(storage, 'music')
  const indexPath = indexFileForWrite(storage, 'music')
  const added: Raw[] = []
  let primaryError: unknown = null
  try {
    for (const source of sources) {
      const base = basename(source.path)
      const wanted = cleanFileName(base)
      // Atomically claim a unique filename placeholder under the index lock so concurrent imports never collide.
      const name = await withIndexLock(indexPath, () => {
        const taken = new Set<string>()
        for (const raw of readIndexForWrite(storage, 'music')) {
          const file = record(raw)?.file
          if (typeof file === 'string') taken.add(file.toLowerCase())
        }
        // Clear stale 0-byte placeholders left by a crashed import (never active in-process claims).
        const now = Date.now()
        try {
          for (const item of readdirSync(folder, { withFileTypes: true })) {
            if (!item.isFile() || !isAudioPath(item.name) || taken.has(item.name.toLowerCase())) continue
            const p = join(folder, item.name)
            if (activeMusicClaims.has(p.toLowerCase())) continue
            try {
              const info = lstatSync(p)
              if (info.isFile() && !info.isSymbolicLink() && info.size === 0 && now - info.mtimeMs > STALE_PLACEHOLDER_MS) {
                rmSync(p, { force: true })
              }
            } catch { /* best effort */ }
          }
        } catch { /* folder may be empty */ }
        for (;;) {
          const candidate = uniqueName(folder, wanted, taken)
          taken.add(candidate.toLowerCase())
          const target = join(folder, candidate)
          try {
            const fd = openSync(target, 'wx')
            try { closeSync(fd) } catch (closeError) {
              try { rmSync(target, { force: true }) } catch { /* best effort */ }
              throw closeError
            }
            activeMusicClaims.add(target.toLowerCase())
            return candidate
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') continue
            throw error
          }
        }
      })
      const target = join(folder, name)
      const temp = `${target}.${randomUUID()}.tmp`
      try {
        copyFileSync(source.path, temp)
        flushFile(temp)
        for (let attempt = 1; ; attempt++) {
          try {
            renameSync(temp, target)
            break
          } catch (renameError) {
            const code = (renameError as NodeJS.ErrnoException)?.code ?? ''
            if (attempt >= 5 || !['EBUSY', 'EPERM', 'EACCES'].includes(code)) throw renameError
            await new Promise((resolve) => setTimeout(resolve, attempt * 100))
          }
        }
      } catch (error) {
        try { rmSync(temp, { force: true }) } catch { /* best effort */ }
        try { rmSync(target, { force: true }) } catch (rmError) { logger.warn('longform.sound.placeholder_cleanup_failed', errorSummary(rmError)) }
        throw new Error(`“${base}” could not be copied into the library (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`, { cause: error })
      } finally {
        activeMusicClaims.delete(target.toLowerCase())
      }
      added.push({
        file: name, title: titleFromFile(name), author: '', source: '', license: 'unknown',
        mood: [], bpm: null, duration: await probeDuration(target)
      })
    }
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    // Probing is slow, so the index is read and written in one step here, after it: nothing another change wrote meanwhile is lost.
    if (added.length > 0) {
      const commit = withIndexLock(indexPath, () => {
        const existing = readIndexForWrite(storage, 'music')
        const existingNames = new Set(existing.map((raw) => String(record(raw)?.file ?? '').toLowerCase()))
        const valid = added.filter((entry) => {
          const file = String(entry.file)
          const path = join(folder, file)
          try {
            return !existingNames.has(file.toLowerCase()) && lstatSync(path).isFile()
          } catch {
            return false
          }
        })
        if (valid.length > 0) writeIndex(storage, 'music', [...existing, ...valid])
      })
      if (primaryError !== null) await commit.catch((err) => logger.warn('longform.sound.commit_failed', errorSummary(err)))
      else await commit
    }
  }
  return soundLibraryView()
}

function checkedMusicEdit(raw: unknown): MusicEdit {
  const edit = record(raw)
  if (!edit) throw new Error('Invalid track details.')
  for (const key of Object.keys(edit)) {
    if (!MUSIC_EDIT_FIELDS.includes(key)) throw new Error(`“${key}” is not something a track can change.`)
  }
  const result: MusicEdit = {}
  const text = (key: 'title' | 'author' | 'source' | 'license', label: string): void => {
    const value = edit[key]
    if (value === undefined) return
    if (typeof value !== 'string' || value.length > MAX_TEXT) throw new Error(`The ${label} can be up to ${MAX_TEXT} characters.`)
    result[key] = value.replace(/\p{Cc}/gu, ' ').trim()
  }
  text('title', 'title')
  text('author', 'author')
  text('source', 'source')
  text('license', 'license')
  if (result.title === '') throw new Error('Give the track a title.')
  if (result.license === '') result.license = 'unknown'
  if (edit.mood !== undefined) {
    if (!Array.isArray(edit.mood)) throw new Error('The mood tags must be a list.')
    const mood: string[] = []
    for (const tag of edit.mood) {
      const value = typeof tag === 'string' ? tag.replace(/\p{Cc}/gu, ' ').trim() : null
      if (value === null || value.length > MAX_MOOD_LENGTH) throw new Error(`Each mood tag can be up to ${MAX_MOOD_LENGTH} characters.`)
      if (value && !mood.some((existing) => sameName(existing, value))) mood.push(value)
    }
    if (mood.length > MAX_MOOD_TAGS) throw new Error(`A track can have up to ${MAX_MOOD_TAGS} mood tags.`)
    result.mood = mood
  }
  if (edit.bpm !== undefined) {
    if (edit.bpm !== null && (typeof edit.bpm !== 'number' || !Number.isFinite(edit.bpm) || edit.bpm < BPM_MIN || edit.bpm > BPM_MAX)) {
      throw new Error(`The tempo must be between ${BPM_MIN} and ${BPM_MAX} beats per minute, or empty.`)
    }
    result.bpm = edit.bpm
  }
  return result
}

function checkedMusicName(name: unknown): string {
  const file = safeFileName(name)
  if (!file || !isAudioPath(file)) throw new Error('Invalid track.')
  return file
}

export async function updateMusic(name: unknown, edit: unknown): Promise<SoundLibraryView> {
  const file = checkedMusicName(name)
  const changes = checkedMusicEdit(edit)
  const storage = storageFolder()
  await withIndexLock(indexFileForWrite(storage, 'music'), () => {
    const entries = readIndexForWrite(storage, 'music')
    const at = entries.findIndex((raw) => {
      const listed = record(raw)?.file
      return typeof listed === 'string' && sameName(listed, file)
    })
    if (at < 0 && !isPlainFile(join(kindFolder(storage, 'music'), file))) throw new Error('That track is no longer in the library.')
    const current = at >= 0 ? record(entries[at]) ?? {} : {}
    const base: Raw = at >= 0 ? { ...current } : {
      file, title: titleFromFile(file), author: '', source: '', license: 'unknown', mood: [], bpm: null, duration: null
    }
    const next = { ...base, ...changes }
    if (at >= 0) entries[at] = next
    else entries.push(next)
    writeIndex(storage, 'music', entries)
  })
  return soundLibraryView()
}

// ---- Removing ---------------------------------------------------------------------------------------------

function assertNoSoundPhase(): void {
  const snapshot = runnerSnapshot()
  if ([...snapshot.running, ...snapshot.queued].some((entry) => entry.phaseId === 'sound')) {
    throw new Error('A video’s Sound phase is running or waiting. Wait for it to finish or stop it, then remove the sound.')
  }
}

/** Deletes one plain file. A link is refused, a file already gone is fine. */
function removeFile(path: string, name: string): void {
  let info
  try {
    info = lstatSync(path)
  } catch {
    return
  }
  if (!info.isFile() || info.isSymbolicLink()) throw new Error(`“${name}” is a link or a folder, not a sound file, so it was not removed.`)
  try {
    unlinkSync(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return
    if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') throw new Error(`“${name}” is in use. Stop playing it, then try again.`, { cause: error })
    throw error
  }
}

export async function removeLibrarySound(kind: unknown, id: unknown): Promise<SoundLibraryView> {
  const checked = checkedKind(kind)
  const storage = storageFolder()
  // The id the view shows: the entry's own, or the file's stem when it has none.
  if (checked === 'sfx' && !(typeof id === 'string' && ENTRY_ID.test(id))) throw new Error('Invalid sound.')
  const musicFile = checked === 'music' ? checkedMusicName(id) : null
  assertNoSoundPhase()

  await withIndexLock(indexFileForWrite(storage, checked), () => {
    const folder = safeKindFolder(storage, checked)
    const entries = readIndexForWrite(storage, checked)
    const matches = (raw: unknown): boolean => {
      if (checked === 'sfx') return parseSfx(raw)?.sound.id === id
      const listed = record(raw)?.file
      return typeof listed === 'string' && sameName(listed, musicFile as string)
    }
    const kept = entries.filter((raw) => !matches(raw))
    const listed = entries.find(matches)

    const file = checked === 'sfx' ? parseSfx(listed)?.file ?? `${id as string}.mp3` : musicFile as string
    if (!safeFileName(file) || !isAudioPath(file)) throw new Error('Invalid sound.')
    // A file another entry still lists stays.
    const shared = kept.some((raw) => {
      const other = record(raw)?.file
      return typeof other === 'string' && sameName(other, file)
    })
    const onDisk = isPlainFile(join(folder, file))
    if (!listed && !onDisk) throw new Error('That sound is no longer in the library.')

    if (!shared) removeFile(join(folder, file), file)
    if (kept.length !== entries.length) writeIndex(storage, checked, kept)
  })
  return soundLibraryView()
}
