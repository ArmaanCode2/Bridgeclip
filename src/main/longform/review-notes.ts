import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { extname, join } from 'path'
import { randomUUID } from 'crypto'
import { dialog, type BrowserWindow } from 'electron'
import type { Agent } from 'undici'
import { assertPublicWebUrl } from '../network-policy'
import { authorizeImage, isWithinDirectory } from '../security'
import { plainText } from './chapter-notes'
import { readJson, writeJsonAtomic } from './json-file'
import { chapterSource } from './hyperframes-cli'
import { publicOnlyAgent } from './quote-check'
import { chapterLive } from './runner'
import { findVideo, type VideoEntry } from './videos'
import {
  REVIEW_NOTE_MAX, REVIEW_REFS_MAX, type NewReviewNote, type ReviewBox, type ReviewNote, type ReviewNoteChange, type ReviewNoteStatus,
  type ReviewNoteView, type ReviewPointing, type ReviewRef, type ReviewShape, type ReviewTarget, type ReviewNotesView
} from '../../shared/longform-review'

/**
 * Director review notes (docs/LONGFORM_NEXT_PLAN.md Phase 2): `review/notes/<chapter>.json`, a list of
 * notes pinned to a moment and to the elements pointed at, with their pictures in
 * `review/notes/<chapter>/`. The app writes them while the chapter is idle; the fix run writes each
 * note's `status` and `result` while it runs. A file that can't be read is never written over.
 */

const CHAPTER_ID = /^ch\d{2}$/
const NOTE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const ELEMENT_ID = /^[A-Za-z][\w-]{0,99}$/
const CLASS_NAME = /^[A-Za-z_-][\w-]{0,59}$/
const SHOT = /^compositions\/[\w.-]{1,80}\.html$/
const FILE_NAME = /^[0-9a-f-]{36}(-ref-\d)?\.(png|jpg|webp)$/
const STATUSES: readonly ReviewNoteStatus[] = ['open', 'applied', 'declined', 'ok']
const SHAPES: readonly ReviewShape[] = ['box', 'circle', 'point']
const MAX_NOTES = 200
const MAX_TARGETS = 8
const MAX_FILE_BYTES = 4 * 1024 * 1024
const MAX_IMAGE_BYTES = 15 * 1024 * 1024
const LINK_TIMEOUT_MS = 15_000
const MAX_REDIRECTS = 3
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const FRAME = { w: 1920, h: 1080 }
const LIVE = 'This chapter is running or waiting for its turn. Its review notes can change once it stops.'

// ---- Checking what comes in -------------------------------------------------------------------------

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function finite(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : null
}

function line(value: unknown, max: number): string {
  return typeof value === 'string' ? plainText(value).replace(/\s+/g, ' ').trim().slice(0, max) : ''
}

function checkedChapter(raw: unknown): string {
  if (typeof raw !== 'string' || !CHAPTER_ID.test(raw)) throw new Error('Invalid chapter')
  return raw
}

export function checkedShape(raw: unknown): ReviewShape {
  if (!SHAPES.includes(raw as ReviewShape)) throw new Error('Invalid pointing shape')
  return raw as ReviewShape
}

/** A box inside the 1920×1080 frame, rounded to a tenth of a pixel; null when it isn't one. */
export function checkedBox(raw: unknown): ReviewBox | null {
  const value = record(raw)
  if (!value) return null
  const x = finite(value.x, -FRAME.w, FRAME.w * 2)
  const y = finite(value.y, -FRAME.h, FRAME.h * 2)
  const w = finite(value.w, 0, FRAME.w * 2)
  const h = finite(value.h, 0, FRAME.h * 2)
  if (x === null || y === null || w === null || h === null) return null
  const round = (n: number): number => Math.round(n * 10) / 10
  return { x: round(x), y: round(y), w: round(w), h: round(h) }
}

export function checkedShot(raw: unknown): string | null {
  return typeof raw === 'string' && SHOT.test(raw) && !raw.includes('..') ? raw : null
}

