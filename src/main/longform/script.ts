import { createHash } from 'crypto'
import { lstatSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import { formatOf, redoMarks, usedByLater, type PhaseState } from './phases'
import { logRestarted } from './activity'
import { assertIdle, writeTextAtomic } from './research'
import { voiceChanging } from './qwen-turn'
import { findVideo, phaseState, readFactcheck, readProject, revertWhereUnchanged, updateProject, videoPhases, type VideoEntry } from './videos'
import { readJson } from './json-file'
import { isWithinDirectory } from '../security'
import { SOURCE_MARK } from '../../shared/longform-content'
import { wordsPerMinute } from '../../shared/longform-videos'
import type {
  ClaimVerdict, ScriptChapter, ScriptClaim, ScriptParagraph, ScriptView
} from '../../shared/longform-content'

/**
 * Reading and editing a video's script (docs/LONGFORM_PLAN.md § 3 Phase 3, the skill's
 * references/project-contract.md § 4). script.md is parsed line by line and an edit changes only the
 * lines of the paragraphs that were edited; every other byte stays as it was.
 */

const MAX_SCRIPT_BYTES = 2 * 1024 * 1024
const MAX_CLAIMS = 600
const MAX_EDITED_PARAGRAPHS = 300
const MAX_PARAGRAPH_CHARS = 5000
const MAX_VISUAL_CHARS = 1000
const MAX_VISUALS = 12
const VERDICTS: readonly ClaimVerdict[] = ['supported', 'partly', 'unsupported', 'contradicted', 'unverifiable']
const PARAGRAPH_ID = /^p\d{2,3}$/
const TITLE = /^#\s+(.+?)\s*#*\s*$/
const HEADING = /^##\s+(.+?)\s*#*\s*$/
const MARKER = /^\s*<!--\s*(p\d{2,3})\s*-->\s*$/i
const VISUAL = /^>\s*visual:\s*(.*)$/i
/** A carriage return not followed by a line feed, or a Unicode line or paragraph separator: some readers of script.md split lines there and others don't. */
const ODD_LINE_BREAK = /\r(?!\n)|[\u2028\u2029\u0085]/

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

// ---- script.md ------------------------------------------------------------------------------------------

interface Line {
  text: string
  /** The line ending that followed it: \r\n, \n, or '' on a last line without one. */
  eol: string
}

/** Where one paragraph sits: its marker line, and the lines after it up to (not including) `end`. */
interface Block {
  id: string
  marker: number
  end: number
}

interface ParsedScript {
  lines: Line[]
  title: string
  header: string[]
  chapters: { heading: string; blocks: Block[] }[]
}

/** The lines with their own endings, so joining them gives the file back exactly. */
function splitLines(text: string): Line[] {
  const lines: Line[] = []
  let from = 0
  for (const match of text.matchAll(/\r\n|\n/g)) {
    lines.push({ text: text.slice(from, match.index), eol: match[0] })
    from = match.index + match[0].length
  }
  if (from < text.length) lines.push({ text: text.slice(from), eol: '' })
  return lines
}

/** The `#` title, the lines under it, the `##` chapters and each `<!-- pNN -->` paragraph's lines. */
export function parseScript(text: string): ParsedScript {
  const parsed: ParsedScript = { lines: splitLines(text), title: '', header: [], chapters: [] }
  let chapter: ParsedScript['chapters'][number] | null = null
  let block: Block | null = null
  let fenced = false
  for (const [index, line] of parsed.lines.entries()) {
    if (/^\s*```/.test(line.text)) fenced = !fenced
    const heading = fenced ? null : line.text.match(HEADING)
    const marker = fenced || heading ? null : line.text.match(MARKER)
    if (heading || marker) {
      if (block) block.end = index
      if (heading) {
        chapter = { heading: heading[1].trim(), blocks: [] }
        parsed.chapters.push(chapter)
        block = null
      } else {
        // A paragraph before any chapter heading still belongs somewhere.
        if (!chapter) {
          chapter = { heading: '', blocks: [] }
          parsed.chapters.push(chapter)
        }
        block = { id: marker![1].toLowerCase(), marker: index, end: parsed.lines.length }
        chapter.blocks.push(block)
      }
    } else if (!chapter && !fenced) {
      const title = parsed.title ? null : line.text.match(TITLE)
      if (title) parsed.title = title[1].trim()
      else if (line.text.trim()) parsed.header.push(line.text.trim())
    }
  }
  return parsed
}

function paragraphOf(parsed: ParsedScript, block: Block): ScriptParagraph {
  const spoken: string[] = []
  const visuals: string[] = []
  for (const line of parsed.lines.slice(block.marker + 1, block.end)) {
    const text = line.text.trim()
    if (!text) continue
    const visual = text.match(VISUAL)
    if (!visual) spoken.push(text)
    else if (visual[1].trim()) visuals.push(visual[1].trim())
  }
  return { id: block.id, text: spoken.join('\n'), visuals }
}

/** A claim tag in the spoken text: `[C1]`, `[C1, C2]`, `[C1; C2]` or `[C1-C3]`; `[C1][C2]` is two tags. Global, so use it with `replace`, not `test`. */
export const CLAIM_TAG = /\[\s*C\d+(?:(?:\s*[,;&\-–]\s*|\s+)C?\d+)*\s*\]/gi

/** Words as the voice and storyboard count them: split on spaces, claim tags and marks left out. */
function spokenWords(text: string): number {
  return text.replace(CLAIM_TAG, ' ').replace(SOURCE_MARK, ' ').split(/\s+/).filter(Boolean).length
}

/** The file as text and its revision (a sha1 of its bytes). A missing file is an empty script. */
function readScript(video: VideoEntry): { text: string; revision: string; bom: boolean } {
  const folder = join(video.folder, 'script')
  // Through a link the page would show, and save over, a script somewhere else (BUG-059).
  if (lstatSync(folder, { throwIfNoEntry: false }) && !isWithinDirectory(folder, video.folder)) throw new Error('This video’s script folder is a link to somewhere else, so BridgeClip doesn’t open it. Make it a plain folder, then try again.')
  const path = join(folder, 'script.md')
  let bytes = Buffer.alloc(0)
  try {
    const info = lstatSync(path)
    if (!info.isFile()) throw new Error('script.md is not a plain file.')
    if (info.size > MAX_SCRIPT_BYTES) throw new Error('script.md is larger than 2 MB, so BridgeClip can’t open it.')
    bytes = readFileSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const text = bytes.toString('utf8')
  const bom = text.startsWith('\uFEFF')
  return { text: bom ? text.slice(1) : text, revision: createHash('sha1').update(bytes).digest('hex'), bom }
}

// ---- Claims and the fact-check ----------------------------------------------------------------------------

function strings(value: unknown, max: number): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string').slice(0, max).map((entry) => entry.slice(0, 100)) : []
}

function loadClaims(video: VideoEntry, factcheck: Record<string, unknown> | null): ScriptClaim[] {
  const raw = readJson(join(video.folder, 'script', 'claims.json'), MAX_SCRIPT_BYTES, video.folder)
  if (!Array.isArray(raw)) return []
  const checks = new Map<string, Record<string, unknown>>()
  if (Array.isArray(factcheck?.claims)) {
    for (const entry of factcheck.claims.slice(0, MAX_CLAIMS)) {
      const check = record(entry)
      if (check && typeof check.id === 'string') checks.set(check.id, check)
    }
  }
  const claims: ScriptClaim[] = []
  for (const entry of raw.slice(0, MAX_CLAIMS)) {
    const claim = record(entry)
    const id = cleanText(claim?.id, 20)
    if (!claim || !id) continue
    const check = checks.get(id)
    const note = (key: string): string | null => cleanText(check?.[key], 2000) || null
    claims.push({
      id,
      paragraph: cleanText(claim.paragraph, 20),
      text: cleanText(claim.text, 2000),
      sources: strings(claim.sources, 20),
      kind: cleanText(claim.kind, 30),
      onScreen: cleanText(claim.onScreen, 500) || null,
      passage: (Array.isArray(claim.passage) ? claim.passage : []).slice(0, 10).flatMap((part) => {
        const value = record(part)
        return value ? [{ source: cleanText(value.source, 40), where: cleanText(value.where, 300), text: cleanText(value.text, 2000) }] : []
      }),
      verdict: VERDICTS.includes(check?.verdict as ClaimVerdict) ? check!.verdict as ClaimVerdict : null,
      evidence: note('evidence'),
      problem: note('problem'),
      rewrite: note('rewrite')
    })
  }
  return claims
}

function checkedBy(value: unknown): string | null {
  if (typeof value === 'string') return value.trim().slice(0, 200) || null
  const by = record(value)
  const model = cleanText(by?.model, 100)
  const provider = cleanText(by?.provider, 40)
  return model ? (provider ? `${model} (${provider})` : model) : provider || null
}

// ---- The script view ------------------------------------------------------------------------------------------

export function scriptView(id: unknown): ScriptView {
  const video = findVideo(id)
  const project = readProject(video.folder)
  const file = readScript(video)
  const parsed = parseScript(file.text)
  const chapters: ScriptChapter[] = parsed.chapters.map((chapter) => ({
    heading: chapter.heading,
    paragraphs: chapter.blocks.map((block) => paragraphOf(parsed, block))
  }))
  const words = chapters.reduce((total, chapter) => total + chapter.paragraphs.reduce((sum, paragraph) => sum + spokenWords(paragraph.text), 0), 0)

  const factcheck = record(readFactcheck(video.folder))
  const claims = loadClaims(video, factcheck)
  const summary: Partial<Record<ClaimVerdict, number>> = {}
  const rawSummary = record(factcheck?.summary)
  for (const verdict of VERDICTS) {
    const count = rawSummary?.[verdict]
    if (typeof count === 'number' && Number.isFinite(count) && count >= 0) summary[verdict] = count
  }
  const context = (Array.isArray(factcheck?.context) ? factcheck.context : []).slice(0, MAX_CLAIMS).flatMap((entry) => {
    const note = record(entry)
    const paragraph = cleanText(note?.paragraph, 20)
    return note && paragraph ? [{ paragraph, problem: cleanText(note.problem, 2000), rewrite: cleanText(note.rewrite, 2000) }] : []
  })

  // The fact-check is out of date when the user saved the script after it was written.
  const editedAt = Date.parse(String((project.phases.script as (PhaseState & { editedAt?: unknown }) | undefined)?.editedAt ?? ''))
  let checkedAt: number | null = null
  try { checkedAt = statSync(join(video.folder, 'script', 'factcheck.json')).mtimeMs } catch { /* not checked yet */ }

  return {
    title: parsed.title,
    header: parsed.header.join('\n'),
    chapters,
    claims,
    context,
    factcheck: factcheck
      ? { checkedBy: checkedBy(factcheck.checkedBy), round: typeof factcheck.round === 'number' && Number.isFinite(factcheck.round) ? factcheck.round : null, summary }
      : null,
    words,
    estimatedSeconds: Math.round(words / wordsPerMinute(formatOf(project)) * 60),
    wordsPerMinute: wordsPerMinute(formatOf(project)),
    targetMinutes: project.targetMinutes,
    editedAfterCheck: Number.isFinite(editedAt) && checkedAt !== null && editedAt > checkedAt,
    approved: project.approvals.script !== null,
    usedByLater: usedByLater(project, videoPhases(video, project, new Map()).defs, 'script'),
    revision: file.revision
  }
}

// ---- Saving ---------------------------------------------------------------------------------------------------

interface CheckedParagraph {
  id: string
  /** Non-empty lines of spoken text. */
  lines: string[]
  visuals: string[]
}

function checkedEdit(raw: unknown): { revision: string; paragraphs: CheckedParagraph[] } {
  const edit = record(raw)
  if (!edit || typeof edit.revision !== 'string' || !Array.isArray(edit.paragraphs)) throw new Error('Invalid script edit')
  if (!edit.paragraphs.length) throw new Error('Nothing to save: no paragraph was changed.')
  if (edit.paragraphs.length > MAX_EDITED_PARAGRAPHS) throw new Error('Too many paragraphs in one save. Save fewer at a time.')
  const seen = new Set<string>()
  const paragraphs = edit.paragraphs.map((entry): CheckedParagraph => {
    const value = record(entry)
    if (!value || typeof value.id !== 'string' || !PARAGRAPH_ID.test(value.id) || typeof value.text !== 'string' || !Array.isArray(value.visuals)) throw new Error('Invalid script edit')
    const id = value.id
    if (seen.has(id)) throw new Error(`${id} is in this save twice.`)
    seen.add(id)
    if (value.text.length > MAX_PARAGRAPH_CHARS) throw new Error(`${id} is over ${MAX_PARAGRAPH_CHARS} characters. Shorten it, or split it in the research notes and ask for a rewrite.`)
    if (value.text.includes('<!--')) throw new Error(`${id} contains “<!--”, which marks a paragraph in the script. Remove it.`)
    if (ODD_LINE_BREAK.test(value.text)) throw new Error(`${id} contains a line break BridgeClip can’t keep (a lone carriage return or a Unicode line separator). Remove it and use the Enter key instead.`)
    const lines = value.text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    if (!lines.length) throw new Error(`${id} has no text. Write the narration, or leave the paragraph as it was.`)
    if (lines.some((line) => line.startsWith('#'))) throw new Error(`A line in ${id} starts with “#”, which would turn it into a heading. Remove the “#”.`)
    if (lines.some((line) => line.startsWith('```') || line.startsWith('~~~'))) throw new Error(`A line in ${id} starts with “\`\`\`” or “~~~”, which would start a code block and hide the lines after it. Remove it.`)
    if (lines.some((line) => line.startsWith('>'))) throw new Error(`A line in ${id} starts with “>”, which marks a visual idea. Put visual ideas in the visuals box instead.`)
    if (value.visuals.length > MAX_VISUALS) throw new Error(`${id} has more than ${MAX_VISUALS} visual ideas. Remove some.`)
    const visuals = value.visuals.map((visual): string => {
      if (typeof visual !== 'string') throw new Error('Invalid script edit')
      if (/[\r\n\u2028\u2029\u0085]/.test(visual)) throw new Error(`A visual idea in ${id} runs over more than one line. Keep each idea on one line.`)
      if (visual.length > MAX_VISUAL_CHARS) throw new Error(`A visual idea in ${id} is over ${MAX_VISUAL_CHARS} characters. Shorten it.`)
      return visual.trim()
    }).filter(Boolean)
    return { id, lines, visuals }
  })
  return { revision: edit.revision, paragraphs }
}

/** Replaces the lines under one paragraph's marker, keeping its marker and any blank lines after it. */
function rewriteBlock(lines: Line[], block: Block, edit: CheckedParagraph, fileEol: string): void {
  const marker = lines[block.marker]
  const eol = marker.eol || fileEol
  let contentEnd = block.end
  while (contentEnd > block.marker + 1 && !lines[contentEnd - 1].text.trim()) contentEnd--
  const fresh: Line[] = [...edit.lines, ...edit.visuals.map((visual) => `> visual: ${visual}`)].map((text) => ({ text, eol }))
  // The last line of the file keeps whatever ending it had (maybe none).
  if (contentEnd === block.end) fresh[fresh.length - 1].eol = contentEnd > block.marker + 1 ? lines[contentEnd - 1].eol : marker.eol
  marker.eol = eol
  lines.splice(block.marker + 1, contentEnd - (block.marker + 1), ...fresh)
}

const scriptLocks = new Map<string, Promise<void>>()

function withScriptLock<T>(videoId: string, task: () => Promise<T>): Promise<T> {
  const run = (scriptLocks.get(videoId) ?? Promise.resolve()).then(task)
  const tail = run.then(() => undefined, () => undefined)
  scriptLocks.set(videoId, tail)
  void tail.then(() => {
    if (scriptLocks.get(videoId) === tail) scriptLocks.delete(videoId)
  })
  return run
}

/**
 * Saves the edited paragraphs into script.md. Only their lines change. project.json records the edit
 * first (the approval is cleared, and phases after it that were made from the old words are marked), then
 * script.md is written (BUG-093): if project.json can't be updated nothing changes, and if script.md
 * can't be written project.json goes back. Either way the edits stay on the page and Save works again.
 */
export async function saveScript(id: unknown, rawEdit: unknown): Promise<ScriptView> {
  const video = findVideo(id)
  const edit = checkedEdit(rawEdit)
  return withScriptLock(video.id, async () => {
    if (voiceChanging(`video:${video.id}`)) throw new Error('This video’s voice, style or music is being changed. Try again in a moment.')
    assertIdle(video)
    const file = readScript(video)
    if (file.revision !== edit.revision) throw new Error('The script changed since you opened it. Reload it.')

    const parsed = parseScript(file.text)
    const blocks = parsed.chapters.flatMap((chapter) => chapter.blocks)
    const targets = edit.paragraphs.map((paragraph) => {
      const found = blocks.filter((block) => block.id === paragraph.id)
      if (!found.length) throw new Error(`The script has no paragraph ${paragraph.id}. Reload it.`)
      if (found.length > 1) throw new Error(`${paragraph.id} appears more than once in script.md. Fix the script file first.`)
      return { block: found[0], paragraph }
    })
    const fileEol = parsed.lines.find((line) => line.eol)?.eol ?? '\n'
    // Bottom to top, so a rewrite never moves the lines of a paragraph still to do.
    for (const { block, paragraph } of targets.sort((a, b) => b.block.marker - a.block.marker)) rewriteBlock(parsed.lines, block, paragraph, fileEol)
    const text = parsed.lines.map((line) => line.text + line.eol).join('')
    if (text === file.text) return scriptView(video.id)

    let restarted: string[] = []
    let labels = new Map<string, string>()
    let before: Record<string, unknown> | null = null
    let after: Record<string, unknown> | null = null
    try {
      await updateProject(video, (project) => {
        if (voiceChanging(`video:${video.id}`)) throw new Error('This video’s voice, style or music is being changed. Try again in a moment.')
        assertIdle(video)
        before = structuredClone({ phases: project.phases, approvals: project.approvals, tasks: project.tasks })
        restarted = []
        ;(phaseState(project, 'script') as PhaseState & { editedAt?: string }).editedAt = new Date().toISOString()
        // Later phases are marked, and part-way ones start again, as after a redo (BUG-085). Whatever the approval
        // says: a video that doesn't stop for approvals loses it with the first edit and never needs it back (BUG-202).
        const defs = videoPhases(video, project, new Map()).defs
        restarted = redoMarks(project, defs, 'script')
        labels = new Map(defs.map((def) => [def.id, def.label]))
        after = structuredClone({ phases: project.phases, approvals: project.approvals, tasks: project.tasks })
      })
    } catch (error) {
      throw new Error(`Nothing was saved: BridgeClip couldn’t update the video’s project.json (${error instanceof Error ? error.message : 'unknown error'}). Your edits are still here; save again.`)
    }
    try {
      if (readScript(video).revision !== edit.revision) {
        throw new Error('The script changed while saving.')
      }
      writeTextAtomic(join(video.folder, 'script', 'script.md'), (file.bom ? '\uFEFF' : '') + text)
    } catch (error) {
      // Put back what this save changed (and nothing changed since), so the approval matches the unchanged script.
      const was = before as Record<string, unknown> | null
      const set = after as Record<string, unknown> | null
      if (was && set) await updateProject(video, (project) => { revertWhereUnchanged(project as unknown as Record<string, unknown>, was, set) }).catch(() => {})
      throw new Error(`The script wasn’t saved: ${error instanceof Error ? error.message : 'unknown error'}. Your edits are still here; save again.`)
    }
    logRestarted(video, restarted, labels, 'The script was edited')
    return scriptView(video.id)
  })
}

