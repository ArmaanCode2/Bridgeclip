import { app, dialog, type MessageBoxOptions } from 'electron'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'fs'
import { basename, dirname, join } from 'path'
import { logger, errorSummary } from '../logger'
import { authorizeVideo } from '../security'
import { readJson } from './json-file'
import { flushFileAsync, onFileRestored, writeFileDurable, type RestoredFile } from '../durable-file'
import { addActivity } from './activity'
import { cancelAgySignIn } from './agy'
import { agyPacingState, agyResumeGuessed, agyRunActive, endAgyRun, onAgyGateChange, recoverAgyGate } from './agy-gate'
import { runAgyTask } from './agy-task'
import { quitQuestionOpen } from '../quit-work'
import { PLAN_LIMIT, endExtraUsage, runClaudeTask } from './claude-task'
import { runVoiceTask } from './voice'
import { stopTaskTools } from './mcp-tools'
import { MUSIC_HALF_DONE, musicHalfDone, stopMusicForQuit } from './music-swap'
import { changesRunning, onVoiceTurnFree, voiceChanging, voiceLabBusy } from './qwen-turn'
import { setLongformWindow, longformWindow, sendToWindow } from './events'
import { checkedChoice, loadLongformSettings, longformDataFolder } from './settings'
import { interruptedOutcome, outcome, type AgyRunReport, type TaskContext, type TaskOutcome } from './task-common'
import { chapterRenderView, glitchReason, glitchWhere, rescanInFlight, rescansRunning, scanChapterRender, stopRescans } from './chapter-render'
import { frameCountMismatch } from '../../shared/longform-final'
import { checkedNoteText, markNoteUsed, readChapterNote, saveChapterNote } from './chapter-notes'
import { canRenderParts, chapterSource, RENDER_WAITS, renderChapterVideo, rendersTakeTurns, renderWorkers, type RenderResult } from './hyperframes-cli'
import { finishWithoutImages, nothingToMake } from './no-images'
import { easyOnPc, limitInactive, onPcHeat, pcHot, setEasyOnPc, stopPcLimit } from './pc-limit'
import { joinParts, noteSources, planParts, sourcesRendered, type PartPlan, type RenderPart } from './part-render'
import { backUpNotes, markFixRun, notesProblem, openNoteCount } from './review-notes'
import { forgetReviewVideo, reviewChanged, stopReviewForQuit } from './review-preview'
import { angleProblem } from './research'
import { shortsSkillProblem, skillInfo } from './skill'
import { styleChatBusy } from './style-busy'
import { syncKitAfterChapter } from './style-kit'
import { stopStyleChatsForQuit } from './style-chat'
import type { ChapterDraft } from '../../shared/longform-review'
import {
  MAX_REWRITE_ROUNDS, burnsCaptions, choiceFor, downstreamOf, formatOf, keepAsItIs, madeBefore, missingNeeds, nextPause, nextTask, oldInputs, oldSources, redoMarks, type LivePhase, type PhaseDef, type ProjectFile
} from './phases'
import {
  APPROVAL_IDS, SKILL_TASKS, UUID, addOnce, createVideoFiles, factcheckProblem, findVideo, halfMadeStyle, loadRegistry, phaseState, readFactcheck,
  readProject, reportWait, taskState, tryReadProject, updateProject, videoDetail, videoPhases, videoSummaries, type VideoEntry
} from './videos'
import { CLAUDE_AT_ONCE, VIDEOS_MADE_AT_ONCE, type LongformTaskId } from '../../shared/longform'
import type {
  ActivityEntry, ApprovalId, PhaseProgress, PhaseStatus, PhaseView, RunMode, RunnerSlot, RunnerSnapshot, SkillTask, VideoDetail, VideoSummary
} from '../../shared/longform-videos'

/**
 * The Long-form task runner (docs/LONGFORM_PHASE2.md § Running a task). One phase per slot
 * (`agy`, `images`, `voice`) across every video, and up to five for `claude` (see slotWait); the rest wait in
 * a FIFO queue saved to `runner.json`. A phase runs its tasks in order and ends done, paused, blocked or interrupted.
 * Run in one go queues the next ready phases after each one; a paused phase with a reset time
 * continues by itself while BridgeClip is open.
 */

const PHASE_ID = /^(research|style|script|storyboard|voice|images|sound|review|ending|chapters|ch\d{2})$/
const MAX_TIMER_MS = 6 * 60 * 60 * 1000
/** Claude's and agy's limits reset within a week. */
const LONGEST_LIMIT_MS = 8 * 24 * 60 * 60 * 1000
const MAX_NOTE = 2000
/** A phase that is taken: running, stopping, or waiting for its slot. */
const LIVE_STATUSES: readonly PhaseStatus[] = ['queued', 'running', 'stopping']
const CLOSED_REASON = 'BridgeClip closed while this ran.'

interface QueueEntry {
  videoId: string
  phaseId: string
  slot: RunnerSlot
  /**
   * start: from the first task. continue: from the task it stopped at, resuming its Claude session.
   * fix: a chapter's animate task applies its open review notes, without a render. render: BridgeClip
   * renders a chapter itself, without Claude, then scans it.
   */
  mode: 'start' | 'continue' | 'fix' | 'render'
  /** Run in one go's queued phases are dropped by Stop after this phase. */
  by: 'user' | 'chain' | 'timer'
  queuedAt: string
  /** Any of its tasks runs on Claude (willRunClaude). Missing in a queue an older version saved. */
  claude?: boolean
  /** The task it begins with runs on Claude, so it would run into a plan limit at once. */
  claudeFirst?: boolean
  /** It makes the video (a chapter or Review), so it is one of the two. A scan of a finished render isn't. */
  making?: boolean
  /** It renders with a HyperFrames that can't take turns with another render, so no other video is made beside it. */
  alone?: boolean
  /** How many others were made while it waited to be alone. */
  passed?: number
}

interface ActiveRun {
  videoId: string
  phaseId: string
  slot: RunnerSlot
  task: SkillTask | null
  startedAt: string
  abort: AbortController
  stopping: boolean
  /** Counts toward the Claude runs at once, until nothing of it can run on Claude any more. */
  claude: boolean
  making: boolean
  alone: boolean
  /** The Claude plan's limit ended it. */
  planLimit?: boolean
  /** It goes on with paid extra usage past the plan's limit. */
  extraUsage?: boolean
  /** The current task runs on agy, so a quit waits for it to save its result. */
  agyTask?: boolean
}

const active = new Map<string, ActiveRun>()
const timers = new Map<string, NodeJS.Timeout>()
let queue: QueueEntry[] = []
let started = false
/** Set on will-quit: nothing new starts and a cut-short task says BridgeClip closed. */
let quitting = false
/** Set when the user chose to quit after the current agy run: nothing new starts meanwhile. */
let holding = false

const keyOf = (videoId: string, phaseId: string): string => `${videoId}:${phaseId}`

// ---- State, runner.json and events ---------------------------------------------------------------

function runnerPath(): string {
  return join(longformDataFolder(), 'runner.json')
}

/** What runner.json holds, as this run last wrote it. */
let savedText: string | null = null

export function runnerSnapshot(): RunnerSnapshot {
  return {
    running: [...active.values()].map(({ videoId, phaseId, task, slot, startedAt, extraUsage }) => ({ videoId, phaseId, task, slot, startedAt, extraUsage: extraUsage === true })),
    queued: queue.map((entry) => ({ videoId: entry.videoId, phaseId: entry.phaseId, slot: entry.slot, waits: slotWait(entry) ?? (holding ? 'Waits: BridgeClip is about to close.' : skipped.get(keyOf(entry.videoId, entry.phaseId)) ?? null), planHeld: planHold !== null && asksPlan(entry) })),
    agy: agyPacingState(),
    pcHot: pcHot(),
    pcLimitOff: limitInactive()
  }
}

function changed(): void {
  // One snapshot for both: each one reads the agy pacing record and settings from disk.
  const snapshot = runnerSnapshot()
  // Until start-up has read the saved queue, saving would replace it with an empty one (BUG-088).
  if (started) {
    try {
      // The hold after a plan limit is kept over a restart, or every queued phase would run into the limit again.
      const text = JSON.stringify({ queue, running: snapshot.running, planHold: planHold ? holdUntil : trying ? 1 : 0 }, null, 2)
      // Progress alone changes nothing in it, and every write waits for the disk.
      if (text !== savedText) {
        writeFileDurable(runnerPath(), text, { mode: 0o600 })
        savedText = text
      }
    } catch {
      logger.warn('longform.runner.not_saved', {})
    }
  }
  sendToWindow('longform:runner', snapshot)
}

/**
 * Long-form work a quit stops, for Restart to update (BUG-050): running tasks, chapter drafts, and render
 * scans (Keep this render, Scan again). Queued phases and limit waits start again on the next launch.
 */
export function longformTasksRunning(): number {
  return active.size + drafts.size + keeping.size + rescansRunning() + changesRunning()
}

function liveFor(videoId: string): Map<string, LivePhase> {
  const live = new Map<string, LivePhase>()
  for (const entry of queue) if (entry.videoId === videoId) live.set(entry.phaseId, 'queued')
  for (const run of active.values()) if (run.videoId === videoId) live.set(run.phaseId, run.stopping ? 'stopping' : 'running')
  return live
}

/**
 * Running, queued, or waiting for a limit's reset (which continues by itself). Edits to the video's
 * files are refused meanwhile, so a resumed task can't overwrite them.
 */
function isVideoBusyExceptKeep(videoId: string, skipKeepKey: string | null): boolean {
  return queue.some((entry) => entry.videoId === videoId)
    || [...active.values()].some((run) => run.videoId === videoId)
    || [...timers.keys()].some((key) => key.startsWith(`${videoId}:`))
    // A frame scan started by hand (Scan again, Keep this render) is work on the video too, and so is a quick render.
    || rescanInFlight(videoId)
    || [...keeping].some((key) => key !== skipKeepKey && key.startsWith(`${videoId}:`))
    || [...drafts.keys()].some((key) => key.startsWith(`${videoId}:`))
}

/** A phase of the video runs now (queued ones not counted). */
export function phaseRuns(videoId: string): boolean {
  return [...active.values()].some((run) => run.videoId === videoId)
}

/** Nothing new starts on files that are being changed, or that a cut-short music change left half done. */
function assertSettled(video: VideoEntry): void {
  if (voiceChanging(`video:${video.id}`)) throw new Error('This video’s voice, style or music is being changed. Try again in a moment.')
  if (musicHalfDone(video.folder)) throw new Error(MUSIC_HALF_DONE)
}

export function isVideoBusy(videoId: string): boolean {
  return isVideoBusyExceptKeep(videoId, null)
}

/** The phase is queued, running or stopping: its files belong to the run until it ends. */
export function chapterLive(videoId: string, phaseId: string): boolean {
  return active.has(keyOf(videoId, phaseId)) || queue.some((entry) => entry.videoId === videoId && entry.phaseId === phaseId)
}

/** After a delete: no timer or queue entry may point at the video. */
export function forgetVideo(videoId: string): void {
  for (const [key, timer] of timers) {
    if (key.startsWith(`${videoId}:`)) {
      clearTimeout(timer)
      timers.delete(key)
    }
  }
  queue = queue.filter((entry) => entry.videoId !== videoId)
  for (const key of [...progress.keys()]) if (key.startsWith(`${videoId}:`)) progress.delete(key)
  for (const [key, draft] of drafts) if (key.startsWith(`${videoId}:`)) draft.abort.abort()
  forgetReviewVideo(videoId)
  changed()
}

/** The storage folder a video was made in (`<storage>/projects/<slug>`), even if Settings now point elsewhere. */
export function storageOf(video: VideoEntry): string {
  const projects = dirname(video.folder)
  return basename(projects) === 'projects' ? dirname(projects) : loadLongformSettings().storageFolder
}

function titleOf(video: VideoEntry): string {
  return tryReadProject(video.folder)?.workingTitle || video.title
}

function providerOf(project: ProjectFile | null, def: PhaseDef, task: SkillTask | null): ActivityEntry['provider'] {
  const first = task ?? def.tasks[0]
  if (first === 'voice') return 'local'
  return project && first ? choiceFor(project, def.id, first).provider : 'app'
}

function logActivity(video: VideoEntry, phaseId: string, event: ActivityEntry['event'], fields: Partial<Omit<ActivityEntry, 'id' | 'at' | 'event'>> = {}): void {
  addActivity({ videoId: video.id, videoTitle: titleOf(video), phaseId, task: null, provider: 'app', model: null, account: null, durationMs: null, tokens: null, detail: null, event, ...fields })
}

function warnWrite(error: unknown): void {
  logger.warn('longform.project.not_saved', errorSummary(error))
}

// ---- Views for IPC ---------------------------------------------------------------------------------

export function listVideos(): VideoSummary[] {
  return videoSummaries(liveFor)
}

export function getVideo(id: unknown): VideoDetail {
  return videoDetail(id, liveFor, progressFor)
}

/** Live progress of running phases that report it (Voice), by video and phase. */
const progress = new Map<string, PhaseProgress>()
let progressTimer: NodeJS.Timeout | null = null
/** Videos whose progress changed since the last window update. */
const progressVideos = new Set<string>()

function progressFor(videoId: string): Map<string, PhaseProgress> {
  const found = new Map<string, PhaseProgress>()
  for (const [key, value] of progress) {
    const [video, phase] = key.split(':')
    if (video === videoId) found.set(phase, value)
  }
  return found
}

/** At most one window update a second, however often a phase reports. */
function setProgress(videoId: string, phaseId: string, value: PhaseProgress | null): void {
  const key = `${videoId}:${phaseId}`
  if (value) progress.set(key, value)
  else progress.delete(key)
  // Every video that reported in this second gets its update, not only the first one.
  progressVideos.add(videoId)
  if (progressTimer) return
  progressTimer = setTimeout(() => {
    progressTimer = null
    const videos = [...progressVideos]
    progressVideos.clear()
    for (const id of videos) sendToWindow('longform:videoChanged', { videoId: id })
  }, 1000)
}

function checkedPhaseId(raw: unknown): string {
  if (typeof raw !== 'string' || !PHASE_ID.test(raw)) throw new Error('Invalid phase')
  return raw
}

/** The video, its project and the phase, checked; throws a readable error when the phase isn't there. */
function loadPhase(id: unknown, rawPhaseId: unknown): { video: VideoEntry; project: ProjectFile; def: PhaseDef; status: ReturnType<typeof videoPhases>['views'][number] } {
  const phaseId = checkedPhaseId(rawPhaseId)
  const video = findVideo(id)
  const project = readProject(video.folder)
  const { defs, views } = videoPhases(video, project, liveFor(video.id))
  const def = defs.find((entry) => entry.id === phaseId)
  const status = views.find((view) => view.id === phaseId)
  if (!def || !status) throw new Error('That phase is not in this video.')
  return { video, project, def, status }
}

// ---- Queue -----------------------------------------------------------------------------------------

function clearTimer(videoId: string, phaseId: string): boolean {
  const timer = timers.get(keyOf(videoId, phaseId))
  if (!timer) return false
  clearTimeout(timer)
  timers.delete(keyOf(videoId, phaseId))
  return true
}

function enqueue(video: VideoEntry, project: ProjectFile, def: PhaseDef, mode: QueueEntry['mode'], by: QueueEntry['by']): void {
  if (active.has(keyOf(video.id, def.id)) || queue.some((entry) => entry.videoId === video.id && entry.phaseId === def.id)) return
  clearTimer(video.id, def.id)
  const uses = usesOf(video, project, def, mode)
  if (by === 'user' && uses.claudeFirst) tryPlan(keyOf(video.id, def.id))
  queue.push({ videoId: video.id, phaseId: def.id, slot: def.slot, mode, by, queuedAt: new Date().toISOString(), ...uses })
  logActivity(video, def.id, 'queued', { provider: providerOf(project, def, null), detail: mode === 'continue' ? 'Continue' : null })
  changed()
  pump()
}