/** The elements a pointing found, as the player page reported them: only well-formed ones, at most 8. */
export function checkedTargets(raw: unknown): ReviewTarget[] {
  if (!Array.isArray(raw)) return []
  const targets: ReviewTarget[] = []
  for (const entry of raw.slice(0, 40)) {
    const value = record(entry)
    if (!value || typeof value.id !== 'string' || !ELEMENT_ID.test(value.id)) continue
    const shot = checkedShot(value.shot)
    const box = checkedBox(value.box)
    if (!shot || !box || targets.some((target) => target.id === value.id && target.shot === shot)) continue
    targets.push({
      id: value.id,
      selector: `#${value.id}`,
      tag: typeof value.tag === 'string' && /^[a-z][a-z0-9-]{0,30}$/.test(value.tag) ? value.tag : 'div',
      classes: Array.isArray(value.classes) ? value.classes.filter((name): name is string => typeof name === 'string' && CLASS_NAME.test(name)).slice(0, 4) : [],
      text: line(value.text, 120),
      box,
      shot
    })
    if (targets.length >= MAX_TARGETS) break
  }
  return targets
}

function checkedRef(raw: unknown): ReviewRef | null {
  const value = record(raw)
  if (!value || typeof value.name !== 'string' || !FILE_NAME.test(value.name)) return null
  const kind = value.kind === 'link' ? 'link' : 'image'
  const source = kind === 'link' && typeof value.source === 'string' && /^https?:\/\//.test(value.source) ? value.source.slice(0, 2000) : null
  return { name: value.name, kind, source }
}

/** One note as read from the file, which the fix run also writes: unknown or broken fields fall back. */
function checkedNote(raw: unknown): ReviewNote | null {
  const value = record(raw)
  if (!value || typeof value.id !== 'string' || !NOTE_ID.test(value.id)) return null
  const text = typeof value.text === 'string' ? plainText(value.text).trim().slice(0, REVIEW_NOTE_MAX) : ''
  const iso = (key: string): string | null => (typeof value[key] === 'string' && Number.isFinite(Date.parse(value[key] as string)) ? value[key] as string : null)
  const earlier = Array.isArray(value.earlier) ? value.earlier.map(record).filter((entry): entry is Record<string, unknown> => !!entry).slice(-20).map((entry) => ({
    text: typeof entry.text === 'string' ? entry.text.slice(0, REVIEW_NOTE_MAX) : '',
    result: typeof entry.result === 'string' ? entry.result.slice(0, 1000) : null,
    appliedIn: typeof entry.appliedIn === 'string' ? entry.appliedIn : null
  })) : []
  return {
    id: value.id,
    createdAt: iso('createdAt') ?? new Date(0).toISOString(),
    updatedAt: iso('updatedAt') ?? iso('createdAt') ?? new Date(0).toISOString(),
    time: finite(value.time, 0, 36000) ?? 0,
    shot: checkedShot(value.shot),
    shape: SHAPES.includes(value.shape as ReviewShape) ? value.shape as ReviewShape : null,
    box: checkedBox(value.box),
    targets: checkedTargets(value.targets),
    text,
    refs: Array.isArray(value.refs) ? value.refs.map(checkedRef).filter((ref): ref is ReviewRef => !!ref).slice(0, REVIEW_REFS_MAX) : [],
    crop: typeof value.crop === 'string' && FILE_NAME.test(value.crop) ? value.crop : null,
    status: STATUSES.includes(value.status as ReviewNoteStatus) ? value.status as ReviewNoteStatus : 'open',
    result: typeof value.result === 'string' && value.result.trim() ? value.result.trim().slice(0, 1000) : null,
    appliedIn: iso('appliedIn'),
    earlier
  }
}

// ---- The file -----------------------------------------------------------------------------------------

function notesPath(folder: string, chapter: string): string {
  return join(folder, 'review', 'notes', `${chapter}.json`)
}

function filesFolder(folder: string, chapter: string): string {
  return join(folder, 'review', 'notes', chapter)
}

