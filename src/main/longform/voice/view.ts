import { closeSync, openSync, readFileSync, readSync, statSync } from 'fs'
import { join } from 'path'
import { authorizeAudio } from '../../security'
import { readJson } from '../json-file'
import { loadLongformSettings } from '../settings'
import { findVideo } from '../videos'
import { readManifest } from './manifest'
import { readVoiceLog } from './logs'
import { parseScript, type VoiceScript } from './script-text'
import type { NarrationParagraph, NarrationView } from '../../../shared/longform-content'

/** The narration screen: every paragraph's take and checks, the joined narration, and the chapter cuts. */

const MAX_SCRIPT_BYTES = 2 * 1024 * 1024

function isFile(file: string): boolean {
  try { return statSync(file).isFile() } catch { return false }
}

/**
 * The file's real path, authorized for `local-file://media/...` playback, or null when it is missing
 * or is a link that leads outside the folders it may live in.
 */
function playable(file: string, folders: string[]): string | null {
  if (!isFile(file)) return null
  try { return authorizeAudio(file, folders) } catch { return null }
}

/** Length of a PCM WAV from its header, without reading the samples. */
function wavSeconds(file: string): number | null {
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const header = Buffer.alloc(4096)
    const read = readSync(fd, header, 0, header.length, 0)
    if (read < 12 || header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') return null
    let at = 12
    let byteRate = 0
    while (at + 8 <= read) {
      const id = header.toString('ascii', at, at + 4)
      const size = header.readUInt32LE(at + 4)
      if (id === 'fmt ' && at + 16 <= read) byteRate = header.readUInt32LE(at + 16)
      if (id === 'data') {
        if (!byteRate) return null
        // A streamed WAV may leave the size unset; the file length is the next best thing.
        const bytes = size && size !== 0xffffffff ? size : statSync(file).size - at - 8
        return Math.round((bytes / byteRate) * 100) / 100
      }
      at += 8 + size + (size % 2)
    }
    return null
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function readText(file: string, max = 64 * 1024): string | null {
  try {
    if (statSync(file).size > max) return null
    const value = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim()
    return value || null
  } catch {
    return null
  }
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function narrationView(id: unknown): NarrationView {
  const video = findVideo(id)
  const folder = video.folder
  const storage = loadLongformSettings().storageFolder
  const audioFolders = [folder]
  // The narrator's reference clip may also be read from the shared style library.
  const refFolders = storage ? [folder, join(storage, 'styles')] : audioFolders
  let script: VoiceScript | null = null
  try {
    const file = join(folder, 'script', 'script.md')
    if (statSync(file).size <= MAX_SCRIPT_BYTES) script = parseScript(readFileSync(file, 'utf8'))
  } catch { /* no script yet */ }

  const manifest = readManifest(folder)
  const ranges = readJson(join(folder, 'audio', 'paragraphs.json'))
  const rangeList = Array.isArray(ranges) ? ranges.filter((entry): entry is { id: string; chapter: string; start: number; end: number } =>
    !!entry && typeof entry === 'object' && typeof entry.id === 'string') : []
  const log = readVoiceLog(folder)
  // A hand-run project has no manifest; its log still has each paragraph's pace and retries.
  const logged = readJson(join(folder, 'logs', 'voice.json'))
  const loggedParagraphs = new Map<string, Record<string, unknown>>()
  const loggedList = logged && typeof logged === 'object' ? (logged as { paragraphs?: unknown }).paragraphs : null
  if (Array.isArray(loggedList)) {
    for (const entry of loggedList) if (entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string') loggedParagraphs.set((entry as { id: string }).id, entry as Record<string, unknown>)
  }

  const ids = script?.paragraphs.map((paragraph) => ({ id: paragraph.id, chapter: paragraph.chapter, hash: paragraph.hash as string | null }))
    ?? rangeList.map((entry) => ({ id: entry.id, chapter: typeof entry.chapter === 'string' ? entry.chapter : '', hash: null }))
  const paragraphs: NarrationParagraph[] = ids.map(({ id: paragraphId, chapter, hash }) => {
    const file = playable(join(folder, 'audio', 'narration', `${paragraphId}.wav`), audioFolders)
    const entry = manifest.entries[paragraphId]
    if (entry && (hash === null || entry.hash === hash)) {
      return {
        id: paragraphId, chapter, status: entry.status, seconds: entry.seconds ?? (file ? wavSeconds(file) : null), wps: entry.wps,
        match: entry.match, seed: entry.seed, tries: entry.tries, note: entry.note, file
      }
    }
    const fromLog = loggedParagraphs.get(paragraphId)
    const changed = !!entry && hash !== null && entry.hash !== hash
    return {
      id: paragraphId,
      chapter,
      status: file && !changed ? 'passed' : 'todo',
      seconds: file ? wavSeconds(file) : null,
      wps: num(fromLog?.wordsPerSecond),
      match: null,
      seed: null,
      tries: num(fromLog?.retriesUsed) !== null ? (num(fromLog?.retriesUsed) as number) + 1 : 0,
      note: changed ? 'The text changed since this take; it will be spoken again.' : null,
      file
    }
  })

  const styleVoice = (() => {
    const style = readJson(join(folder, 'style', 'style.json'))
    const voice = style && typeof style === 'object' ? (style as { voice?: unknown }).voice : null
    return voice && typeof voice === 'object' ? voice as Record<string, unknown> : {}
  })()
  const project = readJson(join(folder, 'project.json'))
  const projectVoice = project && typeof project === 'object' && (project as { voice?: unknown }).voice && typeof (project as { voice?: unknown }).voice === 'object'
    ? (project as { voice: Record<string, unknown> }).voice : {}
  const refFile = playable(join(folder, 'style', 'voice', 'ref.wav'), refFolders)
  const description = typeof styleVoice.instruct === 'string' ? styleVoice.instruct : typeof projectVoice.voiceDescription === 'string' ? projectVoice.voiceDescription : null

  const narrationFile = playable(join(folder, 'audio', 'narration.wav'), audioFolders)
  const chaptersRaw = readJson(join(folder, 'video', 'chapters.json'))
  const chapterList = chaptersRaw && typeof chaptersRaw === 'object' ? (chaptersRaw as { chapters?: unknown }).chapters : null
  const chapters = Array.isArray(chapterList)
    ? chapterList.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object').map((entry) => ({
      id: String(entry.id ?? ''), title: String(entry.title ?? ''), start: num(entry.start) ?? 0, end: num(entry.end) ?? 0, frames: num(entry.frames) ?? 0
    }))
    : null

  return {
    ref: {
      file: refFile,
      text: readText(join(folder, 'style', 'voice', 'ref.txt')) ?? (typeof styleVoice.refText === 'string' ? styleVoice.refText : null),
      description,
      seconds: refFile ? wavSeconds(refFile) : null
    },
    narration: narrationFile ? { file: narrationFile, seconds: wavSeconds(narrationFile) ?? 0, lufs: log.lufs } : null,
    paragraphs,
    chapters,
    log: log.markdown
  }
}
