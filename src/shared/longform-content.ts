/**
 * What the Long-form screens read and edit inside a video: research and sources (Phase 3), the
 * script with its claims and fact-check (Phase 3), and the narration (Phase 4). File formats follow
 * the skill's references/project-contract.md.
 */

import type { VoiceUse } from './longform-voices'

// ---- Research (Phase 3) ------------------------------------------------------------------------------

export interface ResearchQuote {
  text: string
  where: string
  /** The date the research task re-opened the page and compared the quote. Null: not checked. */
  checked: string | null
}

export interface ResearchSource {
  id: string
  title: string
  url: string | null
  publisher: string
  published: string
  type: string
  reliability: 'high' | 'medium' | 'low' | string
  quotes: ResearchQuote[]
}

export interface QuoteCheckResult {
  source: string
  /** Index into that source's quotes. */
  quote: number
  status: 'found' | 'not-found' | 'unreadable' | 'no-url'
  detail: string | null
  /** Saved in research/quote-check.json only: the source's address and the quote's words it checked, hashed (BUG-025). */
  hash?: string
}

export interface ResearchAngle {
  index: number
  title: string
  /** The section's text below its heading, as written in angles.md. */
  body: string
}

export interface ImportedReport {
  name: string
  bytes: number
}

export interface ResearchView {
  sources: ResearchSource[]
  notesMarkdown: string | null
  /** Null when the research task wrote no angles (the brief had one). */
  angles: ResearchAngle[] | null
  /** project.json `angle`. */
  chosenAngle: string
  /** Which of `angles` that is, worked out by main, which wrote it; null when none matches. */
  chosenAngleIndex: number | null
  imported: ImportedReport[]
  /** BridgeClip's own check of each quote against its page (research/quote-check.json). */
  quoteCheck: {
    checkedAt: string
    /** Only results for quotes that are unchanged since the check. */
    results: QuoteCheckResult[]
    /** Saved results left out: their quote or its source changed since, or the check predates the hashes (BUG-025). */
    outdated: number
  } | null
  /** Plain-words problems found reading the files, such as "sources.json is missing". */
  problems: string[]
}

// ---- Script (Phase 3) --------------------------------------------------------------------------------

/** The writer's mark for a fact without a source (BUG-244): never spoken, and Voice waits until it is gone. Global, so not for `test`. */
export const SOURCE_MARK = /\[\s*NEEDS\s+SOURCE\b[^\]]*\]/gi

export interface ScriptParagraph {
  /** p01, p02, … Never changes. */
  id: string
  /** The spoken text with its [C#] tags, as in script.md. */
  text: string
  /** `> visual:` ideas under the paragraph, without the prefix. */
  visuals: string[]
}

export interface ScriptChapter {
  /** The `##` heading's text, without the hashes. */
  heading: string
  paragraphs: ScriptParagraph[]
}

export type ClaimVerdict = 'supported' | 'partly' | 'unsupported' | 'contradicted' | 'unverifiable'

export interface ScriptClaim {
  id: string
  paragraph: string
  text: string
  sources: string[]
  kind: string
  onScreen: string | null
  passage: { source: string; where: string; text: string }[]
  /** From script/factcheck.json, when the claim was checked. */
  verdict: ClaimVerdict | null
  evidence: string | null
  problem: string | null
  rewrite: string | null
}

export interface ScriptView {
  /** The `#` title. */
  title: string
  /** Lines between the title and the first `##` (for example "target: 7 min · …"). */
  header: string
  chapters: ScriptChapter[]
  claims: ScriptClaim[]
  /** factcheck.json `context` notes. */
  context: { paragraph: string; problem: string; rewrite: string }[]
  factcheck: { checkedBy: string | null; round: number | null; summary: Partial<Record<ClaimVerdict, number>> } | null
  /** Spoken words, tags and visuals left out. */
  words: number
  /** At `wordsPerMinute`. */
  estimatedSeconds: number
  /** The pace the skill writes at: 150 a minute for a 16:9 video, 165 for a short. */
  wordsPerMinute: number
  targetMinutes: number
  /** The script was saved by the user after the last fact-check. */
  editedAfterCheck: boolean
  approved: boolean
  /** A later phase is finished or part-way: a save puts it out of date. */
  usedByLater: boolean
  /** Changes when script.md changes; a save with an old revision is refused. */
  revision: string
}

export interface ScriptEdit {
  revision: string
  /** Only the paragraphs that changed. Ids must exist; a paragraph can't be added or removed here. */
  paragraphs: { id: string; text: string; visuals: string[] }[]
}

// ---- Narration (Phase 4) -----------------------------------------------------------------------------

export type NarrationParagraphStatus = 'todo' | 'passed' | 'noted' | 'failed'

export interface NarrationParagraph {
  id: string
  /** The chapter slug from audio/paragraphs.json, or the heading's slug. */
  chapter: string
  status: NarrationParagraphStatus
  seconds: number | null
  /** Words per second of speech. */
  wps: number | null
  /** Share of words the transcript heard as written, 0–1. */
  match: number | null
  seed: number | null
  tries: number
  note: string | null
  /** Absolute path of audio/narration/pNN.wav, authorized for playback, or null. */
  file: string | null
  /** When it last changed (ms), so a new take under the same name is the one that plays. */
  version: number | null
}

export interface NarrationView {
  /** The narrator's reference clip: the video's saved voice (`voice/`) when one was picked, else the style's. */
  ref: {
    file: string | null
    text: string | null
    description: string | null
    seconds: number | null
    /** `broken`: its clip and words don't match, because a change of voice didn't finish. */
    /** `outdated`: the saved voice of that name was made again since the video took it. */
    saved: (VoiceUse & { broken: boolean; outdated: boolean }) | null
    /** The clip's modified time, so a player reloads a clip replaced at the same path. */
    version: number | null
  }
  narration: { file: string; seconds: number; lufs: number | null; version: number | null } | null
  paragraphs: NarrationParagraph[]
  chapters: { id: string; title: string; start: number; end: number; frames: number }[] | null
  /** logs/voice.md, for people. */
  log: string | null
}
