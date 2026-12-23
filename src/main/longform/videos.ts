import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync } from 'fs'
import { isDeepStrictEqual } from 'util'
import { basename, isAbsolute, join, relative, sep } from 'path'
import { randomUUID } from 'crypto'
import { shell } from 'electron'
import { readJson, readPlainText, writeJsonAtomicAsync } from './json-file'
import { isJsonObject, readRestoring, writeFileDurable, writeWithLastGood, writeWithLastGoodAsync, type JsonRules } from '../durable-file'
import { checkedChoice, loadLongformSettings, longformDataFolder } from './settings'
import { shortsSkillProblem, skillInfo } from './skill'
import { sendToWindow } from './events'
import { VOICE_NAME, setVideoVoiceFiles, usableVoice } from './voices'
import { voiceChanging } from './qwen-turn'
import { readChapterNote } from './chapter-notes'
import { upstreamFixes } from './upstream-fixes'
import { styleChatBusy } from './style-busy'
import { recordKitBase } from './style-kit'
import { logger, errorSummary } from '../logger'
import {
  burnsCaptions, chapterAssetsReady, chaptersFromJson, chaptersFromScript, currentPhase, factcheckSummaryProblem, formatOf, phaseDefs, phaseViews, videoStatus,
  type Approval, type LivePhase, type PhaseDef, type PhaseInputs, type PhaseState, type ProjectFile, type SavedPhaseStatus
} from './phases'
import {
  DEFAULT_LONGFORM_EFFORT, LONGFORM_TASKS, LONGFORM_TASK_INFO, defaultTaskChoice, type LongformTaskChoice, type LongformTaskId
} from '../../shared/longform'
import type {
  PhaseProgress,
  ApprovalId, NewVideoRequest, PhaseView, SkillTask, VideoDetail, VideoSummary
} from '../../shared/longform-videos'
import { LANDSCAPE_LENGTHS, SHORT_LENGTHS, lengthLabel } from '../../shared/longform-videos'

/**
 * Long-form videos on disk: the registry of every video's folder (`<userData>/longform/videos.json`),
 * each video's project.json (schema 2), creating a video, and the list and detail views. Only the
 * app writes project.json, one write at a time per video.
 */

/** Video ids, Claude session ids and agy conversation ids are all UUIDs. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const VIDEO_ID = UUID
export const STYLE_NAME = /^[a-z0-9-]{1,40}$/
export const APPROVAL_IDS: readonly ApprovalId[] = ['sources', 'style', 'script', 'storyboard', 'final']
const PHASE_STATUSES: readonly SavedPhaseStatus[] = ['pending', 'running', 'stopping', 'done', 'paused', 'blocked', 'interrupted', 'skipped']
export const SKILL_TASKS: readonly SkillTask[] = ['research', 'style', 'script', 'factcheck', 'storyboard', 'voice', 'images', 'sound', 'animate', 'review', 'youtube']
/** The list of videos and each project.json can't be made again, so both keep a good copy (BUG-203). */
const REGISTRY_RULES: JsonRules = { maxBytes: 4 * 1024 * 1024, valid: Array.isArray }
const PROJECT_RULES: JsonRules = { maxBytes: 4 * 1024 * 1024, valid: isJsonObject }
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024
const VIDEO_FOLDERS = [
  'research/imported', 'script', 'style', 'storyboard', 'assets/raw', 'assets/cut', 'audio/narration', 'audio/sfx', 'audio/music',
  'video', 'renders/chapters', 'review/sheets', 'logs', 'runner', '.work/tmp', '.work/pycache'
]
const SHARED_FOLDERS = ['.cache/npm', 'styles', 'library/sfx', 'library/music']

/** What the runner is doing for one video, phase by phase. */
export type LiveLookup = (videoId: string) => ReadonlyMap<string, LivePhase>

// ---- Registry -----------------------------------------------------------------------------------

export interface VideoEntry {
  id: string
  folder: string
  title: string
  createdAt: string
}

function registryPath(): string {
  return join(longformDataFolder(), 'videos.json')
}

/**
 * Only a missing registry reads as empty. A busy or damaged one is an error, because reading it as
 * empty would let the next save drop every video from the list.
 */
