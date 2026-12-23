import { readFileSync, statSync } from 'fs'
import { join } from 'path'
import { authorizeAudio } from '../../security'
import { readJson, readPlainText, fileTime } from '../json-file'
import { loadLongformSettings } from '../settings'
import { findVideo, tryReadProject } from '../videos'
import { videoVoice, videoVoiceOutdated } from '../voices'
import { wavSeconds } from './audio'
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
  const scriptText = readPlainText(join(folder, 'script', 'script.md'), MAX_SCRIPT_BYTES, folder)
  const script: VoiceScript | null = scriptText === null ? null : parseScript(scriptText)

  const manifest = readManifest(folder)
  // Keep as it is on Voice (BUG-201): the takes stay although the script changed.
  const kept = tryReadProject(folder)?.phases.voice?.kept === true
  const ranges = readJson(join(folder, 'audio', 'paragraphs.json'), undefined, folder)
  const rangeList = Array.isArray(ranges) ? ranges.filter((entry): entry is { id: string; chapter: string; start: number; end: number } =>
    !!entry && typeof entry === 'object' && typeof entry.id === 'string') : []
  const log = readVoiceLog(folder)
  // A hand-run project has no manifest; its log still has each paragraph's pace and retries.
  const logged = readJson(join(folder, 'logs', 'voice.json'), undefined, folder)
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
    const version = file ? fileTime(file) : null
    if (entry && (hash === null || entry.hash === hash)) {
      return {
        id: paragraphId, chapter, status: entry.status, seconds: entry.seconds ?? (file ? wavSeconds(file) : null), wps: entry.wps,
        match: entry.match, seed: entry.seed, tries: entry.tries, note: entry.note, file, version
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
      note: !changed ? null : kept ? 'The text changed since this take, and you kept it as it is.' : 'The text changed since this take; it will be spoken again.',
      file,
      version
    }
  })

  const styleVoice = (() => {
    const style = readJson(join(folder, 'style', 'style.json'), undefined, folder)
    const voice = style && typeof style === 'object' ? (style as { voice?: unknown }).voice : null
    return voice && typeof voice === 'object' ? voice as Record<string, unknown> : {}
  })()
  const project = readJson(join(folder, 'project.json'))
  const projectVoice = project && typeof project === 'object' && (project as { voice?: unknown }).voice && typeof (project as { voice?: unknown }).voice === 'object'
    ? (project as { voice: Record<string, unknown> }).voice : {}
  // A saved voice picked for this video is the one its Voice phase clones.
  const saved = videoVoice(folder)
  const refFile = playable(saved ? saved.wav : join(folder, 'style', 'voice', 'ref.wav'), refFolders)
  const description = saved
    ? saved.description
    : typeof styleVoice.instruct === 'string' ? styleVoice.instruct : typeof projectVoice.voiceDescription === 'string' ? projectVoice.voiceDescription : null

  const narrationFile = playable(join(folder, 'audio', 'narration.wav'), audioFolders)
  const chaptersRaw = readJson(join(folder, 'video', 'chapters.json'), undefined, folder)
  const chapterList = chaptersRaw && typeof chaptersRaw === 'object' ? (chaptersRaw as { chapters?: unknown }).chapters : null
  const chapters = Array.isArray(chapterList)
    ? chapterList.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object').map((entry) => ({
      id: String(entry.id ?? ''), title: String(entry.title ?? ''), start: num(entry.start) ?? 0, end: num(entry.end) ?? 0, frames: num(entry.frames) ?? 0
    }))
    : null

  return {
    ref: {
      file: refFile,
      text: saved ? readText(saved.txt) : readText(join(folder, 'style', 'voice', 'ref.txt')) ?? (typeof styleVoice.refText === 'string' ? styleVoice.refText : null),
      description,
      seconds: refFile ? wavSeconds(refFile) : null,
      saved: saved ? { name: saved.name, title: saved.title, broken: saved.broken, outdated: videoVoiceOutdated(saved, folder) } : null,
      version: refFile ? fileTime(refFile) : null
    },
    narration: narrationFile ? { file: narrationFile, seconds: wavSeconds(narrationFile) ?? 0, lufs: log.lufs, version: fileTime(narrationFile) } : null,
    paragraphs,
    chapters,
    log: log.markdown
  }
}