/**
 * Phases taken out of the queue whose stop is still being saved: a chain that read project.json
 * before the save lands must not queue them again (BUG-083).
 */
const held = new Set<string>()

/** Continue on a chapter whose render is made only scans that render again: it makes nothing from the steps before it. */
function onlyScans(def: PhaseDef, saved: ProjectFile['phases'][string] | undefined, mode: QueueEntry['mode']): boolean {
  return mode === 'continue' && def.kind === 'chapter' && saved?.rendered === true && saved.redoPending !== 'run' && saved.fixRun !== true
}

/** The earlier steps that hold this one because their work is out of date (BUG-201). */
function heldBy(project: ProjectFile, defs: PhaseDef[], def: PhaseDef, mode: QueueEntry['mode']): PhaseDef[] {
  return onlyScans(def, project.phases[def.id], mode) ? [] : oldInputs(project, defs, def)
}

function heldReason(project: ProjectFile, def: PhaseDef, old: PhaseDef[]): string {
  const one = old.length === 1
  // Only finished work can be kept, and the final video never is.
  const way = old.some((up) => up.kind === 'review') ? 'Run Review again first.'
    : old.every((up) => project.phases[up.id]?.status === 'done') ? `Redo ${one ? 'it' : 'them'}, or choose Keep as it is.`
      : `Finish ${one ? 'it' : 'them'} first, with Continue or by starting over.`
  return `${def.label} waits, because ${old.map((up) => up.label).join(', ')} ${one ? 'is' : 'are'} out of date and would go into it as ${one ? 'it is' : 'they are'}. ${way}`
}

/** Being made, waiting for its turn, or waiting for a limit's reset, after which it goes on by itself. */
const onItsWay = (videoId: string, view: PhaseView): boolean =>
  LIVE_STATUSES.includes(view.status) || (view.status === 'paused' && timers.has(keyOf(videoId, view.id)))

/** Run in one go: every phase that is ready now, in table order (or only the first). One made from old work waits for the person (BUG-201). */
function queueReady(video: VideoEntry, by: QueueEntry['by'], firstOnly = false): void {
  if (quitting) return
  const project = readProject(video.folder)
  const { defs, views } = videoPhases(video, project, liveFor(video.id))
  // The video waits for the person's own report: nothing is started for them, not even a new style's
  // phase, because attaching is refused while any phase of the video runs. They attach what they have
  // and press Start on Research; from then on the chain runs as usual (BUG-105).
  if (reportWait(video.folder, project, views) !== null) return
  for (const view of views) {
    if (view.status !== 'ready' || view.oldInputs.length > 0 || held.has(keyOf(video.id, view.id))) continue
    enqueue(video, project, defs.find((def) => def.id === view.id)!, 'start', by)
    if (firstOnly) return
  }
}

/** Claude phases that may run at once, each for a different video: the person's setting, read at start-up and when it changes. */
let claudeAtOnce: number = CLAUDE_AT_ONCE.default
const NUMBERS = ['no', 'one', 'two', 'three', 'four', 'five']

/** Paid extra usage is allowed, as last read. */
let extraUsage = false

function readRunLimits(): void {
  const settings = loadLongformSettings()
  extraUsage = settings.extraUsage
  claudeAtOnce = settings.claudeAtOnce
  setEasyOnPc(settings.easyOnPc)
}

/** Reads the settings again. A lower number stops nothing that runs; a higher one starts what was waiting. */
export function applyRunLimits(): void {
  const before = extraUsage
  try { readRunLimits() } catch { return /* a damaged settings file: the last choices stand */ }
  // Off: what is being paid for stops here and waits for the reset, as the page promises (BUG-248).
  if (!extraUsage) endExtraUsage()
  if (!started) return
  // Allowed from now on: what waits for the plan's reset goes on, one step first (BUG-248).
  if (extraUsage && !before && planHold) {
    holdForPlan(false)
    trying = { first: null, run: null }
  }
  changed()
  pump()
}

/**
 * Making the video itself: a chapter (Claude builds it and renders it) and Review (it puts the final video
 * together). One render fills the processor alone; HyperFrames makes renders take turns by itself, so with two
 * of these one renders while the other is built or checked. More would only wait, and fill the memory.
 */
const MAKES_VIDEO = /^(ch\d{2}|review)$/

const madeAtOnce = (): number => (easyOnPc() ? 1 : VIDEOS_MADE_AT_ONCE)

/** Why one more video can't be made now, the quick renders counted; null when it can. */
function makingWait(alone: boolean): 'full' | 'older' | null {
  const now = [...[...active.values()].filter((run) => run.making), ...drafts.values()]
  if (now.length >= madeAtOnce()) return 'full'
  return now.length > 0 && (alone || now.some((made) => made.alone)) ? 'older' : null
}

/** Claude phases that never run for two videos at once, and what the second one says meanwhile. */
const ONE_AT_A_TIME = [
  // The task may edit the library's lists itself, past the lock BridgeClip's own changes use.
  { phase: /^sound$/, waits: 'Waits for the other video’s sound: both add to the sound library.' },
  // Two videos can each be set to make a new style of the same name, in the same folder.
  { phase: /^style$/, waits: 'Waits for the other video’s new style: one is made at a time.' }
]

/**
 * The Claude plan reached its limit: a queued phase would start only to pause at once, so those that begin on
 * Claude wait until the limit resets, or the person starts, continues or tries one. Claude Code usually says
 * when that is; without a time it is an hour. A reset days away (a week's limit, or one model's) is tried every
 * six hours, since the plan or the phase's model may be another by then.
 */
const PLAN_HOLD_MS = 60 * 60 * 1000
const PLAN_HOLD_MIN_MS = 5 * 60 * 1000
const PLAN_HOLD_MAX_MS = 6 * 60 * 60 * 1000
const PLAN_TRY_MS = 3 * 60 * 1000
let planHold: NodeJS.Timeout | null = null

/**
 * After a hold: one phase tries the plan, and the others follow when Claude has really answered it. With all of
 * them at once, a limit that still stands would stop every one. `first`: the one the person started, if any.
 */
let trying: { first: string | null; run: string | null } | null = null

/** Images runs on Claude too, in a slot of its own; BridgeClip renders a chapter without it. */
const usesClaude = ({ slot, mode, claude }: Pick<QueueEntry, 'slot' | 'mode' | 'claude'>): boolean => claude ?? ((slot === 'claude' || slot === 'images') && mode !== 'render')

/** It asks the plan as soon as it starts. One that begins on agy can do that part during a limit. */
const asksPlan = (entry: QueueEntry): boolean => entry.claudeFirst ?? usesClaude(entry)

/** What a run of the phase takes: a place on Claude, one of the two places for making a video, and that place alone. */
function usesOf(video: VideoEntry, project: ProjectFile, def: PhaseDef, mode: QueueEntry['mode']): Required<Pick<QueueEntry, 'claude' | 'claudeFirst' | 'making' | 'alone'>> {
  const saved = project.phases[def.id]
  const fixing = mode === 'fix' || (mode === 'continue' && saved?.fixRun === true)
  // As in runPhase: a rendered chapter's Continue only scans that render again.
  const scanOnly = mode === 'continue' && def.kind === 'chapter' && saved?.rendered === true && !fixing && saved.redoPending !== 'run'
  const mayAsk = !scanOnly && usesClaude({ slot: def.slot, mode })
  const onClaude = (task: SkillTask | undefined): boolean => !!task && task !== 'voice' && choiceFor(project, def.id, task).provider !== 'antigravity' && !(task === 'images' && nothingToMake(video.folder))
  const resumes = mode === 'continue' && saved?.redoPending !== 'run' && !!saved?.task && def.tasks.includes(saved.task)
  const first = resumes ? saved.task! : def.tasks[0]
  // A fact-check can still send the script back to its writer; otherwise what is done stays done.
  const rewrites = def.id === 'script' && (resumes ? saved.rounds ?? 0 : 0) < MAX_REWRITE_ROUNDS
  const left = rewrites ? def.tasks : def.tasks.slice(Math.max(0, def.tasks.indexOf(first)))
  return {
    claude: mayAsk && left.some(onClaude),
    claudeFirst: mayAsk && onClaude(first),
    making: !scanOnly && MAKES_VIDEO.test(def.id),
    // Review changes are edited and checked, not rendered: that comes with Render chapter.
    alone: !scanOnly && !fixing && def.chapter !== null && !rendersTakeTurns(video.folder, def.chapter)
  }
}

let holdUntil = 0
let heldSince = 0
function holdForPlan(on: boolean, ms = PLAN_HOLD_MS): void {
  if (planHold) clearTimeout(planHold)
  trying = null
  heldSince = Date.now()
  holdUntil = on ? Date.now() + ms : 0
  planHold = on ? setTimeout(() => {
    planHold = null
    trying = { first: null, run: null }
    changed()
    pump()
  }, ms) : null
  planHold?.unref?.()
}

/** The person started a Claude phase: that one tries the plan now. */
function tryPlan(key: string): void {
  if (!planHold && !trying) return
  const run = trying?.run ?? null
  holdForPlan(false)
  trying = { first: key, run }
}

/** "Try now" on a waiting phase: the limit may be over sooner than Claude Code said, or the plan a bigger one. */
export function tryPlanNow(id: unknown, phaseId: unknown): VideoDetail {
  const { video, def } = loadPhase(id, phaseId)
  // Pressed just as the hold ended by itself: there is nothing left to do.
  if (planHold && queue.some((entry) => entry.videoId === video.id && entry.phaseId === def.id && asksPlan(entry))) {
    tryPlan(keyOf(video.id, def.id))
    changed()
    pump()
  }
  return getVideo(video.id)
}

/** How long to hold after a limit that resets at `resetsAt` (ms), with half a minute for clocks that differ. */
function planWait(resetsAt: number | undefined): number {
  return resetsAt === undefined ? PLAN_HOLD_MS : Math.min(PLAN_HOLD_MAX_MS, Math.max(PLAN_HOLD_MIN_MS, resetsAt - Date.now() + 30_000))
}

/**
 * Claude answered a run: the plan works, and whatever waited for that may start. `began`: when that task did. One from
 * after the limit (a phase that began on agy) ends the hold too; an older one may only be finishing its last answer.
 */
function planAnswered(began = 0): void {
  if (!trying && !(planHold && began > heldSince)) return
  if (planHold) holdForPlan(false)
  trying = null
  changed()
  pump()
}

/** Why a queued phase can't have its slot yet, as the page says it; null when it can. */
function slotWait(entry: QueueEntry): string | null {
  if (entry.slot === 'none') return null
  if (planHold && asksPlan(entry)) return `Waits: your Claude plan reached its usage limit. BridgeClip tries again at ${new Date(holdUntil).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`
  if (trying?.run && asksPlan(entry)) return 'Waits: one phase is trying your Claude plan first, after its limit.'
  const running = [...active.values()].filter((run) => run.slot === entry.slot)
  const claudeNow = [...active.values()].filter((run) => run.claude).length
  const claudeFull = !usesClaude(entry) || claudeNow < claudeAtOnce ? null
    // More run than the setting allows: it was lowered while they ran.
    : claudeNow > claudeAtOnce ? `Waits: ${NUMBERS[claudeNow] ?? claudeNow} Claude phases are running now, and your setting is ${NUMBERS[claudeAtOnce]} at once.`
      : claudeNow === 1 ? 'Waits for the Claude phase running now.' : `Waits for one of the ${NUMBERS[claudeNow]} Claude phases running now.`
  if (entry.slot === 'claude') {
    // One video's phases share its temp folder, motion kit and logs, and a quick render reads its chapter.
    if (running.some((run) => run.videoId === entry.videoId)) return 'Waits for this video’s other phase to finish.'
    if ([...drafts.keys()].some((key) => key.startsWith(`${entry.videoId}:`))) return 'Waits for the quick render to finish.'
    const makes = entry.making ?? MAKES_VIDEO.test(entry.phaseId)
    const full = makes ? makingWait(entry.alone === true) : null
    if (full === 'full') return easyOnPc() ? 'Waits: another video is being animated or put together, and with “Go easy on this PC” that is one at a time.' : 'Waits: two videos are being animated or put together now, and two is the most at once.'
    if (full === 'older') return 'Waits for the other video: one of the two uses an older HyperFrames, which can’t take turns with another render.'
    if (makes && givesWay(entry)) return 'Waits: a chapter that can only be made alone has waited longest, and is next.'
    const alone = ONE_AT_A_TIME.find(({ phase }) => phase.test(entry.phaseId))
    if (alone && running.some((run) => alone.phase.test(run.phaseId))) return alone.waits
    return claudeFull
  }
  if (running.length > 0) return entry.slot === 'voice' ? 'Waits for the other video’s voice.' : entry.slot === 'images' ? 'Waits for the other video’s images.' : 'Waits for the other video’s agy phase.'
  // Qwen runs one job at a time: a Voice phase waits while the voice lab makes a voice.
  return entry.slot === 'voice' && voiceLabBusy() ? 'Waits for the voice being made in Styles.' : claudeFull
}

/** A music change left the video's files half done. A video that is no longer in the list has none. */
function halfDone(videoId: string): boolean {
  try { return musicHalfDone(findVideo(videoId).folder) } catch { return false }
}

/** What a queued phase still needs from earlier steps of its video, and why it can't start if none of that is on its way. Throws when the video can't be read. */
function unmetNeeds(entry: QueueEntry): { missing: string[]; reason: string; onTheWay: boolean; video: VideoEntry; project: ProjectFile; def: PhaseDef } | null {
  const video = findVideo(entry.videoId)
  const project = readProject(video.folder)
  const { defs, views, inputs } = videoPhases(video, project, liveFor(entry.videoId))
  const def = defs.find((phase) => phase.id === entry.phaseId)
  if (!def || def.placeholder) return null
  // An earlier step about to be made again still says done until its run begins: starting now would use its old files.
  const again = defs.filter((up) => up.id !== def.id && project.phases[up.id]?.status === 'done' && chapterLive(entry.videoId, up.id) && downstreamOf(defs, up.id).includes(def.id)).map((up) => up.label)
  const unfinished = [...new Set([...missingNeeds(project, def, defs, inputs), ...again])]
  const old = heldBy(project, defs, def, entry.mode)
  const missing = [...new Set([...unfinished, ...old.map((up) => up.label)])]
  const onTheWay = missing.some((label) => views.some((view) => view.label === label && onItsWay(entry.videoId, view)))
  return { missing, reason: unfinished.length ? `Needs ${unfinished.join(', ')}.` : heldReason(project, def, old), onTheWay, video, project, def }
}

/** After this many others went first, the next free place is kept for a chapter that has to be made alone. */
const MOST_PASSED = 2

/** An earlier chapter that can only be made alone would never find both places free while others keep coming. */
function givesWay(entry: QueueEntry): boolean {
  const at = queue.indexOf(entry)
  return queue.some((other, index) => {
    if (index >= at || !other.alone || (other.passed ?? 0) < MOST_PASSED || makingWait(true) === null) return false
    // Only when nothing else is in its way: a place is never kept empty for one that couldn't start.
    if ((planHold || trying?.run) && asksPlan(other)) return false
    if (active.has(keyOf(other.videoId, other.phaseId)) || voiceChanging(`video:${other.videoId}`) || halfDone(other.videoId)) return false
    try { return unmetNeeds(other)?.missing.length === 0 } catch { return false }
  })
}

/** Why pump passed over a phase whose slot is free, for the page. */
let skipped = new Map<string, string>()

