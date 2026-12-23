/**
 * Director review (docs/LONGFORM_NEXT_PLAN.md Phase 2): a chapter played live in the app, the things
 * the person points at, and the notes saved in `review/notes/<chapter>.json`. Every `file` is an
 * absolute path main has authorized for viewing, or null.
 */

export type ReviewShape = 'box' | 'circle' | 'point'

/** A place in the chapter's 1920×1080 frame, in video pixels. */
export interface ReviewBox {
  x: number
  y: number
  w: number
  h: number
}

/** An element of the chapter found under the pointing: what the fix run is asked to change. */
export interface ReviewTarget {
  /** The element's id in the shot, such as `s03-pip-idle`. */
  id: string
  /** `#<id>`. */
  selector: string
  tag: string
  classes: string[]
  /** Its text, cut to 120 characters; empty for pictures and shapes. */
  text: string
  /** Where it was on screen at that moment. */
  box: ReviewBox
  /** The shot's file, such as `compositions/s03.html`. */
  shot: string
}

/** What one pointing found, before it becomes a note. The picture stays in main until the note is saved. */
export interface ReviewPointing {
  pointingId: string
  time: number
  shot: string | null
  shape: ReviewShape
  box: ReviewBox
  targets: ReviewTarget[]
  /** The area as a PNG data URL, or null when it couldn't be captured. */
  crop: string | null
}

export type ReviewNoteStatus = 'open' | 'applied' | 'declined' | 'ok'

/** A picture or a picture link added to a note, kept in `review/notes/<chapter>/`. */
export interface ReviewRef {
  /** The file's name in the chapter's notes folder. */
  name: string
  kind: 'image' | 'link'
  /** The web address a link picture came from. */
  source: string | null
}

/** One note in `review/notes/<chapter>.json`. The fix run writes `status` and `result`. */
export interface ReviewNote {
  id: string
  createdAt: string
  updatedAt: string
  /** Seconds into the chapter. */
  time: number
  shot: string | null
  shape: ReviewShape | null
  box: ReviewBox | null
  targets: ReviewTarget[]
  text: string
  refs: ReviewRef[]
  /** The area picture's file name in the chapter's notes folder. */
  crop: string | null
  status: ReviewNoteStatus
  /** What the fix run did, or why it didn't. */
  result: string | null
  /** The `startedAt` of the fix run that handled it. */
  appliedIn: string | null
  /** Earlier rounds of a reopened note: what was asked and what came back. */
  earlier: { text: string; result: string | null; appliedIn: string | null }[]
}

export interface ReviewNoteView extends ReviewNote {
  cropFile: string | null
  refFiles: (ReviewRef & { file: string | null })[]
}

export interface ReviewNotesView {
  chapter: string
  notes: ReviewNoteView[]
  /** Open notes, which Apply changes sends to the fix run. */
  openCount: number
  /** The notes file is there but can't be read: nothing is saved over it. */
  problem: string | null
  /** The chapter has a HyperFrames project to play (video/<chapter>/index.html). */
  hasSource: boolean
}

/** A new note: the pointing it comes from (or none, for a note about the whole moment) and which of its targets. */
export interface NewReviewNote {
  pointingId: string | null
  /** Indexes into the pointing's targets. */
  targets: number[]
  time: number
  text: string
}

export type ReviewNoteChange =
  | { kind: 'text'; text: string }
  | { kind: 'ok' }
  | { kind: 'reopen'; text: string }

export interface ReviewPlayerState {
  time: number
  duration: number
  paused: boolean
  ready: boolean
}

export interface ReviewSession {
  videoId: string
  chapter: string
  /** The local address the player runs on. */
  url: string
}

export type ReviewEvent = { type: 'reloaded' } | { type: 'closed'; reason: string } | { type: 'pointFailed'; reason: string }

/** Quick render's draft of a chapter, for watching motion when live playback stutters. */
export interface ChapterDraft {
  file: string | null
  bytes: number | null
  madeAt: string | null
  /** A quick render of this chapter is being made now (it can be stopped). */
  running: boolean
  /** It hasn't started: another render on this computer has its turn. */
  waiting: boolean
}

export const REVIEW_NOTE_MAX = 2000
export const REVIEW_REFS_MAX = 3
