import { createHash } from 'crypto'
import { cleanChapterTitle } from '../phases'
import { SOURCE_MARK } from '../../../shared/longform-content'
import { CLAIM_TAG } from '../script'

/**
 * script/script.md as the voice task reads it (tasks/voice.md step 1): `##` chapters, `<!-- pNN -->`
 * paragraphs, the text to speak, and the spoken words that audio/words.json lists.
 */

export interface VoiceParagraph {
  id: string
  /** The heading without its time range, kebab-cased (`chapter-1-the-best-of-the-greeks`). */
  chapter: string
  chapterIndex: number
  /** What Qwen speaks: tags, visuals, markdown and double quotation marks gone, symbols spelled out. */
  text: string
  /** The script's spoken words split on spaces (edge punctuation off), as the storyboard counts them. */
  words: string[]
  /** The same words with their punctuation, one for one: a comma is a pause the word finder must know of (BUG-260). */
  written: string[]
  /** Pieces of `text` split at sentence ends, each spoken as one item. One piece for most paragraphs. */
  pieces: string[]
  /** sha256 of `text`, so an edited paragraph is spoken again (marked for one the old sentence cut spoke wrong). */
  hash: string
}

export interface VoiceChapter {
  id: string
  title: string
  slug: string
  paragraphs: string[]
}

export interface VoiceScript {
  chapters: VoiceChapter[]
  paragraphs: VoiceParagraph[]
  /** Paragraph markers left out, each with the reason (nothing to speak, or a repeated id). */
  skipped: string[]
  /** Paragraphs where the writer's [NEEDS SOURCE] mark is still in the text (BUG-244). */
  unsourced: string[]
}

/** Longer paragraphs are split at sentence ends; the sample spoke 73 words in one take without trouble. */
const MAX_PIECE_WORDS = 80
const PARAGRAPH = /^\s*<!--\s*(p\d{2,3})\s*-->\s*$/i
const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/