/** Starts every queued phase whose slot is free, first come first served; after a hold, the one the person started goes first. */
function pump(): void {
  if (!started || quitting || holding) return
  let startedAny = false
  const before = JSON.stringify([...skipped])
  skipped = new Map()
  const isFirst = (entry: QueueEntry): boolean => trying !== null && trying.first === keyOf(entry.videoId, entry.phaseId)
  for (const entry of [...queue.filter(isFirst), ...queue.filter((other) => !isFirst(other))]) {
    const key = keyOf(entry.videoId, entry.phaseId)
    // Starting one can start others in the same tick (a scan that needs no Claude), so it may be gone by now.
    if (!queue.includes(entry)) continue
    if (active.has(key)) continue
    if (slotWait(entry) !== null) continue
    // A video whose voice files are being swapped starts nothing until the swap is done.
    if (voiceChanging(`video:${entry.videoId}`)) {
      skipped.set(key, 'Waits for the change to this video’s voice, style or music to finish.')
      continue
    }
    if (halfDone(entry.videoId)) {
      skipped.set(key, 'Waits: a music change of this video stopped halfway, and BridgeClip is putting its files back.')
      continue
    }
    // Wait when an upstream dependency on another slot is still live; drop loudly when it ended unsatisfied.
    let waitForNeed = false
    let blockedReason: string | null = null
    let blockedVideo: VideoEntry | null = null
    let blockedProvider: ReturnType<typeof providerOf> | null = null
    try {
      const needs = unmetNeeds(entry)
      if (needs?.missing.length && needs.onTheWay) {
        waitForNeed = true
        skipped.set(key, `Waits for ${needs.missing.join(', ')} to finish.`)
      } else if (needs?.missing.length) {
        blockedVideo = needs.video
        blockedReason = needs.reason
        blockedProvider = providerOf(needs.project, needs.def, null)
      }
    } catch { /* fall through to execute(), which logs/blocks unreadable videos normally */ }
    if (waitForNeed) continue
    const ahead = queue.slice(0, queue.indexOf(entry))
    queue = queue.filter((other) => other !== entry)
    if (blockedReason && blockedVideo && blockedProvider !== null) {
      logActivity(blockedVideo, entry.phaseId, 'blocked', { provider: blockedProvider, detail: blockedReason })
      startedAny = true
      continue
    }
    const run: ActiveRun = { videoId: entry.videoId, phaseId: entry.phaseId, slot: entry.slot, task: null, startedAt: new Date().toISOString(), abort: new AbortController(), stopping: false, claude: usesClaude(entry), making: entry.making ?? MAKES_VIDEO.test(entry.phaseId), alone: entry.alone === true }
    active.set(key, run)
    if (run.making) for (const other of ahead) if (other.alone) other.passed = (other.passed ?? 0) + 1
    if (trying && !trying.run && asksPlan(entry)) {
      trying.run = key
      // A limit that still stands ends a run within seconds. One still going after this has the plan, answer seen or not.
      setTimeout(() => { if (trying?.run === key && active.get(key) === run) planAnswered() }, PLAN_TRY_MS).unref?.()
    }
    startedAny = true
    void execute(run, entry)
  }
  if (startedAny || JSON.stringify([...skipped]) !== before) changed()
}

/**
 * The Claude plan's limit stopped a phase of a video that runs in one go: it goes back in the queue to continue once the plan works again, instead of waiting for a click.
 */
function queueAfterLimit(run: ActiveRun): void {
  // Stopped by the person while the pause was being saved: it stays stopped.
  if (!run.planLimit || run.stopping || quitting) return
  try {
    const video = findVideo(run.videoId)
    const project = readProject(video.folder)
    if (project.phases[run.phaseId]?.status !== 'paused' || project.runMode !== 'one-go') return
    const def = videoPhases(video, project, new Map()).defs.find((phase) => phase.id === run.phaseId)
    // As part of the chain: Stop after this phase takes it out again.
    if (def) enqueue(video, project, def, 'continue', 'chain')
  } catch (error) {
    logger.warn('longform.runner.not_queued_again', errorSummary(error))
  }
}

async function execute(run: ActiveRun, entry: QueueEntry): Promise<void> {
  let video: VideoEntry | null = null
  try {
    video = findVideo(run.videoId)
    await runPhase(video, run, entry)
  } catch (error) {
    logger.warn('longform.runner.phase_failed', errorSummary(error))
    const reason = error instanceof Error && error.message ? error.message : 'The phase stopped unexpectedly. Start it again.'
    if (video) {
      const failed = video
      await updateProject(failed, (project) => {
        const phase = phaseState(project, run.phaseId)
        if (phase.status === 'running' || phase.status === 'stopping') {
          phase.status = 'blocked'
          phase.reason = reason
        }
      }).catch(warnWrite)
      logActivity(failed, run.phaseId, 'blocked', { task: run.task, detail: reason })
    }
  } finally {
    const key = keyOf(run.videoId, run.phaseId)
    active.delete(key)
    // It ended without an answer (stopped, or blocked before Claude ran): the next one tries the plan.
    if (trying?.run === key) trying = { first: trying.first === key ? null : trying.first, run: null }
    queueAfterLimit(run)
    // Progress belongs to a running phase only, whatever way it ended.
    setProgress(run.videoId, run.phaseId, null)
    changed()
    pump()
  }
}

// ---- Running a phase -----------------------------------------------------------------------------------

/** `tasks.<task>.status`; animate keeps one entry per chapter and is done when every chapter is. */
function setTaskStatus(project: ProjectFile, defs: PhaseDef[], def: PhaseDef, task: SkillTask, status: string): void {
  const state = taskState(project, task)
  const now = new Date().toISOString()
  if (task === 'animate' && def.chapter) {
    state.chapters = { ...(state.chapters ?? {}), [def.chapter]: status === 'done' ? { status, finishedAt: now } : { status } }
    const chapters = defs.filter((entry) => entry.chapter).map((entry) => entry.chapter!)
    state.status = status === 'running' ? 'running' : chapters.every((id) => state.chapters?.[id]?.status === 'done') ? 'done' : 'pending'
    return
  }
  state.status = status
  if (status === 'done') state.finishedAt = now
}

function recordAgyRun(video: VideoEntry, def: PhaseDef, task: SkillTask, model: string, report: AgyRunReport, kind: 'task' | 'images'): void {
  // A task's own run is recorded through onConversation and onAccount; an image run is recorded here.
  if (kind === 'images' && (report.conversationId || report.account)) {
    void updateProject(video, (project) => {
      const state = taskState(project, task)
      if (report.conversationId && UUID.test(report.conversationId)) state.agyConversations = addOnce(state.agyConversations, report.conversationId)
      if (report.account) state.account = report.account
    }).catch(warnWrite)
  }
  const event: ActivityEntry['event'] = report.result === 'ok' ? 'finished' : report.result === 'limit' ? 'paused' : 'blocked'
  const durationMs = Math.max(0, Date.parse(report.endedAt) - Date.parse(report.startedAt)) || null
  logActivity(video, def.id, event, {
    task: kind === 'images' ? 'images-run' : task,
    provider: 'antigravity',
    model: kind === 'task' ? model : null,
    account: report.account,
    durationMs,
    detail: report.detail ?? (kind === 'images' ? `${report.images} image${report.images === 1 ? '' : 's'}` : null)
  })
}

function taskContext(video: VideoEntry, def: PhaseDef, task: SkillTask, run: ActiveRun, resumeSession: string | null, project: ProjectFile, fix = false): TaskContext {
  const choice = choiceFor(project, def.id, task)
  const save = (change: (project: ProjectFile) => void): void => { void updateProject(video, change).catch(warnWrite) }
  const began = Date.now()
  return {
    videoId: video.id,
    videoFolder: video.folder,
    storageFolder: storageOf(video),
    phaseId: def.id,
    task,
    chapter: def.chapter,
    fix,
    choice,
    resumeSession,
    styleRedo: project.phases[def.id]?.styleRedo === true,
    signal: run.abort.signal,
    quitting: () => quitting,
    onAnswer: () => planAnswered(began),
    onExtraUsage: () => {
      if (run.extraUsage) return
      run.extraUsage = true
      logActivity(video, def.id, 'extra-usage', { task, provider: 'claude', detail: 'Your Claude plan’s limit is reached. This step goes on with paid extra usage, as you allowed in Long-form Settings.' })
      changed()
    },
    onSession: (sessionId) => {
      if (!UUID.test(sessionId)) return
      save((project) => {
        phaseState(project, def.id).session = sessionId
        const state = taskState(project, task)
        state.claudeSessions = addOnce(state.claudeSessions, sessionId)
      })
    },
    onTokens: (tokens) => save((project) => {
      const phase = phaseState(project, def.id)
      phase.tokens = (phase.tokens ?? 0) + tokens
    }),
    onConversation: (conversationId) => save((project) => {
      const state = taskState(project, task)
      state.agyConversations = addOnce(state.agyConversations, conversationId)
    }),
    onAccount: (account) => save((project) => { taskState(project, task).account = account }),
    onAgyRun: (report, kind) => recordAgyRun(video, def, task, choice.model, report, kind)
  }
}

async function runPhase(video: VideoEntry, run: ActiveRun, entry: QueueEntry): Promise<void> {
  let project = readProject(video.folder)
  const { defs, inputs } = videoPhases(video, project, new Map())
  const def = defs.find((phase) => phase.id === run.phaseId)
  if (!def || def.placeholder) {
    logActivity(video, run.phaseId, 'blocked', { detail: 'This phase is no longer in the video.' })
    return
  }
  const missing = missingNeeds(project, def, defs, inputs)
  if (missing.length) {
    logActivity(video, def.id, 'blocked', { provider: providerOf(project, def, null), detail: `Needs ${missing.join(', ')}.` })
    return
  }
  const old = heldBy(project, defs, def, entry.mode)
  if (old.length) {
    logActivity(video, def.id, 'blocked', { provider: providerOf(project, def, null), detail: heldReason(project, def, old) })
    return
  }
  // A one-go chain reaches here without startPhase's check.
  const problem = runProblem(project, def)
  if (problem) {
    await refuseRun(video, def, entry.mode, problem, providerOf(project, def, null))
    return
  }
  // A Style phase makes the same style folder the Style workspace's chat may be changing right now.
  if (def.id === 'style' && styleChatBusy(project.style)) {
    const reason = 'The Style workspace is changing this style right now. Continue once its reply has finished.'
    await refuseRun(video, def, entry.mode, reason, providerOf(project, def, null))
    return
  }
  if (entry.mode === 'render' && def.kind === 'chapter' && def.chapter) {
    await runRender(video, run, def, defs, def.chapter)
    return
  }
  // A fix run applies the chapter's review notes; Continue after a stopped one carries on with it.
  const fixing = def.kind === 'chapter' && def.chapter !== null && (entry.mode === 'fix' || (entry.mode === 'continue' && project.phases[def.id]?.fixRun === true))

  // A redo refused earlier (BUG-084) is run now by whichever retry this is: Continue runs it too.
  const redoPending = project.phases[def.id]?.redoPending === 'run' && entry.mode !== 'fix'
  // Check an animate chapter's note before moving its render aside or wiping session/downstream state (BUG-050).
  if (def.kind === 'chapter' && def.chapter && !fixing) {
    const existing = project.phases[def.id]
    const willScanOnly = !redoPending && entry.mode === 'continue' && existing?.rendered === true
    const firstTask = willScanOnly ? null : (redoPending || entry.mode === 'start' || !existing?.task || !def.tasks.includes(existing.task) ? def.tasks[0] : existing.task)
    if (firstTask === 'animate') {
      const preNote = noteCheck(video, def.chapter)
      if (preNote.problem) {
        await refuseRun(video, def, entry.mode, preNote.problem, providerOf(project, def, firstTask), { defs, task: firstTask })
        return
      }
    }
  }
  // A redo means a new render. With the old one in place, the animate task sees an up-to-date
  // chapter and skips it, and the scan then refuses the old file, so it waits in .work instead.
  if ((entry.mode === 'start' || redoPending) && def.kind === 'chapter' && def.chapter) {
    const moved = moveRenderAside(video.folder, def.chapter)
    if (moved !== true) {
      await refuseRun(video, def, entry.mode, moved, providerOf(project, def, null))
      return
    }
  }

  const now = new Date().toISOString()
  let restarted: string[] = []
  // A run that starts the phase afresh; otherwise it carries on with one already begun.
  let fresh = false
  // Wait to clear redoPending until the first task actually passes pre-task checks (BUG-050).
  let clearRedoPending = false
  project = await updateProject(video, (file) => {
    restarted = []
    clearRedoPending = false
    const phase = phaseState(file, def.id)
    // A chapter whose animate task already finished continues with the frame scan alone.
    const scanOnly = !redoPending && entry.mode === 'continue' && def.kind === 'chapter' && phase.rendered === true && !fixing
    fresh = !scanOnly && (redoPending || entry.mode === 'start' || entry.mode === 'fix' || !phase.task || !def.tasks.includes(phase.task))
    if (fresh) {
      // A redo, or Start over on a stopped phase whose later phases finished on its earlier output:
      // later phases are marked, and part-way ones start again (BUG-085).
      if (phase.status === 'done' || entry.mode === 'start' || redoPending) {
        // A phase's first run restarts nothing after it: nothing used output it never made.
        restarted = redoMarks(file, defs, def.id, phase.status === 'done' || !!phase.startedAt || redoPending)
      }
      // A refused redo is done once a run carries it out; a fix run doesn't, so the mark stays.
      if (redoPending) clearRedoPending = true
      // The manifest still says every old picture is done, so no chapter may go by it until this run has ended.
      if (def.id === 'images' && (phase.status === 'done' || phase.startedAt)) phase.remaking = true
      Object.assign(phase, { task: def.tasks[0] ?? null, session: null, rounds: 0, tokens: null, startedAt: now })
      // Once a fresh Review re-run actually starts, captions must lock again even if it later stops mid-way (BUG-056).
      if (def.id === 'review' && !fixing) phase.outOfDate = false
      // A new render needs a new scan: the last one says nothing about it. A fix run changes the
      // sources, so the render it leaves in place is out of date too.
      delete phase.scan
      delete phase.restoredRender
      delete phase.recheck
      // Made again from here on. A fix run only changes what is there, so a kept chapter stays one.
      if (!fixing) delete phase.kept
      delete phase.stoppedRun
      phase.rendered = false
      // From the first edit on, the render no longer matches the sources, however the fix run ends.
      if (fixing) Object.assign(phase, { fixRun: true, renderPending: true })
      else {
        delete phase.fixRun
        delete phase.renderPending
      }
    }
    // Kept while this step was stopped half-way: what it makes from here on is new to them too (BUG-201). A
    // fact-check alone changes no words, and Images only adds the pictures still missing, unless it makes them all again.
    const adds = def.id === 'images' && !phase.remaking && !phase.inputsChanged && !phase.styleRedo
    if (!scanOnly && !phase.recheck && !adds && downstreamOf(defs, def.id).some((id) => file.phases[id]?.status === 'done' && file.phases[id]?.kept)) {
      redoMarks(file, defs, def.id, false)
    }
    if (scanOnly) phase.task = null
    // Only continues the timer starts count as in a row (BUG-090): the person starting it begins again.
    if (entry.by !== 'timer') {
      delete phase.earlyPauses
      delete phase.blindRetries
    }
    Object.assign(phase, { status: 'running', startedAt: phase.startedAt ?? now, finishedAt: null, reason: null, resumeAfter: null })
  })
  afterRedo(video, defs, def, restarted)
  const startedAt = Date.now()
  const saved = phaseState(project, def.id)
  let task = saved.task ?? null
  let rounds = saved.rounds ?? 0
  let resume = entry.mode === 'continue' ? saved.session ?? null : null
  let lostSession = false

  let firstTask = true

  while (task) {
    const current: SkillTask = task
    // When this task started: a fact-check's result must be written after it (BUG-089).
    const taskStartedAt = Date.now()
    // A chapter never runs without its note: one that can't be read stops it here, before Claude starts.
    // A fix run follows the review notes only, so it doesn't get the chapter note.
    const note = current === 'animate' && def.chapter && !fixing ? noteCheck(video, def.chapter) : null
    if (note?.problem) {
      await endPhase(video, defs, def, current, outcome('blocked', note.problem), startedAt)
      return
    }
    run.task = current
    run.agyTask = current !== 'voice' && choiceFor(project, def.id, current).provider === 'antigravity'
    changed()
    project = await updateProject(video, (file) => {
      const choice = choiceFor(file, def.id, current)
      const phase = phaseState(file, def.id)
      if (clearRedoPending) {
        delete phase.redoPending
        clearRedoPending = false
      }
      Object.assign(phase, { task: current, model: choice.model, effort: choice.effort })
      setTaskStatus(file, defs, def, current, 'running')
    })
    const context = taskContext(video, def, current, run, resume, project, fixing)
    context.resumeLost = lostSession
    // The task that makes the phase's work is told to make it again, in every run until it finishes (BUG-085,
    // BUG-050): a run that stopped before doing anything, or whose session is gone, must not use that up.
    // Past the first run, only what is older than the phase's start is old, so nothing is made twice.
    const state = phaseState(project, def.id)
    context.inputsChanged = state.inputsChanged === true && !fixing && current === def.tasks[0]
    context.remakeSince = context.inputsChanged && !fresh ? state.startedAt ?? null : null
    context.startedOver = fresh && !fixing && firstTask && (entry.mode === 'start' || redoPending)
    // Not for a later round or a fix run: the log of the round before says done as well.
    context.attemptSince = !fresh && !fixing && rounds === 0 && firstTask ? state.startedAt ?? null : null
    const noImages = current === 'images' && nothingToMake(video.folder)
    const local = current === 'voice' || noImages
    const runStartedAt = phaseState(project, def.id).startedAt
    if (note?.hasNote && def.chapter && runStartedAt) {
      // The history records the run once its Claude session has started, not a run that never got going.
      const chapter = def.chapter
      const saveSession = context.onSession
      let marked = false
      context.onSession = (sessionId) => {
        saveSession(sessionId)
        if (marked) return
        marked = true
        markNoteForRun(video, chapter, runStartedAt)
      }
    }
    logActivity(video, def.id, 'started', {
      task: current,
      provider: local ? 'local' : context.choice.provider,
      model: noImages ? 'BridgeClip' : local ? 'Qwen3-TTS' : context.choice.model,
      detail: [
        fixing ? 'Applying your review notes' : null,
        resume ? 'Continuing its Claude session' : lostSession ? 'A new Claude session continues from the files' : noImages ? 'No images to make: every picture is drawn in code' : local ? 'Picks up at the next unfinished paragraph' : null,
        note?.hasNote ? 'With your chapter note' : null
      ].filter(Boolean).join(' · ') || null
    })
    // The render before an animate run (not a fix run, which never renders), to tell whether it made a new one.
    const guarded = current === 'animate' && def.chapter !== null && !fixing
    const before = guarded && def.chapter ? renderSignature(video.folder, def.chapter) : null
    const finalVideo = current === 'review' ? join(video.folder, 'renders', 'final.mp4') : null
    const finalBefore = finalVideo ? fileSignature(finalVideo) : null
    // Voice runs on this PC (Qwen3-TTS), the others on Claude Code or agy.
    const result = noImages
      ? await finishWithoutImages(video.folder, new Date(taskStartedAt).toISOString())
      : current === 'voice'
      ? await runVoiceTask(context, (value) => setProgress(video.id, def.id, value))
      : context.choice.provider === 'antigravity' ? await runAgyTask(context) : await runClaudeTask(context)
    if (result.sessionLost && resume) {
      // Claude Code no longer has the saved session, so every Continue would fail the same way: once more,
      // in a new session that picks up from the files (BUG-021). `resume` is null from here, so only once.
      logActivity(video, def.id, 'blocked', { task: current, provider: context.choice.provider, durationMs: Date.now() - startedAt, detail: `${result.reason} Starting a new session.` })
      await updateProject(video, (file) => { phaseState(file, def.id).session = null })
      resume = null
      lostSession = true
      continue
    }
    if (result.status !== 'done') {
      await endPhase(video, defs, def, current, result, startedAt)
      return
    }
    // Finished, but the plan refused its last words (BUG-269): the other steps wait for the reset.
    if (result.planLimit) holdForPlan(true, planWait(result.limitResetsAt))
    if (guarded && def.chapter) {
      const wasted = await checkNewRender(video, def, def.chapter, before, runStartedAt ?? null)
      if (wasted) {
        await endPhase(video, defs, def, current, outcome('blocked', wasted), startedAt)
        return
      }
    }
    if (finalVideo) {
      const problem = noFinalVideo(finalBefore, fileSignature(finalVideo), runStartedAt ?? null)
      if (problem) {
        await endPhase(video, defs, def, current, outcome('blocked', problem), startedAt)
        return
      }
    }
    // Every fact-check round, and a check run again, must leave a result BridgeClip can read: an
    // unreadable or old file is not "nothing unsupported" (BUG-089).
    if (current === 'factcheck') {
      // One finished earlier in this attempt (finishedEarlier) left its result then.
      const problem = factcheckProblem(video.folder, (result.earlier && Date.parse(context.attemptSince ?? '')) || taskStartedAt)
      if (problem) {
        await endPhase(video, defs, def, current, outcome('blocked', problem), startedAt)
        return
      }
    }
    const next = nextTask(def, current, rounds, readFactcheck(video.folder))
    await updateProject(video, (file) => {
      setTaskStatus(file, defs, def, current, 'done')
      // The phase's work is made again from the current files, unless this run made no new render (checkNewRender counted it).
      const made = phaseState(file, def.id)
      if (current === def.tasks[0] && !fixing && !(guarded && made.noRenderRuns)) delete made.inputsChanged
      // The script is written now, for the style the video has; what happens to its fact-check doesn't change that.
      if (current === 'script') {
        delete made.styleRedo
        made.outOfDate = false
      }
      if (def.id === 'script') taskState(file, 'script').rounds = next?.rounds ?? rounds
      Object.assign(phaseState(file, def.id), { task: next?.task ?? null, session: null, rounds: next?.rounds ?? rounds })
    })
    if (!next) break
    // Stop during an agy run: the run finished, so the phase stops before its next task.
    if (run.stopping) {
      await endPhase(video, defs, def, next.task, { ...interruptedOutcome(context), keepSession: false }, startedAt)
      return
    }
    if (result.planLimit && next.task !== 'voice' && choiceFor(project, def.id, next.task).provider !== 'antigravity') {
      await endPhase(video, defs, def, next.task, { ...outcome('paused', PLAN_LIMIT), planLimit: true, limitResetsAt: result.limitResetsAt }, startedAt)
      return
    }
    task = next.task
    rounds = next.rounds
    resume = null
    lostSession = false
    firstTask = false
  }
  if (fixing && def.chapter) {
    await finishFix(video, def, def.chapter, startedAt)
    return
  }
  if (def.kind === 'chapter' && def.chapter) {
    await scanAndFinish(video, def, def.chapter, run, startedAt)
    return
  }
  await finishPhase(video, def, startedAt)
}

