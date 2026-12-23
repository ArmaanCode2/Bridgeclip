import { existsSync, mkdirSync, realpathSync, statSync } from 'fs'
import { dirname, join, relative } from 'path'
import { writeFileDurable } from '../durable-file'
import { isWithinDirectory } from '../security'
import { readJson } from './json-file'
import { loadLongformSettings } from './settings'

/**
 * Freesound for the sound task: text search and preview downloads, CC0 only. The API key goes in
 * the `Authorization` header and nowhere else, so it never appears in a URL, a log or an error.
 * Same rules as the skill's scripts/freesound.py. Only freesound.org hosts are ever contacted.
 */

const API = 'https://freesound.org/apiv2'
const CC0 = 'Creative Commons 0'
const FIELDS = 'id,name,tags,duration,license,avg_rating,num_ratings,num_downloads,username,previews,url'
const TIMEOUT_MS = 20_000
const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024
const MAX_REDIRECTS = 3
const USER_AGENT = 'BridgeClip-Longform/1.0'

export class FreesoundError extends Error {
  /** `thisSound`: only this one sound can't be used; another one may be fine. */
  constructor(message: string, readonly status?: number, readonly thisSound = false) {
    super(message)
  }
}

export interface SoundSummary {
  id: number
  name: string
  duration: number
  tags: string[]
  author: string
  url: string
  license: string
  downloads: number
  /** 0 to 5; 0 when nobody rated it. */
  rating: number
}

export interface SoundSearch {
  query: string
  /** Only sounds with this tag. */
  tag?: string
  /** 1 is the first page of results. */
  page?: number
  minDuration?: number
  maxDuration?: number
  limit?: number
}

export interface SoundDownload {
  id: number
  kind: 'sfx' | 'music'
  query?: string
  /** For music: what it was searched for, so the Sound task can match it. Nobody has judged it by ear. */
  mood?: string[]
  storageFolder: string
}

export interface SoundSaved {
  id: number
  kind: 'sfx' | 'music'
  /** Relative to the storage folder, forward slashes. */
  path: string
  name: string
  duration: number
  author: string
  license: string
  /** True when the file and its index entry were already in the library. */
  alreadyInLibrary: boolean
}

interface RawSound {
  id?: unknown
  name?: unknown
  tags?: unknown
  duration?: unknown
  license?: unknown
  avg_rating?: unknown
  num_downloads?: unknown
  username?: unknown
  url?: unknown
  previews?: unknown
}

function requireKey(): string {
  const settings = loadLongformSettings()
  if (settings.freesoundKeyUnreadable) {
    throw new FreesoundError('Your saved Freesound API key couldn’t be unlocked on this computer. Unlock your keychain, or replace or remove it in Long-form Settings → Freesound.')
  }
  if (!settings.freesoundKey) throw new FreesoundError('No Freesound API key is saved. Ask the user to enter it in Long-form Settings → Freesound, then try again.')
  return settings.freesoundKey
}

export function isFreesoundHost(host: string): boolean {
  const name = host.toLowerCase()
  return name === 'freesound.org' || name.endsWith('.freesound.org')
}

/** Freesound returns either a licence name or a creativecommons.org URL. */
function licenseName(value: unknown): string {
  const text = typeof value === 'string' ? value.toLowerCase() : ''
  if (text.includes('publicdomain/zero') || text === CC0.toLowerCase()) return CC0
  if (text.includes('/by-nc/') || text.includes('noncommercial')) return 'Attribution NonCommercial'
  if (text.includes('/by/') || text === 'attribution') return 'Attribution'
  return typeof value === 'string' && value ? value : 'unknown'
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\p{Cc}/gu, ' ').trim().slice(0, max) : ''
}

function summarise(raw: RawSound): SoundSummary | null {
  const id = typeof raw.id === 'number' && Number.isSafeInteger(raw.id) ? raw.id : null
  if (id === null) return null
  const duration = Number(raw.duration)
  return {
    id,
    name: cleanText(raw.name, 120),
    duration: Number.isFinite(duration) ? Math.round(duration * 100) / 100 : 0,
    tags: Array.isArray(raw.tags) ? raw.tags.filter((tag): tag is string => typeof tag === 'string').slice(0, 12).map((tag) => cleanText(tag, 40)) : [],
    author: cleanText(raw.username, 80),
    url: cleanText(raw.url, 200),
    license: licenseName(raw.license),
    downloads: typeof raw.num_downloads === 'number' && Number.isFinite(raw.num_downloads) ? Math.max(0, raw.num_downloads) : 0,
    rating: typeof raw.avg_rating === 'number' && Number.isFinite(raw.avg_rating) ? Math.min(5, Math.max(0, raw.avg_rating)) : 0
  }
}