export function loadRegistry(): VideoEntry[] {
  const path = registryPath()
  const read = readRestoring(path, REGISTRY_RULES)
  if (read.state === 'missing') return []
  if (read.state === 'unreadable') throw new Error(`Could not read the list of Long-form videos (${path}). Try again in a moment.`)
  if (read.state === 'damaged') throw new Error(`The list of Long-form videos (${path}) is damaged. Your videos are still in their folders.`)
  return (read.value as (Partial<VideoEntry> | null)[]).filter((entry): entry is VideoEntry => !!entry && typeof entry === 'object'
    && typeof entry.id === 'string' && VIDEO_ID.test(entry.id)
    && typeof entry.folder === 'string' && isAbsolute(entry.folder)
    && typeof entry.title === 'string' && typeof entry.createdAt === 'string')
}

function saveRegistry(entries: VideoEntry[]): void {
  writeWithLastGood(registryPath(), JSON.stringify(entries, null, 2), REGISTRY_RULES, { mode: 0o600 })
}

export function removeFromRegistry(id: string): void {
  saveRegistry(loadRegistry().filter((entry) => entry.id !== id))
}

export function findVideo(id: unknown): VideoEntry {
  if (typeof id !== 'string' || !VIDEO_ID.test(id)) throw new Error('Invalid video')
  const entry = loadRegistry().find((video) => video.id === id)
  if (!entry) throw new Error('That video is no longer in BridgeClip’s list.')
  return entry
}

// ---- project.json ---------------------------------------------------------------------------------

