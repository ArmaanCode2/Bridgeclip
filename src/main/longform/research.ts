import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { copyFile, rm } from 'fs/promises'
import { createHash, randomUUID } from 'crypto'
import { basename, extname, join, parse } from 'path'
import { BrowserWindow, dialog, shell, type OpenDialogOptions } from 'electron'
import { readJson, writeJsonAtomicAsync } from './json-file'
import { isVideoBusy } from './runner'
import { checkSourceQuotes } from './quote-check'
import { findVideo, readProject, updateProject, type VideoEntry } from './videos'
import type { ProjectFile } from './phases'
import { isWithinDirectory } from '../security'
import type {
  ImportedReport, QuoteCheckResult, ResearchAngle, ResearchQuote, ResearchSource, ResearchView
} from '../../shared/longform-content'

/**
 * Reading and editing a video's research (docs/LONGFORM_PLAN.md § 3 Phase 3, § 5a): sources.json,
 * notes.md and angles.md as the research task wrote them, the reports the user attached, the choice
 * of angle and BridgeClip's own quote check. The task's files are only read here; the app writes
 * research/imported/, research/quote-check.json, project.json and the brief's Angle line.
 */

const MAX_SOURCES = 300
const MAX_QUOTES = 40
const MAX_SOURCES_BYTES = 2 * 1024 * 1024
export const MAX_NOTES_BYTES = 300 * 1024
const MAX_ANGLES = 12
const MAX_ANGLE_BODY = 6000
const MAX_ANGLE_TEXT = 1000
const MAX_REPORT_BYTES = 50 * 1024 * 1024
const MAX_REPORTS = 30
const MAX_RESULTS = 6000
const REPORT_EXTENSIONS = ['.pdf', '.docx', '.md', '.markdown', '.txt', '.html', '.htm']
const REPORT_FILTERS: OpenDialogOptions['filters'] = [
  { name: 'Research reports', extensions: ['pdf', 'docx', 'md', 'markdown', 'txt', 'html', 'htm'] },
  { name: 'PDF', extensions: ['pdf'] },
  { name: 'Word', extensions: ['docx'] },
  { name: 'Markdown', extensions: ['md', 'markdown'] },
  { name: 'Text', extensions: ['txt'] },
  { name: 'HTML', extensions: ['html', 'htm'] }
]
const BUSY_MESSAGE = 'This video is running a phase right now. Wait for it to finish, or stop it, then try again.'
/** Windows can't make a file with one of these names. */
const RESERVED_NAME = /^(con|prn|aux|nul|com\d|lpt\d)$/i
const QUOTE_STATUSES: readonly QuoteCheckResult['status'][] = ['found', 'not-found', 'unreadable', 'no-url']
const OPENABLE_FILE = /^(brief\.md|research\/[^/]+|research\/imported\/[^/]+|script\/[^/]+|logs\/[^/]+|audio\/narration\.wav|audio\/narration\/p\d+\.wav)$/
/** Plain documents, logs and audio. Anything that could run when opened (.bat, .exe, .lnk…) is never opened. */
const OPENABLE_EXTENSIONS = new Set(['.md', '.txt', '.json', '.log', '.pdf', '.docx', '.html', '.htm', '.csv', '.wav'])

// ---- Small helpers shared with script.ts --------------------------------------------------------------

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

export function assertIdle(video: VideoEntry): void {
  if (isVideoBusy(video.id)) throw new Error(BUSY_MESSAGE)
}

/**
 * A plain text file up to `max` bytes (a longer one is cut), or null when it is missing or isn't a plain file.
 * With `within`, also null unless the file's real path is inside that folder (a linked parent folder is refused).
 */
export function readTextFile(path: string, max: number, within?: string): { text: string; truncated: boolean } | null {
  try {
    if (within && !isWithinDirectory(path, within)) return null
    const info = lstatSync(path)
    if (!info.isFile()) return null
    const handle = openSync(path, 'r')
    try {
      const buffer = Buffer.alloc(Math.min(info.size, max))
      const length = readSync(handle, buffer, 0, buffer.length, 0)
      return { text: buffer.subarray(0, length).toString('utf8').replace(/^\uFEFF/, ''), truncated: info.size > max }
    } finally {
      closeSync(handle)
    }
  } catch {
    return null
  }
}

