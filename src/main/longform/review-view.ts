import { execFile } from 'child_process'
import { lstatSync, readdirSync } from 'fs'
import { join } from 'path'
import { promisify } from 'util'
import { isWithinDirectory, authorizeImage, authorizeVideo } from '../security'
import { resolveBinary } from '../tools'
import { readJson, fileTime } from './json-file'
import { readTextFile } from './research'
import { upstreamFixes } from './upstream-fixes'
import { findVideo, phaseInputs, tryReadProject } from './videos'
import type { ReviewView, SheetImage } from '../../shared/longform-final'

/**
 * The review and the final video (docs/LONGFORM_PLAN.md § 3 Phase 7): logs/review.json,
 * review/review.md, the contact sheets and renders/final.mp4. Read only: the review task writes
 * them, and AI tasks write them loosely, so every field is checked and nothing here throws for
 * a file that is missing or odd.
 */

const execFileAsync = promisify(execFile)

const MAX_MARKDOWN_BYTES = 300 * 1024
const MAX_JSON_BYTES = 4 * 1024 * 1024
const MAX_SHEETS = 60
const MAX_LINES = 50
const MAX_LOG_ENTRIES = 200
const MAX_LINE = 500
/** Longer lines of review.md are cut before any pattern runs on them. */
const MAX_SCAN_LINE = 2000
const MAX_REASON = 160
const PROBE_TIMEOUT_MS = 10_000
const CHAPTER_MENTION = /\bch\d{2}\b/gi
const FIX_HEADING = /fix|blocking|needs fixing/i

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

/** A number, or a string that starts with one ("-14.0 LUFS"). */
function number(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string') return null
  const match = value.trim().match(/^-?\d+(?:\.\d+)?/)
  return match ? Number(match[0]) : null
}

function firstNumber(source: Record<string, unknown> | null, keys: string[]): number | null {
  for (const key of keys) {
    const value = number(source?.[key])
    if (value !== null) return value
  }
  return null
}

function plainFile(folder: string, path: string): { size: number } | null {
  try {
    const info = lstatSync(path)
    if (!info.isFile() || !isWithinDirectory(path, folder)) return null
    return { size: info.size }
  } catch {
    return null
  }
}

// ---- Lines of text --------------------------------------------------------------------------------

/** Markdown marks removed and spaces collapsed, cut at `max` characters. */
function plain(value: string, max: number): string {
  const line = value.replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}

const MAIN_KEYS = ['problem', 'issue', 'text', 'message', 'summary', 'description', 'title', 'what', 'note']
const WHERE_KEYS = ['chapter', 'shot', 'id', 'time', 'at']
const FIX_KEYS = ['fix', 'reason', 'action']

function primitiveText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

/** One entry of `blocking` or `needsYourCall`: a string as it is, an object as one readable line. */
function lineOf(entry: unknown): string | null {
  if (typeof entry === 'string') return entry.trim() ? plain(entry, MAX_LINE) : null
  const object = record(entry)
  if (!object) return null
  const pick = (keys: string[]): string[] => keys.flatMap((key) => primitiveText(object[key]) ?? [])
  const main = pick(MAIN_KEYS)[0]
  if (!main) {
    const parts = Object.entries(object).flatMap(([key, value]) => {
      const part = primitiveText(value)
      return part ? [`${key}: ${part}`] : []
    })
    return parts.length ? plain(parts.join(', '), MAX_LINE) : null
  }
  const where = pick(WHERE_KEYS).join(' ')
  const fix = pick(FIX_KEYS)[0]
  const owner = primitiveText(object.owner)
  return plain(`${where ? `${where}: ` : ''}${main}${fix ? ` Fix: ${fix}` : ''}${owner ? ` (${owner})` : ''}`, MAX_LINE)
}

/** `undefined` when the log has no such field, so the review.md fallback can be tried. */
function logLines(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined
  // Sliced first: the log can hold a million entries, and only a few more than the shown lines are needed
  // (an entry with nothing to show is skipped).
  const entries = (Array.isArray(value) ? value : [value]).slice(0, MAX_LOG_ENTRIES)
  const lines = entries.flatMap((entry) => lineOf(entry) ?? []).slice(0, MAX_LINES)
  // A count ("needsYourCall": 14) says nothing to show.
  return !Array.isArray(value) && !lines.length ? undefined : lines
}