function projectPath(folder: string): string {
  return join(folder, 'project.json')
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function checkedApproval(raw: unknown): Approval | null {
  const value = record(raw)
  if (!value || typeof value.at !== 'string' || (value.by !== 'user' && value.by !== 'autonomous')) return null
  return { at: value.at, by: value.by, note: typeof value.note === 'string' ? value.note : '' }
}

/** A choice saved without an effort (a hand-run project) gets the default effort. */
function savedChoice(task: LongformTaskId, raw: unknown): LongformTaskChoice | null {
  const value = record(raw)
  return value ? checkedChoice(task, { effort: DEFAULT_LONGFORM_EFFORT, ...value }) : null
}

function normalizedPhase(raw: unknown): PhaseState {
  const value = record(raw) ?? {}
  const text = (key: string): string | null => (typeof value[key] === 'string' ? value[key] as string : null)
  const phase = value as unknown as PhaseState
  phase.status = PHASE_STATUSES.includes(value.status as SavedPhaseStatus) ? value.status as SavedPhaseStatus : 'pending'
  phase.startedAt = text('startedAt')
  phase.finishedAt = text('finishedAt')
  phase.tokens = typeof value.tokens === 'number' && Number.isFinite(value.tokens) ? value.tokens : null
  phase.reason = text('reason')
  phase.resumeAfter = text('resumeAfter') && Number.isFinite(Date.parse(text('resumeAfter')!)) ? text('resumeAfter') : null
  phase.outOfDate = value.outOfDate === true
  phase.task = SKILL_TASKS.includes(value.task as SkillTask) ? value.task as SkillTask : null
  phase.session = typeof value.session === 'string' && UUID.test(value.session) ? value.session : null
  phase.rounds = typeof value.rounds === 'number' && value.rounds >= 0 ? Math.floor(value.rounds) : 0
  if (typeof value.noteUpdatedAt !== 'string') delete phase.noteUpdatedAt
  if (value.fixRun !== true) delete phase.fixRun
  if (value.renderPending !== true) delete phase.renderPending
  if (typeof value.noRenderRuns !== 'number' || !Number.isInteger(value.noRenderRuns) || value.noRenderRuns < 1) delete phase.noRenderRuns
  if (value.restoredRender !== true) delete phase.restoredRender
  if (value.styleRedo !== true) delete phase.styleRedo
  if (typeof value.earlyPauses !== 'number' || !Number.isInteger(value.earlyPauses) || value.earlyPauses < 1) delete phase.earlyPauses
  if (typeof value.blindRetries !== 'number' || !Number.isInteger(value.blindRetries) || value.blindRetries < 1) delete phase.blindRetries
  if (value.inputsChanged !== true) delete phase.inputsChanged
  if (value.recheck !== true) delete phase.recheck
  if (value.kept !== true) delete phase.kept
  if (typeof value.keptAt !== 'string' || !phase.kept) delete phase.keptAt
  const stopped = record(value.stoppedRun)
  if (stopped && typeof stopped.startedAt === 'string') {
    phase.stoppedRun = {
      startedAt: stopped.startedAt, task: SKILL_TASKS.includes(stopped.task as SkillTask) ? stopped.task as SkillTask : null,
      reason: typeof stopped.reason === 'string' ? stopped.reason : null, blocked: stopped.blocked === true
    }
  } else delete phase.stoppedRun
  if (value.redoPending !== 'run' && value.redoPending !== 'render') delete phase.redoPending
  const choices = record(value.choices)
  if (choices) {
    for (const key of Object.keys(choices)) {
      const choice = LONGFORM_TASKS.includes(key as LongformTaskId) ? savedChoice(key as LongformTaskId, choices[key]) : null
      if (choice) choices[key] = choice
      else delete choices[key]
    }
  } else {
    delete phase.choices
  }
  return phase
}

/**
 * Fills what a hand-made or older project.json leaves out, in place, so a write keeps every field
 * the app doesn't know. A task choice that isn't valid becomes the default.
 */
export function normalizeProject(raw: unknown): ProjectFile | null {
  const project = record(raw)
  if (!project) return null
  const object = (key: string): Record<string, unknown> => {
    if (!record(project[key])) project[key] = {}
    return project[key] as Record<string, unknown>
  }
  for (const key of ['topic', 'slug', 'createdAt', 'style'] as const) if (typeof project[key] !== 'string') project[key] = ''
  if (typeof project.targetMinutes !== 'number') project.targetMinutes = 0
  project.newStyle = project.newStyle === true
  project.autonomous = project.autonomous === true
  if (project.runMode !== 'one-go') project.runMode = 'phases'
  const youtube = object('youtube')
  youtube.enabled = youtube.enabled === true
  const models = object('models')
  for (const task of LONGFORM_TASKS) {
    const choice = savedChoice(task, models[task])
    if (!choice) models[task] = defaultTaskChoice(task)
    else if (record(models[task])!.effort === undefined) models[task] = { ...record(models[task]), effort: choice.effort }
  }
  const approvals = object('approvals')
  for (const id of APPROVAL_IDS) approvals[id] = checkedApproval(approvals[id])
  const tasks = object('tasks')
  for (const key of Object.keys(tasks)) if (!record(tasks[key])) tasks[key] = {}
  const phases = object('phases')
  for (const key of Object.keys(phases)) phases[key] = normalizedPhase(phases[key])
  return project as unknown as ProjectFile
}

export function readProject(folder: string): ProjectFile {
  const read = readRestoring(projectPath(folder), PROJECT_RULES)
  if (read.state === 'missing') throw new Error(`This video’s folder or its project.json is missing: ${folder}`)
  if (read.state === 'unreadable') throw new Error('This video’s project.json can’t be read right now. Try again in a moment.')
  const project = read.state === 'ok' ? normalizeProject(read.value) : null
  if (!project) throw new Error('This video’s project.json could not be read. Fix or restore it, then try again.')
  return project
}

export function tryReadProject(folder: string): ProjectFile | null {
  try { return readProject(folder) } catch { return null }
}

/** `phases.<id>`, made when missing. */
export function phaseState(project: ProjectFile, id: string): PhaseState {
  project.phases[id] ??= normalizedPhase({})
  return project.phases[id]
}

export function taskState(project: ProjectFile, task: SkillTask): ProjectFile['tasks'][string] {
  project.tasks[task] ??= {}
  return project.tasks[task]
}

/** Adds a value to a list field once. */
export function addOnce(list: string[] | undefined, value: string): string[] {
  const values = Array.isArray(list) ? list.filter((entry) => typeof entry === 'string') : []
  return values.includes(value) ? values : [...values, value]
}

const writeQueues = new Map<string, Promise<unknown>>()

/**
 * Reads project.json fresh, changes it and writes it back atomically. Writes for one video run one
 * after another, so two phases running at once (Voice and Images) never lose each other's changes.
 */
export function updateProject(video: VideoEntry, change: (project: ProjectFile) => void): Promise<ProjectFile> {
  const previous = writeQueues.get(video.id) ?? Promise.resolve()
  const next = previous.then(async () => {
    const project = readProject(video.folder)
    change(project)
    await writeWithLastGoodAsync(projectPath(video.folder), `${JSON.stringify(project, null, 2)}\n`, PROJECT_RULES)
    return project
  })
  const settled = next.then(() => undefined, () => undefined)
  writeQueues.set(video.id, settled)
  void settled.then(() => { if (writeQueues.get(video.id) === settled) writeQueues.delete(video.id) })
  void next.then(() => sendToWindow('longform:videoChanged', { videoId: video.id }), () => {})
  return next
}

// ---- Files the phase rules read ---------------------------------------------------------------------

export function phaseInputs(folder: string): PhaseInputs {
  let chapters = chaptersFromJson(readJson(join(folder, 'video', 'chapters.json'), undefined, folder))
  if (!chapters) {
    const script = readPlainText(join(folder, 'script', 'script.md'), MAX_SCRIPT_BYTES, folder)
    if (script !== null) chapters = chaptersFromScript(script)
  }
  let files: { storyboard: unknown; assets: unknown; manifest: unknown } | null = null
  return {
    chapters,
    chapterAssetsReady: (chapterId, failedIsSettled) => {
      files ??= {
        storyboard: readJson(join(folder, 'storyboard', 'storyboard.json'), undefined, folder),
        assets: readJson(join(folder, 'storyboard', 'assets.json'), undefined, folder),
        manifest: readJson(join(folder, 'assets', 'manifest.json'), undefined, folder)
      }
      return chapterAssetsReady(chapterId, files.storyboard, files.assets, files.manifest, failedIsSettled)
    },
    // A note that can't be read shows as none here; the run itself reports why (taskPrompt reads it again).
    chapterNote: (chapterId) => {
      try { return readChapterNote(folder, chapterId) || null } catch { return null }
    },
    upstreamFixes: (def, saved) => {
      // Taken back to the start by a redo and not run since: its last run is the one that found them (BUG-218).
      const run = saved?.startedAt ? saved : saved?.stoppedRun ?? saved
      const file = join(folder, 'logs', `${run?.task ?? def.tasks[0]}.json`)
      const started = Date.parse(run?.startedAt ?? '')
      let written = 0
      try { written = lstatSync(file).mtimeMs } catch { /* no log */ }
      const all = written > 0 ? readJson(file, undefined, folder) as { chapters?: Record<string, { finishedAt?: unknown } | null> } | null : null
      const own = def.chapter ? all?.chapters?.[def.chapter] : null
      // The chapters share one file: another chapter's run changes it, and an entry says itself when it was written.
      const ended = typeof own?.finishedAt === 'string' ? Date.parse(own.finishedAt) : NaN
      if (ended < written) written = ended
      // What was written before this run is what an earlier one found, and that may be fixed by now.
      const current = written >= started - 2000
      return {
        fixes: upstreamFixes(current ? (def.chapter ? own : all) : null, { self: def.id, chapters: (chapters ?? []).map((chapter) => chapter.id), reason: run?.reason ?? null }),
        at: current ? written : started
      }
    }
  }
}

const isPlain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * Undoes a change to project.json where nothing changed it since (BUG-093): each field still holding
 * the value `after` gave it goes back to its value in `before`, and anything another write changed in
 * the meantime (an approval, a script edit) is left as it is. `before` and `after` are copies of the
 * same top-level parts taken around the change.
 */
export function revertWhereUnchanged(current: Record<string, unknown>, before: Record<string, unknown>, after: Record<string, unknown>): void {
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const now = current[key]
    if (isDeepStrictEqual(now, after[key])) {
      if (before[key] === undefined) delete current[key]
      else current[key] = structuredClone(before[key])
    } else if (isPlain(now) && isPlain(before[key]) && isPlain(after[key])) {
      revertWhereUnchanged(now, before[key] as Record<string, unknown>, after[key] as Record<string, unknown>)
    }
  }
}