/** `review/notes/` and `review/notes/<chapter>/`, made when missing; refused when either is a link or reaches outside. */
function ensureFolders(folder: string, chapter: string): string {
  const files = filesFolder(folder, chapter)
  // Each one checked before anything is made inside it.
  for (const dir of [join(folder, 'review'), join(folder, 'review', 'notes'), files]) {
    mkdirSync(dir, { recursive: true })
    if (!lstatSync(dir).isDirectory() || !isWithinDirectory(dir, folder)) throw new Error('The review notes folder is not a plain folder inside the video folder.')
  }
  return files
}

interface Loaded {
  notes: ReviewNote[]
  problem: string | null
}

function loadNotes(folder: string, chapter: string): Loaded {
  const file = notesPath(folder, chapter)
  if (!existsSync(file)) return { notes: [], problem: null }
  const raw = readJson(file, MAX_FILE_BYTES, folder)
  if (!Array.isArray(raw)) {
    const backup = existsSync(join(folder, 'review', 'notes', `${chapter}.before-fix.json`)) ? ` A copy from before the last Apply is review/notes/${chapter}.before-fix.json.` : ''
    return { notes: [], problem: `review/notes/${chapter}.json can’t be read, so nothing is saved over it. Fix or restore it.${backup}` }
  }
  return { notes: raw.map(checkedNote).filter((note): note is ReviewNote => !!note), problem: null }
}

function saveNotes(folder: string, chapter: string, notes: ReviewNote[]): void {
  ensureFolders(folder, chapter)
  writeJsonAtomic(notesPath(folder, chapter), notes)
}

/** The notes, for a change: refused while the chapter runs (its fix run owns the file) or when the file is damaged. */
function editable(video: VideoEntry, chapter: string): ReviewNote[] {
  if (chapterLive(video.id, chapter)) throw new Error(LIVE)
  const { notes, problem } = loadNotes(video.folder, chapter)
  if (problem) throw new Error(problem)
  return notes
}

function noteFile(folder: string, chapter: string, name: string): string | null {
  if (!FILE_NAME.test(name)) return null
  const file = join(filesFolder(folder, chapter), name)
  try {
    return lstatSync(file).isFile() && isWithinDirectory(file, folder) ? file : null
  } catch {
    return null
  }
}

function viewOf(folder: string, chapter: string, notes: ReviewNote[], problem: string | null): ReviewNotesView {
  const authorized = (name: string | null): string | null => {
    const file = name ? noteFile(folder, chapter, name) : null
    if (!file) return null
    try { return authorizeImage(file, folder) } catch { return null }
  }
  const views: ReviewNoteView[] = [...notes].sort((a, b) => a.time - b.time).map((note) => ({
    ...note,
    cropFile: authorized(note.crop),
    refFiles: note.refs.map((ref) => ({ ...ref, file: authorized(ref.name) }))
  }))
  return { chapter, notes: views, openCount: notes.filter((note) => note.status === 'open').length, problem, hasSource: chapterSource(folder, chapter) !== null }
}

export function reviewNotesView(id: unknown, rawChapter: unknown): ReviewNotesView {
  const video = findVideo(id)
  const chapter = checkedChapter(rawChapter)
  const { notes, problem } = loadNotes(video.folder, chapter)
  return viewOf(video.folder, chapter, notes, problem)
}

// ---- The last pointing ------------------------------------------------------------------------------

interface Pointed {
  videoId: string
  chapter: string
  pointing: Omit<ReviewPointing, 'crop'>
  crop: Buffer | null
}

/** Only the latest pointing can become a note; its picture stays here, never travelling through the page. */
let lastPointing: Pointed | null = null

export function rememberPointing(pointed: Pointed): void {
  lastPointing = pointed
}

export function forgetPointing(): void {
  lastPointing = null
}

// ---- Changes from the page ------------------------------------------------------------------------------

function checkedText(raw: unknown, allowEmpty = false): string {
  if (typeof raw !== 'string' || raw.length > REVIEW_NOTE_MAX * 4) throw new Error('Invalid note')
  const text = plainText(raw).trim()
  if (!text && !allowEmpty) throw new Error('Say what should change.')
  if (text.length > REVIEW_NOTE_MAX) throw new Error(`Keep the note under ${REVIEW_NOTE_MAX.toLocaleString('en-US')} characters.`)
  return text
}