export function chapterSlug(heading: string): string {
  return heading
    .replace(/\s*\([^()]*\d:\d\d[^()]*\)\s*$/, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'chapter'
}

/** The chapter's title in chapters.json: "Cold open", "The Best of the Greeks", "His Son and His Father". */
export function chapterTitle(heading: string): string {
  return cleanChapterTitle(heading).replace(/^ending\s*[:.–-]\s*/i, '').trim() || heading.trim()
}

/** The words as written, without tags and markdown: what both the voice and the word list start from. */
function plainText(lines: string[]): string {
  return lines
    .filter((line) => !/^\s*>/.test(line) && !HEADING.test(line) && !/^\s*<!--.*-->\s*$/.test(line))
    .join(' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(CLAIM_TAG, ' ')
    .replace(SOURCE_MARK, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|\*|`|~~)/g, '')
    .replace(/(^|\s)_(\S[^_]*\S|\S)_(?=\s|[.,;:!?]|$)/g, '$1$2')
    .replace(/<[^>]+>/g, ' ')
    .replace(/["“”„«»]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Symbols a narrator says aloud (tasks/voice.md: "%" → "percent"). Digits are left to Qwen. */
function spokenText(plain: string): string {
  return plain
    .replace(/(\d)\s*%/g, '$1 percent')
    .replace(/%/g, ' percent')
    .replace(/\s&\s/g, ' and ')
    .replace(/&/g, ' and ')
    .replace(/(\d)\s*°\s*C\b/g, '$1 degrees Celsius')
    .replace(/(\d)\s*°\s*F\b/g, '$1 degrees Fahrenheit')
    .replace(/°/g, ' degrees')
    .replace(/\s\+\s/g, ' plus ')
    .replace(/\s=\s/g, ' equals ')
    .replace(/[#*_~^|<>{}\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Split on spaces, as the storyboard counts them, so every token is a word. */
function writtenWords(plain: string): string[] {
  return plain.split(/\s+/).filter(Boolean)
}

/**
 * A word without the punctuation at its ends. What belongs to a number stays with it: "$5", "-5", "96%", "40°"
 * are other figures without their sign, and captions show these words (BUG-245). A token with no letter or
 * digit (a spaced "—" or "&") stays as written.
 */
function bareWord(token: string): string {
  const word = token.replace(/^[^\p{L}\p{N}'’]+/u, '').replace(/[^\p{L}\p{N}'’]+$/u, '')
  if (!/[\p{L}\p{N}]/u.test(word)) return token
  const at = token.indexOf(word)
  const before = /^\p{N}/u.test(word) ? /(?:[-−]\p{Sc}?|\p{Sc}[-−]?)$/u.exec(token.slice(0, at))?.[0] ?? '' : ''
  const after = /\p{N}$/u.test(word) ? /^(?:[%‰°]|\p{Sc})/u.exec(token.slice(at + word.length))?.[0] ?? '' : ''
  return before + word + after
}

export function spokenWords(plain: string): string[] {
  return writtenWords(plain).map(bareWord)
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length
}

/**
 * A sentence ends at . ! ? or … (and any closing quote or bracket) followed by a space or the end of the
 * text. So "3.5", "$1.2", "U.S." and "example.com" are never cut inside (BUG-023).
 */
const SENTENCE_END = /[.!?…]+["'’”)\]]*(?=\s|$)/gu
/** A period after an initial, a dotted acronym or a title ends no sentence: "J.", "U.S.", "Mr." before a name. */
const ABBREVIATION = /(?:^|[\s("'‘“])(?:(?:\p{Lu}\.)+|(?:Mr|Mrs|Ms|Dr|Prof|St|Jr|Sr|Mt|vs)\.)$/u

/** Pieces of at most MAX_PIECE_WORDS words, cut only after a sentence ends and sliced from `text` as it is. */
export function splitAtSentences(text: string, max = MAX_PIECE_WORDS): string[] {
  if (wordCount(text) <= max) return [text]
  const ends = [...text.matchAll(SENTENCE_END)]
    .filter((match) => !ABBREVIATION.test(text.slice(0, match.index + 1)))
    .map((match) => match.index + match[0].length)
  if (ends[ends.length - 1] !== text.length) ends.push(text.length)
  const pieces: string[] = []
  let start = 0
  let last = 0
  for (const end of ends) {
    // A sentence longer than the limit stays whole: it is never cut inside.
    if (last > start && wordCount(text.slice(start, end)) > max) {
      pieces.push(text.slice(start, last).trim())
      start = last
    }
    last = end
  }
  pieces.push(text.slice(start).trim())
  return pieces.filter(Boolean)
}

/**
 * The cut used before BUG-023, kept only to tell which paragraphs it spoke wrong: it split at every
 * terminator and joined the parts with one space, so "3.5" became "3. 5" and a lone "." could be lost.
 */
function oldCutChanged(text: string): boolean {
  const parts = text.match(/[^.!?…]+(?:[.!?…]+["'’”)\]]*|$)\s*/g)?.map((part) => part.trim()).filter(Boolean) ?? [text]
  return parts.join(' ') !== text
}

/**
 * A paragraph's hash. A long paragraph the old cut changed gets a new one, so its take, made from the
 * changed words, is spoken again on the next Voice run and shows as changed until then (BUG-023).
 */
function paragraphHash(text: string): string {
  const respeak = wordCount(text) > MAX_PIECE_WORDS && oldCutChanged(text)
  return createHash('sha256').update(respeak ? `${text}\nsentence-cut-2` : text).digest('hex').slice(0, 16)
}

export function parseScript(markdown: string): VoiceScript {
  const chapters: VoiceChapter[] = []
  const paragraphs: VoiceParagraph[] = []
  const skipped: string[] = []
  const unsourced: string[] = []
  let currentId: string | null = null
  let buffer: string[] = []
  let fenced = false

  const flush = (): void => {
    if (!currentId) return
    const plain = plainText(buffer)
    if (buffer.some((line) => !/^\s*>/.test(line) && line.search(SOURCE_MARK) >= 0)) unsourced.push(currentId)
    const text = spokenText(plain)
    if (!chapters.length) chapters.push({ id: 'ch00', title: 'Cold open', slug: 'cold-open', paragraphs: [] })
    const chapter = chapters[chapters.length - 1]
    if (!text) skipped.push(`${currentId} (nothing to speak: empty, or only tags and visuals)`)
    else if (paragraphs.some((entry) => entry.id === currentId)) skipped.push(`${currentId} (the id is used twice; the first one is spoken)`)
    else {
      chapter.paragraphs.push(currentId)
      paragraphs.push({
        id: currentId,
        chapter: chapter.slug,
        chapterIndex: chapters.length - 1,
        text,
        words: spokenWords(plain),
        written: writtenWords(plain),
        pieces: splitAtSentences(text),
        hash: paragraphHash(text)
      })
    }
    currentId = null
    buffer = []
  }

  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) continue
    const marker = line.match(PARAGRAPH)
    if (marker) {
      flush()
      currentId = marker[1].toLowerCase()
      continue
    }
    const heading = line.match(HEADING)
    if (heading && heading[1].length === 2) {
      flush()
      chapters.push({ id: `ch${String(chapters.length).padStart(2, '0')}`, title: chapterTitle(heading[2]), slug: chapterSlug(heading[2]), paragraphs: [] })
      continue
    }
    if (heading && heading[1].length === 1) {
      flush()
      continue
    }
    if (currentId) buffer.push(line)
  }
  flush()
  return { chapters, paragraphs, skipped, unsourced }
}