export function readFactcheck(folder: string): unknown {
  return readJson(join(folder, 'script', 'factcheck.json'), undefined, folder)
}

/**
 * Why the fact-check that started at `sinceMs` left no usable result, or null (BUG-089): the file
 * must exist, be written during that run (a little slack for coarse file times, as readTaskLog
 * allows) and be readable, with a summary that gives its counts.
 */
export function factcheckProblem(folder: string, sinceMs: number): string | null {
  const again = ' Continue runs the fact-check again.'
  const file = join(folder, 'script', 'factcheck.json')
  let modified: number
  try {
    modified = lstatSync(file).mtimeMs
  } catch {
    return `The fact-check didn’t write script/factcheck.json.${again}`
  }
  if (modified < sinceMs - 2000) return `The fact-check didn’t update script/factcheck.json, so it may describe an older script.${again}`
  const factcheck = readFactcheck(folder)
  if (factcheck === null) return `script/factcheck.json can’t be read.${again}`
  const problem = factcheckSummaryProblem(factcheck)
  return problem ? `${problem}${again}` : null
}

/** The phase table and views for one video as it is now. */
export function videoPhases(
  video: VideoEntry, project: ProjectFile, live: ReadonlyMap<string, LivePhase>, progress: ReadonlyMap<string, PhaseProgress> = new Map()
): { defs: PhaseDef[]; inputs: PhaseInputs; views: PhaseView[] } {
  const inputs = phaseInputs(video.folder)
  const defs = phaseDefs(project, inputs.chapters)
  return { defs, inputs, views: phaseViews(project, defs, inputs, live, progress) }
}