function withTimeout(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function describeFailure(error: unknown, signal?: AbortSignal): FreesoundError {
  if (error instanceof FreesoundError) return error
  if (signal?.aborted) return new FreesoundError('The call was cancelled.')
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return new FreesoundError('Freesound took more than 20 seconds to answer. Try again in a moment.')
  }
  return new FreesoundError('Could not reach Freesound. Check the internet connection and try again.')
}

/** Saving goes wrong on this PC, not on the internet, so it says so (BUG-321). */
function saveFailure(what: string, error: unknown): FreesoundError {
  const code = (error as NodeJS.ErrnoException | null)?.code ?? 'unknown error'
  if (code === 'ENOSPC' || code === 'EDQUOT') return new FreesoundError(`The disk is full, so ${what} could not be saved. Free some space, then try again.`)
  if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
    return new FreesoundError(`${what[0].toUpperCase()}${what.slice(1)} could not be saved: another program has the file open, or its folder can’t be written to (${code}). Close that program, then try again.`)
  }
  return new FreesoundError(`${what[0].toUpperCase()}${what.slice(1)} could not be saved on this PC (${code}). Check the storage folder, then try again.`)
}

function saveSound(target: string, bytes: Buffer): void {
  try {
    mkdirSync(dirname(target), { recursive: true })
    writeFileDurable(target, bytes)
  } catch (error) {
    throw saveFailure('the sound', error)
  }
}

function statusFailure(status: number): FreesoundError {
  if (status === 401 || status === 403) return new FreesoundError('Freesound rejected the saved API key. Ask the user to check it in Long-form Settings → Freesound.', status)
  if (status === 429) return new FreesoundError('Freesound rate limit reached. Wait a few minutes before searching or downloading again.', status)
  if (status === 404) return new FreesoundError('Freesound has no such sound.', status, true)
  return new FreesoundError(`Freesound answered with an error (HTTP ${status}). Try again later.`, status)
}

/** A GET to the API. Redirects are refused, so the key can only ever go to the API host. */
async function apiGet(path: string, params: Record<string, string>, key: string, signal?: AbortSignal): Promise<unknown> {
  const url = new URL(`${API}/${path}`)
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value)
  const response = await fetch(url, {
    headers: { Authorization: `Token ${key}`, Accept: 'application/json', 'User-Agent': USER_AGENT },
    redirect: 'manual',
    signal: withTimeout(signal)
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw statusFailure(response.status)
  }
  return await response.json()
}

export async function searchSounds(search: SoundSearch, signal?: AbortSignal): Promise<{ query: string; count: number; results: SoundSummary[] }> {
  const key = requireKey()
  const min = search.minDuration ?? 0
  const filter = [`duration:[${min} TO ${search.maxDuration !== undefined ? search.maxDuration : '*'}]`, `license:"${CC0}"`, ...(search.tag && /^[a-z0-9-]{1,40}$/.test(search.tag) ? [`tag:${search.tag}`] : [])].join(' ')
  const params = {
    query: search.query,
    filter,
    fields: FIELDS,
    page_size: String(Math.max(1, Math.min(search.limit ?? 10, 15))),
    ...(search.page && search.page > 1 ? { page: String(Math.min(100, Math.floor(search.page))) } : {}),
    sort: 'score'
  }
  try {
    let data: unknown
    try {
      data = await apiGet('search/text/', params, key, signal)
    } catch (error) {
      // Newer API versions merged the two search endpoints.
      if (!(error instanceof FreesoundError) || error.status !== 404) throw error
      data = await apiGet('search/', params, key, signal)
    }
    const body = (data ?? {}) as { count?: unknown; results?: unknown }
    const results = (Array.isArray(body.results) ? body.results : [])
      .map((raw) => summarise((raw ?? {}) as RawSound))
      .filter((sound): sound is SoundSummary => sound !== null && sound.license === CC0)
    return { query: search.query, count: typeof body.count === 'number' ? body.count : results.length, results }
  } catch (error) {
    throw describeFailure(error, signal)
  }
}

