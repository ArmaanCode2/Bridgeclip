import { app, dialog, type MessageBoxOptions } from 'electron'
import { existsSync, mkdirSync, readdirSync, renameSync } from 'fs'
import { basename, dirname, join } from 'path'
import { logger, errorSummary } from '../logger'
import { readJson, writeJsonAtomic } from './json-file'
import { addActivity } from './activity'
import { agyPacingState, agyRunActive, onAgyGateChange, recoverAgyGate } from './agy-gate'
import { runAgyTask } from './agy-task'
import { runClaudeTask } from './claude-task'
import { runVoiceTask } from './voice'
import { stopTaskTools } from './mcp-tools'
import { onVoiceTurnFree, voiceChanging, voiceLabBusy } from './qwen-turn'
import { setLongformWindow, longformWindow, sendToWindow } from './events'
import { checkedChoice, loadLongformSettings, longformDataFolder } from './settings'
import { interruptedOutcome, outcome, type AgyRunReport, type TaskContext, type TaskOutcome } from './task-common'
import { chapterRenderView, glitchWhere, rescanInFlight, scanChapterRender, stopRescans } from './chapter-render'
import { checkedNoteText, markNoteUsed, readChapterNote, saveChapterNote } from './chapter-notes'
import {
  MAX_REWRITE_ROUNDS, choiceFor, downstreamOf, markRedo, missingNeeds, nextTask, type LivePhase, type PhaseDef, type ProjectFile
} from './phases'
import {
  APPROVAL_IDS, SKILL_TASKS, UUID, addOnce, createVideoFiles, findVideo, loadRegistry, phaseState, readFactcheck,
  readProject, taskState, tryReadProject, updateProject, videoDetail, videoPhases, videoSummaries, type VideoEntry
} from './videos'
import type { LongformTaskId } from '../../shared/longform'
import type {
  ActivityEntry, ApprovalId, PhaseProgress, RunMode, RunnerSlot, RunnerSnapshot, SkillTask, VideoDetail, VideoSummary
} from '../../shared/longform-videos'

/**
 * The Long-form task runner (docs/LONGFORM_PHASE2.md § Running a task). One phase per slot
 * (`claude`, `agy`, `images`, `voice`) across every video; the rest wait in a FIFO queue saved to
 * `runner.json`. A phase runs its tasks in order and ends done, paused, blocked or interrupted.
 * Run in one go queues the next ready phases after each one; a paused phase with a reset time
 * continues by itself while BridgeClip is open.
 */

const PHASE_ID = /^(research|style|script|storyboard|voice|images|sound|review|ending|chapters|ch\d{2})$/
const MAX_TIMER_MS = 6 * 60 * 60 * 1000
const MAX_NOTE = 2000
const CLOSED_REASON = 'BridgeClip closed while this ran.'

interface QueueEntry {
  videoId: string
  phaseId: string
  slot: RunnerSlot
  /** start: from the first task. continue: from the task it stopped at, resuming its Claude session. */
  mode: 'start' | 'continue'
  /** Run in one go's queued phases are dropped by Stop after this phase. */
  by: 'user' | 'chain' | 'timer'
  queuedAt: string
}