// ---- Views ----------------------------------------------------------------------------------------------

function summaryOf(video: VideoEntry, project: ProjectFile | null, views: PhaseView[]): VideoSummary {
  const current = currentPhase(views)
  return {
    id: video.id,
    title: project?.workingTitle || video.title,
    topic: project?.topic || video.title,
    slug: project?.slug || basename(video.folder),
    folder: video.folder,
    folderExists: existsSync(video.folder),
    createdAt: video.createdAt,
    runMode: project?.runMode ?? 'phases',
    targetMinutes: project?.targetMinutes ?? 0,
    format: formatOf(project),
    status: views.length ? videoStatus(views) : 'idle',
    phasesDone: views.filter((view) => view.status === 'done' || view.status === 'skipped').length,
    phasesTotal: views.length,
    current: current ? { phaseId: current.id, label: current.label, status: current.status } : null
  }
}

/**
 * Run in one go holds a video that expects the person's own report (New video's "My own report" or
 * "Both") until they start Research themselves: it used to start before a report could be attached,
 * and attaching is refused while a phase runs (BUG-105). 'missing' while research/imported, the folder
 * the research task reads, holds no file; 'attached' once it does; null when nothing is held back.
 */
export function reportWait(folder: string, project: ProjectFile, views: PhaseView[]): 'missing' | 'attached' | null {
  const research = project.research
  const mode = research !== null && typeof research === 'object' ? (research as { mode?: unknown }).mode : null
  if (project.runMode !== 'one-go' || (mode !== 'imported' && mode !== 'both')) return null
  if (views.find((view) => view.kind === 'research')?.status !== 'ready') return null
  try {
    return readdirSync(join(folder, 'research', 'imported'), { withFileTypes: true }).some((entry) => entry.isFile()) ? 'attached' : 'missing'
  } catch {
    return 'missing'
  }
}

export function videoSummaries(live: LiveLookup): VideoSummary[] {
  return loadRegistry().map((video) => {
    const project = tryReadProject(video.folder)
    return summaryOf(video, project, project ? videoPhases(video, project, live(video.id)).views : [])
  })
}

export function videoDetail(id: unknown, live: LiveLookup, progressFor: (videoId: string) => ReadonlyMap<string, PhaseProgress> = () => new Map()): VideoDetail {
  const video = findVideo(id)
  const project = readProject(video.folder)
  const { views } = videoPhases(video, project, live(video.id), progressFor(video.id))
  const accounts: VideoDetail['accounts'] = {}
  for (const task of SKILL_TASKS) {
    const account = project.tasks[task]?.account
    if (typeof account === 'string' && account) accounts[task] = account
  }
  const models = Object.fromEntries(LONGFORM_TASKS.map((task) => [task, checkedChoice(task, project.models[task]) ?? defaultTaskChoice(task)])) as Record<LongformTaskId, LongformTaskChoice>
  return {
    ...summaryOf(video, project, views),
    style: project.style,
    newStyle: project.newStyle,
    autonomous: project.autonomous,
    youtube: project.youtube.enabled,
    captions: formatOf(project) === 'vertical' ? burnsCaptions(project) : null,
    models,
    phases: views,
    accounts,
    reportWait: reportWait(video.folder, project, views)
  }
}

// ---- Styles and the folder ----------------------------------------------------------------------------