/**
 * A render can silently lose one image on one worker (plan § 2), so BridgeClip scans every frame of a
 * chapter itself before calling it done, whatever the animate task (or HyperFrames) reported.
 */
async function scanAndFinish(video: VideoEntry, def: PhaseDef, chapter: string, run: ActiveRun, startedAt: number): Promise<void> {
  {
    // Only BridgeClip's own scan is left: another phase may have its places.
    if (run.claude || run.making) {
      run.claude = run.making = run.alone = false
      changed()
      pump()
    }
    // The render is made: from here on, Continue only scans again (no second render).
    const project = await updateProject(video, (file) => {
      const phase = phaseState(file, def.id)
      phase.rendered = true
      delete phase.renderPending
    })
    setProgress(video.id, def.id, { done: 0, total: 1, label: 'Scanning every frame of the render for glitches' })
    logActivity(video, def.id, 'waiting', { provider: 'app', detail: 'Scanning every frame of the render' })
    // The render must be from this run: an old file passing the scan says nothing about this one. The
    // earlier render the wasted-run guard put back is older on purpose: it is scanned as it is.
    const state = phaseState(project, def.id)
    const notBefore = state.restoredRender ? NaN : Date.parse(state.startedAt ?? '')
    const scan = await scanChapterRender(video.folder, chapter, run.abort.signal, Number.isFinite(notBefore) ? notBefore : undefined)
    if (run.abort.signal.aborted) {
      await endScan(video, def, outcome('interrupted', quitting ? 'BridgeClip closed during the frame scan.' : 'Stopped during the frame scan. Continue scans again.'), startedAt)
      return
    }
    const { stale, ...saved } = scan
    await updateProject(video, (file) => { phaseState(file, def.id).scan = saved }).catch(warnWrite)
    if (!scan.ok) {
      // A flagged frame is often the picture itself (a fast move, a one-frame flash), which renders
      // again identically, so the person decides: keep the render or redo the chapter.
      const reason = scan.glitch
        ? glitchReason(scan)
        : stale
          ? `BridgeClip’s frame scan didn’t run: ${scan.detail} Open the chapter and Keep this render to scan and keep the existing file, or Redo the chapter to render it again.`
          : `BridgeClip’s frame scan could not check the render: ${scan.detail.split('\n').find((line) => line.trim()) ?? 'no reason given'} Fix that, then Continue to scan again.`
      await endScan(video, def, outcome('blocked', reason), startedAt)
      return
    }
  }
  await finishPhase(video, def, startedAt)
}

/**
 * A fix run ended: the sources may have changed, so the chapter waits for a render. Each note it
 * handled records the run first, so the page never shows a result without it; what is still open is said.
 */
async function finishFix(video: VideoEntry, def: PhaseDef, chapter: string, startedAt: number): Promise<void> {
  setProgress(video.id, def.id, null)
  const runStartedAt = tryReadProject(video.folder)?.phases[def.id]?.startedAt ?? null
  let handled = 0
  try {
    if (runStartedAt) handled = markFixRun(video.folder, chapter, runStartedAt)
  } catch (error) {
    logger.warn('longform.review.not_marked', errorSummary(error))
  }
  const open = openNoteCount(video.folder, chapter)
  const reason = handled === 0
    ? 'The fix run ended without handling any review note. Open logs/animate.md to see why, then Apply changes again, or Redo the chapter.'
    : open > 0
      ? `The fix run handled ${handled} review ${handled === 1 ? 'note' : 'notes'}; ${open} ${open === 1 ? 'is' : 'are'} still open. Watch the changes in Review, then Render chapter or Apply changes again.`
      : 'Your review notes were applied to the chapter’s sources. Watch the changes in Review, then Render chapter.'
  const project = await updateProject(video, (file) => {
    const phase = phaseState(file, def.id)
    Object.assign(phase, { status: 'blocked', reason, resumeAfter: null, task: null, session: null, renderPending: true, rendered: false })
    delete phase.fixRun
    delete phase.scan
  })
  logActivity(video, def.id, 'finished', {
    task: 'animate',
    provider: providerOf(project, def, 'animate'),
    durationMs: Date.now() - startedAt,
    tokens: project.phases[def.id]?.tokens ?? null,
    detail: `Review fix run: ${handled} handled, ${open} still open. The chapter needs a render.`
  })
  reviewChanged(video.id, chapter)
}

/** A Render chapter stopped before it changed anything: the step is as it was, and the Activity log says so. */
async function stopBeforeRender(video: VideoEntry, def: PhaseDef): Promise<void> {
  setProgress(video.id, def.id, null)
  logActivity(video, def.id, 'stopped', { provider: 'app', detail: quitting ? 'BridgeClip closed before the render started. Nothing was changed.' : 'Stopped before the render started. Nothing was changed.' })
}

/** Renders the changed parts and joins them into the earlier render. Null when `output` is made, otherwise why not. */
async function renderParts(
  folder: string, chapter: string, plan: PartPlan, earlier: string, output: string, signal: AbortSignal,
  render: (file: string, part: RenderPart) => ReturnType<typeof renderChapterVideo>
): Promise<string | null> {
  const made: { part: RenderPart; file: string }[] = []
  try {
    for (const [index, part] of plan.parts.entries()) {
      const file = join(folder, '.work', `app-render-${chapter}-part-${index}.mp4`)
      made.push({ part, file })
      const result = await render(file, part)
      if (!result.ok) return result.detail || 'a part did not render'
    }
    return await joinParts(folder, earlier, output, made, signal)
  } finally {
    for (const { file } of made) {
      try { rmSync(file, { force: true }) } catch { /* in use: the next render replaces it */ }
    }
  }
}

/**
 * Render chapter: BridgeClip renders the chapter's current sources itself, with the command
 * tasks/animate.md documents and no Claude run, then scans it like any chapter render. When only some
 * shots changed since the last render, only those are rendered and joined into it. The old render
 * waits in .work/previous. Until a render succeeds the chapter stays "render pending".
 */
async function runRender(video: VideoEntry, run: ActiveRun, def: PhaseDef, defs: PhaseDef[], chapter: string): Promise<void> {
  const startedAt = Date.now()
  // Asked while the old render is still in its place: which shots changed since it was made.
  const output = join(video.folder, 'renders', 'chapters', `${chapter}.mp4`)
  const earlier = join(video.folder, '.work', 'previous', `${chapter}.mp4`)
  const plan = canRenderParts(video.folder, chapter)
    ? await planParts(video.folder, chapter, existsSync(output) ? output : earlier, run.abort.signal)
    : null
  // Stopped while that was being worked out: nothing was touched yet, so the render and what was made from it stay.
  if (run.abort.signal.aborted) {
    await stopBeforeRender(video, def)
    return
  }
  const moved = moveRenderAside(video.folder, chapter)
  if (moved !== true) {
    await refuseRun(video, def, 'render', moved, 'app')
    return
  }
  const now = new Date().toISOString()
  let restarted: string[] = []
  await updateProject(video, (file) => {
    restarted = []
    const phase = phaseState(file, def.id)
    if (phase.status === 'done' || phase.redoPending !== undefined) restarted = redoMarks(file, defs, def.id)
    delete phase.redoPending
    Object.assign(phase, { status: 'running', startedAt: now, finishedAt: null, reason: null, resumeAfter: null, task: null, session: null, renderPending: true, rendered: false })
    delete phase.fixRun
    delete phase.scan
  })
  afterRedo(video, defs, def, restarted)
  logActivity(video, def.id, 'started', { provider: 'app', model: 'HyperFrames', detail: 'Render chapter: BridgeClip renders it, no Claude run' })
  setProgress(video.id, def.id, { done: 0, total: 1, label: 'Starting the render' })
  // Into .work first: only a finished render takes the chapter's place, so a failed one can't later be moved over the last good one.
  const temp = join(video.folder, '.work', `app-render-${chapter}.mp4`)
  mkdirSync(dirname(output), { recursive: true })
  mkdirSync(dirname(temp), { recursive: true })
  const continues = await noteSources(video.folder, chapter, run.abort.signal)
  const render = (file: string, label: string, part: RenderPart | null): ReturnType<typeof renderChapterVideo> => renderChapterVideo({
    videoFolder: video.folder,
    storageFolder: storageOf(video),
    chapter,
    quality: 'delivery',
    output: file,
    workers: renderWorkers(video.folder, chapter),
    part,
    continues,
    signal: run.abort.signal,
    onLine: (line) => setProgress(video.id, def.id, { done: 0, total: 1, label: `${label}: ${line}` })
  })
  let result: RenderResult | null = null
  if (plan) {
    const shots = plan.parts.flatMap((part) => part.shots)
    const label = `Rendering only what changed (${shots.slice(0, 4).join(', ')}${shots.length > 4 ? '…' : ''}: ${plan.renderFrames} of ${plan.frames} frames)`
    setProgress(video.id, def.id, { done: 0, total: 1, label })
    const problem = await renderParts(video.folder, chapter, plan, earlier, temp, run.abort.signal, (file, part) => render(file, label, part))
    if (problem === null) result = { ok: true, detail: '' }
    else if (!run.abort.signal.aborted) logActivity(video, def.id, 'waiting', { provider: 'app', detail: `The changed part could not be put into the earlier render (${problem}), so the whole chapter is rendered.` })
  }
  if (!result && !run.abort.signal.aborted) {
    const label = continues ? 'Going on with the render that was cut short' : 'Rendering the chapter with HyperFrames'
    setProgress(video.id, def.id, { done: 0, total: 1, label })
    result = await render(temp, label, null)
  }
  if (run.abort.signal.aborted) {
    await endScan(video, def, outcome('interrupted', quitting ? 'BridgeClip closed during the render.' : 'Stopped during the render. Render chapter again when you’re ready.'), startedAt)
    return
  }
  if (!result?.ok) {
    await endScan(video, def, outcome('blocked', `The render failed: ${result?.detail ?? 'it did not start.'} The previous render is in .work/previous.`), startedAt)
    return
  }
  try {
    // On the disk before project.json says that it is made.
    await flushFileAsync(temp)
    rmSync(output, { force: true })
    renameSync(temp, output)
  } catch (error) {
    await endScan(video, def, outcome('blocked', `The render finished but couldn’t be moved into renders/chapters: ${error instanceof Error ? error.message : 'unknown error'}. It is in .work/app-render-${chapter}.mp4.`), startedAt)
    return
  }
  await sourcesRendered(video.folder, chapter, output)
  // A new render: the count of runs that made none starts again.
  await updateProject(video, (file) => {
    const phase = phaseState(file, def.id)
    delete phase.noRenderRuns
    delete phase.restoredRender
  }).catch(warnWrite)
  await scanAndFinish(video, def, chapter, run, startedAt)
}

