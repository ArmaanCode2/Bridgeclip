/**
 * Long-form's last steps: each chapter's render and the app's own glitch scan, the review and the
 * final video (Phase 7), and the Library of finished videos with their YouTube files (Phase 8).
 * Every `file` is an absolute path main has authorized for viewing through `local-file://media/…`,
 * or null. File formats follow the skill's references/project-contract.md § 2, § 5 and § 8.
 */
import type { PhaseFix, VideoFormat } from './longform-videos'

// ---- Chapters and review (Phase 7) -------------------------------------------------------------------

/** BridgeClip's own all-frames scan of a chapter render (the skill's scripts/frame_scan.py). */
/**
 * The length a frame scan found wrong (BUG-097), from frame_scan.py's "FRAME COUNT: expected N, got M"
 * line: the render has a different number of frames from video/chapters.json. Null otherwise.
 */
export function frameCountMismatch(detail: string): { expected: number; got: number } | null {
  const match = /^FRAME COUNT: expected (\d+), got (\d+)/m.exec(detail)
  return match ? { expected: Number(match[1]), got: Number(match[2]) } : null
}

export interface ChapterScan {
  ok: boolean
  /** The scan found a glitch (its verdict says so). False when it only could not run or decode. */
  glitch: boolean
  /** frame_scan.py's exit code: 0 clean, 1 glitch, 2 could not decode. Null when it could not run. */
  exitCode: number | null
  frames: number | null
  /** The scan's own words, trimmed. */
  detail: string
  scannedAt: string
  /** The person watched the flagged frames and kept the render (Keep this render). */
  kept?: boolean
  /**
   * The scan flagged only one-frame changes the animate task planned (logs/animate.json
   * chapters.<chapter>.flashes, within ±1 frame), so it counts as clean (Next plan, Phase 7): the frames.
   */
  plannedFlashes?: number[]
  /** The scan did not run: the render is older than the run, so the animate task did not make it. Not saved. */
  stale?: boolean
}

export interface SheetImage {
  name: string
  file: string | null
  /** When the file last changed (ms): made again under the same name, it is shown again. */
  version?: number | null
}

export interface ChapterRenderView {
  id: string
  title: string
  /** From video/chapters.json. */
  start: number | null
  end: number | null
  frames: number | null
  /** renders/chapters/<id>.mp4 */
  render: string | null
  renderBytes: number | null
  /** logs/animate.json chapters.<id>: what the animate task reported. */
  taskStatus: string | null
  taskScan: string | null
  checkErrors: number | null
  /** project.json phases.<id>.scan: the app's scan after the task finished. */
  appScan: ChapterScan | null
  /** review/sheets/<id>-*.png */
  sheets: SheetImage[]
  /** notes/<id>.history.json: the chapter's saved notes, oldest first. The current note is in PhaseView.note. */
  noteHistory: ChapterNoteEntry[]
  /** video/<id>/index.html exists: the chapter can be reviewed live and rendered by BridgeClip. */
  hasSource: boolean
}

/** The longest chapter note BridgeClip saves, in characters. */
export const CHAPTER_NOTE_MAX = 4000

/** One saved chapter note (docs/LONGFORM_NEXT_PLAN.md Phase 1). */
export interface ChapterNoteEntry {
  at: string
  /** Empty when the note was cleared. */
  text: string
  /** The `startedAt` of the first run that used it, or null when no run has yet. */
  usedBy: string | null
}

export interface ReviewView {
  final: {
    file: string | null
    seconds: number | null
    frames: number | null
    resolution: string | null
    lufs: number | null
    truePeak: number | null
    sizeBytes: number | null
  } | null
  /** review/review.md, for people. */
  reviewMarkdown: string | null
  /** logs/review.json `blocking` and `needsYourCall`, as plain lines. */
  blocking: string[]
  needsYourCall: string[]
  /** The review finished and found nothing that blocks the video. */
  clean: boolean
  /** Chapters the review asks to fix (named in `blocking` or review.md's fix list), for a fix round. */
  fixChapters: { chapter: string; reason: string }[]
  /** What the review found wrong in other steps (Voice, Sound…), from logs/review.json; a chapter only when it doesn't block. */
  fixSteps: PhaseFix[]
  /** When the review wrote this: a step that finished later has run again since. */
  reviewedAt: string | null
  sheets: SheetImage[]
  approved: boolean
  problems: string[]
}

// ---- Library and YouTube (Phase 8) -------------------------------------------------------------------

export interface LibraryEntry {
  id: string
  title: string
  topic: string
  folder: string
  createdAt: string
  /** When the final video was approved, or the file's time. */
  finishedAt: string | null
  final: string | null
  seconds: number | null
  /** upload/thumbnail.png, else a review sheet, else a frame taken from the final video. */
  thumbnail: string | null
  approved: boolean
  youtube: { enabled: boolean; ready: boolean }
}

export interface YouTubeView {
  enabled: boolean
  /** A vertical short's files are a Shorts package: no chapters, no thumbnails, an optional cover frame. */
  format: VideoFormat
  /** upload/cover.png, a short's 1080×1920 cover frame; always null for a 16:9 video. */
  cover: SheetImage | null
  /** upload/ holds the task's files. */
  ready: boolean
  titles: string[]
  description: string | null
  chapters: string | null
  tags: string | null
  captions: { cues: number } | null
  thumbnails: SheetImage[]
  pinnedComment: string | null
  checklist: string | null
  problems: string[]
}