// ---- review.md ------------------------------------------------------------------------------------

interface Section {
  heading: string
  /** Everything under the heading, down to the next heading of the same or a higher level. */
  lines: string[]
}

function sectionsOf(markdown: string): Section[] {
  // A line is cut before any pattern sees it, so one huge line can't make a pattern crawl.
  const lines = markdown.split(/\r?\n/).map((line) => (line.length > MAX_SCAN_LINE ? line.slice(0, MAX_SCAN_LINE) : line))
  const heading = (line: string): { level: number; text: string } | null => {
    const match = line.match(/^(#{1,6})\s+(.*)$/)
    if (!match) return null
    // The closing hashes and spaces come off by hand: a pattern for them is slow on long runs of spaces.
    let end = match[2].length
    while (end > 0 && /[\s#]/.test(match[2][end - 1])) end--
    return { level: match[1].length, text: match[2].slice(0, end) }
  }
  const sections: Section[] = []
  let fenced = false
  for (let index = 0; index < lines.length; index++) {
    if (/^\s*```/.test(lines[index])) fenced = !fenced
    const start = fenced ? null : heading(lines[index])
    if (!start) continue
    let end = index + 1
    while (end < lines.length) {
      const next = heading(lines[end])
      if (next && next.level <= start.level) break
      end++
    }
    sections.push({ heading: start.text, lines: lines.slice(index + 1, end) })
  }
  return sections
}

/** Top-level list items of a section ("1. …" or "- …"), as plain lines. */
function listItems(section: Section): string[] {
  return section.lines.flatMap((line) => {
    const match = line.match(/^(?:\d+[.)]|[-*])\s+(.+)$/)
    return match ? plain(match[1], MAX_LINE) : []
  }).slice(0, MAX_LINES)
}

/** A section that begins "None." has nothing to fix, even when its table names chapters it checked. */
function saysNone(section: Section): boolean {
  const first = section.lines.find((line) => line.trim() && !/^\s*#/.test(line))
  return !first || /^\W*(none|no\b|nothing)/i.test(first.trim())
}

function chaptersIn(line: string): string[] {
  return [...new Set((line.match(CHAPTER_MENTION) ?? []).map((id) => id.toLowerCase()))]
}

/** A table row or list item as one short sentence. */
function reasonOf(line: string): string {
  const cells = line.split('|').map((cell) => cell.trim()).filter(Boolean)
  const joined = (line.includes('|') ? cells.join(' · ') : line).replace(/^\s*(?:\d+[.)]|[-*])\s+/, '')
  return plain(joined, MAX_REASON)
}

/** A table's rule line ("| --- | :-: |"): only spaces, colons, bars and dashes, with a dash. Linear. */
function isTableRule(line: string): boolean {
  return /^[\s:|-]*$/.test(line) && line.includes('-')
}

/** `owners`: the steps a line belongs to. One that only names a chapter ("voice: p07 in ch02 …") asks for that step, not the chapter (BUG-264). */
function fixChaptersOf(blocking: string[], markdown: string | null, owners: (line: string) => string[]): ReviewView['fixChapters'] {
  const found = new Map<string, string>()
  const asked = (line: string): string[] => {
    const named = chaptersIn(line)
    const steps = named.length ? owners(line) : []
    return steps.length ? named.filter((chapter) => steps.includes(chapter)) : named
  }
  const add = (chapter: string, reason: string): void => {
    if (!found.has(chapter)) found.set(chapter, reason || 'named in the review')
  }
  for (const line of blocking) for (const chapter of asked(line)) add(chapter, plain(line, MAX_REASON))
  if (markdown) {
    for (const section of sectionsOf(markdown)) {
      if (!FIX_HEADING.test(section.heading) || saysNone(section)) continue
      for (const line of section.lines) {
        if (isTableRule(line)) continue
        for (const chapter of asked(line)) add(chapter, reasonOf(line))
      }
    }
  }
  return [...found].map(([chapter, reason]) => ({ chapter, reason })).sort((a, b) => a.chapter.localeCompare(b.chapter))
}

// ---- The final video ------------------------------------------------------------------------------

const probeCache = new Map<string, { seconds: number | null; resolution: string | null }>()

/** ffprobe's duration and size for a final.mp4 the log doesn't describe. Cached per file, size and modified time. */
async function probeFinal(path: string, size: number, modified: number): Promise<{ seconds: number | null; resolution: string | null }> {
  const key = `${path}|${size}|${modified}`
  const cached = probeCache.get(key)
  if (cached) return cached
  let result: { seconds: number | null; resolution: string | null } = { seconds: null, resolution: null }
  try {
    const { stdout } = await execFileAsync(resolveBinary('ffprobe'), [
      '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', path
    ], { timeout: PROBE_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true, encoding: 'utf8' })
    const parsed = record(JSON.parse(stdout))
    const stream = record(Array.isArray(parsed?.streams) ? parsed.streams[0] : null)
    const width = number(stream?.width)
    const height = number(stream?.height)
    const seconds = number(record(parsed?.format)?.duration)
    result = {
      seconds: seconds !== null && seconds > 0 ? Math.round(seconds * 1000) / 1000 : null,
      resolution: width && height ? `${width}x${height}` : null
    }
  } catch { /* no ffprobe, or the file isn't a video: the log's numbers are all there is */ }
  if (probeCache.size >= 20) probeCache.clear()
  probeCache.set(key, result)
  return result
}

function resolutionOf(value: unknown): string | null {
  if (typeof value === 'string' && /^\d{2,5}\s*[x×]\s*\d{2,5}$/i.test(value.trim())) return value.trim().replace(/\s+/g, '').replace('×', 'x')
  const object = record(value)
  const width = number(object?.width)
  const height = number(object?.height)
  return width && height ? `${width}x${height}` : null
}

// ---- Sheets ---------------------------------------------------------------------------------------

function allSheets(folder: string): SheetImage[] {
  const sheets = join(folder, 'review', 'sheets')
  let names: string[]
  try {
    names = readdirSync(sheets, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.png'))
      .map((entry) => entry.name)
      .sort()
      .slice(0, MAX_SHEETS)
  } catch {
    return []
  }
  return names.map((name) => {
    try {
      return { name, file: authorizeImage(join(sheets, name), folder), version: fileTime(join(sheets, name)) }
    } catch {
      return { name, file: null }
    }
  })
}

// ---- The view -------------------------------------------------------------------------------------

/** When a file last changed; 0 when it is gone, which can happen while the page is put together. */
function changedAt(path: string): number {
  try { return lstatSync(path).mtimeMs } catch { return 0 }
}

export async function reviewView(id: unknown): Promise<ReviewView> {
  const video = findVideo(id)
  const folder = video.folder
  const problems: string[] = []

  const logPath = join(folder, 'logs', 'review.json')
  const log = record(readJson(logPath, MAX_JSON_BYTES, folder))
  const logExists = plainFile(folder, logPath) !== null
  if (logExists && !log) problems.push('logs/review.json couldn’t be read (it may be damaged or over 4 MB), so only the files themselves are shown')
  const status = typeof log?.status === 'string' ? log.status : null
  if (status && status !== 'done') {
    const reason = typeof log?.reason === 'string' && log.reason.trim() ? `: ${plain(log.reason, 300)}` : ''
    problems.push(`The review task says “${plain(status, 40)}”${reason}`)
  }

  const markdownFile = readTextFile(join(folder, 'review', 'review.md'), MAX_MARKDOWN_BYTES, folder)
  if (!markdownFile && log) problems.push('review/review.md is missing')
  if (markdownFile?.truncated) problems.push('review.md is longer than 300 KB; only the start is shown')
  const markdown = markdownFile?.text ?? null

  // The final video.
  const finalPath = join(folder, 'renders', 'final.mp4')
  const finalFile = plainFile(folder, finalPath)
  const logFinal = record(log?.final)
  let final: ReviewView['final'] = null
  if (finalFile || logFinal) {
    let file: string | null = null
    if (finalFile) {
      try { file = authorizeVideo(finalPath, folder) } catch { file = null }
    } else {
      problems.push('renders/final.mp4 is missing')
    }
    let seconds = firstNumber(logFinal, ['durationS', 'seconds', 'duration', 'durationSeconds'])
    let resolution = resolutionOf(logFinal?.resolution)
    if (finalFile && (seconds === null || resolution === null)) {
      const probed = await probeFinal(finalPath, finalFile.size, changedAt(finalPath))
      seconds ??= probed.seconds
      resolution ??= probed.resolution
    }
    const frames = firstNumber(logFinal, ['frames'])
    // Other music since the review: its own numbers, while they are about this very file (change-music.ts).
    const music = record(readJson(join(folder, '.work', 'music', 'numbers.json'), 64 * 1024, folder))
    const mixed = finalFile && music?.size === finalFile.size && Math.abs(changedAt(finalPath) - Number(music.time)) < 1 ? music : null
    const size = finalFile ? finalFile.size : firstNumber(logFinal, ['sizeBytes'])
    final = {
      file,
      seconds,
      frames: frames !== null && frames >= 0 ? Math.floor(frames) : null,
      resolution,
      lufs: firstNumber(mixed ?? logFinal, ['integratedLufs', 'lufs']),
      truePeak: firstNumber(mixed ?? logFinal, ['truePeakDbtp', 'truePeak']),
      sizeBytes: size !== null && size >= 0 ? Math.floor(size) : null
    }
  }

  const project = tryReadProject(folder)
  if (!project) problems.push('project.json couldn’t be read, so the approval can’t be shown')

  // Problems to fix and calls for the user: the log's own lists, else review.md's lists
  // (the sample's log holds `needsYourCall` as a count, with the notes in review.md).
  const sections = markdown ? sectionsOf(markdown) : []
  const fromMarkdown = (heading: RegExp): string[] => {
    const section = sections.find((entry) => heading.test(entry.heading))
    return section && !saysNone(section) ? listItems(section) : []
  }
  const blocking = logLines(log?.blocking) ?? fromMarkdown(/^blocking\b/i)
  const callLines = logLines(log?.needsYourCall)
  const needsYourCall = callLines?.length ? callLines : fromMarkdown(/needs your call/i)

  // The rest of what it found, by the step that owns it: chapters join the fix round, other steps get their own button.
  const chapters = (phaseInputs(folder).chapters ?? []).map((chapter) => chapter.id)
  const upstream = upstreamFixes(log, { self: 'review', chapters, reason: status === 'blocked' && typeof log?.reason === 'string' ? log.reason : null })
  const fixChapters = fixChaptersOf(blocking, markdown, (line) => upstreamFixes({ blocking: [line] }, { self: 'review', chapters }).map(({ phaseId }) => phaseId))
  // Only what stops the video asks for a chapter again; the rest are notes, with the same button.
  for (const { phaseId, lines, blocks } of upstream) {
    if (blocks && chapters.includes(phaseId) && !fixChapters.some((fix) => fix.chapter === phaseId)) fixChapters.push({ chapter: phaseId, reason: plain(lines.join(' '), MAX_REASON) })
  }

  return {
    final,
    reviewMarkdown: markdown,
    blocking,
    needsYourCall,
    // Said only when the review finished and nothing in it stops the video (BUG-265).
    clean: status === 'done' && !blocking.length && !needsYourCall.length && !fixChapters.length && !upstream.some(({ blocks }) => blocks),
    fixChapters: fixChapters.sort((a, b) => a.chapter.localeCompare(b.chapter)),
    fixSteps: upstream.filter(({ phaseId }) => !fixChapters.some((fix) => fix.chapter === phaseId)),
    reviewedAt: log ? new Date(changedAt(logPath)).toISOString() : null,
    sheets: allSheets(folder),
    approved: project?.approvals.final != null,
    problems
  }
}
