import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'crypto'
import { errorSummary, logger } from '../logger'
import { isWithinDirectory } from '../security'
import { readJson, writeJsonAtomic } from './json-file'
import { CHAPTER_NOTE_MAX, type ChapterNoteEntry } from '../../shared/longform-final'

/**
 * A chapter's note (docs/LONGFORM_NEXT_PLAN.md Phase 1): special instructions the person writes for
 * one chapter. `notes/<chNN>.md` holds the current note, which the animate task gets as
 * `note=notes/<chNN>.md`; `notes/<chNN>.history.json` keeps each saved note and the run that used it.
 */

const MAX_NOTE_CHARS = CHAPTER_NOTE_MAX
const MAX_HISTORY = 50
/** A note edited by hand may be longer than the box allows; past this it isn't a note any more. */
const MAX_NOTE_BYTES = 64 * 1024
const MAX_HISTORY_BYTES = 1024 * 1024
const CHAPTER_ID = /^ch\d{2}$/

function checkedChapter(chapter: string): string {
  if (!CHAPTER_ID.test(chapter)) throw new Error('Invalid chapter')
  return chapter
}

function notePath(folder: string, chapter: string): string {
  return join(folder, 'notes', `${checkedChapter(chapter)}.md`)
}

function historyPath(folder: string, chapter: string): string {
  return join(folder, 'notes', `${checkedChapter(chapter)}.history.json`)
}

/** `notes/`, made when missing. Refused when it is a link or reaches outside the video folder. */
function notesFolder(folder: string): string {
  const notes = join(folder, 'notes')
  mkdirSync(notes, { recursive: true })
  if (!lstatSync(notes).isDirectory() || !isWithinDirectory(notes, folder)) {
    throw new Error('The video’s notes folder is not a plain folder inside the video folder.')
  }
  return notes
}

function writeTextAtomic(path: string, text: string): void {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, text, 'utf8')
    renameSync(temp, path)
  } finally {
    if (existsSync(temp)) {
      try { unlinkSync(temp) } catch { /* left for the next save */ }
    }
  }
}

/** Line and paragraph separators (vertical tab, form feed, U+2028, U+2029): pasted soft breaks. */
const BREAKS = new Set([11, 12, 0x2028, 0x2029])

/** Tabs and line breaks stay, soft breaks become \n, other control characters go, Windows line ends become \n. */
export function plainText(raw: string): string {
  let text = ''
  for (const char of raw.replace(/\r\n?/g, '\n')) {
    const code = char.codePointAt(0) ?? 0
    if (BREAKS.has(code)) text += '\n'
    else if (code === 9 || code === 10 || (code >= 32 && code !== 127)) text += char
  }
  return text
}

/** The note as typed, checked: plain text of at most 4,000 characters, trimmed. Empty clears the note. */
export function checkedNoteText(raw: unknown): string {
  if (typeof raw !== 'string') throw new Error('Invalid note')
  const tooLong = `Keep the note under ${MAX_NOTE_CHARS.toLocaleString('en-US')} characters.`
  if (raw.length > MAX_NOTE_CHARS * 4) throw new Error(tooLong)
  const text = plainText(raw).trim()
  if (text.length > MAX_NOTE_CHARS) throw new Error(tooLong)
  return text
}

/**
 * The note as the task will read it, trimmed: empty when there is none. Throws when the file is
 * there but can't be used (a link, a folder, or far too big), so a run never silently drops it.
 */
export function readChapterNote(folder: string, chapter: string): string {
  const file = notePath(folder, chapter)
  let size: number
  try {
    const info = lstatSync(file)
    if (!info.isFile() || !isWithinDirectory(file, folder)) throw new Error(`notes/${chapter}.md is not a plain file inside the video folder.`)
    size = info.size
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
  if (size > MAX_NOTE_BYTES) throw new Error(`notes/${chapter}.md is too big for a note. Shorten it to under ${MAX_NOTE_CHARS.toLocaleString('en-US')} characters.`)
  // trim() also drops a byte-order mark.
  return readFileSync(file, 'utf8').trim()
}

function checkedEntry(raw: unknown): ChapterNoteEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const { at, text, usedBy } = raw as Record<string, unknown>
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at)) || typeof text !== 'string') return null
  return { at, text: text.slice(0, MAX_NOTE_CHARS), usedBy: typeof usedBy === 'string' && Number.isFinite(Date.parse(usedBy)) ? usedBy : null }
}

/** Saved notes, oldest first. A missing or damaged file reads as no history. */
export function readNoteHistory(folder: string, chapter: string): ChapterNoteEntry[] {
  const raw = readJson(historyPath(folder, chapter), MAX_HISTORY_BYTES, folder)
  if (!Array.isArray(raw)) return []
  return raw.map(checkedEntry).filter((entry): entry is ChapterNoteEntry => entry !== null).slice(-MAX_HISTORY)
}

/**
 * Saves a checked note and adds it to the history (the last 50 are kept). An empty note removes the
 * file, so the task gets no `note=`. False when the text is already the saved note: nothing is written.
 */
export function saveChapterNote(folder: string, chapter: string, text: string, at: string): boolean {
  if (text === readChapterNote(folder, chapter)) return false
  notesFolder(folder)
  const file = notePath(folder, chapter)
  if (text) writeTextAtomic(file, `${text}\n`)
  else rmSync(file, { force: true })
  // The note is saved; a history that can't be written (a file held open) must not report it as unsaved.
  try {
    writeJsonAtomic(historyPath(folder, chapter), [...readNoteHistory(folder, chapter), { at, text, usedBy: null }].slice(-MAX_HISTORY))
  } catch (error) {
    logger.warn('longform.note.history_not_saved', errorSummary(error))
  }
  return true
}

/**
 * A run of the chapter starts with this note: the newest history entry records the run (its
 * `startedAt`) unless an earlier run already used it. A note edited by hand since the last save is
 * added as a new entry first, so the history shows what the run really read. False without a note.
 */
export function markNoteUsed(folder: string, chapter: string, runStartedAt: string): boolean {
  const note = readChapterNote(folder, chapter)
  if (!note) return false
  // History keeps at most 4,000 characters of a note; a longer one edited by hand compares the same way.
  const text = note.slice(0, MAX_NOTE_CHARS)
  const history = readNoteHistory(folder, chapter)
  const last = history[history.length - 1]
  if (last && last.text === text) {
    if (last.usedBy) return true
    last.usedBy = runStartedAt
  } else {
    history.push({ at: new Date().toISOString(), text, usedBy: runStartedAt })
  }
  notesFolder(folder)
  writeJsonAtomic(historyPath(folder, chapter), history.slice(-MAX_HISTORY))
  return true
}