export function saveReviewNote(id: unknown, rawChapter: unknown, raw: unknown): ReviewNotesView {
  const video = findVideo(id)
  const chapter = checkedChapter(rawChapter)
  const request = record(raw) as Partial<NewReviewNote> | null
  if (!request) throw new Error('Invalid note')
  const text = checkedText(request.text)
  if (!chapterSource(video.folder, chapter)) throw new Error('This chapter has no HyperFrames project to review yet.')
  let pointed: Pointed | null = null
  if (request.pointingId !== null && request.pointingId !== undefined) {
    if (typeof request.pointingId !== 'string' || !lastPointing || lastPointing.pointing.pointingId !== request.pointingId
      || lastPointing.videoId !== video.id || lastPointing.chapter !== chapter) {
      throw new Error('That pointing is no longer there. Point at the spot again.')
    }
    pointed = lastPointing
  }
  const chosen = Array.isArray(request.targets) ? [...new Set(request.targets)] : []
  if (pointed && chosen.some((index) => typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= pointed!.pointing.targets.length)) {
    throw new Error('Invalid target')
  }
  const time = pointed ? pointed.pointing.time : finite(request.time, 0, 36000)
  if (time === null) throw new Error('Invalid time')
  const notes = editable(video, chapter)
  if (notes.length >= MAX_NOTES) throw new Error(`A chapter can hold ${MAX_NOTES} review notes. Delete some first.`)
  const now = new Date().toISOString()
  const noteId = randomUUID()
  let crop: string | null = null
  if (pointed?.crop) {
    crop = `${noteId}.png`
    writeFileSync(join(ensureFolders(video.folder, chapter), crop), pointed.crop)
  }
  const note: ReviewNote = {
    id: noteId,
    createdAt: now,
    updatedAt: now,
    time: Math.round(time * 1000) / 1000,
    shot: pointed ? pointed.pointing.shot : null,
    shape: pointed ? pointed.pointing.shape : null,
    box: pointed ? pointed.pointing.box : null,
    targets: pointed ? chosen.map((index) => pointed!.pointing.targets[index as number]) : [],
    text,
    refs: [],
    crop,
    status: 'open',
    result: null,
    appliedIn: null,
    earlier: []
  }
  saveNotes(video.folder, chapter, [...notes, note])
  if (pointed) lastPointing = null
  return viewOf(video.folder, chapter, [...notes, note], null)
}

export function updateReviewNote(id: unknown, rawChapter: unknown, rawNoteId: unknown, rawChange: unknown): ReviewNotesView {
  const video = findVideo(id)
  const chapter = checkedChapter(rawChapter)
  const change = record(rawChange) as ReviewNoteChange | null
  if (!change) throw new Error('Invalid change')
  const notes = editable(video, chapter)
  const note = notes.find((entry) => entry.id === rawNoteId)
  if (!note) throw new Error('That note is no longer there.')
  const now = new Date().toISOString()
  switch (change.kind) {
    case 'text':
      if (note.status !== 'open') throw new Error('Only an open note can be edited. Reopen it to ask again.')
      note.text = checkedText(change.text)
      break
    case 'ok':
      if (note.status !== 'applied' && note.status !== 'declined') throw new Error('Mark a note OK once a fix run has handled it.')
      note.status = 'ok'
      break
    case 'reopen':
      if (note.status === 'open') throw new Error('This note is already open.')
      note.earlier = [...note.earlier, { text: note.text, result: note.result, appliedIn: note.appliedIn }].slice(-20)
      note.text = checkedText(change.text)
      Object.assign(note, { status: 'open', result: null, appliedIn: null })
      break
    default:
      throw new Error('Invalid change')
  }
  note.updatedAt = now
  saveNotes(video.folder, chapter, notes)
  return viewOf(video.folder, chapter, notes, null)
}

