import type { VoiceChapter, VoiceParagraph } from './script-text'

/**
 * audio/paragraphs.json, the checks on audio/words.json, and video/chapters.json (tasks/voice.md
 * steps 4, 5 and 7; project-contract.md § 5).
 */

export const FPS = 30
export const TAIL_SILENCE = 2
/** A vertical short's tail (docs/LONGFORM_SHORTS_PLAN.md D2): Shorts loop, so 2 s of silence at the end would drag. */
export const SHORT_TAIL_SILENCE = 0.5

/** The silent tail for a project: 0.5 s for a vertical short, 2 s for anything else (every project made before shorts). */
export function tailSilenceFor(format: unknown): number {
  return format === 'vertical' ? SHORT_TAIL_SILENCE : TAIL_SILENCE
}

export interface ParagraphRange {
  id: string
  chapter: string
  start: number
  end: number
}

export interface WordTime {
  w: string
  start: number
  end: number
  p: string
}

export interface ChapterCut {
  id: string
  title: string
  paragraphs: string[]
  firstWord: number
  lastWord: number
  start: number
  end: number
  tailSilence?: number
  seconds: number
  frames: number
}

export interface ChaptersFile {
  fps: number
  narrationSeconds: number
  note: string
  chapters: ChapterCut[]
}

const round = (value: number, places = 2): number => Math.round(value * 10 ** places) / 10 ** places

/** Every script word once, in order, inside its paragraph, with no overlaps. Returns the problems found. */
export function checkWords(words: unknown, paragraphs: VoiceParagraph[], ranges: ParagraphRange[]): string[] {
  if (!Array.isArray(words)) return ['words.json is not a list']
  const expected = paragraphs.flatMap((paragraph) => paragraph.words.map((w) => ({ w, p: paragraph.id })))
  const problems: string[] = []
  if (words.length !== expected.length) problems.push(`words.json has ${words.length} words; the script has ${expected.length}`)
  const range = new Map(ranges.map((entry) => [entry.id, entry]))
  let previousEnd = 0
  for (let i = 0; i < Math.min(words.length, expected.length) && problems.length < 5; i++) {
    const word = words[i] as Partial<WordTime>
    if (!word || word.w !== expected[i].w || word.p !== expected[i].p) {
      problems.push(`word ${i + 1} is "${String(word?.w)}" in ${String(word?.p)}; the script has "${expected[i].w}" in ${expected[i].p}`)
      continue
    }
    const { start, end } = word
    if (typeof start !== 'number' || typeof end !== 'number' || !(start <= end)) {
      problems.push(`word ${i + 1} ("${word.w}") has no valid times`)
      continue
    }
    if (start < previousEnd - 1e-6) problems.push(`word ${i + 1} ("${word.w}") starts before the word before it ends`)
    const own = range.get(expected[i].p)
    if (own && (start < own.start - 0.011 || end > own.end + 0.011)) problems.push(`word ${i + 1} ("${word.w}") lies outside ${own.id}`)
    previousEnd = end
  }
  return problems
}

/**
 * One entry per `##` heading. Boundaries sit midway between one chapter's last word and the next
 * one's first word, on a whole frame; the last chapter ends `tail` seconds after the narration (2 s, or
 * SHORT_TAIL_SILENCE for a vertical short).
 */
export function chapterCuts(chapters: VoiceChapter[], words: WordTime[], narrationSeconds: number, tail = TAIL_SILENCE): { file: ChaptersFile; problems: string[] } {
  const byParagraph = new Map<string, WordTime[]>()
  for (const word of words) {
    const list = byParagraph.get(word.p) ?? []
    list.push(word)
    byParagraph.set(word.p, list)
  }
  const spans = chapters.map((chapter) => {
    const own = chapter.paragraphs.flatMap((id) => byParagraph.get(id) ?? [])
    return { chapter, first: own.length ? own[0].start : null, last: own.length ? own[own.length - 1].end : null, words: own }
  })
  const problems: string[] = []
  const totalFrames = Math.round((narrationSeconds + tail) * FPS)
  const boundaries = [0]
  for (let i = 1; i < spans.length; i++) {
    const before = spans[i - 1].last
    const after = spans[i].first
    if (before === null || after === null) {
      problems.push(`${spans[before === null ? i - 1 : i].chapter.id} has no spoken words`)
      boundaries.push(boundaries[i - 1])
      continue
    }
    boundaries.push(Math.max(boundaries[i - 1], Math.round(((before + after) / 2) * FPS)))
  }
  boundaries.push(totalFrames)
  const cuts: ChapterCut[] = spans.map((span, index) => {
    const startFrame = boundaries[index]
    const endFrame = boundaries[index + 1]
    const frames = endFrame - startFrame
    const cut: ChapterCut = {
      id: span.chapter.id,
      title: span.chapter.title,
      paragraphs: span.chapter.paragraphs,
      firstWord: round(span.first ?? startFrame / FPS),
      lastWord: round(span.last ?? startFrame / FPS),
      start: startFrame / FPS,
      end: endFrame / FPS
    } as ChapterCut
    if (index === spans.length - 1) cut.tailSilence = tail
    cut.seconds = round(frames / FPS, 4)
    cut.frames = frames
    for (const word of span.words) {
      if (word.start < cut.start - 1e-6 || word.end > cut.end + 1e-6) {
        problems.push(`"${word.w}" (${word.p}) lies outside ${cut.id}`)
        break
      }
    }
    return cut
  })
  const sum = cuts.reduce((total, cut) => total + cut.frames, 0)
  if (sum !== totalFrames) problems.push(`chapter frames add up to ${sum}, not ${totalFrames}`)
  if (cuts.some((cut) => cut.frames <= 0)) problems.push('a chapter has no frames')
  return {
    file: {
      fps: FPS,
      narrationSeconds: round(narrationSeconds),
      note: `Written by BridgeClip's voice runner. Chapters tile the narration with no gaps or overlaps; boundaries sit midway between chapters and are rounded to whole frames. Each chapter project renders exactly [start,end) of narration.wav, shifted to 0. The last chapter adds a ${tail} s silent tail. Concatenating the chapter MP4s in order keeps sync.`,
      chapters: cuts
    },
    problems
  }
}
