import { closeSync, lstatSync, openSync, readSync, readdirSync } from 'fs'
import { join } from 'path'
import { authorizeImage } from '../security'
import { musicCreditProblems } from './change-music'
import { fileTime } from './json-file'
import { readTextFile } from './research'
import { chapterLive, getVideo, isVideoBusy } from './runner'
import { findVideo, readProject, updateProject } from './videos'
import { formatOf, markOutOfDate } from './phases'
import type { SheetImage, YouTubeView } from '../../shared/longform-final'
import type { VideoDetail } from '../../shared/longform-videos'

/**
 * A video's YouTube files (docs/LONGFORM_PLAN.md § 1 and § 3 Phase 8): what the youtube task wrote
 * into upload/ (the skill's references/project-contract.md § 8), read for display with a check
 * of each file, and the per-video switch that turns them on. Read only, apart from the switch.
 */

const MAX_TITLE_FILE_BYTES = 64 * 1024
const MAX_TEXT_BYTES = 20 * 1024
const MAX_CHECKLIST_BYTES = 40 * 1024
const MAX_CAPTIONS_BYTES = 5 * 1024 * 1024
const MAX_TITLES = 10
const MAX_THUMBNAILS = 6
const MAX_UPLOAD_NAMES = 200
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024
const TITLE_LIMIT = 100
/** A line of title-options.md is cut here before any pattern runs on it (a title is far shorter). */
const MAX_TITLE_LINE = 500
const TITLE_SHOWN = 60
const TAGS_LIMIT = 500
const DESCRIPTION_LIMIT = 5000
const MIN_CHAPTERS = 3
const BUSY_MESSAGE = 'A phase of this video is running, queued or waiting to continue after a limit. Stop it first, then change the YouTube files setting.'

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

function plainFileSize(path: string): number | null {
  try {
    const info = lstatSync(path)
    return info.isFile() ? info.size : null
  } catch {
    return null
  }
}

/** The text of an upload/ file, trimmed, or null when it is missing or empty. */
function uploadText(folder: string, name: string, max: number): { text: string; truncated: boolean } | null {
  const read = readTextFile(join(folder, 'upload', name), max, folder)
  const text = read?.text.replace(/\r\n?/g, '\n').trim()
  return read && text ? { text, truncated: read.truncated } : null
}