/** Writes next to the file and renames over it, so a reader never sees half a file. */
export function writeTextAtomic(path: string, text: string): void {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, text, 'utf8')
    renameSync(temp, path)
  } finally {
    if (existsSync(temp)) {
      try { unlinkSync(temp) } catch { /* left behind; harmless */ }
    }
  }
}

function researchFolder(video: VideoEntry): string {
  return join(video.folder, 'research')
}

function importedFolder(video: VideoEntry): string {
  return join(researchFolder(video), 'imported')
}

// ---- sources.json -------------------------------------------------------------------------------------

function checkedQuote(raw: unknown): ResearchQuote | null {
  const value = record(raw)
  const text = cleanText(value?.text, 4000)
  if (!value || !text) return null
  return { text, where: cleanText(value.where, 300), checked: cleanText(value.checked, 40) || null }
}

function checkedSource(raw: unknown): ResearchSource | null {
  const value = record(raw)
  const id = cleanText(value?.id, 40)
  if (!value || !id) return null
  const url = cleanText(value.url, 2000)
  let web: string | null = null
  try {
    if (/^https?:\/\//i.test(url)) web = new URL(url).href
  } catch { /* not an address */ }
  const quotes = Array.isArray(value.quotes) ? value.quotes.slice(0, MAX_QUOTES).map(checkedQuote) : []
  return {
    id,
    title: cleanText(value.title, 300) || id,
    url: web,
    publisher: cleanText(value.publisher, 300),
    published: cleanText(value.published, 60),
    type: cleanText(value.type, 40),
    reliability: cleanText(value.reliability, 20),
    // A quote result's `quote` is a position in this list, so the view and the check must both use it.
    quotes: quotes.filter((quote): quote is ResearchQuote => quote !== null)
  }
}

function loadSources(video: VideoEntry): { sources: ResearchSource[]; problems: string[] } {
  const path = join(researchFolder(video), 'sources.json')
  if (!existsSync(path)) return { sources: [], problems: ['sources.json is missing'] }
  const raw = readJson(path, MAX_SOURCES_BYTES)
  if (!Array.isArray(raw)) return { sources: [], problems: ['sources.json couldn’t be read as a list of sources (it may be damaged or over 2 MB)'] }
  const sources: ResearchSource[] = []
  let skipped = 0
  for (const entry of raw.slice(0, MAX_SOURCES)) {
    const source = checkedSource(entry)
    if (!source || sources.some((other) => other.id === source.id)) skipped++
    else sources.push(source)
  }
  const problems: string[] = []
  if (skipped) problems.push(`${skipped} ${skipped === 1 ? 'entry' : 'entries'} in sources.json ${skipped === 1 ? 'was' : 'were'} skipped (no id, or the same id twice)`)
  if (raw.length > MAX_SOURCES) problems.push(`sources.json has more than ${MAX_SOURCES} entries; only the first ${MAX_SOURCES} are shown`)
  if (!sources.length && !skipped) problems.push('sources.json has no sources')
  return { sources, problems }
}

/** The web address of one source in a video's sources.json, or null when it has none (BUG-020). */
export function researchSourceUrl(id: unknown, sourceId: string): string | null {
  return loadSources(findVideo(id)).sources.find((source) => source.id === sourceId)?.url ?? null
}

// ---- angles.md ----------------------------------------------------------------------------------------

/** Each `## ` section is one angle: the heading is its title, the text under it is its body. */
function parseAngles(text: string): ResearchAngle[] {
  const angles: ResearchAngle[] = []
  let current: { title: string; lines: string[] } | null = null
  let fenced = false
  const close = (): void => {
    if (!current || angles.length >= MAX_ANGLES) return
    // A "---" rule between sections belongs to neither.
    const body = current.lines.join('\n').replace(/\s*\n-{3,}\s*$/, '').trim().slice(0, MAX_ANGLE_BODY)
    angles.push({ index: angles.length, title: current.title, body })
  }
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) fenced = !fenced
    const heading = fenced ? null : line.match(/^##\s+(.+?)\s*#*\s*$/)
    if (heading) {
      close()
      current = { title: heading[1].slice(0, 300), lines: [] }
    } else if (current) {
      current.lines.push(line)
    }
  }
  close()
  return angles
}

