import type { PhaseFix } from '../../shared/longform-videos'

/**
 * What a step found wrong in another step's work, and which step that is, from its log
 * (`needsFixingUpstream`, `blocking`) and the reason it stopped with. Review once ran nine times on the same
 * files because the fix was in Voice and only Continue was offered. AI tasks write these lines, so an owner that
 * isn't clear is left out: the line is still shown where it always was. `needsYourCall` is for the person to
 * decide ("voice: permission for the copied voice"), so it never becomes a button.
 */

const MAX_LINES = 60
const MAX_LINE = 400
const MAX_SHOWN = 8

/** The words a task uses for a step, and that step's phase; `animate` is a chapter. */
const OWNERS: Record<string, string> = {
  research: 'research', script: 'script', factcheck: 'script', 'fact-check': 'script', style: 'style', storyboard: 'storyboard',
  voice: 'voice', narration: 'voice', images: 'images', image: 'images', sound: 'sound', music: 'sound', animate: 'animate', animation: 'animate'
}
const NAMES = Object.keys(OWNERS).join('|')
/** "voice: …", "script p02: …", "sound (optional): …", "animate ch01: …". */
const STARTS = new RegExp(`^\\W{0,4}(${NAMES})\\b(?:\\s+(?:ch|p)\\d{2})?(?:\\s*\\([^)]{0,80}\\))?\\s*:`, 'i')
/** "… (owner voice)", "owner: voice". */
const OWNED = new RegExp(`\\bowner:?\\s+(${NAMES})\\b`, 'i')
/** A file only one step writes. */
const FILES: [RegExp, string][] = [
  [/\baudio\/(?:words\.json|narration\.wav|paragraphs)\b/i, 'voice'],
  [/\baudio\/(?:cues\.json|mix|music)\b/i, 'sound'],
  [/\bstoryboard\/storyboard\.json\b/i, 'storyboard'],
  [/\bassets\/manifest\.json\b/i, 'images']
]
const CHAPTER = /\bch\d{2}\b/gi

const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null)
const clean = (value: string): string => {
  const line = value.replace(/\*\*|`/g, '').replace(/\s+/g, ' ').trim()
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1).trimEnd()}…` : line
}

interface Entry {
  line: string
  owner: string | null
  blocks: boolean
}

function entryOf(raw: unknown, blocks: boolean): Entry | null {
  if (typeof raw === 'string') return raw.trim() ? { line: clean(raw), owner: null, blocks } : null
  const object = record(raw)
  if (!object) return null
  const text = ['problem', 'issue', 'text', 'what', 'summary', 'message', 'title'].map((key) => object[key]).find((value) => typeof value === 'string' && value.trim())
  if (typeof text !== 'string') return null
  const where = ['chapter', 'shot', 'time'].map((key) => object[key]).filter((value) => typeof value === 'string' || typeof value === 'number').join(' ')
  const owner = typeof object.owner === 'string' ? OWNERS[object.owner.trim().toLowerCase()] ?? null : null
  return { line: clean(where ? `${where}: ${text}` : text), owner, blocks }
}

function ownerOf({ line, owner }: Entry): string | null {
  if (owner) return owner
  const named = line.match(STARTS)?.[1] ?? line.match(OWNED)?.[1]
  if (named) return OWNERS[named.toLowerCase()]
  // "ch01.mp4 is older than audio/words.json: render ch01 again" is about the chapter, not about Voice.
  if (/\bch\d{2}\b/i.test(line)) return null
  return FILES.find(([file]) => file.test(line))?.[1] ?? null
}

/** The phases that own a line: one step, or the chapters it names (the only chapter when it names none). */
function phasesOf(entry: Entry, chapters: string[]): string[] {
  const owner = ownerOf(entry)
  if (owner !== 'animate') return owner ? [owner] : []
  const named = [...new Set((entry.line.match(CHAPTER) ?? []).map((id) => id.toLowerCase()))].filter((id) => chapters.includes(id))
  return named.length ? named : chapters.length === 1 ? chapters : []
}

/** The phases a line of review.md or of the log belongs to: also as a list item, or a table row with a cell that only names the step. */
export function ownersOf(raw: string, chapters: string[]): string[] {
  const line = clean(raw.replace(/^\s*(?:\d+[.)]|[-*])\s+/, ''))
  const cell = line.includes('|') ? line.split('|').map((part) => part.trim().toLowerCase()).find((part) => Object.hasOwn(OWNERS, part)) : undefined
  return phasesOf({ line, owner: cell ? OWNERS[cell] : null, blocks: true }, chapters)
}

/**
 * The fixes other steps have to make: what stopped this step first, then what it only noticed, in the order
 * the log names them. `self` is the phase that asks: what is its own to fix isn't listed.
 */
export function upstreamFixes(log: unknown, options: { self: string; chapters: string[]; reason?: string | null }): PhaseFix[] {
  const source = record(log)
  const read = (list: unknown, blocks: boolean): Entry[] =>
    (Array.isArray(list) ? list.slice(0, MAX_LINES) : typeof list === 'string' ? [list] : []).flatMap((raw) => entryOf(raw, blocks) ?? [])
  const entries = [...read(options.reason ?? null, true), ...read(source?.blocking, true), ...read(source?.needsFixingUpstream, false)]
  const found = new Map<string, Omit<PhaseFix, 'phaseId'>>()
  for (const entry of entries) {
    for (const phaseId of phasesOf(entry, options.chapters)) {
      if (phaseId === options.self) continue
      const fix = found.get(phaseId) ?? { lines: [], blocks: entry.blocks }
      if (!fix.lines.includes(entry.line) && fix.lines.length < MAX_SHOWN) fix.lines.push(entry.line)
      found.set(phaseId, fix)
    }
  }
  return [...found].map(([phaseId, fix]) => ({ phaseId, ...fix }))
}