/** Folder names under `<storage>/styles` that hold a style.json. */
export function styles(): string[] {
  const storage = loadLongformSettings().storageFolder
  if (!storage) return []
  try {
    return readdirSync(join(storage, 'styles'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && STYLE_NAME.test(entry.name) && existsSync(join(storage, 'styles', entry.name, 'style.json')))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return []
  }
}

/**
 * Styles a video's own Style phase is still making, with that video. The skill writes style.json first and the
 * characters and the voice much later, so a style in the list can still be half made (BUG-221). A phase that
 * stopped or waits counts too. One running now is the runner's to know (styleRunner).
 */
export function stylesBeingMade(): Map<string, VideoEntry> {
  const makers = new Map<string, VideoEntry>()
  for (const video of loadRegistry()) {
    const project = tryReadProject(video.folder)
    if (project?.newStyle === true && project.style && project.phases.style?.status !== 'done' && !makers.has(project.style)) makers.set(project.style, video)
  }
  return makers
}

export function halfMadeStyle(maker: VideoEntry): string {
  return `This style is still being made by “${maker.title}”. Use it once that video’s Style phase is done, or choose another style.`
}

export async function openVideoFolder(id: unknown): Promise<boolean> {
  const video = findVideo(id)
  if (!existsSync(video.folder)) return false
  return (await shell.openPath(video.folder)) === ''
}

// ---- Creating a video -------------------------------------------------------------------------------------

function text(raw: unknown, max: number, what: string): string {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') throw new Error(`Invalid ${what}`)
  const value = raw.trim()
  if (value.length > max) throw new Error(`Keep the ${what} under ${max} characters.`)
  return value
}

/** Everything the New video form sends, checked. The renderer is not trusted. */
export function checkedRequest(raw: unknown): NewVideoRequest {
  const value = record(raw)
  if (!value) throw new Error('Invalid video request')
  const topic = text(value.topic, 200, 'topic')
  if (topic.length < 3) throw new Error('Write a topic of at least 3 characters.')
  // Missing is a 16:9 video, as every request was before shorts (docs/LONGFORM_SHORTS_PLAN.md Phase 2).
  if (value.format !== undefined && value.format !== 'landscape' && value.format !== 'vertical') throw new Error('Invalid video request')
  if (value.captions !== undefined && typeof value.captions !== 'boolean') throw new Error('Invalid video request')
  const format = value.format === 'vertical' ? 'vertical' : 'landscape'
  const lengths = format === 'vertical' ? SHORT_LENGTHS : LANDSCAPE_LENGTHS
  const targetMinutes = typeof value.targetMinutes === 'number' && lengths.includes(value.targetMinutes) ? value.targetMinutes : null
  if (targetMinutes === null) {
    throw new Error(format === 'vertical' ? 'Choose a short’s length: 30 s, 45 s, 1 min, 1.5 min or 2 min.' : 'Choose a length between 5 and 10 minutes.')
  }
  const style = typeof value.style === 'string' ? value.style.trim() : ''
  if (!STYLE_NAME.test(style)) throw new Error('Name the style with 1–40 lowercase letters, digits or dashes, for example “default”.')
  const flag = (key: string): boolean => {
    if (typeof value[key] !== 'boolean') throw new Error('Invalid video request')
    return value[key] as boolean
  }
  // Missing means the style's voice, as before saved voices existed.
  const voice = value.voice === undefined || value.voice === null ? null : value.voice
  if (voice !== null && (typeof voice !== 'string' || !VOICE_NAME.test(voice))) throw new Error('Invalid voice')
  if (value.researchMode !== 'auto' && value.researchMode !== 'imported' && value.researchMode !== 'both') throw new Error('Invalid research mode')
  if (value.runMode !== 'one-go' && value.runMode !== 'phases') throw new Error('Invalid run mode')
  const rawModels = record(value.models)
  if (!rawModels) throw new Error('Invalid task models')
  const models = {} as Record<LongformTaskId, LongformTaskChoice>
  for (const task of LONGFORM_TASKS) {
    const choice = checkedChoice(task, rawModels[task])
    if (!choice) throw new Error(`That model, provider or effort is not allowed for ${LONGFORM_TASK_INFO.find((info) => info.id === task)!.label}.`)
    models[task] = choice
  }
  return {
    topic,
    targetMinutes,
    // A short's captions are on unless the request turns them off; a 16:9 video has none.
    ...(format === 'vertical' ? { format, captions: value.captions !== false } : {}),
    audience: text(value.audience, 300, 'audience'),
    angle: text(value.angle, 1000, 'angle'),
    notes: text(value.notes, 5000, 'notes'),
    style,
    newStyle: flag('newStyle'),
    voice,
    researchMode: value.researchMode,
    runMode: value.runMode,
    autonomous: flag('autonomous'),
    youtube: flag('youtube'),
    models
  }
}

const RESERVED_NAME = /^(con|prn|aux|nul|com\d|lpt\d)$/i

/** The topic in kebab-case, at most 60 characters. */
export function slugify(topic: string): string {
  const slug = topic.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 60).replace(/-+$/, '')
  const base = slug || 'video'
  return RESERVED_NAME.test(base) ? `${base}-video` : base
}