export function deleteReviewNote(id: unknown, rawChapter: unknown, rawNoteId: unknown): ReviewNotesView {
  const video = findVideo(id)
  const chapter = checkedChapter(rawChapter)
  const notes = editable(video, chapter)
  const note = notes.find((entry) => entry.id === rawNoteId)
  if (!note) throw new Error('That note is no longer there.')
  const left = notes.filter((entry) => entry !== note)
  saveNotes(video.folder, chapter, left)
  // Its own pictures only: every name starts with the note's id.
  for (const name of [note.crop, ...note.refs.map((ref) => ref.name)]) {
    const file = name && name.startsWith(note.id) ? noteFile(video.folder, chapter, name) : null
    if (file) rmSync(file, { force: true })
  }
  return viewOf(video.folder, chapter, left, null)
}

// ---- Pictures and links -----------------------------------------------------------------------------

/** png, jpg or webp from the file's first bytes, whatever its name says. */
export function imageType(head: Buffer): 'png' | 'jpg' | 'webp' | null {
  if (head.length >= 8 && head[0] === 0x89 && head.subarray(1, 4).toString('latin1') === 'PNG') return 'png'
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpg'
  if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp'
  return null
}

function addRef(video: VideoEntry, chapter: string, noteId: unknown, bytes: Buffer, kind: ReviewRef['kind'], source: string | null): ReviewNotesView {
  const type = imageType(bytes)
  if (!type) throw new Error('Only PNG, JPG and WebP pictures can be added.')
  // Checked again here: a link download takes a while, and the chapter may have started meanwhile.
  const notes = editable(video, chapter)
  const note = notes.find((entry) => entry.id === noteId)
  if (!note) throw new Error('That note is no longer there.')
  if (note.status !== 'open') throw new Error('Pictures can be added to an open note.')
  if (note.refs.length >= REVIEW_REFS_MAX) throw new Error(`A note can hold ${REVIEW_REFS_MAX} pictures.`)
  const used = new Set(note.refs.map((ref) => ref.name))
  let index = 1
  while (used.has(`${note.id}-ref-${index}.${type}`) || note.refs.some((ref) => ref.name.startsWith(`${note.id}-ref-${index}.`))) index++
  const name = `${note.id}-ref-${index}.${type}`
  const file = join(ensureFolders(video.folder, chapter), name)
  // Renamed into place: a file already there may be linked to one somewhere else (BUG-059).
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, bytes, { flag: 'wx' })
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
  note.refs = [...note.refs, { name, kind, source }]
  note.updatedAt = new Date().toISOString()
  saveNotes(video.folder, chapter, notes)
  return viewOf(video.folder, chapter, notes, null)
}