function loadAngles(video: VideoEntry): { angles: ResearchAngle[] | null; problem: string | null } {
  const file = readTextFile(join(researchFolder(video), 'angles.md'), MAX_NOTES_BYTES)
  if (!file) return { angles: null, problem: null }
  const angles = parseAngles(file.text)
  if (!angles.length) return { angles: null, problem: 'angles.md has no angle sections (a section starts with “## ”)' }
  return { angles, problem: null }
}

// ---- Imported reports and the quote check -------------------------------------------------------------

function listImported(video: VideoEntry): ImportedReport[] {
  try {
    return readdirSync(importedFolder(video), { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => ({ name: entry.name, bytes: statSync(join(importedFolder(video), entry.name)).size }))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 100)
  } catch {
    return []
  }
}

function checkedResult(raw: unknown): QuoteCheckResult | null {
  const value = record(raw)
  if (!value || typeof value.source !== 'string' || !Number.isInteger(value.quote) || (value.quote as number) < 0) return null
  if (!QUOTE_STATUSES.includes(value.status as QuoteCheckResult['status'])) return null
  return {
    source: value.source.slice(0, 40),
    quote: value.quote as number,
    status: value.status as QuoteCheckResult['status'],
    detail: typeof value.detail === 'string' ? value.detail.slice(0, 300) : null,
    ...(typeof value.hash === 'string' ? { hash: value.hash.slice(0, 64) } : {})
  }
}

/**
 * Ties a saved result to the quote it checked: the source's address and the quote's words. A redo of the
 * research reuses the ids S1, S2…, so the id and position alone can point at a different quote (BUG-025).
 */
function quoteHash(source: ResearchSource, quote: ResearchQuote): string {
  return createHash('sha256').update(`${source.url ?? ''}\n${quote.text}`).digest('hex').slice(0, 32)
}

/** The last quote check, keeping only results for quotes that are unchanged since; the rest are counted as out of date. */
function loadQuoteCheck(video: VideoEntry, sources: ResearchSource[]): ResearchView['quoteCheck'] {
  const raw = record(readJson(join(researchFolder(video), 'quote-check.json'), MAX_SOURCES_BYTES))
  if (!raw || typeof raw.checkedAt !== 'string' || !Array.isArray(raw.results)) return null
  const current = new Map<string, string>()
  for (const source of sources) source.quotes.forEach((quote, index) => current.set(`${source.id}#${index}`, quoteHash(source, quote)))
  const results: QuoteCheckResult[] = []
  let outdated = 0
  for (const result of raw.results.slice(0, MAX_RESULTS).map(checkedResult)) {
    if (!result) continue
    const { hash, ...shown } = result
    // A check saved before results carried a hash can't be tied to its quotes, so it counts as out of date too.
    if (hash && current.get(`${shown.source}#${shown.quote}`) === hash) results.push(shown)
    else outdated++
  }
  return { checkedAt: raw.checkedAt.slice(0, 40), results, outdated }
}

// ---- The research view ----------------------------------------------------------------------------------

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

