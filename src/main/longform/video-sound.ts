import { existsSync } from 'fs'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'path'
import { authorizeAudio, isWithinDirectory } from '../security'
import type { SoundCue, VideoSoundView } from '../../shared/longform-look'
import { readJson, fileTime } from './json-file'
import { libraryNames } from './sound-library'
import { findVideo } from './videos'

/**
 * What a video's Sound phase decided (`audio/cues.json`, `audio/credits.json`), shaped for the Sound
 * tab. Read only. Every file path returned is authorized for playback with the video folder as its
 * only allowed place; a file that is missing or outside the folder comes back as null and a problem.
 */

const MAX_TEXT = 500
/** A project file is untrusted: past these counts the rest is left out, so a huge file can't stall the app. */
const MAX_CUES = 500
const MAX_CHAPTERS = 200
const MAX_CREDITS = 500
/** A cue may end a hair after the video without it being worth a warning. */
const END_SLACK_S = 0.05

type Raw = Record<string, unknown>
type Chapter = VideoSoundView['chapters'][number]
type Credit = VideoSoundView['credits'][number]

function record(value: unknown): Raw | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Raw : null
}

function text(value: unknown, max = MAX_TEXT): string {
  return typeof value === 'string' ? value.replace(/\p{Cc}/gu, ' ').trim().slice(0, max) : ''
}

function textOrNull(value: unknown): string | null {
  return text(value) || null
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function addProblem(problems: string[], line: string): void {
  if (problems.length < 15) problems.push(line)
  else if (problems.length === 15) problems.push('There are more problems than are listed here.')
}

function round(value: number): number {
  return Math.round(value * 100) / 100
}

// ---- Files ---------------------------------------------------------------------------------------------

/** A path written in a project file, resolved inside the video folder: a path that leaves it is refused. */
function insideVideo(folder: string, value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 300 || /\p{Cc}/u.test(value) || isAbsolute(value)) return null
  const path = resolve(folder, value)
  const rel = relative(folder, path)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
  return path
}

/** The file's real path, authorized for playback, or null when it is missing, not audio or outside the folder. */
function audioFile(folder: string, value: unknown): string | null {
  const path = insideVideo(folder, value)
  if (!path || !existsSync(path) || !isWithinDirectory(path, folder)) return null
  try {
    return authorizeAudio(path, folder)
  } catch {
    return null
  }
}

function stem(path: string): string {
  const name = basename(path)
  return name.slice(0, name.length - extname(name).length).toLowerCase()
}

// ---- Chapters, credits ---------------------------------------------------------------------------------------

function readChapters(folder: string, problems: string[]): { chapters: Chapter[]; end: number | null } {
  const raw = record(readJson(join(folder, 'video', 'chapters.json')))
  const list = Array.isArray(raw?.chapters) ? raw.chapters : []
  const chapters: Chapter[] = []
  for (const item of list) {
    if (chapters.length >= MAX_CHAPTERS) {
      addProblem(problems, `video/chapters.json lists more than ${MAX_CHAPTERS} chapters, so only the first ${MAX_CHAPTERS} are shown.`)
      break
    }
    const chapter = record(item)
    const start = num(chapter?.start)
    const end = num(chapter?.end)
    const id = text(chapter?.id, 40)
    if (!chapter || !id || start === null || end === null || end < start) continue
    chapters.push({ id, title: text(chapter.title, 200) || id, start: round(start), end: round(end) })
  }
  const last = chapters[chapters.length - 1]
  return { chapters, end: last ? last.end : num(raw?.narrationSeconds) }
}

/** Finds the chapter a time falls in by binary search over the chapters sorted by start (sorted once, by the caller). */
function chapterAt(sorted: Chapter[], at: number): string | null {
  let low = 0
  let high = sorted.length - 1
  let found = -1
  while (low <= high) {
    const middle = (low + high) >> 1
    if (sorted[middle].start <= at) {
      found = middle
      low = middle + 1
    } else high = middle - 1
  }
  return found >= 0 && at < sorted[found].end ? sorted[found].id : null
}

function readCredits(folder: string, problems: string[]): Credit[] {
  const raw = readJson(join(folder, 'audio', 'credits.json'))
  const list = Array.isArray(raw) ? raw : Array.isArray(record(raw)?.files) ? (record(raw) as Raw).files as unknown[] : []
  const credits: Credit[] = []
  for (const item of list) {
    if (credits.length >= MAX_CREDITS) {
      addProblem(problems, `audio/credits.json lists more than ${MAX_CREDITS} sounds, so only the first ${MAX_CREDITS} are shown.`)
      break
    }
    const credit = record(item)
    const file = text(credit?.file, 300)
    if (!credit || !file) continue
    credits.push({
      kind: text(credit.kind, 20), id: text(credit.id, 60), file, title: text(credit.title, 200),
      author: text(credit.author, 200), source: text(credit.source), license: text(credit.license, 200), edit: textOrNull(credit.edit)
    })
  }
  return credits
}

// ---- The view ------------------------------------------------------------------------------------------------------