/** A picture from this computer, chosen in main's own file picker. Null when the picker was cancelled. */
export async function addReviewImage(window: BrowserWindow | null, id: unknown, rawChapter: unknown, noteId: unknown): Promise<ReviewNotesView | null> {
  const video = findVideo(id)
  const chapter = checkedChapter(rawChapter)
  editable(video, chapter)
  if (!window) return null
  const result = await dialog.showOpenDialog(window, {
    title: 'Add a picture to the note',
    properties: ['openFile'],
    filters: [{ name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
  })
  if (result.canceled || result.filePaths.length === 0) return null
  const file = result.filePaths[0]
  const info = statSync(file)
  if (!info.isFile()) throw new Error('Choose a picture file.')
  if (info.size > MAX_IMAGE_BYTES) throw new Error('Pictures can be up to 15 MB.')
  if (!['.png', '.jpg', '.jpeg', '.webp'].includes(extname(file).toLowerCase())) throw new Error('Only PNG, JPG and WebP pictures can be added.')
  return addRef(video, chapter, noteId, readFileSync(file), 'image', null)
}

/** A picture from a web address: public addresses only (each redirect checked too), 15 seconds, 15 MB, PNG, JPG or WebP. */
export async function addReviewLink(id: unknown, rawChapter: unknown, noteId: unknown, rawUrl: unknown): Promise<ReviewNotesView> {
  const video = findVideo(id)
  const chapter = checkedChapter(rawChapter)
  if (typeof rawUrl !== 'string' || rawUrl.length > 2000) throw new Error('Paste a picture’s web address.')
  editable(video, chapter)
  const url = rawUrl.trim()
  const bytes = await downloadPicture(url)
  return addRef(video, chapter, noteId, bytes, 'link', url)
}

/** Also used for picture links on a style's reference board. */
export async function downloadPicture(url: string): Promise<Buffer> {
  const signal = AbortSignal.timeout(LINK_TIMEOUT_MS)
  let blocked = false
  const agent: Agent = publicOnlyAgent(() => { blocked = true })
  try {
    let current = url
    for (let redirects = 0; ; redirects++) {
      try {
        await assertPublicWebUrl(current)
      } catch {
        throw new Error(redirects ? 'The link sends BridgeClip to an address that isn’t a public website.' : 'Only public web addresses can be added.')
      }
      const response = await fetch(current, {
        redirect: 'manual',
        signal,
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; BridgeClip review)', accept: 'image/png,image/jpeg,image/webp;q=0.9' },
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
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(type)) {
        await response.body?.cancel().catch(() => {})
        throw new Error('The link isn’t a PNG, JPG or WebP picture. Open the picture itself and copy its address.')
      }
      const declared = Number(response.headers.get('content-length'))
      if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
        await response.body?.cancel().catch(() => {})
        throw new Error('The picture is larger than 15 MB.')
      }
      const reader = response.body?.getReader()
      const chunks: Buffer[] = []
      let size = 0
      if (reader) {
        for (let part = await reader.read(); !part.done; part = await reader.read()) {
          size += part.value.length
          if (size > MAX_IMAGE_BYTES) {
            await reader.cancel().catch(() => {})
            throw new Error('The picture is larger than 15 MB.')
          }
          chunks.push(Buffer.from(part.value))
        }
      }
      return Buffer.concat(chunks)
    }
  } catch (error) {
    if (blocked) throw new Error('The link’s address isn’t a public website.')
    if (error instanceof Error && error.name === 'TimeoutError') throw new Error('The picture took longer than 15 seconds to download.')
    throw error
  } finally {
    await agent.close().catch(() => {})
  }
}

// ---- Around a fix run --------------------------------------------------------------------------------------

/** Open notes, which a fix run would handle. 0 when the file can't be read. */
export function openNoteCount(folder: string, chapter: string): number {
  return loadNotes(folder, chapter).notes.filter((note) => note.status === 'open').length
}

export function notesProblem(folder: string, chapter: string): string | null {
  return loadNotes(folder, chapter).problem
}

/** Before a fix run edits the file: a copy to go back to (`<chapter>.before-fix.json`). */
export function backUpNotes(folder: string, chapter: string): void {
  const file = notesPath(folder, chapter)
  if (!existsSync(file)) return
  ensureFolders(folder, chapter)
  const copy = join(folder, 'review', 'notes', `${chapter}.before-fix.json`)
  if (lstatSync(copy, { throwIfNoEntry: false })?.isFile() === false) throw new Error(`review/notes/${chapter}.before-fix.json is not a plain file. Move it away, then try again.`)
  // Renamed into place, as every other write here: copying onto it would write into whatever it is linked to.
  const temp = `${copy}.${randomUUID()}.tmp`
  try {
    copyFileSync(file, temp, constants.COPYFILE_EXCL)
    renameSync(temp, copy)
  } finally {
    rmSync(temp, { force: true })
  }
}

/** After a fix run: each note it handled records the run; the count of those. A file it left unreadable is left for the person. */
export function markFixRun(folder: string, chapter: string, runStartedAt: string): number {
  const { notes, problem } = loadNotes(folder, chapter)
  if (problem) return 0
  let handled = 0
  for (const note of notes) {
    if ((note.status === 'applied' || note.status === 'declined') && !note.appliedIn) {
      note.appliedIn = runStartedAt
      handled++
    }
  }
  if (handled) saveNotes(folder, chapter, notes)
  return handled
}