export function researchView(id: unknown): ResearchView {
  const video = findVideo(id)
  const project = readProject(video.folder)
  const { sources, problems } = loadSources(video)

  const notesFile = readTextFile(join(researchFolder(video), 'notes.md'), MAX_NOTES_BYTES)
  if (!notesFile) problems.push('notes.md is missing')
  else if (notesFile.truncated) problems.push('notes.md is longer than 300 KB; only the start is shown')
  else {
    // Every fact in notes.md ends in [S#], and each of those ids must be in sources.json.
    const known = new Set(sources.map((source) => source.id))
    const cited = [...notesFile.text.matchAll(/\[(S\d+(?:\s*[,;]\s*S\d+)*)\]/g)].flatMap((match) => match[1].split(/\s*[,;]\s*/))
    const unknown = [...new Set(cited)].filter((source) => !known.has(source))
    if (sources.length && unknown.length) problems.push(`notes.md cites ${plural(unknown.length, 'source', 'sources')} that ${unknown.length === 1 ? 'isn’t' : 'aren’t'} in sources.json (${unknown.slice(0, 5).join(', ')}${unknown.length > 5 ? '…' : ''})`)
  }

  const unchecked = sources.reduce((count, source) => count + source.quotes.filter((quote) => !quote.checked).length, 0)
  if (unchecked) problems.push(`${plural(unchecked, 'quote has', 'quotes have')} no checked date`)

  const { angles, problem } = loadAngles(video)
  if (problem) problems.push(problem)

  const quoteCheck = loadQuoteCheck(video, sources)
  const missing = quoteCheck?.results.filter((result) => result.status === 'not-found').length ?? 0
  if (missing) problems.push(`${plural(missing, 'quote was', 'quotes were')} not found on ${missing === 1 ? 'its' : 'their'} page in the last quote check`)
  return {
    sources,
    notesMarkdown: notesFile?.text ?? null,
    angles,
    chosenAngle: typeof project.angle === 'string' ? project.angle : '',
    chosenAngleIndex: chosenIndex(angles, typeof project.angle === 'string' ? project.angle : ''),
    imported: listImported(video),
    quoteCheck,
    problems
  }
}

// ---- Attaching and removing reports -------------------------------------------------------------------

/** `research` in project.json, made when it is missing. */
function researchSettings(project: ProjectFile): Record<string, unknown> {
  const existing = record(project.research)
  if (existing) return existing
  const created: Record<string, unknown> = { mode: 'auto', imported: [] }
  project.research = created
  return created
}

/** A name that is safe in any folder: letters, digits, dots, spaces, dashes and underscores, at most 80 characters before the extension. */
function safeReportName(source: string): string {
  const { name, ext } = parse(basename(source))
  const stem = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9._ -]+/g, ' ').replace(/\s+/g, ' ').replace(/^[.\s-]+|[.\s-]+$/g, '').slice(0, 80).replace(/[.\s-]+$/, '')
  return `${RESERVED_NAME.test(stem) || !stem ? `report-${stem}`.replace(/-$/, '') : stem}${ext.toLowerCase()}`
}