/** A title line without its markdown: bold, italics, code, links, quotes. */
function plainTitle(line: string): string {
  // Cut first, and the link text can't hold another `[`: a line of brackets then costs one pass, not one per bracket.
  return line.slice(0, MAX_TITLE_LINE)
    .replace(/!?\[([^\][]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]+/g, '')
    .replace(/^["“”'‘’]+|["“”'‘’]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** A bullet that explains the title above it ("Why it works: …", "Why:"), not a title (BUG-096). */
const EXPLANATION = /^why\b[^:]{0,30}:/i

/**
 * Numbered lines when the file has any, else top-level bullets. At most MAX_TITLES. A numbered line is
 * always a title: explanations are never numbered, and a title may well start with "Why" (BUG-096).
 */
function parseTitles(text: string): string[] {
  const lines = text.split('\n').map((line) => (line.length > MAX_TITLE_LINE ? line.slice(0, MAX_TITLE_LINE) : line))
  const numbered = lines.map((line) => /^\s{0,3}\d{1,2}[.)]\s+(.+)$/.exec(line)?.[1])
  const bulleted = lines.map((line) => /^\s{0,1}[-*+]\s+(.+)$/.exec(line)?.[1])
  const useNumbered = numbered.some(Boolean)
  return (useNumbered ? numbered : bulleted)
    .filter((line): line is string => !!line)
    .map(plainTitle)
    .filter((title) => title.length > 0 && (useNumbered || !EXPLANATION.test(title)))
    .slice(0, MAX_TITLES)
}

/** SRT blocks that hold a time line, so a long file costs one pass and no list. */
function countCues(text: string): number {
  return text.split('\n').filter((line) => /^\s*\d{1,2}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/.test(line)).length
}

/** Width and height from a PNG's header (8-byte signature, then the IHDR chunk), or null. */
function pngSize(path: string): { width: number; height: number } | null {
  let handle: number | null = null
  try {
    handle = openSync(path, 'r')
    const header = Buffer.alloc(24)
    if (readSync(handle, header, 0, 24, 0) < 24) return null
    if (header.readUInt32BE(0) !== 0x89504e47 || header.readUInt32BE(4) !== 0x0d0a1a0a || header.toString('latin1', 12, 16) !== 'IHDR') return null
    return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) }
  } catch {
    return null
  } finally {
    if (handle !== null) try { closeSync(handle) } catch { /* nothing to close */ }
  }
}

/** upload/thumbnail*.png, `thumbnail.png` first, each checked against the video's folder. */
function thumbnailsOf(folder: string, problems: string[]): SheetImage[] {
  let names: string[] = []
  try {
    names = readdirSync(join(folder, 'upload')).slice(0, MAX_UPLOAD_NAMES)
  } catch { /* no upload/ folder */ }
  const found = names.filter((name) => /^thumbnail.*\.png$/i.test(name)).sort((a, b) => {
    const first = (name: string): number => (name.toLowerCase() === 'thumbnail.png' ? 0 : 1)
    return first(a) - first(b) || a.localeCompare(b)
  }).slice(0, MAX_THUMBNAILS)
  const wrongSize: string[] = []
  const tooBig: string[] = []
  const images = found.map((name): SheetImage => {
    const path = join(folder, 'upload', name)
    const bytes = plainFileSize(path)
    if (bytes === null) return { name, file: null }
    const size = pngSize(path)
    if (!size || size.width !== 1280 || size.height !== 720) wrongSize.push(name)
    if (bytes > MAX_THUMBNAIL_BYTES) tooBig.push(name)
    try {
      return { name, file: authorizeImage(path, folder), version: fileTime(path) }
    } catch {
      return { name, file: null }
    }
  })
  if (wrongSize.length) problems.push(`${plural(wrongSize.length, 'thumbnail is', 'thumbnails are')} not 1280×720 (${wrongSize.join(', ')})`)
  if (tooBig.length) problems.push(`${plural(tooBig.length, 'thumbnail is', 'thumbnails are')} over 2 MB (${tooBig.join(', ')})`)
  return images
}

/** upload/cover.png, a short's cover frame: shown when it is there, and said when it isn't 1080×1920. */
function coverOf(folder: string, problems: string[]): SheetImage | null {
  const path = join(folder, 'upload', 'cover.png')
  const bytes = plainFileSize(path)
  if (bytes === null) return null
  const size = pngSize(path)
  if (!size || size.width !== 1080 || size.height !== 1920) problems.push('cover.png is not 1080×1920')
  if (bytes > MAX_THUMBNAIL_BYTES) problems.push('cover.png is over 2 MB')
  try {
    return { name: 'cover.png', file: authorizeImage(path, folder), version: fileTime(path) }
  } catch {
    return { name: 'cover.png', file: null }
  }
}

function chapterProblems(chapters: string, problems: string[]): void {
  const lines = chapters.split('\n').map((line) => line.trim()).filter(Boolean)
  if (!/^0{1,2}:00(?::00)?(\s|$)/.test(lines[0] ?? '')) problems.push('chapters.txt does not start with 00:00')
  if (lines.length < MIN_CHAPTERS) problems.push(`chapters.txt has ${plural(lines.length, 'chapter', 'chapters')}; YouTube needs at least ${MIN_CHAPTERS}`)
}

export function youtubeView(id: unknown): YouTubeView {
  const video = findVideo(id)
  const folder = video.folder
  const project = readProject(folder)
  const enabled = project.youtube.enabled
  // A short's files are a Shorts package (docs/LONGFORM_SHORTS_PLAN.md): no chapters and no thumbnails, an optional cover.
  const format = formatOf(project)
  const vertical = format === 'vertical'
  const problems: string[] = []

  const titleFile = uploadText(folder, 'title-options.md', MAX_TITLE_FILE_BYTES)
  const description = uploadText(folder, 'description.md', MAX_TEXT_BYTES)
  const chapters = vertical ? null : uploadText(folder, 'chapters.txt', MAX_TEXT_BYTES)
  const tags = uploadText(folder, 'tags.txt', MAX_TEXT_BYTES)
  const pinned = uploadText(folder, 'pinned-comment.md', MAX_TEXT_BYTES)
  const checklist = uploadText(folder, 'checklist.md', MAX_CHECKLIST_BYTES)
  const captionsText = uploadText(folder, 'captions.srt', MAX_CAPTIONS_BYTES)
  const titles = titleFile ? parseTitles(titleFile.text) : []
  const thumbnails = vertical ? [] : thumbnailsOf(folder, problems)
  const cover = vertical ? coverOf(folder, problems) : null
  const ready = !!(titleFile || description)
  const anyFile = !!(titleFile || description || chapters || tags || pinned || checklist || captionsText || thumbnails.length || cover)

  // Something they were made from changed since (BUG-212). Also while a redo of Ending is stopped: they are still the old ones.
  if (enabled && anyFile && project.phases.ending?.outOfDate && !chapterLive(video.id, 'ending')) {
    problems.unshift(project.phases.review?.outOfDate
      ? 'Something in the video was changed after these files were made. Run Review again, then redo Ending, so the chapter times, captions and description match.'
      : 'These files are from an earlier version of the video. Chapter times, captions and the description may not match. Redo Ending to make them again.')
  }
  if (!enabled) problems.unshift('YouTube files are off for this video')
  if (!anyFile) {
    problems.push(enabled ? 'upload/ is empty. Run the Ending phase to make the YouTube files.' : 'upload/ is empty')
    return {
      enabled, format, cover, ready, titles, description: null, chapters: null, tags: null, captions: null, thumbnails, pinnedComment: null, checklist: null, problems
    }
  }

  if (enabled) {
    const missing = [
      ['title-options.md', titleFile], ['description.md', description], ...(vertical ? [] : [['chapters.txt', chapters]]), ['tags.txt', tags],
      ['captions.srt', captionsText], ['pinned-comment.md', pinned], ['checklist.md', checklist]
    ].filter(([, file]) => !file).map(([name]) => name as string)
    if (missing.length) problems.push(`upload/ is missing ${missing.join(', ')}`)
    if (!vertical && !thumbnails.length) problems.push('upload/ has no thumbnail')
  }
  if (titleFile && !titles.length) problems.push('title-options.md has no numbered or bulleted titles')
  const tooLong = titles.filter((title) => title.length > TITLE_LIMIT).length
  if (tooLong) problems.push(`${plural(tooLong, 'title is', 'titles are')} over ${TITLE_LIMIT} characters`)
  const cutOff = titles.filter((title) => title.length > TITLE_SHOWN && title.length <= TITLE_LIMIT).length
  if (cutOff) problems.push(`${plural(cutOff, 'title is', 'titles are')} over ${TITLE_SHOWN} characters and may be cut off in search`)
  if (description?.truncated) problems.push('description.md is over 20 KB; only the start is shown')
  else if (description && description.text.length > DESCRIPTION_LIMIT) problems.push(`The description is over YouTube’s ${DESCRIPTION_LIMIT}-character limit`)
  if (enabled && description && !description.truncated) problems.push(...musicCreditProblems(folder, description.text))
  if (tags && tags.text.length > TAGS_LIMIT) problems.push(`tags are over ${TAGS_LIMIT} characters`)
  if (chapters) chapterProblems(chapters.text, problems)
  const cues = captionsText ? countCues(captionsText.text) : null
  if (cues === 0) problems.push('captions.srt has no captions')
  else if (captionsText?.truncated) problems.push('captions.srt is over 5 MB; only the start was counted')

  return {
    enabled,
    format,
    cover,
    ready,
    titles,
    description: description?.text ?? null,
    chapters: chapters?.text ?? null,
    tags: tags?.text ?? null,
    captions: cues === null ? null : { cues },
    thumbnails,
    pinnedComment: pinned?.text ?? null,
    checklist: checklist?.text ?? null,
    problems
  }
}

/**
 * Turns the video's YouTube files on or off. Refused while any phase of the video runs, is queued or
 * waits for a limit's reset, because the Ending phase reads the switch and a phase that starts during
 * the write could read the old one. A finished Ending phase becomes out of date so it can be redone.
 */
export async function setYoutube(id: unknown, enabled: unknown): Promise<VideoDetail> {
  if (typeof enabled !== 'boolean') throw new Error('Invalid YouTube setting')
  const video = findVideo(id)
  if (isVideoBusy(video.id)) throw new Error(BUSY_MESSAGE)
  await updateProject(video, (project) => {
    // Checked again here, in the write's turn, so a phase queued a moment ago is seen.
    if (isVideoBusy(video.id)) throw new Error(BUSY_MESSAGE)
    if (project.youtube.enabled === enabled) return
    project.youtube.enabled = enabled
    const saved = project.phases.ending
    if (saved?.status === 'done') markOutOfDate(saved)
  })
  return getVideo(video.id)
}