/** Claims `projects/<slug>`, or `-2`, `-3`… when it is taken. mkdir fails on an existing folder, so two creates can't share one. */
function claimFolder(projects: string, slug: string): { folder: string; slug: string } {
  for (let n = 1; n < 1000; n++) {
    const name = n === 1 ? slug : `${slug}-${n}`
    const folder = join(projects, name)
    try {
      mkdirSync(folder)
      return { folder, slug: name }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  throw new Error('Too many videos share this topic. Change the topic a little.')
}

function briefText(request: NewVideoRequest, voiceTitle: string | null): string {
  const yes = (value: boolean): string => (value ? 'yes' : 'no')
  const research = { auto: 'BridgeClip researches the topic', imported: 'only the reports you attach', both: 'your reports plus its own research' }[request.researchMode]
  return [
    `# ${request.topic}`,
    '',
    // A 16:9 brief reads exactly as before; a short says its frame and its length in seconds or minutes.
    ...(request.format === 'vertical'
      ? ['- Format: vertical short (9:16, 1080×1920)', `- Length: about ${lengthLabel(request.targetMinutes)}`, `- Captions burned in: ${request.captions === false ? 'no' : 'yes'}`]
      : [`- Length: about ${request.targetMinutes} minutes`]),
    `- Audience: ${request.audience || 'not given'}`,
    `- Angle: ${request.angle || 'not given; the research suggests three'}`,
    `- Style: ${request.style}${request.newStyle ? ' (a new style, made first)' : ''}`,
    `- Voice: ${voiceTitle ? `the saved voice “${voiceTitle}” (voice/ref.wav), for this video only` : 'the style’s voice'}`,
    `- Research: ${research}`,
    `- YouTube files: ${yes(request.youtube)}`,
    `- Runs: ${request.runMode === 'one-go' ? 'in one go' : 'one phase at a time'}`,
    `- Stops for approvals: ${yes(!request.autonomous)}`,
    '',
    '## Notes',
    '',
    request.notes || 'None.',
    ''
  ].join('\n')
}

function projectFor(request: NewVideoRequest, slug: string, skillVersion: string | null, voiceTitle: string | null): Record<string, unknown> {
  const qwen = loadLongformSettings().qwen
  return {
    schema: 2,
    skill: 'armaan-longform',
    skillVersion,
    createdAt: new Date().toISOString(),
    topic: request.topic,
    slug,
    targetMinutes: request.targetMinutes,
    ...(request.format === 'vertical' ? { format: 'vertical', captions: { burn: request.captions !== false } } : {}),
    audience: request.audience,
    language: 'English',
    angle: request.angle,
    notes: request.notes,
    style: request.style,
    newStyle: request.newStyle,
    autonomous: request.autonomous,
    runMode: request.runMode,
    youtube: { enabled: request.youtube },
    research: { mode: request.researchMode, imported: [] },
    voice: {
      engine: 'qwen3-tts', device: 'cpu', designModel: qwen.designModel, model: qwen.baseModel,
      voice: request.voice ? 'voice/ref.wav' : 'style/voice/ref.wav', speed: 1, allowKokoroFallback: false,
      preset: request.voice, presetTitle: voiceTitle
    },
    output: request.format === 'vertical' ? { width: 1080, height: 1920, fps: 30 } : { width: 1920, height: 1080, fps: 30 },
    models: { ...request.models, voice: { provider: 'local' } },
    approvals: Object.fromEntries(APPROVAL_IDS.map((id) => [id, null])),
    tasks: {},
    phases: {}
  }
}

/** Folders at a style's top that a video's copy of the style leaves out (Next plan, Phase 3). */
const STYLE_APP_FOLDERS = new Set(['.chat', '.versions', '.work', 'runner'])

export const LINK_REFUSED = 'The style folder holds a link to another folder (a shortcut or junction). BridgeClip doesn’t copy links into a video: remove it, then apply the style.'

/** True for what a video's style copy takes: everything but the Style workspace's own folders at the style's top. */
export function styleCopyFilter(styleRoot: string, source: string): boolean {
  const rel = relative(styleRoot, source)
  if (!rel) return true
  const parts = rel.split(sep)
  const first = parts[0].replace(/[. ]+$/, '').toLowerCase()
  const second = parts[1]?.replace(/[. ]+$/, '').toLowerCase()
  // The reference board (refs/inputs) is the workspace's: no video task reads it, and it can be 900 MB.
  return !STYLE_APP_FOLDERS.has(first) && !(first === 'refs' && second === 'inputs')
}

function assertNotLink(path: string): void {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(LINK_REFUSED)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
  }
}

/** Makes the video's folder, project.json and brief.md, and adds it to the registry. Starts nothing. */
export async function createVideoFiles(raw: unknown): Promise<VideoEntry> {
  const request = checkedRequest(raw)
  const storage = loadLongformSettings().storageFolder
  if (!storage || !existsSync(storage) || !statSync(storage).isDirectory()) throw new Error('Choose a storage folder in Long-form Settings first.')
  const skill = skillInfo()
  if (!skill.found) throw new Error('The armaan-longform skill was not found. Install it in ~/.claude/skills/armaan-longform, then try again.')
  const shortsProblem = request.format === 'vertical' ? shortsSkillProblem(request.captions !== false) : null
  if (shortsProblem) throw new Error(shortsProblem)
  const styleFolder = join(storage, 'styles', request.style)
  if (!request.newStyle) assertNotLink(styleFolder)
  const styleExists = existsSync(join(styleFolder, 'style.json'))
  if (!request.newStyle && !styleExists) throw new Error('That style doesn’t exist yet. Tick New style to make it.')
  if (request.newStyle && styleExists) throw new Error('A style with that name already exists. Pick it from the list, or give the new style another name.')
  const maker = request.newStyle ? undefined : stylesBeingMade().get(request.style)
  if (maker) throw new Error(halfMadeStyle(maker))
  if (!request.newStyle && voiceChanging(`style:${request.style}`)) throw new Error('This style’s voice is being changed. Try again in a moment.')
  if (styleChatBusy(request.style)) throw new Error('The Style workspace is changing this style right now. Start the video once it has finished.')
  // Checked before the folder is made: the voice must still be in the list, with its clip and words.
  const voiceTitle = request.voice ? usableVoice(request.voice).use.title : null

  for (const folder of SHARED_FOLDERS) mkdirSync(join(storage, folder), { recursive: true })
  const projects = join(storage, 'projects')
  mkdirSync(projects, { recursive: true })
  const claimed = claimFolder(projects, slugify(request.topic))
  try {
    for (const folder of VIDEO_FOLDERS) mkdirSync(join(claimed.folder, folder), { recursive: true })
    // A real copy, never a link: changing the style later never changes this video. The Style
    // workspace's chat and versions (and any scratch space) stay behind: a video needs only the look.
    if (!request.newStyle) {
      cpSync(styleFolder, join(claimed.folder, 'style'), {
        recursive: true,
        dereference: false,
        force: true,
        filter: (source) => {
          if (!styleCopyFilter(styleFolder, source)) return false
          assertNotLink(source)
          return true
        }
      })
      // Which motion kit the copy starts from, so pieces the chapters add can later go back into the style
      // safely. Without the record a later copy only waits for the person, so a failure here isn't fatal.
      try { recordKitBase(claimed.folder) } catch (error) { logger.warn('longform.style_kit.base_not_recorded', errorSummary(error)) }
    }
    // A saved voice is copied too: deleting it from the list later never changes this video.
    if (request.voice) await setVideoVoiceFiles(claimed.folder, request.voice)
    await writeJsonAtomicAsync(projectPath(claimed.folder), projectFor(request, claimed.slug, skill.version, voiceTitle))
    writeFileDurable(join(claimed.folder, 'brief.md'), briefText(request, voiceTitle))
    // In here too (BUG-272): a video that can't be listed must not leave its folder and files behind, unseen.
    const entry: VideoEntry = { id: randomUUID(), folder: claimed.folder, title: request.topic, createdAt: new Date().toISOString() }
    saveRegistry([entry, ...loadRegistry()])
    return entry
  } catch (error) {
    // The folder was made a moment ago by this call, so nothing else is in it.
    rmSync(claimed.folder, { recursive: true, force: true, maxRetries: 3 })
    throw error
  }
}