/** Copies the file under a name nobody has used. COPYFILE_EXCL fails on an existing file, so two attaches can't share a name. */
async function copyUnique(source: string, folder: string, wanted: string): Promise<string> {
  const { name, ext } = parse(wanted)
  for (let n = 1; n < 1000; n++) {
    const candidate = n === 1 ? wanted : `${name}-${n}${ext}`
    try {
      await copyFile(source, join(folder, candidate), constants.COPYFILE_EXCL)
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  throw new Error('There are too many reports with this name. Rename the file, then attach it again.')
}

/**
 * Opens the file picker, then copies the report (never links it) into research/imported/ and records
 * it in project.json. Null when the picker is cancelled.
 */
export async function attachReport(id: unknown, window: BrowserWindow | null): Promise<ResearchView | null> {
  const video = findVideo(id)
  assertIdle(video)
  const options: OpenDialogOptions = { title: 'Attach a research report', properties: ['openFile'], filters: REPORT_FILTERS }
  const picked = window && !window.isDestroyed() ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
  const source = picked.canceled ? null : picked.filePaths[0]
  if (!source) return null
  // The picker stays open for a while, and a phase may have started meanwhile.
  assertIdle(video)

  if (!REPORT_EXTENSIONS.includes(extname(source).toLowerCase())) throw new Error('Attach a PDF, Word (.docx), Markdown, text or HTML file.')
  let info
  try { info = statSync(source) } catch { throw new Error('That file could not be read. Pick it again.') }
  if (!info.isFile()) throw new Error('Pick a file, not a folder.')
  if (info.size === 0) throw new Error('That file is empty.')
  if (info.size > MAX_REPORT_BYTES) throw new Error('That file is over 50 MB. Attach a smaller one.')
  if (listImported(video).length >= MAX_REPORTS) throw new Error(`A video can hold ${MAX_REPORTS} reports. Remove one first.`)

  mkdirSync(importedFolder(video), { recursive: true })
  const name = await copyUnique(source, importedFolder(video), safeReportName(source))
  const relative = `research/imported/${name}`
  try {
    await updateProject(video, (project) => {
      const research = researchSettings(project)
      research.imported = [...new Set([...(Array.isArray(research.imported) ? research.imported.filter((entry): entry is string => typeof entry === 'string') : []), relative])]
      // Attaching a report to a video that researched alone means it now uses both.
      if (research.mode === 'auto') research.mode = 'both'
    })
  } catch (error) {
    await rm(join(importedFolder(video), name), { force: true }).catch(() => {})
    throw error
  }
  return researchView(video.id)
}

/** Deletes one attached report. `name` is a file name from research/imported/, never a path. */
export async function removeReport(id: unknown, name: unknown): Promise<ResearchView> {
  const video = findVideo(id)
  if (typeof name !== 'string' || !name || name.length > 255 || basename(name) !== name || /[\\/:\0]/.test(name) || name === '.' || name === '..') {
    throw new Error('Choose one of the attached reports.')
  }
  assertIdle(video)
  if (!listImported(video).some((report) => report.name === name)) throw new Error('That report is no longer attached.')
  await rm(join(importedFolder(video), name), { force: true })
  const relative = `research/imported/${name}`
  await updateProject(video, (project) => {
    const research = researchSettings(project)
    if (Array.isArray(research.imported)) research.imported = research.imported.filter((entry) => entry !== relative)
  })
  return researchView(video.id)
}

// ---- Choosing an angle ----------------------------------------------------------------------------------

/** The angle whose text project.json holds, compared the same way chooseAngle writes it. */
function chosenIndex(angles: ResearchAngle[] | null, chosen: string): number | null {
  if (!angles || !chosen.trim()) return null
  const found = angles.findIndex((angle) => angleText(angle) === chosen.trim())
  return found >= 0 ? found : null
}

/**
 * Why the sources can't be approved yet, or null. When the research listed angles, one of them must be
 * chosen first. The Sources page has this rule for its own button; main has it too, so every Approve
 * button follows it (BUG-106).
 */
export function angleProblem(video: VideoEntry, project: ProjectFile): string | null {
  const { angles } = loadAngles(video)
  return angles && chosenIndex(angles, typeof project.angle === 'string' ? project.angle : '') === null ? 'Choose an angle in Sources first.' : null
}

/** "Angle 1 (Recommended): The Terrible Bargain" → "The Terrible Bargain". */
function angleTitle(heading: string): string {
  return heading.replace(/^angle\s*\d*\s*(?:\([^)]*\))?\s*[:.–—-]\s*/i, '').trim() || heading.trim()
}

/** What project.json `angle` holds for this angle: its title and one-line promise. */
function angleText(angle: ResearchAngle): string {
  const promise = anglePromise(angle.body)
  return `${angleTitle(angle.title)}${promise ? `: ${promise}` : ''}`.slice(0, MAX_ANGLE_TEXT)
}

/** The text of the body's "One-line promise" line, when it has one. */
function anglePromise(body: string): string | null {
  for (const line of body.split('\n')) {
    const match = line.match(/^\s*(?:[-*+]\s+)?\*{0,2}(?:one[- ]line\s+)?promise:?\*{0,2}:?\s*(.+?)\s*$/i)
    if (match) return match[1].replace(/\*\*|__/g, '').trim() || null
  }
  return null
}

/** Sets the brief's "Angle:" line, or adds one under the list of choices (or the title). */
function briefWithAngle(text: string, angle: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const line = `- Angle: ${angle.replace(/\s+/g, ' ')}`
  const at = lines.findIndex((entry) => /^[-*]\s+Angle:/i.test(entry))
  if (at >= 0) {
    lines[at] = line
  } else {
    const first = lines.findIndex((entry) => /^[-*]\s/.test(entry))
    if (first >= 0) {
      let last = first
      while (last + 1 < lines.length && /^[-*]\s/.test(lines[last + 1])) last++
      lines.splice(last + 1, 0, line)
    } else {
      const title = lines.findIndex((entry) => /^#\s/.test(entry))
      lines.splice(title + 1, 0, '', line)
    }
  }
  return lines.join(eol)
}

export async function chooseAngle(id: unknown, index: unknown): Promise<ResearchView> {
  const video = findVideo(id)
  const approvedMessage = 'The sources are already approved, so the angle is fixed. Redo the research to pick another angle.'
  if (readProject(video.folder).approvals.sources) throw new Error(approvedMessage)
  assertIdle(video)
  const { angles } = loadAngles(video)
  if (!angles) throw new Error('There are no angles to choose from. Run the Research phase first.')
  if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= angles.length) throw new Error('Choose one of the angles listed.')
  const angle = angleText(angles[index])

  await updateProject(video, (project) => {
    // Approved while this waited its turn.
    if (project.approvals.sources) throw new Error(approvedMessage)
    project.angle = angle
  })
  const brief = readTextFile(join(video.folder, 'brief.md'), 1024 * 1024)
  if (brief && !brief.truncated) writeTextAtomic(join(video.folder, 'brief.md'), briefWithAngle(brief.text, angle))
  return researchView(video.id)
}

// ---- Checking quotes ----------------------------------------------------------------------------------

const checking = new Map<string, Promise<void>>()

/** A hash of sources.json's bytes ('' when the file is missing or can't be read). */
function sourcesFingerprint(video: VideoEntry): string {
  try {
    return createHash('sha1').update(readFileSync(join(researchFolder(video), 'sources.json'))).digest('hex')
  } catch {
    return ''
  }
}

/**
 * Looks for every source's quotes on its page, word for word, and saves the results to
 * research/quote-check.json. sources.json is never changed. A check already going for this video is shared.
 */
export async function checkQuotes(id: unknown): Promise<ResearchView> {
  const video = findVideo(id)
  assertIdle(video)
  const running = checking.get(video.id) ?? (async (): Promise<void> => {
    // A fingerprint of sources.json taken before it is read, so a change while the pages load is noticed.
    const before = sourcesFingerprint(video)
    const { sources } = loadSources(video)
    if (!sources.length) throw new Error('There are no sources to check yet. Run the Research phase first.')
    if (!sources.some((source) => source.quotes.length)) throw new Error('None of the sources has a quote to check.')
    // Each result carries the quote it checked, so a later change to sources.json can't inherit it (BUG-025).
    const results = (await checkSourceQuotes(sources)).map((result) => {
      const source = sources.find((entry) => entry.id === result.source)
      const quote = source?.quotes[result.quote]
      return source && quote ? { ...result, hash: quoteHash(source, quote) } : result
    })
    // The check takes a while: a phase may have started, the video may be gone, or the sources may have changed. The research folder is never made here.
    assertIdle(video)
    if (!existsSync(video.folder) || !existsSync(researchFolder(video))) throw new Error('This video’s research folder is gone, so the check wasn’t saved.')
    if (sourcesFingerprint(video) !== before) throw new Error('The sources changed while checking. Check again.')
    await writeJsonAtomicAsync(join(researchFolder(video), 'quote-check.json'), { checkedAt: new Date().toISOString(), results })
  })()
  checking.set(video.id, running)
  try {
    await running
  } finally {
    if (checking.get(video.id) === running) checking.delete(video.id)
  }
  return researchView(video.id)
}

// ---- Opening a file -----------------------------------------------------------------------------------

/** Opens a file of this video in its default app. Only the video's own research, script, log and audio files. */
export async function openVideoFile(id: unknown, relativePath: unknown): Promise<boolean> {
  const video = findVideo(id)
  if (typeof relativePath !== 'string' || relativePath.length > 300 || !OPENABLE_FILE.test(relativePath) || /[\\:\0]/.test(relativePath) || relativePath.split('/').includes('..')) {
    throw new Error('BridgeClip can only open a video’s brief, research, script, log and narration files.')
  }
  if (!OPENABLE_EXTENSIONS.has(extname(relativePath).toLowerCase())) throw new Error('BridgeClip only opens documents, logs and audio from a video’s folder.')
  const path = join(video.folder, ...relativePath.split('/'))
  try {
    if (!lstatSync(path).isFile()) return false
  } catch {
    return false
  }
  if (!isWithinDirectory(path, video.folder)) return false
  return (await shell.openPath(path)) === ''
}