interface ActiveRun {
  videoId: string
  phaseId: string
  slot: RunnerSlot
  task: SkillTask | null
  startedAt: string
  abort: AbortController
  stopping: boolean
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

export function runnerSnapshot(): RunnerSnapshot {
  return {
    running: [...active.values()].map(({ videoId, phaseId, task, slot, startedAt }) => ({ videoId, phaseId, task, slot, startedAt })),
    queued: queue.map(({ videoId, phaseId, slot }) => ({ videoId, phaseId, slot })),
    agy: agyPacingState()
  }
}

function changed(): void {
  // One snapshot for both: each one reads the agy pacing record and settings from disk.
  const snapshot = runnerSnapshot()
  try {
    writeJsonAtomic(runnerPath(), { queue, running: snapshot.running })
  } catch {
    logger.warn('longform.runner.not_saved', {})
  }
  sendToWindow('longform:runner', snapshot)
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
export function isVideoBusy(videoId: string): boolean {
  return queue.some((entry) => entry.videoId === videoId)
    || [...active.values()].some((run) => run.videoId === videoId)
    || [...timers.keys()].some((key) => key.startsWith(`${videoId}:`))
    // A frame scan started by hand (Scan again, Keep this render) is work on the video too.
    || rescanInFlight(videoId)
    || [...keeping].some((key) => key.startsWith(`${videoId}:`))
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
  changed()
}

/** The storage folder a video was made in (`<storage>/projects/<slug>`), even if Settings now point elsewhere. */
function storageOf(video: VideoEntry): string {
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
  queue.push({ videoId: video.id, phaseId: def.id, slot: def.slot, mode, by, queuedAt: new Date().toISOString() })
  logActivity(video, def.id, 'queued', { provider: providerOf(project, def, null), detail: mode === 'continue' ? 'Continue' : null })
  changed()
  pump()
}

/** Run in one go: every phase that is ready now, in table order (or only the first). */
function queueReady(video: VideoEntry, by: QueueEntry['by'], firstOnly = false): void {
  if (quitting) return
  const project = readProject(video.folder)
  const { defs, views } = videoPhases(video, project, liveFor(video.id))
  for (const view of views) {
    if (view.status !== 'ready') continue
    enqueue(video, project, defs.find((def) => def.id === view.id)!, 'start', by)
    if (firstOnly) return
  }
}

/** Starts every queued phase whose slot is free, first come first served. */
function pump(): void {
  if (!started || quitting || holding) return
  let startedAny = false
  for (const entry of [...queue]) {
    const key = keyOf(entry.videoId, entry.phaseId)
    if (active.has(key)) continue
    if (entry.slot !== 'none' && [...active.values()].some((run) => run.slot === entry.slot)) continue
    // Qwen runs one job at a time: a Voice phase waits while the voice lab makes a voice.
    if (entry.slot === 'voice' && voiceLabBusy()) continue
    // A video whose voice files are being swapped starts nothing until the swap is done.
    if (voiceChanging(`video:${entry.videoId}`)) continue
    queue = queue.filter((other) => other !== entry)
    const run: ActiveRun = { videoId: entry.videoId, phaseId: entry.phaseId, slot: entry.slot, task: null, startedAt: new Date().toISOString(), abort: new AbortController(), stopping: false }
    active.set(key, run)
    startedAny = true
    void execute(run, entry)
  }
  if (startedAny) changed()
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
    active.delete(keyOf(run.videoId, run.phaseId))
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

function taskContext(video: VideoEntry, def: PhaseDef, task: SkillTask, run: ActiveRun, resumeSession: string | null, project: ProjectFile): TaskContext {
  const choice = choiceFor(project, def.id, task)
  const save = (change: (project: ProjectFile) => void): void => { void updateProject(video, change).catch(warnWrite) }
  return {
    videoId: video.id,
    videoFolder: video.folder,
    storageFolder: storageOf(video),
    phaseId: def.id,
    task,
    chapter: def.chapter,
    choice,
    resumeSession,
    signal: run.abort.signal,
    quitting: () => quitting,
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
  // A one-go chain reaches here without startPhase's check.
  const sameModel = sameModelProblem(project, def)
  if (sameModel) {
    await updateProject(video, (file) => { Object.assign(phaseState(file, def.id), { status: 'blocked', reason: sameModel }) }).catch(warnWrite)
    logActivity(video, def.id, 'blocked', { provider: providerOf(project, def, null), detail: sameModel })
    return
  }

  // A redo means a new render. With the old one in place, the animate task sees an up-to-date
  // chapter and skips it, and the scan then refuses the old file, so it waits in .work instead.
  if (entry.mode === 'start' && def.kind === 'chapter' && def.chapter) {
    const moved = moveRenderAside(video.folder, def.chapter)
    if (moved !== true) {
      await updateProject(video, (file) => { Object.assign(phaseState(file, def.id), { status: 'blocked', reason: moved }) }).catch(warnWrite)
      logActivity(video, def.id, 'blocked', { provider: providerOf(project, def, null), detail: moved })
      return
    }
  }

  const now = new Date().toISOString()
  project = await updateProject(video, (file) => {
    const phase = phaseState(file, def.id)
    // A chapter whose animate task already finished continues with the frame scan alone.
    const scanOnly = entry.mode === 'continue' && def.kind === 'chapter' && phase.rendered === true
    const fresh = !scanOnly && (entry.mode === 'start' || !phase.task || !def.tasks.includes(phase.task))
    if (fresh) {
      if (phase.status === 'done') markRedo(file, defs, def.id)
      Object.assign(phase, { task: def.tasks[0] ?? null, session: null, rounds: 0, tokens: null, startedAt: now })
      // A new render needs a new scan: the last one says nothing about it.
      delete phase.scan
      phase.rendered = false
    }
    if (scanOnly) phase.task = null
    Object.assign(phase, { status: 'running', startedAt: phase.startedAt ?? now, finishedAt: null, reason: null, resumeAfter: null })
  })
  const startedAt = Date.now()
  const saved = phaseState(project, def.id)
  let task = saved.task ?? null
  let rounds = saved.rounds ?? 0
  let resume = entry.mode === 'continue' ? saved.session ?? null : null

  while (task) {
    const current: SkillTask = task
    // A chapter never runs without its note: one that can't be read stops it here, before Claude starts.
    const note = current === 'animate' && def.chapter ? noteCheck(video, def.chapter) : null
    if (note?.problem) {
      await endPhase(video, defs, def, current, outcome('blocked', note.problem), startedAt)
      return
    }
    run.task = current
    run.agyTask = current !== 'voice' && choiceFor(project, def.id, current).provider === 'antigravity'
    changed()
    project = await updateProject(video, (file) => {
      const choice = choiceFor(file, def.id, current)
      Object.assign(phaseState(file, def.id), { task: current, model: choice.model, effort: choice.effort })
      setTaskStatus(file, defs, def, current, 'running')
    })
    const context = taskContext(video, def, current, run, resume, project)
    const local = current === 'voice'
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
      model: local ? 'Qwen3-TTS' : context.choice.model,
      detail: [resume ? 'Continuing its Claude session' : local ? 'Picks up at the next unfinished paragraph' : null, note?.hasNote ? 'With your chapter note' : null]
        .filter(Boolean).join(' · ') || null
    })
    // Voice runs on this PC (Qwen3-TTS), the others on Claude Code or agy.
    const result = current === 'voice'
      ? await runVoiceTask(context, (value) => setProgress(video.id, def.id, value))
      : context.choice.provider === 'antigravity' ? await runAgyTask(context) : await runClaudeTask(context)
    if (result.status !== 'done') {
      await endPhase(video, defs, def, current, result, startedAt)
      return
    }
    const next = nextTask(def, current, rounds, readFactcheck(video.folder))
    await updateProject(video, (file) => {
      setTaskStatus(file, defs, def, current, 'done')
      if (def.id === 'script') taskState(file, 'script').rounds = next?.rounds ?? rounds
      Object.assign(phaseState(file, def.id), { task: next?.task ?? null, session: null, rounds: next?.rounds ?? rounds })
    })
    if (!next) break
    // Stop during an agy run: the run finished, so the phase stops before its next task.
    if (run.stopping) {
      await endPhase(video, defs, def, next.task, { ...interruptedOutcome(context), keepSession: false }, startedAt)
      return
    }
    task = next.task
    rounds = next.rounds
    resume = null
  }
  // A render can silently lose one image on one worker (plan § 2), so BridgeClip scans every frame
  // of a chapter itself before calling it done, whatever the animate task reported.
  if (def.kind === 'chapter' && def.chapter) {
    // The animate task is done: from here on, Continue only scans again (no second render).
    project = await updateProject(video, (file) => { phaseState(file, def.id).rendered = true })
    setProgress(video.id, def.id, { done: 0, total: 1, label: 'Scanning every frame of the render for glitches' })
    logActivity(video, def.id, 'waiting', { provider: 'app', detail: 'Scanning every frame of the render' })
    // The render must be from this run: an old file passing the scan says nothing about this one.
    const notBefore = Date.parse(phaseState(project, def.id).startedAt ?? '')
    const scan = await scanChapterRender(video.folder, def.chapter, run.abort.signal, Number.isFinite(notBefore) ? notBefore : undefined)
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
        ? `BridgeClip’s frame scan flagged ${glitchWhere(scan)}. A fast move or a one-frame flash can look like a lost frame. Open the chapter and watch that moment: if it looks right, Keep this render; if a picture is missing or broken, Redo the chapter.`
        : stale
          ? `BridgeClip’s frame scan didn’t run: ${scan.detail} Open the chapter and Keep this render to scan and keep the existing file, or Redo the chapter to render it again.`
          : `BridgeClip’s frame scan could not check the render: ${scan.detail.split('\n').find((line) => line.trim()) ?? 'no reason given'} Fix that, then Continue to scan again.`
      await endScan(video, def, outcome('blocked', reason), startedAt)
      return
    }
  }
  await finishPhase(video, def, startedAt)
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

async function endPhase(video: VideoEntry, defs: PhaseDef[], def: PhaseDef, task: SkillTask, result: TaskOutcome, startedAt: number): Promise<void> {
  setProgress(video.id, def.id, null)
  const project = await updateProject(video, (file) => {
    const phase = phaseState(file, def.id)
    Object.assign(phase, {
      status: result.status,
      reason: result.reason,
      resumeAfter: result.status === 'paused' ? result.resumeAfter : null,
      task
    })
    if (!result.keepSession) phase.session = null
    setTaskStatus(file, defs, def, task, result.status === 'interrupted' ? 'pending' : result.status)
  })
  logActivity(video, def.id, result.status === 'done' ? 'finished' : result.status, {
    task,
    provider: providerOf(project, def, task),
    durationMs: Date.now() - startedAt,
    tokens: project.phases[def.id]?.tokens ?? null,
    detail: result.reason
  })
  if (result.status === 'paused' && result.resumeAfter) armTimer(video.id, def.id, result.resumeAfter)
}

async function finishPhase(video: VideoEntry, def: PhaseDef, startedAt: number, detail?: string): Promise<void> {
  setProgress(video.id, def.id, null)
  const now = new Date().toISOString()
  const project = await updateProject(video, (file) => {
    Object.assign(phaseState(file, def.id), { status: 'done', finishedAt: now, outOfDate: false, reason: null, resumeAfter: null, task: null, session: null })
    if (def.approval && file.autonomous && !file.approvals[def.approval]) file.approvals[def.approval] = { at: now, by: 'autonomous', note: '' }
  })
  logActivity(video, def.id, 'finished', {
    task: def.tasks[def.tasks.length - 1] ?? null,
    provider: providerOf(project, def, null),
    durationMs: Date.now() - startedAt,
    tokens: project.phases[def.id]?.tokens ?? null,
    detail: detail ?? (def.tasks.length === 0 ? 'Nothing to run: YouTube files are off.' : null)
  })
  // A phase waiting for approval stops the chain until the user approves, and so does a Stop
  // pressed while its last agy run was finishing.
  const waiting = def.approval !== null && project.approvals[def.approval] === null
  const stopped = active.get(keyOf(video.id, def.id))?.stopping === true
  if (project.runMode === 'one-go' && !waiting && !stopped) {
    // The phase is done either way; a failure here only stops the chain.
    try { queueReady(video, 'chain') } catch (error) { logger.warn('longform.runner.chain_failed', errorSummary(error)) }
  }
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
  try {
    const { video, project, def, status } = loadPhase(videoId, phaseId)
    if (status.status === 'paused') enqueue(video, project, def, 'continue', 'timer')
  } catch (error) {
    logger.warn('longform.runner.resume_failed', errorSummary(error))
  }
}

// ---- Actions from the page -----------------------------------------------------------------------------

export async function createVideo(raw: unknown): Promise<VideoDetail> {
  const video = await createVideoFiles(raw)
  if (readProject(video.folder).runMode === 'one-go') queueReady(video, 'chain', true)
  return getVideo(video.id)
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

export function startPhase(id: unknown, phaseId: unknown): VideoDetail {
  const { video, project, def, status } = loadPhase(id, phaseId)
  const sameModel = sameModelProblem(project, def)
  if (sameModel) throw new Error(sameModel)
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
  if (status.status === 'done' || status.status === 'waiting-approval') {
    // A redo marks later phases out of date; one running now would finish looking current.
    const { defs, views } = videoPhases(video, project, liveFor(video.id))
    const busy = downstreamOf(defs, def.id)
      .map((later) => views.find((view) => view.id === later))
      .filter((view) => view && (view.status === 'queued' || view.status === 'running' || view.status === 'stopping'))
    if (busy.length) throw new Error(`Stop ${busy.map((view) => view!.label).join(', ')} first, then redo this phase.`)
  }
  enqueue(video, project, def, 'start', 'user')
  return getVideo(video.id)
}

/**
 * Runs the fact-check again on the saved script: the Script phase continues at its fact-check with
 * the rewrite rounds used up, so no automatic rewrite replaces the user's own edits. The script
 * needs approving again afterwards.
 */
export async function recheckScript(id: unknown): Promise<VideoDetail> {
  const { video, project, def, status } = loadPhase(id, 'script')
  if (!['done', 'waiting-approval', 'interrupted', 'paused', 'blocked'].includes(status.status)) {
    throw new Error(status.status === 'queued' || status.status === 'running' || status.status === 'stopping'
      ? 'The Script phase is already running.'
      : 'Run the Script phase first.')
  }
  const sameModel = sameModelProblem(project, def)
  if (sameModel) throw new Error(sameModel)
  // The writer must have finished: a fact-check of a half-written script checks nothing useful.
  if (!existsSync(join(video.folder, 'script', 'claims.json'))) throw new Error('The script isn’t finished yet. Continue the Script phase first.')
  // As with a redo: a later phase running now would finish on the script being checked.
  const { defs, views } = videoPhases(video, project, liveFor(video.id))
  const busy = downstreamOf(defs, def.id)
    .map((later) => views.find((view) => view.id === later))
    .filter((view) => view && (view.status === 'queued' || view.status === 'running' || view.status === 'stopping'))
  if (busy.length) throw new Error(`Stop ${busy.map((view) => view!.label).join(', ')} first, then run the fact-check again.`)
  const updated = await updateProject(video, (file) => {
    // Checked again inside the write, which waits its turn behind other writes.
    if (active.has(keyOf(video.id, def.id)) || queue.some((entry) => entry.videoId === video.id && entry.phaseId === def.id)) {
      throw new Error('The Script phase is already running.')
    }
    Object.assign(phaseState(file, 'script'), { task: 'factcheck', session: null, rounds: MAX_REWRITE_ROUNDS })
    file.approvals.script = null
  })
  enqueue(video, updated, def, 'continue', 'user')
  return getVideo(video.id)
}

export function continuePhase(id: unknown, phaseId: unknown): VideoDetail {
  const { video, project, def, status } = loadPhase(id, phaseId)
  if (status.status !== 'interrupted' && status.status !== 'paused' && status.status !== 'blocked') {
    throw new Error('Only an interrupted, paused or blocked phase can continue.')
  }
  // A rendered chapter's Continue only scans that render again, so a note saved since would be silently ignored.
  const saved = project.phases[def.id]
  if (def.kind === 'chapter' && saved?.rendered === true && saved.noteUpdatedAt && Date.parse(saved.noteUpdatedAt) > Date.parse(saved.startedAt ?? '')) {
    throw new Error('You changed this chapter’s note after its render was made, and Continue only scans that render again. Redo the chapter to use the note, or Keep this render.')
  }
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
  const key = keyOf(video.id, def.id)
  if (keeping.has(key)) throw new Error('This render is already being scanned to keep it.')
  if (isVideoBusy(video.id)) throw new Error('A phase of this video is running, queued or scanning. Wait for it to finish, then keep the render.')
  keeping.add(key)
  try {
    const startedAt = Date.now()
    const scan = await scanChapterRender(video.folder, def.chapter)
    if (!scan.ok && !scan.glitch) {
      throw new Error(`The render could not be scanned, so it was not kept: ${scan.detail.split('\n').find((line) => line.trim()) ?? 'no reason given'}`)
    }
    let kept = false
    await updateProject(video, (file) => {
      // Checked again inside the write, without this request counting as busy: a run started during the scan wins.
      keeping.delete(key)
      const phase = phaseState(file, def.id)
      if (phase.status !== 'blocked' || isVideoBusy(video.id)) return
      phase.scan = scan.glitch ? { ...scan, kept: true } : scan
      kept = true
    })
    if (!kept) throw new Error('This chapter changed while its render was scanned. Look at it again, then keep the render.')
    await finishPhase(video, def, startedAt, scan.glitch
      ? `Render kept by you. The frame scan flagged ${glitchWhere(scan)}.`
      : 'Render kept by you. The frame scan came back clean.')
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
  const { video, project, def } = loadPhase(id, phaseId)
  const key = keyOf(video.id, def.id)
  const queued = queue.find((entry) => entry.videoId === video.id && entry.phaseId === def.id)
  const run = active.get(key)
  if (queued) {
    queue = queue.filter((entry) => entry !== queued)
    logActivity(video, def.id, 'stopped', { provider: providerOf(project, def, null), detail: 'Taken out of the queue.' })
    changed()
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
  } else if (clearTimer(video.id, def.id)) {
    await updateProject(video, (file) => {
      Object.assign(phaseState(file, def.id), { status: 'interrupted', reason: 'Stopped waiting for the reset. Continue when you’re ready.', resumeAfter: null })
    })
    logActivity(video, def.id, 'stopped', { provider: providerOf(project, def, null), detail: 'Stopped waiting for the reset.' })
  } else {
    throw new Error('This phase isn’t running.')
  }
  return getVideo(video.id)
}

export async function approve(id: unknown, rawApproval: unknown, rawNote: unknown): Promise<VideoDetail> {
  if (!APPROVAL_IDS.includes(rawApproval as ApprovalId)) throw new Error('Invalid approval')
  const approval = rawApproval as ApprovalId
  if (rawNote !== undefined && rawNote !== null && (typeof rawNote !== 'string' || rawNote.length > MAX_NOTE)) throw new Error(`Keep the note under ${MAX_NOTE} characters.`)
  const note = typeof rawNote === 'string' ? rawNote.trim() : ''
  const video = findVideo(id)
  const project = readProject(video.folder)
  const { defs, views } = videoPhases(video, project, liveFor(video.id))
  const def = defs.find((entry) => entry.approval === approval)
  const view = views.find((entry) => entry.id === def?.id)
  if (!def || !view) throw new Error('That approval is not part of this video.')
  if (view.status !== 'waiting-approval' && !(view.status === 'done' && !view.approved)) {
    if (view.approved) return getVideo(video.id)
    throw new Error(`${def.label} can be approved once it is done.`)
  }
  const updated = await updateProject(video, (file) => { file.approvals[approval] = { at: new Date().toISOString(), by: 'user', note } })
  if (updated.runMode === 'one-go') queueReady(video, 'chain')
  return getVideo(video.id)
}

/** `phases` is Stop after this phase: what runs finishes, chained phases leave the queue. `one-go` queues what is ready now. */
export async function setRunMode(id: unknown, mode: unknown): Promise<VideoDetail> {
  if (mode !== 'one-go' && mode !== 'phases') throw new Error('Invalid run mode')
  const video = findVideo(id)
  await updateProject(video, (file) => { file.runMode = mode as RunMode })
  if (mode === 'one-go') {
    queueReady(video, 'chain')
  } else {
    const before = queue.length
    queue = queue.filter((entry) => !(entry.videoId === video.id && entry.by === 'chain'))
    if (queue.length !== before) changed()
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

function savedQueue(): QueueEntry[] {
  const raw = readJson(runnerPath()) as { queue?: unknown } | null
  if (!raw || !Array.isArray(raw.queue)) return []
  const known = new Set(loadRegistry().map((video) => video.id))
  return raw.queue.filter((entry): entry is QueueEntry => !!entry && typeof entry === 'object'
    && typeof entry.videoId === 'string' && known.has(entry.videoId)
    && typeof entry.phaseId === 'string' && PHASE_ID.test(entry.phaseId)
    && ['claude', 'agy', 'images', 'voice', 'none'].includes(entry.slot)
    && (entry.mode === 'start' || entry.mode === 'continue')
    && ['user', 'chain', 'timer'].includes(entry.by))
}

/**
 * Called once the window exists. A phase saved as running or stopping was cut short by a quit or
 * a crash, so it becomes interrupted. Queued phases stay queued, and waits for a reset are re-armed.
 */
export function startLongformRunner(getWindow: Parameters<typeof setLongformWindow>[0]): void {
  if (started) return
  started = true
  setLongformWindow(getWindow)
  recoverAgyGate()
  onAgyGateChange(() => sendToWindow('longform:runner', runnerSnapshot()))
  onVoiceTurnFree(() => pump())
  queue = savedQueue()
  for (const video of loadRegistry()) {
    const project = tryReadProject(video.folder)
    if (!project) continue
    const cut = Object.entries(project.phases).filter(([, phase]) => phase.status === 'running' || phase.status === 'stopping').map(([id]) => id)
    if (cut.length) {
      void updateProject(video, (file) => {
        for (const id of cut) Object.assign(phaseState(file, id), { status: 'interrupted', reason: CLOSED_REASON })
      }).catch(warnWrite)
      for (const id of cut) logActivity(video, id, 'interrupted', { detail: CLOSED_REASON })
    }
    for (const [id, phase] of Object.entries(project.phases)) {
      if (phase.status === 'paused' && phase.resumeAfter) armTimer(video.id, id, phase.resumeAfter)
    }
  }
  changed()
  pump()
}

let quitAfterAgy = false
let asking = false

/**
 * before-quit: an agy run is never cut short, so with one going BridgeClip asks first. "Quit when
 * this agy run finishes" quits the moment the gate frees, and nothing new starts meanwhile.
 */
export function guardQuit(event: { preventDefault: () => void }, reopenWindow: () => void): void {
  if (!agyRunActive()) return
  event.preventDefault()
  if (quitAfterAgy || asking) return
  asking = true
  const options: MessageBoxOptions = {
    type: 'question',
    buttons: ['Quit when this agy run finishes', 'Keep BridgeClip open'],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    message: 'An agy run is going.',
    detail: 'BridgeClip never cuts an agy run short. It can quit as soon as this run finishes.'
  }
  const window = longformWindow()
  void (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options)).then(({ response }) => {
    asking = false
    if (response !== 0) {
      reopenWindow()
      return
    }
    quitAfterAgy = true
    holding = true
    quitWhenAgyDone()
  }).catch(() => { asking = false })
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
    setTimeout(() => {
      quitAfterAgy = false
      holding = false
      pump()
    }, QUIT_CANCELLED_MS)
  }
  attempt()
}

/** will-quit: Claude and voice tasks stop now (their phases show interrupted on the next start). */
export function stopLongformForQuit(): void {
  quitting = true
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
  for (const run of active.values()) run.abort.abort()
  stopRescans()
  void stopTaskTools().catch(() => {})
}