// ---- The wasted-run guard (Next plan, Phase 7) -------------------------------------------------------

/** Animate runs in a row that said they finished without a new render, before the chapter blocks. */
const NO_RENDER_LIMIT = 2
/** Slack for coarse file times, as the frame scan allows (chapter-render.ts). */
const RENDER_SLACK_MS = 5000

type FileSignature = { size: number; modified: number } | null

/** The file's size and modified time, or null when there is none. */
function fileSignature(path: string): FileSignature {
  try {
    const info = lstatSync(path)
    return info.isFile() ? { size: info.size, modified: info.mtimeMs } : null
  } catch {
    return null
  }
}

/** The chapter render's size and modified time, or null when there is none. */
function renderSignature(folder: string, chapter: string): FileSignature {
  return fileSignature(join(folder, 'renders', 'chapters', `${chapter}.mp4`))
}

/**
 * New: a different file than before this task started, or one made since the run began (a stopped run that had
 * rendered, continued: the task rightly skips rendering again). The frame scan's own floor.
 */
function madeByRun(before: FileSignature, after: FileSignature, runStartedAt: string | null): boolean {
  if (after === null) return false
  if (before === null || after.size !== before.size || after.modified !== before.modified) return true
  const since = Date.parse(runStartedAt ?? '')
  return Number.isFinite(since) && after.modified >= since - RENDER_SLACK_MS
}

/** Review said it finished: why that isn't so, or null (BUG-213). Without a new final video the old one would be approved as the new. */
function noFinalVideo(before: FileSignature, after: FileSignature, runStartedAt: string | null): string | null {
  if (madeByRun(before, after, runStartedAt)) return null
  if (after === null) return 'Review said it finished, but there is no renders/final.mp4. Start it over to make the final video.'
  return `Review said it finished, but the final video is still the one from ${new Date(after.modified).toLocaleString()}. Start it over to make it again.`
}

/**
 * After a Redo moved the render to .work/previous and no run made a new one: the earlier render goes
 * back, so the person can watch it and Keep it. True when the chapter has a render now.
 */
function restoreEarlierRender(folder: string, chapter: string): boolean {
  const render = join(folder, 'renders', 'chapters', `${chapter}.mp4`)
  if (renderSignature(folder, chapter)) return true
  const earlier = join(folder, '.work', 'previous', `${chapter}.mp4`)
  try {
    if (!lstatSync(earlier).isFile()) return false
    mkdirSync(dirname(render), { recursive: true })
    renameSync(earlier, render)
    return true
  } catch {
    return false
  }
}

/**
 * The animate task said it finished: did it leave a new render? Counts the runs in a row that didn't
 * and returns why the chapter blocks once there are two; null lets the run go on to the frame scan.
 * No retry and no chaining: the person decides.
 */
async function checkNewRender(video: VideoEntry, def: PhaseDef, chapter: string, before: FileSignature, runStartedAt: string | null): Promise<string | null> {
  const after = renderSignature(video.folder, chapter)
  const fresh = madeByRun(before, after, runStartedAt)
  let runs = 0
  await updateProject(video, (file) => {
    const phase = phaseState(file, def.id)
    if (fresh) {
      delete phase.noRenderRuns
      return
    }
    runs = (phase.noRenderRuns ?? 0) + 1
    phase.noRenderRuns = runs
  })
  if (fresh || runs < NO_RENDER_LIMIT) return null
  const counted = runs === NO_RENDER_LIMIT ? `${runs} runs made no new render.` : `${runs} runs in a row made no new render.`
  if (!restoreEarlierRender(video.folder, chapter)) return `${counted} There is no earlier render to keep: Redo the chapter with a note that says what to change.`
  // Continue now only scans the render that is there (as it is: it is older than this run), so no
  // further Claude run starts by itself.
  await updateProject(video, (file) => { Object.assign(phaseState(file, def.id), { rendered: true, restoredRender: true }) })
  return `${counted} Open the chapter: Keep it, or Redo with a note.`
}

/** Whether the chapter has a note for its animate task, or why its note can't be read. */
function noteCheck(video: VideoEntry, chapter: string): { hasNote: boolean; problem: string | null } {
  try {
    return { hasNote: readChapterNote(video.folder, chapter) !== '', problem: null }
  } catch (error) {
    const detail = error instanceof Error && error.message ? error.message : 'unknown error.'
    return { hasNote: false, problem: `This chapter’s note can’t be read: ${detail} Fix or delete notes/${chapter}.md, then start the chapter again.` }
  }
}

/** The note's history records the run that used it. A history that can't be written never stops the run. */
function markNoteForRun(video: VideoEntry, chapter: string, startedAt: string): void {
  try {
    markNoteUsed(video.folder, chapter, startedAt)
  } catch (error) {
    logger.warn('longform.note.not_marked', errorSummary(error))
  }
}

/** The frame scan stopped or failed: the animate task stays done, so Continue runs only the scan. */
async function endScan(video: VideoEntry, def: PhaseDef, result: TaskOutcome, startedAt: number): Promise<void> {
  setProgress(video.id, def.id, null)
  await updateProject(video, (file) => {
    Object.assign(phaseState(file, def.id), { status: result.status, reason: result.reason, resumeAfter: null, task: null, session: null })
  }).catch(warnWrite)
  logActivity(video, def.id, result.status === 'done' ? 'finished' : result.status, { provider: 'app', durationMs: Date.now() - startedAt, detail: result.reason })
}

/**
 * A run refused before it started (BUG-084). The phase is blocked with the reason and nothing else
 * changes, since the old work still stands. If the run would have been a redo (a Start over, or a run
 * of a finished phase), the redo is remembered, so whichever retry runs it marks later phases then.
 */
async function refuseRun(
  video: VideoEntry,
  def: PhaseDef,
  mode: QueueEntry['mode'],
  reason: string,
  provider: ActivityEntry['provider'],
  blockedTask?: { defs: PhaseDef[]; task: SkillTask }
): Promise<void> {
  await updateProject(video, (file) => {
    const phase = phaseState(file, def.id)
    const redo = phase.redoPending !== undefined || mode === 'start' || phase.status === 'done'
    Object.assign(phase, { status: 'blocked', reason })
    // A refused Claude run stays one; a refused Render chapter is retried with Render chapter, and
    // Continue only scans the render that still stands.
    if (redo) phase.redoPending = phase.redoPending === 'run' || mode !== 'render' ? 'run' : 'render'
    if (blockedTask) setTaskStatus(file, blockedTask.defs, def, blockedTask.task, 'blocked')
  }).catch(warnWrite)
  logActivity(video, def.id, 'blocked', { provider, detail: reason })
}

/** Later phases a redo restarted (BUG-085): no timer may continue them, and the Activity log says why. */
function afterRedo(video: VideoEntry, defs: PhaseDef[], def: PhaseDef, restarted: string[]): void {
  for (const id of restarted) {
    clearTimer(video.id, id)
    const later = defs.find((entry) => entry.id === id)
    logActivity(video, id, 'stopped', { provider: 'app', detail: `${def.label} is being redone, so ${later?.label ?? 'this phase'} starts again from the beginning. Its partial work isn’t used.` })
  }
}

async function endPhase(video: VideoEntry, defs: PhaseDef[], def: PhaseDef, task: SkillTask, result: TaskOutcome, startedAt: number): Promise<void> {
  setProgress(video.id, def.id, null)
  if (result.planLimit) {
    holdForPlan(true, planWait(result.limitResetsAt))
    const run = active.get(keyOf(video.id, def.id))
    if (run) run.planLimit = true
  }
  // A pause continues by itself no sooner than 5 minutes, and a run of pauses that would loop
  // blocks the phase instead (BUG-090). The saved time and the timer always agree.
  let status: TaskOutcome['status'] = result.status
  let reason = result.reason
  let resumeAfter: string | null = null
  const project = await updateProject(video, (file) => {
    const phase = phaseState(file, def.id)
    status = result.status
    reason = result.reason
    resumeAfter = null
    const counts = { earlyPauses: phase.earlyPauses, blindRetries: phase.blindRetries }
    delete phase.earlyPauses
    delete phase.blindRetries
    if (result.status === 'paused') {
      const guessed = result.resumeGuessed === true || (!!result.resumeAfter && agyResumeGuessed(result.resumeAfter))
      const pause = nextPause(counts, result.resumeAfter, guessed, Date.now())
      if (pause.earlyPauses) phase.earlyPauses = pause.earlyPauses
      if (pause.blindRetries) phase.blindRetries = pause.blindRetries
      if (pause.blocked) {
        status = 'blocked'
        reason = pause.blocked
      } else resumeAfter = pause.resumeAfter
    }
    Object.assign(phase, { status, reason, resumeAfter, task })
    if (!result.keepSession) phase.session = null
    setTaskStatus(file, defs, def, task, status === 'interrupted' ? 'pending' : status)
  })
  logActivity(video, def.id, status === 'done' ? 'finished' : status, {
    task,
    provider: providerOf(project, def, task),
    durationMs: Date.now() - startedAt,
    tokens: project.phases[def.id]?.tokens ?? null,
    detail: reason
  })
  if (status === 'paused' && resumeAfter) armTimer(video.id, def.id, resumeAfter)
}

async function finishPhase(
  video: VideoEntry,
  def: PhaseDef,
  startedAt: number,
  detail?: string,
  options?: { onlyIfBlocked?: boolean; beforeFinish?: (file: ProjectFile, phase: ReturnType<typeof phaseState>) => boolean }
): Promise<boolean> {
  setProgress(video.id, def.id, null)
  const now = new Date().toISOString()
  let applied = false
  const project = await updateProject(video, (file) => {
    const phase = phaseState(file, def.id)
    if (options?.onlyIfBlocked && phase.status !== 'blocked') return
    if (options?.beforeFinish && !options.beforeFinish(file, phase)) return
    applied = true
    // A fact-check run on its own made nothing: what was out of date still is, and still says so.
    const checkedOnly = phase.recheck === true
    // Still the work the person kept as it is, whatever was rendered from it since: a redo has to make it again.
    const oldWork = phase.kept === true || (phase.restoredRender === true && (phase.inputsChanged === true || phase.styleRedo === true))
    if (oldWork) phase.kept = true
    Object.assign(phase, { status: 'done', finishedAt: now, outOfDate: checkedOnly && phase.outOfDate, reason: null, resumeAfter: null, task: null, session: null })
    // A finished chapter (a new render, or one the person kept) starts the wasted-run count again.
    delete phase.noRenderRuns
    delete phase.earlyPauses
    delete phase.blindRetries
    // No redo is waiting any more.
    delete phase.redoPending
    delete phase.restoredRender
    delete phase.remaking
    delete phase.stoppedRun
    // Made again from the current inputs, and for the style the video now has.
    if (!checkedOnly && !oldWork) {
      delete phase.inputsChanged
      delete phase.styleRedo
    }
    delete phase.recheck
    if (def.approval && file.autonomous && !file.approvals[def.approval]) file.approvals[def.approval] = { at: now, by: 'autonomous', note: '' }
  })
  if (!applied) return false
  logActivity(video, def.id, 'finished', {
    task: def.tasks[def.tasks.length - 1] ?? null,
    provider: providerOf(project, def, null),
    durationMs: Date.now() - startedAt,
    tokens: project.phases[def.id]?.tokens ?? null,
    detail: detail ?? (def.tasks.length === 0 ? 'Nothing to run: YouTube files are off.' : null)
  })
  // Pieces the chapter added to the video's motion kit go into the style (Next plan, Phase 5). It never throws.
  if (def.chapter) await syncKitAfterChapter(video, def.chapter)
  // A phase waiting for approval stops the chain until the user approves, and so does a Stop
  // pressed while its last agy run was finishing.
  const waiting = def.approval !== null && project.approvals[def.approval] === null
  const stopped = active.get(keyOf(video.id, def.id))?.stopping === true
  if (project.runMode === 'one-go' && !waiting && !stopped) {
    // The phase is done either way; a failure here only stops the chain.
    try { queueReady(video, 'chain') } catch (error) { logger.warn('longform.runner.chain_failed', errorSummary(error)) }
  }
  return true
}

// ---- Waiting for a limit's reset -------------------------------------------------------------------

function armTimer(videoId: string, phaseId: string, resumeAfter: string): void {
  clearTimer(videoId, phaseId)
  const at = Date.parse(resumeAfter)
  if (!Number.isFinite(at)) return
  // Long waits are re-armed in steps; setTimeout can't wait more than about 24 days.
  const delay = Math.min(Math.max(0, at - Date.now()), MAX_TIMER_MS) + 500
  const timer = setTimeout(() => {
    timers.delete(keyOf(videoId, phaseId))
    if (Date.now() < at) armTimer(videoId, phaseId, resumeAfter)
    else continueAfterWait(videoId, phaseId)
  }, delay)
  timer.unref?.()
  timers.set(keyOf(videoId, phaseId), timer)
}

function continueAfterWait(videoId: string, phaseId: string): void {
  let enqueued = false
  try {
    const { video, project, def, status } = loadPhase(videoId, phaseId)
    if (status.status === 'paused') {
      enqueue(video, project, def, 'continue', 'timer')
      enqueued = true
    }
  } catch (error) {
    logger.warn('longform.runner.resume_failed', errorSummary(error))
  } finally {
    if (!enqueued) pump()
  }
}

// ---- Actions from the page -----------------------------------------------------------------------------

/** The video whose Style phase is making this style right now, or waits for its turn to; null when none is. */
export function styleRunner(name: string): VideoEntry | null {
  for (const run of [...active.values(), ...queue]) {
    if (run.phaseId !== 'style') continue
    const video = loadRegistry().find((entry) => entry.id === run.videoId)
    // One whose project can't be read right now could be making any style.
    if (video && (tryReadProject(video.folder)?.style ?? name) === name) return video
  }
  return null
}

export async function createVideo(raw: unknown): Promise<VideoDetail> {
  const asked = raw as { style?: unknown; newStyle?: unknown } | null
  const maker = asked && typeof asked === 'object' && typeof asked.style === 'string' && asked.newStyle !== true ? styleRunner(asked.style) : null
  if (maker) throw new Error(halfMadeStyle(maker))
  const video = await createVideoFiles(raw)
  if (readProject(video.folder).runMode === 'one-go') queueReady(video, 'chain', true)
  return getVideo(video.id)
}

/**
 * Why this phase can't start now: the Script phase's two models must differ, and a vertical short needs a skill
 * that makes shorts (docs/LONGFORM_SHORTS_PLAN.md Phase 2), in case it was swapped back after the short was made.
 * A 16:9 video never checks the version.
 */