export function videoSoundView(id: unknown): VideoSoundView {
  const video = findVideo(id)
  const folder = video.folder
  const problems: string[] = []
  const names = libraryNames()
  const { chapters, end } = readChapters(folder, problems)
  const credits = readCredits(folder, problems)
  const byStart = [...chapters].sort((a, b) => a.start - b.start)
  // Each distinct file is checked and authorized once, however many cues use it.
  const files = new Map<string, string | null>()
  const fileFor = (rel: string): string | null => {
    if (!files.has(rel)) files.set(rel, audioFile(folder, rel))
    return files.get(rel) ?? null
  }

  const cuesPath = join(folder, 'audio', 'cues.json')
  const parsed = readJson(cuesPath)
  const cues = record(parsed)
  if (!cues) {
    addProblem(problems, existsSync(cuesPath)
      ? 'audio/cues.json can’t be read (it may be damaged).'
      : 'There are no sound cues yet. The Sound phase writes audio/cues.json.')
  }
  const used = new Set<string>()

  let music: VideoSoundView['music'] = null
  const musicCue = record(cues?.music)
  if (musicCue) {
    const rel = typeof musicCue.file === 'string' ? musicCue.file : ''
    const file = fileFor(rel)
    if (!file) addProblem(problems, `The music file ${rel || '(none named)'} is not in the video folder.`)
    if (rel) used.add(rel)
    const credited = credits.find((credit) => credit.kind === 'music' && credit.file === rel)
    const title = credited?.title || (rel ? names.music.get(stem(rel)) : '') || (rel ? basename(rel) : '')
    const start = num(musicCue.start) ?? 0
    music = {
      file, title, start,
      underVoiceLufs: num(musicCue.underVoiceLufs), gapsLufs: num(musicCue.gapsLufs),
      fadeInS: num(musicCue.fadeInS), fadeOutS: num(musicCue.fadeOutS),
      // The skill may write a sentence here instead of a time.
      fadeOutEndsAt: num(musicCue.fadeOutEndsAt)
    }
    if (end !== null && start >= end) addProblem(problems, `The music starts at ${round(start)} s, after the end of the video (${round(end)} s).`)
  }

  const sfx: SoundCue[] = []
  const cueList: unknown[] = Array.isArray(cues?.sfx) ? cues.sfx : []
  if (cueList.length > MAX_CUES) addProblem(problems, `audio/cues.json lists ${cueList.length} sound cues, so only the first ${MAX_CUES} are shown.`)
  for (const [index, item] of cueList.slice(0, MAX_CUES).entries()) {
    const cue = record(item)
    const at = num(cue?.at)
    if (!cue || at === null || at < 0) {
      addProblem(problems, `Sound cue ${index + 1} has no start time, so it is not shown.`)
      continue
    }
    const rel = typeof cue.file === 'string' ? cue.file : ''
    const file = fileFor(rel)
    const shot = textOrNull(cue.shot)
    const label = `${shot ? `${shot} at` : 'The cue at'} ${round(at)} s`
    if (!file) addProblem(problems, `${label}: the sound file ${rel || '(none named)'} is not in the video folder.`)
    if (rel) used.add(rel)
    const duration = num(cue.duration)
    if (end !== null && at >= end) addProblem(problems, `${label} starts after the end of the video (${round(end)} s), so it will be dropped.`)
    else if (end !== null && duration !== null && at + duration > end + END_SLACK_S) {
      addProblem(problems, `${label} runs past the end of the video (${round(end)} s), so it will be cut short.`)
    }
    sfx.push({
      shot, chapter: chapterAt(byStart, at), file,
      name: (rel ? names.sfx.get(stem(rel)) : '') || (rel ? basename(rel) : 'Unnamed sound'),
      at, offset: num(cue.offset) ?? 0, duration,
      fadeInS: num(cue.fadeInS), fadeOutS: num(cue.fadeOutS), gainDb: num(cue.gainDb),
      kind: textOrNull(cue.kind), why: textOrNull(cue.why)
    })
  }
  sfx.sort((a, b) => a.at - b.at)

  if (cues && credits.length === 0 && used.size > 0) addProblem(problems, 'audio/credits.json is missing or empty, so the sounds used are not credited.')
  else if (credits.length > 0) {
    const credited = new Set(credits.map((credit) => credit.file))
    const missing = [...used].filter((file) => !credited.has(file))
    if (missing.length > 0) addProblem(problems, `${missing.length === 1 ? 'A sound used' : `${missing.length} sounds used`} is not listed in audio/credits.json (${missing.slice(0, 3).join(', ')}).`)
  }
  if (cues && sfx.length + (music ? 1 : 0) > 0 && chapters.length === 0) {
    addProblem(problems, 'video/chapters.json is missing, so the cues are not matched to chapters.')
  }

  return {
    music,
    cues: sfx,
    credits,
    narration: fileFor('audio/narration.wav'),
    narrationVersion: fileTime(join(folder, 'audio', 'narration.wav')),
    chapters,
    problems
  }
}