/** Downloads a preview. Each redirect hop must stay on a freesound.org host and https; the key is not sent. */
async function fetchPreview(first: URL, signal?: AbortSignal): Promise<Buffer> {
  let url = first
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (url.protocol !== 'https:' || !isFreesoundHost(url.hostname)) {
      throw new FreesoundError('Freesound gave a download link outside freesound.org, so it was not used.', undefined, true)
    }
    const response = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, redirect: 'manual', signal: withTimeout(signal) })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      await response.body?.cancel().catch(() => {})
      if (!location) throw new FreesoundError('Freesound sent a download redirect without a place to go.')
      url = new URL(location, url)
      continue
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw statusFailure(response.status)
    }
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
      await response.body?.cancel().catch(() => {})
      throw new FreesoundError('That sound is larger than 20 MB, so it was not downloaded. Pick a shorter one.', undefined, true)
    }
    if (!response.body) throw new FreesoundError('Freesound sent an empty download.', undefined, true)
    const chunks: Buffer[] = []
    let size = 0
    const reader = response.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_DOWNLOAD_BYTES) {
        await reader.cancel().catch(() => {})
        throw new FreesoundError('That sound is larger than 20 MB, so it was not downloaded. Pick a shorter one.', undefined, true)
      }
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks)
  }
  throw new FreesoundError('Freesound redirected the download too many times.')
}

/** An MP3 starts with an ID3 tag or an MPEG frame sync; anything else is an error page or a wrong file. */
export function looksLikeMp3(bytes: Buffer): boolean {
  if (bytes.length < 128) return false
  if (bytes.subarray(0, 3).toString('latin1') === 'ID3') return true
  return bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0
}