function runProblem(project: ProjectFile, def: PhaseDef): string | null {
  return sameModelProblem(project, def) ?? (formatOf(project) === 'vertical' ? shortsSkillProblem(burnsCaptions(project)) : null)
}

/** Plan § 4: the fact-checker runs on a different model from the script writer, so one model checks another. */
function sameModelProblem(project: ProjectFile, def: PhaseDef): string | null {
  if (def.id !== 'script') return null
  const writer = choiceFor(project, def.id, 'script')
  const checker = choiceFor(project, def.id, 'factcheck')
  return writer.provider === checker.provider && writer.model === checker.model
    ? 'The fact-checker must use a different model from the script writer. Change one of them on the Script phase.'
    : null
}

/**
 * Later phases a redo of `def` must wait for: queued, running or stopping ones, and one waiting on its
 * reset timer, which would continue in the middle of the redo on the old output (BUG-085).
 */
function laterPhasesBusy(video: VideoEntry, defs: PhaseDef[], views: PhaseView[], def: PhaseDef): string[] {
  return downstreamOf(defs, def.id)
    .map((later) => views.find((view) => view.id === later))
    .filter((view): view is PhaseView => !!view && (LIVE_STATUSES.includes(view.status) || (view.status === 'paused' && timers.has(keyOf(video.id, view.id)))))
    .map((view) => view.label)
}

export function startPhase(id: unknown, phaseId: unknown): VideoDetail {
  const { video, project, def, status } = loadPhase(id, phaseId)
  assertSettled(video)
  const problem = runProblem(project, def)
  if (problem) throw new Error(problem)
  switch (status.status) {
    case 'locked':
      throw new Error(def.placeholder ? 'Chapters appear once the script is written.' : `This phase needs ${status.needs.join(', ')} first.`)
    case 'queued':
    case 'running':
    case 'stopping':
      throw new Error('This phase is already running or waiting for its turn.')
    case 'skipped':
      throw new Error('This phase isn’t needed for this video.')
  }
  // A redo or Start over marks later phases out of date; one running now would finish looking current.
  const { defs, views } = videoPhases(video, project, liveFor(video.id))
  const busy = laterPhasesBusy(video, defs, views, def)
  if (busy.length) throw new Error(`Stop ${busy.join(', ')} first, then redo this phase.`)
  assertNeedsMet(video, project, def)
  assertInputsCurrent(video, project, def, 'start')
  enqueue(video, project, def, 'start', 'user')
  return getVideo(video.id)
}

/**
 * Throws when a step it needs is unfinished and not on its way: the run would stop at once with nothing to show
 * (BUG-270). One that is queued or running still lets this step wait its turn behind it.
 */
function assertNeedsMet(video: VideoEntry, project: ProjectFile, def: PhaseDef): void {
  const { defs, views, inputs } = videoPhases(video, project, liveFor(video.id))
  const unfinished = missingNeeds(project, def, defs, inputs).filter((label) => !views.some((view) => view.label === label && onItsWay(video.id, view)))
  if (unfinished.length) throw new Error(`${def.label} needs ${unfinished.join(', ')} finished first.`)
}

/**
 * Throws when an earlier step's work is out of date and nobody chose to keep it (BUG-201). One that is being made
 * again now lets this step wait its turn behind it.
 */
function assertInputsCurrent(video: VideoEntry, project: ProjectFile, def: PhaseDef, mode: QueueEntry['mode']): void {
  const { defs, views } = videoPhases(video, project, liveFor(video.id))
  const old = heldBy(project, defs, def, mode).filter((up) => !views.some((view) => view.id === up.id && onItsWay(video.id, view)))
  if (old.length) throw new Error(heldReason(project, def, old))
}

/**
 * “Keep as it is” (BUG-201): the person says these out-of-date steps may be used although something they were made
 * from changed. In Run in one go, what waited for them starts.
 */
export async function keepSteps(id: unknown, rawPhaseIds: unknown): Promise<VideoDetail> {
  if (!Array.isArray(rawPhaseIds) || rawPhaseIds.length === 0 || rawPhaseIds.length > 100) throw new Error('Invalid phases')
  const phaseIds = new Set(rawPhaseIds.map(checkedPhaseId))
  const video = findVideo(id)
  assertSettled(video)
  let kept: PhaseDef[] = []
  const updated = await updateProject(video, (file) => {
    // Checked inside the write, which waits its turn behind other writes.
    assertSettled(video)
    const { defs, views } = videoPhases(video, file, liveFor(video.id))
    kept = defs.filter((def) => phaseIds.has(def.id))
    if (kept.length !== phaseIds.size) throw new Error('That phase is not in this video.')
    const at = new Date().toISOString()
    for (const def of kept) {
      if (def.kind === 'review') throw new Error('The final video can’t be kept as it is: run Review again to put the change into it.')
      const view = views.find((entry) => entry.id === def.id)!
      if (!view.outOfDate) throw new Error(`${def.label} isn’t out of date.`)
      if (view.status !== 'done' && view.status !== 'waiting-approval') throw new Error(`${def.label} isn’t finished, so there is nothing to keep. Continue it, or start it over.`)
      const live = views.filter((other) => LIVE_STATUSES.includes(other.status) && downstreamOf(defs, other.id).includes(def.id))
      if (live.length) throw new Error(`Wait for ${live.map((other) => other.label).join(', ')} to finish first: ${def.label} may change with it.`)
      keepAsItIs(file, def, at)
    }
  })
  for (const def of kept) logActivity(video, def.id, 'kept', { provider: 'app', detail: 'Kept as it is by you, although something it was made from changed.' })
  if (updated.runMode === 'one-go') queueReady(video, 'chain')
  return getVideo(video.id)
}

/**
 * Runs the fact-check again on the saved script: the Script phase continues at its fact-check with
 * the rewrite rounds used up, so no automatic rewrite replaces the user's own edits. The script
 * needs approving again afterwards.
 */
export async function recheckScript(id: unknown): Promise<VideoDetail> {
  const { video, project, def, status } = loadPhase(id, 'script')
  assertSettled(video)
  if (!['done', 'waiting-approval', 'interrupted', 'paused', 'blocked'].includes(status.status)) {
    throw new Error(status.status === 'queued' || status.status === 'running' || status.status === 'stopping'
      ? 'The Script phase is already running.'
      : 'Run the Script phase first.')
  }
  const problem = runProblem(project, def)
  if (problem) throw new Error(problem)
  if (phaseState(project, 'script').redoPending === 'run') {
    throw new Error('A full Script redo is pending. Finish or start that redo first so your edited script isn’t rewritten.')
  }
  // The writer must have finished: a fact-check of a half-written script checks nothing useful.
  if (!existsSync(join(video.folder, 'script', 'claims.json'))) throw new Error('The script isn’t finished yet. Continue the Script phase first.')
  // As with a redo: a later phase running or waiting on a reset timer would finish on the script being checked.
  const { defs, views, inputs } = videoPhases(video, project, liveFor(video.id))
  const missing = missingNeeds(project, def, defs, inputs)
  if (missing.length) throw new Error(`Script needs ${missing.join(', ')} finished first.`)
  const busy = laterPhasesBusy(video, defs, views, def)
  if (busy.length) throw new Error(`Stop ${busy.join(', ')} first, then run the fact-check again.`)
  let restarted: string[] = []
  let freshDefs: PhaseDef[] = []
  const updated = await updateProject(video, (file) => {
    // Checked again inside the write, which waits its turn behind other writes.
    assertSettled(video)
    if (active.has(keyOf(video.id, def.id)) || queue.some((entry) => entry.videoId === video.id && entry.phaseId === def.id)) {
      throw new Error('The Script phase is already running.')
    }
    const freshProblem = runProblem(file, def)
    if (freshProblem) throw new Error(freshProblem)
    if (phaseState(file, 'script').redoPending === 'run') {
      throw new Error('A full Script redo is pending. Finish or start that redo first so your edited script isn’t rewritten.')
    }
    const fresh = videoPhases(video, file, liveFor(video.id))
    const freshMissing = missingNeeds(file, def, fresh.defs, fresh.inputs)
    if (freshMissing.length) throw new Error(`Script needs ${freshMissing.join(', ')} finished first.`)
    const freshBusy = laterPhasesBusy(video, fresh.defs, fresh.views, def)
    if (freshBusy.length) throw new Error(`Stop ${freshBusy.join(', ')} first, then run the fact-check again.`)
    freshDefs = fresh.defs
    // A fact-check changes no words, and an edit has marked what came after it: only a script.md that changed
    // some other way since a later phase was made still has to.
    restarted = madeBefore(file, fresh.defs, 'script', modifiedAt(join(video.folder, 'script', 'script.md'))) ? redoMarks(file, fresh.defs, 'script') : []
    Object.assign(phaseState(file, 'script'), { task: 'factcheck', session: null, rounds: MAX_REWRITE_ROUNDS, recheck: true })
    file.approvals.script = null
  })
  afterRedo(video, freshDefs, def, restarted)
  try { findVideo(video.id) } catch { throw new Error('This video was deleted.') }
  enqueue(video, updated, def, 'continue', 'user')
  return getVideo(video.id)
}

/** When the file last changed (ms); now when that can't be read, so what depends on it counts as older. */
function modifiedAt(file: string): number {
  try { return statSync(file).mtimeMs } catch { return Date.now() }
}

export function continuePhase(id: unknown, phaseId: unknown): VideoDetail {
  const { video, project, def, status } = loadPhase(id, phaseId)
  assertSettled(video)
  if (status.status !== 'interrupted' && status.status !== 'paused' && status.status !== 'blocked') {
    throw new Error('Only an interrupted, paused or blocked phase can continue.')
  }
  const saved = project.phases[def.id]
  // A refused redo runs now: later phases must be stopped first, as for Start over (BUG-084).
  if (saved?.redoPending === 'run') {
    const { defs, views } = videoPhases(video, project, liveFor(video.id))
    const busy = laterPhasesBusy(video, defs, views, def)
    if (busy.length) throw new Error(`Stop ${busy.join(', ')} first, then redo this phase.`)
  }
  // Review changes are applied but not rendered: the next step is BridgeClip's own render, not Claude.
  if (def.kind === 'chapter' && saved?.renderPending === true && saved.fixRun !== true) {
    throw new Error('The review changes are applied but not rendered yet. Use Render chapter to render them.')
  }
  // A rendered chapter's Continue only scans that render again, so a note saved since would be silently ignored.
  if (def.kind === 'chapter' && saved?.rendered === true && saved.noteUpdatedAt && Date.parse(saved.noteUpdatedAt) > Date.parse(saved.startedAt ?? '')) {
    throw new Error('You changed this chapter’s note after its render was made, and Continue only scans that render again. Redo the chapter to use the note, or Keep this render.')
  }
  // The same for one an earlier phase changed under: no run has made a new render since (BUG-050). After a
  // refused redo, Continue is that redo and makes one.
  if (def.kind === 'chapter' && saved?.rendered === true && saved.inputsChanged === true && saved.kept !== true && saved.redoPending !== 'run') {
    throw new Error('An earlier phase changed since this chapter’s render was made, and Continue only scans that render again. Redo the chapter to make it from the current files, or Keep this render.')
  }
  assertNeedsMet(video, project, def)
  assertInputsCurrent(video, project, def, 'continue')
  enqueue(video, project, def, 'continue', 'user')
  return getVideo(video.id)
}

const NOTE_LIVE = 'This chapter is running or waiting for its turn. Stop it first, or wait for it to finish, then change its note.'

/**
 * Saves a chapter's note (docs/LONGFORM_NEXT_PLAN.md Phase 1). Refused while the chapter is queued,
 * running or stopping: its animate task reads the note when it starts, and Continue reads it again.
 */
export async function setChapterNote(id: unknown, phaseId: unknown, rawText: unknown): Promise<VideoDetail> {
  const { video, def, status } = loadPhase(id, phaseId)
  if (def.kind !== 'chapter' || !def.chapter) throw new Error('Only a chapter has a note.')
  const chapter = def.chapter
  const text = checkedNoteText(rawText)
  if (status.status === 'queued' || status.status === 'running' || status.status === 'stopping') throw new Error(NOTE_LIVE)
  if (text === readChapterNote(video.folder, chapter)) return getVideo(video.id)
  await updateProject(video, (file) => {
    // Checked again inside the write, which waits its turn behind other writes.
    if (active.has(keyOf(video.id, def.id)) || queue.some((entry) => entry.videoId === video.id && entry.phaseId === def.id)) throw new Error(NOTE_LIVE)
    const now = new Date().toISOString()
    if (saveChapterNote(video.folder, chapter, text, now)) phaseState(file, def.id).noteUpdatedAt = now
  })
  return getVideo(video.id)
}

// ---- Director review (Next plan, Phase 2) ----------------------------------------------------------------

/** The first armaan-longform version whose animate task knows the fix run (`fix=`). */
const FIX_SKILL_VERSION = [1, 3, 0]

/** True for a version such as "1.2.0" below `minimum`; an unreadable version counts as below. */
function versionBelow(version: string | null, minimum: number[]): boolean {
  const parts = version?.trim().split('.').map(Number) ?? []
  if (parts.length === 0 || parts.some((part) => !Number.isInteger(part))) return true
  for (let index = 0; index < minimum.length; index++) {
    const part = parts[index] ?? 0
    if (part !== minimum[index]) return part < minimum[index]
  }
  return false
}

/** The chapter was built once: rendered, done, mid-review, or its animate task's log says so. */
function chapterBuilt(folder: string, chapter: string, phase: ProjectFile['phases'][string] | undefined): boolean {
  if (phase && (phase.status === 'done' || phase.rendered === true || phase.renderPending === true || phase.fixRun === true)) return true
  const log = readJson(join(folder, 'logs', 'animate.json'), 4 * 1024 * 1024, folder) as { chapters?: Record<string, { status?: unknown }> } | null
  return log?.chapters?.[chapter]?.status === 'done'
}

/**
 * A chapter that can take a fix run or a render now: idle, unlocked, with a HyperFrames project; later
 * phases not running. With `built`, also one its animate task finished once, so a half-built chapter
 * is never rendered and passed as done.
 */
function reviewableChapter(id: unknown, phaseId: unknown, action: string, built: boolean): ReturnType<typeof loadPhase> & { chapter: string } {
  const loaded = loadPhase(id, phaseId)
  const { video, project, def, status } = loaded
  if (def.kind !== 'chapter' || !def.chapter) throw new Error('Only a chapter can do that.')
  assertSettled(video)
  if (status.status === 'queued' || status.status === 'running' || status.status === 'stopping') throw new Error('This chapter is already running or waiting for its turn.')
  if (status.status === 'locked') throw new Error(`This chapter needs ${status.needs.join(', ')} first.`)
  if (!chapterSource(video.folder, def.chapter)) throw new Error('This chapter has no HyperFrames project yet. Run the chapter first.')
  if (built && !chapterBuilt(video.folder, def.chapter, project.phases[def.id])) {
    throw new Error('This chapter’s animate task hasn’t finished building it yet. Start or Continue the chapter first.')
  }
  if (status.status === 'done' || status.status === 'waiting-approval') {
    // As with a redo: a later phase running now would finish on the chapter being changed.
    const { defs, views } = videoPhases(video, project, liveFor(video.id))
    const busy = downstreamOf(defs, def.id)
      .map((later) => views.find((view) => view.id === later))
      .filter((view) => view && (view.status === 'queued' || view.status === 'running' || view.status === 'stopping' || (view.status === 'paused' && timers.has(keyOf(video.id, view.id)))))
    if (busy.length) throw new Error(`Stop ${busy.map((view) => view!.label).join(', ')} first, then ${action}.`)
  }
  return { ...loaded, chapter: def.chapter }
}

