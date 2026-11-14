import { createHash } from 'crypto'
import { cleanChapterTitle } from '../phases'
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
  /** Pieces of `text` split at sentence ends, each spoken as one item. One piece for most paragraphs. */
  pieces: string[]
  /** sha256 of `text`, so an edited paragraph is spoken again. */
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

/**
 * Split on spaces, as the storyboard counts them, so every token is a word. The punctuation at each
 * end comes off; a token with no letter or digit (a spaced "—" or "&") stays as written.
 */
export function spokenWords(plain: string): string[] {
  const words: string[] = []
  for (const token of plain.split(/\s+/)) {
    if (!token) continue
    const word = token.replace(/^[^\p{L}\p{N}'’]+/u, '').replace(/[^\p{L}\p{N}'’]+$/u, '')
    words.push(/[\p{L}\p{N}]/u.test(word) ? word : token)
  }
  return words
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length
}

/** Pieces of at most MAX_PIECE_WORDS words, cut only after a sentence ends. */
export function splitAtSentences(text: string, max = MAX_PIECE_WORDS): string[] {
  if (wordCount(text) <= max) return [text]
  const sentences = text.match(/[^.!?…]+(?:[.!?…]+["'’”)\]]*|$)\s*/g)?.map((part) => part.trim()).filter(Boolean) ?? [text]
  const pieces: string[] = []
  let current = ''
  for (const sentence of sentences) {
    const joined = current ? `${current} ${sentence}` : sentence
    if (current && wordCount(joined) > max) {
      pieces.push(current)
      current = sentence
    } else {
      current = joined
    }
  }
  if (current) pieces.push(current)
  return pieces
}

export function parseScript(markdown: string): VoiceScript {
  const chapters: VoiceChapter[] = []
  const paragraphs: VoiceParagraph[] = []
  const skipped: string[] = []
  let currentId: string | null = null
  let buffer: string[] = []
  let fenced = false

  const flush = (): void => {
    if (!currentId) return
    const plain = plainText(buffer)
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
        pieces: splitAtSentences(text),
        hash: createHash('sha256').update(text).digest('hex').slice(0, 16)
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
  return { chapters, paragraphs, skipped }
}