function today(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

type IndexEntry = Record<string, unknown>

/**
 * The real library/<kind> folder, created when missing. A folder that a link or junction points
 * anywhere but library/<kind> inside the storage folder is refused, so no write or delete can leave it.
 */
export function safeKindFolder(storageFolder: string, kind: 'sfx' | 'music'): string {
  const wanted = join(storageFolder, 'library', kind)
  let root: string
  let real: string
  try {
    mkdirSync(wanted, { recursive: true })
    root = realpathSync(storageFolder)
    real = realpathSync(wanted)
  } catch (error) {
    throw new FreesoundError(`The sound library folder library/${kind} could not be opened (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`)
  }
  if (!isWithinDirectory(real, root) || relative(root, real).toLowerCase() !== join('library', kind)) {
    throw new FreesoundError(`library/${kind} is a link to somewhere outside the storage folder, so nothing was changed. Remove the link, then try again.`)
  }
  return real
}

const indexLocks = new Map<string, Promise<void>>()

/** Runs one index change at a time per index file; later callers queue behind earlier ones, whether those succeed or fail. */
export function withIndexLock<T>(indexPath: string, task: () => T): Promise<T> {
  const key = indexPath.toLowerCase()
  const run = (indexLocks.get(key) ?? Promise.resolve()).then(task)
  const tail = run.then(() => undefined, () => undefined)
  indexLocks.set(key, tail)
  void tail.then(() => {
    if (indexLocks.get(key) === tail) indexLocks.delete(key)
  })
  return run
}

/** The entry for contract § 7: one shape for sound effects, another for music. */
export function libraryEntry(kind: 'sfx' | 'music', sound: SoundSummary, query: string): IndexEntry {
  const file = `fs-${sound.id}.mp3`
  if (kind === 'music') {
    return { file, title: sound.name, author: sound.author, source: sound.url, license: sound.license, mood: [], bpm: null, duration: sound.duration }
  }
  return { id: `fs-${sound.id}`, file, name: sound.name, tags: sound.tags, query, duration: sound.duration, license: sound.license, author: sound.author, source: sound.url, addedAt: today() }
}

/** Adds the entry unless the file is already listed. Returns false for a duplicate. Never replaces an unreadable index. */
export function addToIndex(indexPath: string, entry: IndexEntry): boolean {
  let index: IndexEntry[] = []
  if (existsSync(indexPath)) {
    // The same reader the app uses, so a file with a byte-order mark is fine and a damaged one is never replaced.
    const parsed = readJson(indexPath)
    if (!Array.isArray(parsed)) {
      throw new FreesoundError('The library index.json is not valid JSON, so it was left alone. Ask the user to fix or remove the file, then try again.')
    }
    index = parsed as IndexEntry[]
  }
  if (index.some((existing) => existing && (existing.file === entry.file || (entry.id !== undefined && existing.id === entry.id)))) return false
  try {
    writeFileDurable(indexPath, JSON.stringify([...index, entry], null, 1))
  } catch (error) {
    throw saveFailure('the library’s index.json', error)
  }
  return true
}

/** Freesound's own MP3 preview of a CC0 sound, kept in `folder` to listen to. Returns the file. */
export async function cachePreview(id: number, folder: string, signal?: AbortSignal): Promise<string> {
  const key = requireKey()
  const target = join(folder, `fs-${id}.mp3`)
  if (existsSync(target) && statSync(target).size > 0) return target
  let bytes: Buffer
  try {
    const raw = (await apiGet(`sounds/${id}/`, { fields: FIELDS }, key, signal)) as RawSound
    const sound = summarise(raw)
    if (!sound || sound.id !== id) throw new FreesoundError('Freesound sent back a different sound than the one asked for. Try again.', undefined, true)
    if (sound.license !== CC0) throw new FreesoundError(`Sound ${id} is not CC0 (${sound.license}).`, undefined, true)
    const previews = (raw.previews ?? {}) as Record<string, unknown>
    const link = previews['preview-hq-mp3'] ?? previews['preview-lq-mp3']
    if (typeof link !== 'string' || !URL.canParse(link)) throw new FreesoundError(`Sound ${id} has no MP3 preview.`, undefined, true)
    bytes = await fetchPreview(new URL(link), signal)
    if (!looksLikeMp3(bytes)) throw new FreesoundError('Freesound sent something that is not an MP3. Try another sound.', undefined, true)
  } catch (error) {
    throw describeFailure(error, signal)
  }
  saveSound(target, bytes)
  return target
}

export async function downloadSound(request: SoundDownload, signal?: AbortSignal): Promise<SoundSaved> {
  const key = requireKey()
  if (!request.storageFolder) throw new FreesoundError('The Long-form storage folder is not set. Ask the user to choose it in Long-form Settings.')
  let sound: SoundSummary | null
  let previewUrl: string | null
  try {
    const raw = (await apiGet(`sounds/${request.id}/`, { fields: FIELDS }, key, signal)) as RawSound
    sound = summarise(raw)
    const previews = (raw.previews ?? {}) as Record<string, unknown>
    const link = previews['preview-hq-mp3'] ?? previews['preview-lq-mp3']
    previewUrl = typeof link === 'string' ? link : null
  } catch (error) {
    throw describeFailure(error, signal)
  }
  if (!sound || sound.id !== request.id) throw new FreesoundError('Freesound sent back a different sound than the one asked for. Try again.', undefined, true)
  if (sound.license !== CC0) throw new FreesoundError(`Sound ${request.id} is not CC0 (${sound.license}), so it cannot go in the library. Pick another sound.`, undefined, true)
  if (!previewUrl) throw new FreesoundError(`Sound ${request.id} has no MP3 preview. Pick another sound.`, undefined, true)
  let link: URL
  try {
    link = new URL(previewUrl)
  } catch {
    throw new FreesoundError('Freesound gave an unusable download link. Try another sound.', undefined, true)
  }

  const folder = safeKindFolder(request.storageFolder, request.kind)
  const name = `fs-${sound.id}.mp3`
  const target = join(folder, name)
  const alreadyHadFile = existsSync(target) && statSync(target).size > 0
  if (!alreadyHadFile) {
    let bytes: Buffer
    try {
      bytes = await fetchPreview(link, signal)
      if (!looksLikeMp3(bytes)) throw new FreesoundError('Freesound sent something that is not an MP3. Try another sound.', undefined, true)
    } catch (error) {
      throw describeFailure(error, signal)
    }
    saveSound(target, bytes)
  }
  const indexPath = join(folder, 'index.json')
  const entry = libraryEntry(request.kind, sound, request.query ?? '')
  if (request.kind === 'music' && request.mood?.length) Object.assign(entry, { mood: request.mood, moodFrom: 'the Freesound search it came from, not judged by ear' })
  const added = await withIndexLock(indexPath, () => addToIndex(indexPath, entry))
  return {
    id: sound.id,
    kind: request.kind,
    path: `library/${request.kind}/${name}`,
    name: sound.name,
    duration: sound.duration,
    author: sound.author,
    license: sound.license,
    alreadyInLibrary: alreadyHadFile && !added
  }
}
