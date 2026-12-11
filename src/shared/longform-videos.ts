/**
 * Long-form videos, their phases, the runner and the Activity log: the shapes main and the
 * renderer exchange. The phase list and its rules are in docs/LONGFORM_PLAN.md § 5a.
 */
import type { LongformProvider, LongformTaskChoice, LongformTaskId } from './longform'

export type RunMode = 'one-go' | 'phases'
export type ApprovalId = 'sources' | 'style' | 'script' | 'storyboard' | 'final'
export type PhaseKind = 'research' | 'style' | 'script' | 'storyboard' | 'voice' | 'images' | 'sound' | 'chapter' | 'review' | 'ending'

/**
 * - locked: something it needs is not done (see `needs`)
 * - ready: can start
 * - queued: waiting for its slot (another Claude phase is running)
 * - running / stopping
 * - waiting-approval: done, waiting for the user's approval
 * - done
 * - paused: stopped by a limit; continues by itself at `resumeAfter` while BridgeClip is open
 * - blocked: needs the user (see `reason`)
 * - interrupted: stopped by the user or by BridgeClip closing; Continue resumes it
 * - skipped: not needed for this video (Style with an existing style, Ending's YouTube when off)
 */
export type PhaseStatus = 'locked' | 'ready' | 'queued' | 'running' | 'stopping' | 'waiting-approval' | 'done' | 'paused' | 'blocked' | 'interrupted' | 'skipped'

/** Skill task names as the skill's task mode takes them. `voice` runs on BridgeClip's own Qwen3-TTS runner. */
export type SkillTask = 'research' | 'style' | 'script' | 'factcheck' | 'storyboard' | 'voice' | 'images' | 'sound' | 'animate' | 'review' | 'youtube'

/** Which runner slot a phase uses. One phase per slot at a time, across every video. */
export type RunnerSlot = 'claude' | 'agy' | 'images' | 'voice' | 'none'

export interface PhaseView {
  id: string
  kind: PhaseKind
  label: string
  /** ch00, ch01… for chapter phases. */
  chapter: string | null
  status: PhaseStatus
  /** Plain words for what must be done first, when locked: "Needs Voice". */
  needs: string[]
  approval: ApprovalId | null
  approved: boolean
  outOfDate: boolean
  tasks: SkillTask[]
  /** The model and effort each of its tasks will use (the video's choice, or this phase's own). */
  choices: Partial<Record<SkillTask, LongformTaskChoice>>
  slot: RunnerSlot
  startedAt: string | null
  finishedAt: string | null
  tokens: number | null
  reason: string | null
  resumeAfter: string | null
  /** A Claude session is saved, so Continue resumes it instead of starting over. */
  canContinue: boolean
  /** A chapter the frame scan blocked after its animate task finished: the person may keep the render. */
  canKeep: boolean
  /** A chapter's note (notes/<chapter>.md): special instructions its animate task follows. Null without one. */
  note: string | null
  /** A chapter whose sources changed since its render (review changes applied): Render chapter is next. */
  renderPending: boolean
  /** A chapter's fix run (review notes) is running or stopped partway; Continue carries on with it. */
  fixRun: boolean
  costHint: string
  /** Live progress of a running phase that reports it (Voice: paragraphs done). */
  progress: PhaseProgress | null
}

export interface PhaseProgress {
  done: number
  total: number
  /** Plain words, for example "p03 done, 3 of 10 · about 40 min left". */
  label: string
}

export type VideoStatus = 'idle' | 'running' | 'waiting' | 'paused' | 'blocked' | 'done'

export interface VideoSummary {
  id: string
  title: string
  topic: string
  slug: string
  folder: string
  folderExists: boolean
  createdAt: string
  runMode: RunMode
  targetMinutes: number
  status: VideoStatus
  phasesDone: number
  phasesTotal: number
  /** The phase running, queued, paused, blocked or waiting for approval, if any. */
  current: { phaseId: string; label: string; status: PhaseStatus } | null
}