/** A chapter is changed or rendered from its own sources only while those are current, or kept (BUG-217). A quick render is only a look, so it may. */
function assertSourcesCurrent(video: VideoEntry, project: ProjectFile, def: PhaseDef, mode: QueueEntry['mode']): void {
  const old = oldSources(project.phases[def.id])
  if (old) throw new Error(project.phases[def.id]?.status === 'done' ? `${old} Or choose Keep as it is on its step.` : old)
  // The queue would drop it without a word on the page (BUG-270).
  assertNeedsMet(video, project, def)
  assertInputsCurrent(video, project, def, mode)
}

/** Apply changes: one Claude fix run applies the chapter's open review notes to its sources, without rendering. */
export function applyReview(id: unknown, phaseId: unknown): VideoDetail {
  const { video, project, def, chapter } = reviewableChapter(id, phaseId, 'apply the changes', true)
  assertSourcesCurrent(video, project, def, 'fix')
  // An older skill doesn't know `fix=`: it would rebuild or skip the chapter and spend a run.
  const skill = skillInfo()
  if (!skill.found || versionBelow(skill.version, FIX_SKILL_VERSION)) {
    throw new Error(`Apply changes needs version ${FIX_SKILL_VERSION.join('.')} or newer of the armaan-longform skill${skill.version ? ` (installed: ${skill.version})` : ''}.`)
  }
  const problem = notesProblem(video.folder, chapter)
  if (problem) throw new Error(problem)
  if (openNoteCount(video.folder, chapter) === 0) throw new Error('There are no open review notes to apply.')
  if (isQuickRendering(video.id, chapter)) throw new Error('A quick render of this chapter is running. Wait for it, or stop it first.')
  backUpNotes(video.folder, chapter)
  enqueue(video, project, def, 'fix', 'user')
  return getVideo(video.id)
}

/** Render chapter: BridgeClip renders and scans the chapter's current sources itself, without Claude. */
export function renderChapter(id: unknown, phaseId: unknown): VideoDetail {
  const { video, project, def, chapter } = reviewableChapter(id, phaseId, 'render the chapter', true)
  if (isQuickRendering(video.id, chapter)) throw new Error('A quick render of this chapter is running. Wait for it, or stop it first.')
  assertSourcesCurrent(video, project, def, 'render')
  enqueue(video, project, def, 'render', 'user')
  return getVideo(video.id)
}

/** Quick renders running now, by video and chapter. Each counts as a video being made (makingWait). */
const drafts = new Map<string, { abort: AbortController; waiting: boolean; alone: boolean }>()
const DRAFT = /^(ch\d{2})-draft-(\d+)\.mp4$/

function isQuickRendering(videoId: string, chapter: string): boolean {
  return drafts.has(keyOf(videoId, chapter))
}

function draftFolder(folder: string): string {
  return join(folder, '.work', 'review')
}

/** The newest quick render of the chapter, authorized for the player, and whether one is being made now. */
export function chapterDraft(id: unknown, phaseId: unknown): ChapterDraft {
  const { video, def } = loadPhase(id, phaseId)
  const running = isQuickRendering(video.id, def.id)
  const waiting = drafts.get(keyOf(video.id, def.id))?.waiting === true
  const none: ChapterDraft = { file: null, bytes: null, madeAt: null, running, waiting }
  if (!def.chapter) return none
  let names: string[] = []
  try { names = readdirSync(draftFolder(video.folder)) } catch { return none }
  const newest = names.filter((name) => DRAFT.exec(name)?.[1] === def.chapter).sort((a, b) => Number(DRAFT.exec(b)![2]) - Number(DRAFT.exec(a)![2]))[0]
  if (!newest) return none
  const file = join(draftFolder(video.folder), newest)
  try {
    const info = statSync(file)
    return { file: authorizeVideo(file, video.folder), bytes: info.size, madeAt: new Date(info.mtimeMs).toISOString(), running, waiting }
  } catch {
    return none
  }
}

/**
 * Quick render: a draft-quality render to watch the motion when live playback stutters. It goes to
 * .work/review (a new file each time, so a draft still playing is never written over) and changes
 * nothing about the chapter's phase. Refused while two videos are being made, or a Claude phase of its own video runs.
 */
export async function quickRender(id: unknown, phaseId: unknown): Promise<ChapterDraft> {
  const { video, chapter } = reviewableChapter(id, phaseId, 'make a quick render', false)
  if ([...drafts.keys()].some((key) => key.startsWith(`${video.id}:`))) throw new Error('Another quick render of this video is running. Make this one when it has finished.')
  if ([...active.values()].some((run) => run.slot === 'claude' && run.videoId === video.id)) throw new Error('A phase of this video is running. Make the quick render when it has finished.')
  const alone = !rendersTakeTurns(video.folder, chapter)
  const full = makingWait(alone)
  if (full === 'full') throw new Error(`${easyOnPc() ? 'Another video is being animated or put together, and with “Go easy on this PC” that is one at a time.' : 'Two videos are being animated or put together now, and two is the most at once.'} A chapter that waits in the queue goes before a quick render, so make it when none waits, or stop one.`)
  if (full === 'older') throw new Error('Another video is being animated or put together, and one of the two uses an older HyperFrames, which can’t take turns with another render. Make the quick render when that has finished.')
  const key = keyOf(video.id, chapter)
  const abort = new AbortController()
  const draft = { abort, waiting: false, alone }
  drafts.set(key, draft)
  changed()
  try {
    const folder = draftFolder(video.folder)
    mkdirSync(folder, { recursive: true })
    const output = join(folder, `${chapter}-draft-${Date.now()}.mp4`)
    const result = await renderChapterVideo({
      videoFolder: video.folder,
      storageFolder: storageOf(video),
      chapter,
      quality: 'draft',
      output,
      workers: renderWorkers(video.folder, chapter),
      signal: abort.signal,
      onLine: (line) => { draft.waiting = line === RENDER_WAITS }
    })
    if (!result.ok) throw new Error(abort.signal.aborted ? 'Quick render stopped.' : `Quick render failed: ${result.detail}`)
    // Older drafts of this chapter go; one still playing stays until next time.
    for (const name of readdirSync(folder)) {
      if (DRAFT.exec(name)?.[1] === chapter && join(folder, name) !== output) {
        try { rmSync(join(folder, name), { force: true }) } catch { /* in use */ }
      }
    }
    return chapterDraft(video.id, chapter)
  } finally {
    drafts.delete(key)
    changed()
    pump()
  }
}

export function stopQuickRender(id: unknown, phaseId: unknown): void {
  const { video, def } = loadPhase(id, phaseId)
  drafts.get(keyOf(video.id, def.id))?.abort.abort()
}

/** Keep this render requests scanning now, by video and chapter, so a second click doesn't start another. */
const keeping = new Set<string>()

/**
 * Keep this render: the person watched the chapter and keeps the render of a blocked chapter. A fast
 * move or a one-frame flash looks like a lost frame to the scan and renders again identically, so
 * Redo can't clear it; and an animate task that finds the chapter already built may end without
 * writing its log. The render is scanned once more first, so what is kept is the current file with
 * its flags on record; a scan that can't run keeps nothing.
 */
export async function keepChapterRender(id: unknown, phaseId: unknown): Promise<VideoDetail> {
  const { video, project, def, status } = loadPhase(id, phaseId)
  if (def.kind !== 'chapter' || !def.chapter) throw new Error('Only a chapter’s render can be kept.')
  // Finished: the animate task finished in this run, or its log already lists the chapter as done.
  const view = chapterRenderView(video.id, def.chapter)
  const finished = phaseState(project, def.id).rendered === true || view.taskStatus === 'done'
  if (status.status !== 'blocked' || !view.render || !finished) {
    throw new Error('Keep this render is for a blocked chapter whose render exists and whose animate task finished it.')
  }
  const saved = phaseState(project, def.id)
  if (saved.renderPending === true || saved.fixRun === true) {
    throw new Error('The chapter’s sources changed after this render (review changes, or a render that didn’t finish). Render the chapter instead.')
  }
  const key = keyOf(video.id, def.id)
  if (keeping.has(key)) throw new Error('This render is already being scanned to keep it.')
  assertSettled(video)
  if (isVideoBusy(video.id)) throw new Error('A phase of this video is running, queued or scanning. Wait for it to finish, then keep the render.')
  keeping.add(key)
  try {
    const startedAt = Date.now()
    const scan = await scanChapterRender(video.folder, def.chapter)
    if (!scan.ok && !scan.glitch) {
      throw new Error(`The render could not be scanned, so it was not kept: ${scan.detail.split('\n').find((line) => line.trim()) ?? 'no reason given'}`)
    }
    // A render of the wrong length is a fact, not a flash that looks like a glitch: it is never kept (BUG-097).
    if (scan.glitch && frameCountMismatch(scan.detail)) {
      // Saved, so the chapter says why and Keep isn't offered again for it.
      const reason = glitchReason(scan)
      // The fresh-render flag is about this scan's request, not something to save.
      const savedScan = { ...scan, stale: undefined }
      await updateProject(video, (file) => {
        const phase = phaseState(file, def.id)
        if (phase.status === 'blocked') Object.assign(phase, { scan: savedScan, reason })
      }).catch(warnWrite)
      throw new Error(`${reason} A render of the wrong length can’t be kept.`)
    }
    const finishedKeep = await finishPhase(video, def, startedAt, scan.glitch
      ? `Render kept by you. The frame scan flagged ${glitchWhere(scan)}.`
      : 'Render kept by you. The frame scan came back clean.', {
      onlyIfBlocked: true,
      beforeFinish: (_file, phase) => {
        if (isVideoBusyExceptKeep(video.id, key) || voiceChanging(`video:${video.id}`)) return false
        phase.scan = scan.glitch ? { ...scan, kept: true } : scan
        return true
      }
    })
    if (!finishedKeep) throw new Error('This chapter changed while its render was kept. Look at it again, then keep the render.')
  } finally {
    keeping.delete(key)
  }
  return getVideo(video.id)
}

/**
 * Moves the chapter's render, and the animate task's own renders in .work (<chapter>-render*.mp4,
 * which it copies back when it finds the chapter built), into .work/previous/, replacing older ones
 * there. True when moved or absent; otherwise why not.
 */
function moveRenderAside(folder: string, chapter: string): true | string {
  const work = join(folder, '.work')
  let taskRenders: string[] = []
  try {
    taskRenders = readdirSync(work).filter((name) => name.startsWith(`${chapter}-render`) && name.toLowerCase().endsWith('.mp4'))
  } catch { /* No .work folder yet. */ }
  const files = [join(folder, 'renders', 'chapters', `${chapter}.mp4`), ...taskRenders.map((name) => join(work, name))].filter((file) => existsSync(file))
  if (!files.length) return true
  try {
    mkdirSync(join(work, 'previous'), { recursive: true })
    for (const file of files) renameSync(file, join(work, 'previous', basename(file)))
    return true
  } catch (error) {
    return `The previous render of ${chapter} could not be moved aside for the new one: ${error instanceof Error ? error.message : 'unknown error'}. Close anything playing it, then redo the chapter.`
  }
}

/** A Claude or voice task stops now. An agy run always finishes first; the phase stops after it. */
export async function stopPhase(id: unknown, phaseId: unknown): Promise<VideoDetail> {
  const { video, project, def, status } = loadPhase(id, phaseId)
  const key = keyOf(video.id, def.id)
  const queued = queue.find((entry) => entry.videoId === video.id && entry.phaseId === def.id)
  const run = active.get(key)
  if (queued) {
    queue = queue.filter((entry) => entry !== queued)
    // The stop is saved, so nothing queues the phase again by itself (BUG-083): a paused phase forgets
    // its resume time (its timer was cleared when it was queued), and in Run in one go a phase that
    // never started is saved as interrupted, which the chain doesn't queue.
    // A paused phase restored as queued at start-up also had its wait re-armed.
    clearTimer(video.id, def.id)
    held.add(key)
    let notSaved: unknown = null
    try {
      await updateProject(video, (file) => {
        const phase = phaseState(file, def.id)
        if (phase.status === 'paused') {
          Object.assign(phase, { status: 'interrupted', reason: 'Stopped before it continued. Continue when you’re ready.', resumeAfter: null })
        } else if (file.runMode === 'one-go' && phase.status === 'pending') {
          Object.assign(phase, { status: 'interrupted', reason: 'Stopped before it started. Continue or Start over when you’re ready.', resumeAfter: null })
        }
      })
    } catch (error) {
      warnWrite(error)
      notSaved = error
    } finally {
      held.delete(key)
    }
    logActivity(video, def.id, 'stopped', { provider: providerOf(project, def, null), detail: 'Taken out of the queue.' })
    changed()
    pump()
    if (notSaved) throw new Error(`Taken out of the queue, but BridgeClip couldn’t save that it’s stopped: ${notSaved instanceof Error ? notSaved.message : 'unknown error'}. It may start again by itself; stop it again if it does.`)
  } else if (run) {
    if (!run.stopping) {
      run.stopping = true
      const agy = !!run.task && choiceFor(project, def.id, run.task).provider === 'antigravity'
      run.abort.abort()
      if (agy) {
        await updateProject(video, (file) => {
          const phase = phaseState(file, def.id)
          if (phase.status === 'running') phase.status = 'stopping'
        }).catch(warnWrite)
      }
      logActivity(video, def.id, 'stopped', { task: run.task, provider: providerOf(project, def, run.task), detail: agy ? 'Stops when the current agy run finishes.' : null })
      changed()
    }
  } else if (clearTimer(video.id, def.id) || (status.status === 'paused' && status.resumeAfter !== null)) {
    // Also one whose timer isn't set (start-up couldn't read the video then): it would be armed at the next start.
    try {
      await updateProject(video, (file) => {
        Object.assign(phaseState(file, def.id), { status: 'interrupted', reason: 'Stopped waiting for the reset. Continue when you’re ready.', resumeAfter: null })
      })
      logActivity(video, def.id, 'stopped', { provider: providerOf(project, def, null), detail: 'Stopped waiting for the reset.' })
    } finally {
      pump()
    }
  } else {
    throw new Error('This phase isn’t running.')
  }
  return getVideo(video.id)
}

/** renders/final.mp4 is there as a plain file: what the Final review page checks before it offers Approve. */
function finalVideoExists(folder: string): boolean {
  try {
    return lstatSync(join(folder, 'renders', 'final.mp4')).isFile()
  } catch {
    return false
  }
}

export async function approve(id: unknown, rawApproval: unknown, rawNote: unknown): Promise<VideoDetail> {
  if (!APPROVAL_IDS.includes(rawApproval as ApprovalId)) throw new Error('Invalid approval')
  const approval = rawApproval as ApprovalId
  if (rawNote !== undefined && rawNote !== null && (typeof rawNote !== 'string' || rawNote.length > MAX_NOTE)) throw new Error(`Keep the note under ${MAX_NOTE} characters.`)
  const note = typeof rawNote === 'string' ? rawNote.trim() : ''
  const video = findVideo(id)
  assertSettled(video)
  const project = readProject(video.folder)
  const { defs, views, inputs } = videoPhases(video, project, liveFor(video.id))
  const def = defs.find((entry) => entry.approval === approval)
  const view = views.find((entry) => entry.id === def?.id)
  if (!def || !view) throw new Error('That approval is not part of this video.')
  if (view.status !== 'waiting-approval' && !(view.status === 'done' && !view.approved)) {
    if (view.approved) return getVideo(video.id)
    throw new Error(`${def.label} can be approved once it is done.`)
  }
  // What it was made from is changing, or not settled yet: approving now would pass it on as current (BUG-024).
  // A redo further up counts too: a queued Voice redo changes the chapters Review was made from.
  const live = views.filter((view) => LIVE_STATUSES.includes(view.status) && downstreamOf(defs, view.id).includes(def.id))
  if (live.length) throw new Error(`Wait for ${live.map((view) => view.label).join(', ')} to finish, then approve ${def.label.toLowerCase()}.`)
  const missing = missingNeeds(project, def, defs, inputs)
  if (missing.length) throw new Error(`${missing.join(', ')} must be finished and approved before ${def.label.toLowerCase()} can be approved.`)
  // The final video is the file Review assembled: after a chapter or the sound was redone it doesn't hold the change.
  if (approval === 'final' && project.phases[def.id]?.outOfDate === true) {
    throw new Error('The final video is out of date: something it was made from was redone after Review ran. Run Review again, then approve the new final video.')
  }
  const old = oldInputs(project, defs, def).map((up) => up.label)
  if (old.length) throw new Error(`${def.label} was made from ${old.join(', ')}, and ${old.length === 1 ? 'that is' : 'those are'} out of date. Redo ${old.length === 1 ? 'it' : 'them'} or choose Keep as it is, then approve ${def.label.toLowerCase()}.`)
  // Rules the detail pages have for their own buttons, kept here so the phase row's Approve follows them
  // too (BUG-106). A video that doesn't stop for approvals never comes through here for its sources.
  if (approval === 'sources' && !project.autonomous) {
    const problem = angleProblem(video, project)
    if (problem) throw new Error(problem)
  }
  if (approval === 'final' && !finalVideoExists(video.folder)) throw new Error('There is no final video to approve. Run Review again.')
  const updated = await updateProject(video, (file) => {
    // Checked again inside the write, which waits its turn behind other writes.
    assertSettled(video)
    file.approvals[approval] = { at: new Date().toISOString(), by: 'user', note }
    // Approving a script or storyboard that is out of date keeps it as it is (BUG-201).
    if (file.phases[def.id]?.outOfDate) keepAsItIs(file, def, new Date().toISOString())
  })
  if (updated.runMode === 'one-go') queueReady(video, 'chain')
  return getVideo(video.id)
}

