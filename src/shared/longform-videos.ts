/**
 * Long-form videos, their phases, the runner and the Activity log: the shapes main and the
 * renderer exchange. The phase list and its rules are in docs/LONGFORM_PLAN.md § 5a.
 */
import type { LongformProvider, LongformSkillInfo, LongformTaskChoice, LongformTaskId } from './longform'

export type RunMode = 'one-go' | 'phases'

/**
 * A video's frame (docs/LONGFORM_SHORTS_PLAN.md Phase 2). `project.json` has `format: "vertical"` for a
 * short; no `format` means landscape, so every project made before shorts reads as it always did.
 */
export type VideoFormat = 'landscape' | 'vertical'
/** Lengths in minutes: a 16:9 video, and a vertical short (30 s, 45 s, 1 min, 1.5 min, 2 min). */
export const LANDSCAPE_LENGTHS: readonly number[] = [5, 6, 7, 8, 9, 10]
export const SHORT_LENGTHS: readonly number[] = [0.5, 0.75, 1, 1.5, 2]
/** The first armaan-longform version that makes vertical shorts. */
export const SHORTS_SKILL_VERSION: readonly number[] = [1, 9, 0]
/** The first that burns a short's captions into it (plan Phase 3): a short with captions on needs it. */
export const CAPTIONS_SKILL_VERSION: readonly number[] = [1, 10, 0]

/** True for a version such as "1.8.0" below `minimum`, compared as numbers ("1.10.0" is newer than "1.9.0"); an unreadable one is below. */
function versionBelow(version: string | null, minimum: readonly number[]): boolean {
  const parts = version?.split('.').map(Number) ?? []
  if (parts.length === 0 || parts.some((part) => !Number.isInteger(part))) return true
  for (let index = 0; index < minimum.length; index++) {
    const part = parts[index] ?? 0
    if (part !== minimum[index]) return part < minimum[index]
  }
  return false
}

/**
 * Why a vertical short can't be made or run with this skill, or null (docs/LONGFORM_SHORTS_PLAN.md Phase 2): the skill
 * must be SHORTS_SKILL_VERSION or newer, and both copies agy reads the same version, as agy makes the short's images.
 * Main checks it before a short is made and before each of its phases; the New video form shows it before Create.
 * A short with captions on needs CAPTIONS_SKILL_VERSION, so an older skill never leaves them out without a word.
 */
export function shortsSkillProblemOf(skill: Pick<LongformSkillInfo, 'found' | 'version' | 'copies'>, captions = false): string | null {
  const minimum = captions ? CAPTIONS_SKILL_VERSION : SHORTS_SKILL_VERSION
  if (!skill.found || versionBelow(skill.version, minimum)) {
    const what = captions ? 'Vertical shorts with captions' : 'Vertical shorts'
    // With captions on and a skill that makes shorts but doesn't burn captions, turning them off is the other way out.
    const offWorks = captions && skill.found && !versionBelow(skill.version, SHORTS_SKILL_VERSION)
    return `${what} need version ${minimum.join('.')} or newer of the armaan-longform skill${skill.version ? ` (installed: ${skill.version})` : ''}.${offWorks ? ' Or turn the captions off: this version makes shorts without them.' : ''}`
  }
  if (!skill.copies.every((copy) => copy.matches)) {
    return `Vertical shorts need the same armaan-longform skill everywhere: agy reads two copies of the skill (in ~/.gemini/skills and ~/.gemini/antigravity/skills), and they aren’t version ${skill.version}. Copy the skill there too.`
  }
  return null
}

/** The script's pace in spoken words a minute: the skill writes a short at 165 (plan D1) and a 16:9 video at 150. */
export function wordsPerMinute(format: VideoFormat): number {
  return format === 'vertical' ? 165 : 150
}

/** A length in plain words: 0.5 → "30 s", 0.75 → "45 s", 1 → "1 min", 1.5 → "1.5 min", 7 → "7 min". */
export function lengthLabel(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes <= 0) return '—'
  return minutes < 1 ? `${Math.round(minutes * 60)} s` : `${minutes} min`
}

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
  /** Something it was made from changed since, and the person chose to keep it as it is. */
  kept: boolean
  /** Ids of earlier steps whose work is out of date: this one doesn't start until each is redone or kept (BUG-201). */
  oldInputs: string[]
  tasks: SkillTask[]
  /** The model and effort each of its tasks will use (the video's choice, or this phase's own). */
  choices: Partial<Record<SkillTask, LongformTaskChoice>>
  slot: RunnerSlot
  startedAt: string | null
  /** It ran at some time, so what it made may be there to look at, also after an earlier step's redo took it back to the start. */
  ranBefore: boolean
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
  /** A chapter whose sources were made from material that changed since: why review changes and a render of them are refused. */
  oldSources: string | null
  /** A blocked phase whose fix is in other steps that haven't run again since: Continue alone would stop the same way. */
  fixes: PhaseFix[]
  costHint: string
  /** Live progress of a running phase that reports it (Voice: paragraphs done). */
  progress: PhaseProgress | null
}

/** Work another step has to do before this one can finish. */
export interface PhaseFix {
  /** The step that owns it. */
  phaseId: string
  /** What the log says about it, in its own words. */
  lines: string[]
  /** It is why the step stopped, not only something it noticed. */
  blocks: boolean
}

export interface PhaseProgress {
  done: number
  total: number
  /** Plain words, for example "p03 done, 3 of 10 · about 40 min left". */
  label: string
}

/** `waiting`: for the person's approval. `held`: for a step to be redone or kept, because it is out of date. `stopped`: a step was cut short, and nothing runs until it is continued. */
export type VideoStatus = 'idle' | 'running' | 'waiting' | 'held' | 'stopped' | 'paused' | 'blocked' | 'done'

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
  format: VideoFormat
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
  /** A short's captions burned in (true) or not; null for a 16:9 video, which never has them. */
  captions: boolean | null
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
  /** One of LANDSCAPE_LENGTHS, or of SHORT_LENGTHS for a vertical short. */
  targetMinutes: number
  /** Missing means landscape. */
  format?: VideoFormat
  /** A vertical short's captions, burned in at the final export; missing means on. Ignored for 16:9. */
  captions?: boolean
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
  event: 'queued' | 'started' | 'finished' | 'kept' | 'paused' | 'blocked' | 'interrupted' | 'stopped' | 'waiting' | 'restored' | 'extra-usage'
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
  /** `extraUsage`: past the Claude plan's limit, on paid extra usage. */
  running: { videoId: string; phaseId: string; task: SkillTask | null; slot: RunnerSlot; startedAt: string; extraUsage: boolean }[]
  /** `waits`: why it hasn't started, in words; null when it is about to. `planHeld`: only the Claude plan's limit holds it, so it can be tried now. */
  queued: { videoId: string; phaseId: string; slot: RunnerSlot; waits: string | null; planHeld: boolean }[]
  agy: AgyPacingState
  /** The temperature (°C) that made "Go easy on this PC" slow the work down; null while it runs as usual. */
  pcHot: number | null
  /** "Go easy on this PC" is on, but the program that holds the limit isn't running. */
  pcLimitOff: boolean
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