export interface VideoDetail extends VideoSummary {
  style: string
  newStyle: boolean
  autonomous: boolean
  youtube: boolean
  models: Record<LongformTaskId, LongformTaskChoice>
  phases: PhaseView[]
  /** Google account label per task that ran on agy. */
  accounts: Partial<Record<SkillTask, string>>
  /**
   * Run in one go is holding Research back for the person's own report: 'missing' until one is
   * attached, then 'attached' until they press Start. Null when nothing is held.
   */
  reportWait: 'missing' | 'attached' | null
}

export interface NewVideoRequest {
  topic: string
  /** 5–10. */
  targetMinutes: number
  audience: string
  angle: string
  notes: string
  /** An existing style's folder name, or the name for a new one. */
  style: string
  newStyle: boolean
  /** A saved voice (its folder name) for this video only; null uses the style's voice. */
  voice: string | null
  researchMode: 'auto' | 'imported' | 'both'
  runMode: RunMode
  /** "Don't stop for approvals". */
  autonomous: boolean
  youtube: boolean
  models: Record<LongformTaskId, LongformTaskChoice>
}

export interface DeletePreview {
  folder: string
  claudeSessions: number
  agyConversations: number
}

export interface DeleteResult {
  removedFolder: boolean
  claudeSessions: number
  agyConversations: number
  /** Paths that could not be removed and need removing by hand. Never hidden. */
  failures: string[]
  /** Nothing was deleted: a file in the video folder is open in another program. Close it and delete again (BUG-086). */
  folderInUse?: boolean
  /** The video is deleted, but some of its files were still in use: BridgeClip removes them later (BUG-086). */
  cleanupLater?: boolean
  /** Said, not failures: for example, why its sessions couldn't be found. */
  notes?: string[]
}

export interface ActivityEntry {
  id: string
  at: string
  videoId: string
  videoTitle: string
  phaseId: string
  task: SkillTask | 'images-run' | null
  provider: LongformProvider | 'local' | 'app'
  model: string | null
  account: string | null
  event: 'queued' | 'started' | 'finished' | 'paused' | 'blocked' | 'interrupted' | 'stopped' | 'waiting'
  durationMs: number | null
  tokens: number | null
  detail: string | null
}

export interface AgyPacingState {
  busy: boolean
  runsLastHour: number
  runsToday: number
  imagesToday: number
  /** Set after a limit: no agy run until then. */
  blockedUntil: string | null
  /** The earliest time the next run may start under the pacing rules. */
  nextAllowedAt: string | null
}

export interface RunnerSnapshot {
  running: { videoId: string; phaseId: string; task: SkillTask | null; slot: RunnerSlot; startedAt: string }[]
  queued: { videoId: string; phaseId: string; slot: RunnerSlot }[]
  agy: AgyPacingState
}

/** Defaults from the plan (§ 5). Settings may make them stricter, never looser. */
export interface AgyLimits {
  gapSeconds: number
  runsPerHour: number
  runsPerDay: number
  imagesPerDay: number
}

export const AGY_LIMIT_DEFAULTS: AgyLimits = { gapSeconds: 60, runsPerHour: 10, runsPerDay: 40, imagesPerDay: 60 }

/** Stricter means a longer gap and smaller caps. */
export function stricterAgyLimits(value: Partial<AgyLimits>): AgyLimits {
  const pick = (key: keyof AgyLimits, stricter: (a: number, b: number) => number): number => {
    const raw = value[key]
    // At least 1: a cap of 0 would block every run, and 0 runs an hour would break the hourly check.
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? stricter(Math.max(1, Math.round(raw)), AGY_LIMIT_DEFAULTS[key]) : AGY_LIMIT_DEFAULTS[key]
  }
  return {
    gapSeconds: pick('gapSeconds', Math.max),
    runsPerHour: pick('runsPerHour', Math.min),
    runsPerDay: pick('runsPerDay', Math.min),
    imagesPerDay: pick('imagesPerDay', Math.min)
  }
}