/** `phases` is Stop after this phase: what runs finishes, chained phases leave the queue. `one-go` queues what is ready now. */
export async function setRunMode(id: unknown, mode: unknown): Promise<VideoDetail> {
  if (mode !== 'one-go' && mode !== 'phases') throw new Error('Invalid run mode')
  const video = findVideo(id)
  // It queues what is ready at once.
  if (mode === 'one-go') assertSettled(video)
  await updateProject(video, (file) => { file.runMode = mode as RunMode })
  if (mode === 'one-go') {
    queueReady(video, 'chain')
  } else {
    const before = queue.length
    queue = queue.filter((entry) => !(entry.videoId === video.id && entry.by === 'chain'))
    if (queue.length !== before) {
      changed()
      pump()
    }
  }
  return getVideo(video.id)
}

export async function setPhaseChoice(id: unknown, phaseId: unknown, rawTask: unknown, rawChoice: unknown): Promise<VideoDetail> {
  const { video, def, status } = loadPhase(id, phaseId)
  if (!SKILL_TASKS.includes(rawTask as SkillTask) || !def.tasks.includes(rawTask as SkillTask)) throw new Error('That task is not part of this phase.')
  const task = rawTask as SkillTask
  if (task === 'voice') throw new Error('The voice task’s model can’t be changed yet.')
  if (status.status === 'queued' || status.status === 'running' || status.status === 'stopping') {
    throw new Error('Change the model before the phase starts, or stop it first.')
  }
  const choice = checkedChoice(task as LongformTaskId, rawChoice)
  if (!choice) throw new Error('That model, provider or effort is not allowed for this task.')
  await updateProject(video, (file) => {
    const phase = phaseState(file, def.id)
    phase.choices = { ...(phase.choices ?? {}), [task]: choice }
  })
  return getVideo(video.id)
}

// ---- Start-up and quit ------------------------------------------------------------------------------------

/**
 * The queue a quit left (BUG-088). No file: nothing was queued. A file that can't be read now (held by
 * another program) throws, so start-up tries again later. A damaged one is kept aside, never overwritten.
 */
interface SavedQueue { queue: QueueEntry[]; planHold: number; /** What was running, by video and phase. */ running: Set<string> }

function savedQueue(): SavedQueue {
  const path = runnerPath()
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { queue: [], planHold: 0, running: new Set() }
    throw error
  }
  let raw: { queue?: unknown; planHold?: unknown; running?: unknown } | null = null
  try { raw = JSON.parse(text.replace(/^\s+/, '')) as { queue?: unknown; planHold?: unknown; running?: unknown } | null } catch { raw = null }
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.queue)) {
    const aside = join(longformDataFolder(), `runner.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
    try { renameSync(path, aside) } catch (error) { throw new Error('The saved Long-form queue is damaged and couldn’t be kept aside.', { cause: error }) }
    logger.warn('longform.runner.queue_damaged', { keptAs: basename(aside) })
    return { queue: [], planHold: 0, running: new Set() }
  }
  const known = new Set(loadRegistry().map((video) => video.id))
  const queue = raw.queue.filter((entry): entry is QueueEntry => !!entry && typeof entry === 'object'
    && typeof entry.videoId === 'string' && known.has(entry.videoId)
    && typeof entry.phaseId === 'string' && PHASE_ID.test(entry.phaseId)
    && ['claude', 'agy', 'images', 'voice', 'none'].includes(entry.slot)
    && ['start', 'continue', 'fix', 'render'].includes(entry.mode)
    && ['user', 'chain', 'timer'].includes(entry.by))
  const running = new Set((Array.isArray(raw.running) ? raw.running as unknown[] : []).flatMap((entry) => {
    const { videoId, phaseId } = (entry ?? {}) as { videoId?: unknown; phaseId?: unknown }
    return typeof videoId === 'string' && typeof phaseId === 'string' ? [keyOf(videoId, phaseId)] : []
  }))
  return { queue, planHold: typeof raw.planHold === 'number' && Number.isFinite(raw.planHold) ? raw.planHold : 0, running }
}

/**
 * Called once the window exists. A phase saved as running or stopping was cut short by a quit or
 * a crash, so it becomes interrupted. Queued phases stay queued, and waits for a reset are re-armed.
 */
/** A damaged file was put back from its good copy (BUG-203): said in Activity, because its last change may be gone. */
function tellRestored({ path, savedAt, keptAs }: RestoredFile): void {
  logger.warn('durable_file.restored', { file: basename(path) })
  let video: VideoEntry | undefined
  try { video = loadRegistry().find((entry) => entry.folder === dirname(path)) } catch { /* said without its name */ }
  addActivity({
    videoId: video?.id ?? '', videoTitle: video?.title ?? 'BridgeClip', phaseId: '', task: null, provider: 'app', model: null, account: null, durationMs: null, tokens: null,
    event: 'restored', detail: `${basename(path)} was damaged, as a power cut can do. BridgeClip put back its copy from ${savedAt.toLocaleString()}; the last change before that may be missing. The damaged file is kept beside it as ${basename(keptAs)}.`
  })
}

/** Hooks into the window, the agy gate and the voice turn: set up once, even if start-up is tried again. */
let wired = false
/** The next start-up attempt after one that failed (BUG-088). */
let startRetry: ReturnType<typeof setTimeout> | null = null
const FIRST_START_RETRY_MS = 5000
const MAX_START_RETRY_MS = 60_000
let startRetryMs = FIRST_START_RETRY_MS

/**
 * `ready`: start-up work recovery waits for, such as ending the processes a crash left running (BUG-091).
 * The window and gate hooks are set up at once either way.
 */
export function startLongformRunner(getWindow: Parameters<typeof setLongformWindow>[0], ready?: Promise<unknown>): void {
  if (started || quitting) return
  if (!wired) {
    wired = true
    setLongformWindow(getWindow)
    // A record that can't be saved only leaves an old run counted as running; start-up goes on.
    try { recoverAgyGate() } catch (error) { logger.warn('longform.agy_gate.recover_failed', errorSummary(error)) }
    onAgyGateChange(() => sendToWindow('longform:runner', runnerSnapshot()))
    onPcHeat(() => sendToWindow('longform:runner', runnerSnapshot()))
    onFileRestored(tellRestored)
    onVoiceTurnFree(() => {
      changed()
      pump()
    })
  }
  if (ready) {
    void ready.catch(() => {}).finally(() => startLongformRunner(getWindow))
    return
  }
  // What a quit cut short is read before anything changes. If it can't be read (a damaged video list),
  // nothing is marked, saved or started, and start-up is tried again shortly (BUG-088).
  let saved: QueueEntry[]
  let heldUntil: number
  let wasRunning: Set<string>
  let videos: VideoEntry[]
  try {
    ({ queue: saved, planHold: heldUntil, running: wasRunning } = savedQueue())
    videos = loadRegistry()
  } catch (error) {
    logger.warn('longform.runner.start_failed', { ...errorSummary(error), retryInMs: startRetryMs })
    if (startRetry) clearTimeout(startRetry)
    startRetry = setTimeout(() => {
      startRetry = null
      startLongformRunner(getWindow)
    }, startRetryMs)
    startRetry.unref?.()
    startRetryMs = Math.min(startRetryMs * 2, MAX_START_RETRY_MS)
    return
  }
  if (startRetry) {
    clearTimeout(startRetry)
    startRetry = null
  }
  started = true
  startRetryMs = FIRST_START_RETRY_MS
  try { readRunLimits() } catch { /* a damaged settings file: the defaults stand */ }
  // Phases queued while start-up was failing wait behind the saved ones.
  queue = [...saved, ...queue.filter((entry) => !saved.some((other) => other.videoId === entry.videoId && other.phaseId === entry.phaseId))]
  // A plan limit from before the quit still holds; once that is over, one phase tries first.
  if (heldUntil > Date.now()) holdForPlan(true, Math.min(heldUntil - Date.now(), PLAN_HOLD_MAX_MS))
  else if (heldUntil > 0) trying = { first: null, run: null }
  for (const video of videos) {
    const project = tryReadProject(video.folder)
    if (!project) continue
    // What each saved phase will use, worked out from the project as it is now (an older version didn't save it).
    const waiting = saved.filter((entry) => entry.videoId === video.id)
    const { defs } = waiting.length ? videoPhases(video, project, new Map()) : { defs: [] }
    for (const entry of waiting) {
      const def = defs.find((phase) => phase.id === entry.phaseId)
      if (def) Object.assign(entry, usesOf(video, project, def, entry.mode))
    }
    const cut = Object.entries(project.phases).filter(([id, phase]) => phase.status === 'running' || phase.status === 'stopping'
      // Out of the queue but not yet saved as running when BridgeClip closed: it says so too, where nothing starts it again by itself.
      || (project.runMode !== 'one-go' && wasRunning.has(keyOf(video.id, id)) && (phase.status === 'pending' || phase.status === undefined))).map(([id]) => id)
    if (cut.length) {
      void updateProject(video, (file) => {
        for (const id of cut) Object.assign(phaseState(file, id), { status: 'interrupted', reason: CLOSED_REASON })
      }).catch(warnWrite)
      for (const id of cut) logActivity(video, id, 'interrupted', { detail: CLOSED_REASON })
    }
    for (const [id, phase] of Object.entries(project.phases)) {
      // One restored as queued continues from the queue; its wait is not armed as well.
      const queued = queue.some((entry) => entry.videoId === video.id && entry.phaseId === id)
      // No limit lasts longer than a week: a later time was saved while the PC's clock was ahead, so the step asks
      // again now, once for each start (BUG-318).
      const tooLate = Date.parse(phase.resumeAfter ?? '') - Date.now() > LONGEST_LIMIT_MS
      if (phase.status === 'paused' && phase.resumeAfter && !queued) armTimer(video.id, id, tooLate ? new Date().toISOString() : phase.resumeAfter)
    }
  }
  // Closed right between one phase's end and the next one's place in the queue, a video in Run in one go would stand still.
  for (const video of videos) {
    const project = tryReadProject(video.folder)
    if (project?.runMode !== 'one-go' || !Object.values(project.phases).some((phase) => phase.startedAt)) continue
    try { queueReady(video, 'chain') } catch (error) { logger.warn('longform.runner.chain_failed', errorSummary(error)) }
  }
  changed()
  pump()
}

let quitAfterAgy = false
let asking = false

/** Long-form work besides the agy run itself, which may be a clip job's (on the Google plan) or an image run a Claude step started. */
const othersRunning = (): boolean => longformTasksRunning() > [...active.values()].filter((run) => run.agyTask).length

/**
 * before-quit: with an agy run going BridgeClip asks first. "Quit when this agy run finishes" quits the
 * moment the gate frees, and nothing new starts meanwhile; "End the agy run and quit" ends it first
 * (BUG-026). A later quit asks again, so a run that turns out to hang can still be ended.
 */
export function guardQuit(event: { preventDefault: () => void }, reopenWindow: () => void): void {
  if (!agyRunActive()) return
  event.preventDefault()
  if (asking) return
  asking = true
  const options: MessageBoxOptions = {
    type: 'question',
    // Ending the run is there for one that hangs (BUG-026); it loses what the run has done so far.
    buttons: ['Quit when this agy run finishes', 'End the agy run and quit', 'Keep BridgeClip open'],
    defaultId: 2,
    cancelId: 2,
    noLink: true,
    message: 'An agy run is going.',
    detail: 'BridgeClip can quit as soon as this run finishes. If it seems stuck, end it now: what it has done so far is lost, and its phase can be continued later.'
      + (othersRunning() ? ' Other Long-form steps still running then are stopped too, and can be continued.' : '')
  }
  const window = longformWindow()
  void (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options)).then(({ response }) => {
    asking = false
    if (response !== 0 && response !== 1) {
      callOffQuitAfterAgy()
      reopenWindow()
      return
    }
    if (response === 1) endAgyRun()
    if (quitAfterAgy) return
    quitAfterAgy = true
    holding = true
    quitWhenAgyDone()
  }).catch(() => { asking = false })
}

/** A quit was chosen in the agy question, and is waiting for the run or under way. */
export function quittingAfterAgy(): boolean {
  return quitAfterAgy
}

/** Calls off "Quit when this agy run finishes": Keep BridgeClip open, or BridgeClip was opened again (BUG-237). */
export function callOffQuitAfterAgy(): void {
  if (!quitAfterAgy) return
  quitAfterAgy = false
  holding = false
  changed()
  pump()
}

const QUIT_POLL_MS = 500
/** After the agy run ends, how long its task may take to read its log and save the phase. */
const SAVE_GRACE_MS = 60_000
/** Still running this long after app.quit(): something (the unsaved-edits prompt) cancelled it. */
const QUIT_CANCELLED_MS = 10_000

/**
 * Quits once the agy run is over and any agy task has saved its result, so a finished run is never
 * recorded as interrupted. If that quit is then cancelled, Long-form carries on as before.
 */
function quitWhenAgyDone(): void {
  let gateFreeAt: number | null = null
  const attempt = (): void => {
    // Called off from the dialog.
    if (!quitAfterAgy) return
    if (agyRunActive()) {
      gateFreeAt = null
      setTimeout(attempt, QUIT_POLL_MS)
      return
    }
    gateFreeAt ??= Date.now()
    const saving = [...active.values()].some((run) => run.agyTask)
    if (saving && Date.now() - gateFreeAt < SAVE_GRACE_MS) {
      setTimeout(attempt, QUIT_POLL_MS)
      return
    }
    app.quit()
    // Still here a while later: the quit was cancelled. Not while the question about other work waits for its answer.
    const carryOn = (): void => {
      if (quitQuestionOpen()) setTimeout(carryOn, QUIT_CANCELLED_MS)
      else callOffQuitAfterAgy()
    }
    setTimeout(carryOn, QUIT_CANCELLED_MS)
  }
  attempt()
}

/** will-quit: Claude and voice tasks stop now (their phases show interrupted on the next start). */
export function stopLongformForQuit(): void {
  quitting = true
  if (startRetry) {
    clearTimeout(startRetry)
    startRetry = null
  }
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
  // The hold itself stays: runner.json keeps it for the next start.
  if (planHold) clearTimeout(planHold)
  for (const run of active.values()) run.abort.abort()
  for (const draft of drafts.values()) draft.abort.abort()
  cancelAgySignIn()
  stopReviewForQuit()
  stopStyleChatsForQuit()
  stopMusicForQuit()
  stopRescans()
  stopPcLimit()
  void stopTaskTools().catch(() => {})
}
