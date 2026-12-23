import { LONGFORM_TASK_INFO, type LongformTaskChoice, type LongformTaskId } from '../../shared/longform'
import type {
  ApprovalId, PhaseFix, PhaseKind, PhaseProgress, PhaseStatus, PhaseView, RunMode, RunnerSlot, SkillTask, VideoFormat, VideoStatus
} from '../../shared/longform-videos'
import { frameCountMismatch, type ChapterScan } from '../../shared/longform-final'

/**
 * A video's phases (docs/LONGFORM_PHASE2.md § Phases): the table, chapters, what each phase needs,
 * the status the page shows, rewrite rounds and redo. Everything here is a pure function of
 * project.json, a few files the tasks wrote, and what the runner is doing right now.
 */

export type SavedPhaseStatus = 'pending' | 'running' | 'stopping' | 'done' | 'paused' | 'blocked' | 'interrupted' | 'skipped'

export interface Approval {
  at: string
  by: 'user' | 'autonomous'
  note: string
}

/** `phases.<id>` in project.json. `task`, `session` and `rounds` are the app's own bookkeeping. */
export interface PhaseState {
  status: SavedPhaseStatus
  startedAt: string | null
  finishedAt: string | null
  tokens: number | null
  reason: string | null
  resumeAfter: string | null
  outOfDate: boolean
  choices?: Partial<Record<SkillTask, LongformTaskChoice>>
  model?: string
  effort?: string
  /** The task it is on, or stopped at; Continue starts there. */
  task?: SkillTask | null
  /** That task's Claude session when it was cut short; Continue resumes it. */
  session?: string | null
  /** Rewrite rounds run so far (Script). */
  rounds?: number
  /** BridgeClip's own all-frames scan of a chapter's render (chapter phases). */
  scan?: ChapterScan
  /** The chapter's animate task finished in this run, so Continue only scans the render again. */
  rendered?: boolean
  /** When the chapter's note (notes/<chapter>.md) was last saved in BridgeClip. */
  noteUpdatedAt?: string
  /** A fix run (review notes) is the chapter's current run, or stopped partway; Continue carries on with it. */
  fixRun?: boolean
  /** The chapter's sources changed since its render (a fix run, or a render that didn't finish): Render chapter is next. */
  renderPending?: boolean
  /** Animate runs in a row that said they finished but left no new render (Next plan, Phase 7). Two block the chapter. */
  noRenderRuns?: number
  /** The wasted-run guard put the earlier render back: its scan can't ask for a render made by this run. */
  restoredRender?: boolean
  /** Apply style (Next plan, Phase 9) replaced the video's style since this phase last finished: its next run makes everything again for the new style. */
  styleRedo?: boolean
  /** Pauses in a row that asked to continue within minutes (BUG-090). Three block the phase. */
  earlyPauses?: number
  /** Pauses in a row on agy's limit with no reset time, each an hour's guess (BUG-090). Six block the phase. */
  blindRetries?: number
  /** A phase it was made from was redone or edited since: its runs make its work again instead of skipping what exists, until that is done (BUG-085, BUG-050). */
  inputsChanged?: boolean
  /** Only the script's fact-check runs again (recheckScript): the script isn't written again, so what says to do so stays. */
  recheck?: boolean
  /**
   * A run refused before it started (BUG-084) would have been a redo: whichever retry runs it marks later
   * phases as the redo would have. 'run': a Claude run (Start over, a redo); 'render': Render chapter.
   */
  redoPending?: 'run' | 'render'
  /** Images is being made again: until it is done, the pictures its manifest calls done are the old ones. */
  remaking?: boolean
  /**
   * Something it was made from changed since, and the person chose “Keep as it is” (BUG-201). What changed is still
   * remembered (inputsChanged, styleRedo), so a later redo makes everything again.
   */
  kept?: boolean
  /** When that was. */
  keptAt?: string
  /**
   * The run a redo of an earlier phase took back to the start (BUG-218): what it found is still in its log, so the
   * other fixes it asked for stay on offer until this phase runs again. `blocked`: it stopped on a problem.
   */
  stoppedRun?: { startedAt: string; task: SkillTask | null; reason: string | null; blocked: boolean }
}

/** The shortest wait before an automatic continue (BUG-090), as agy's own retry wait. */
const MIN_AUTO_WAIT_MS = 5 * 60 * 1000
/** A pause asking for less than this counts as early: agy's own 5-minute wait, set a moment earlier, doesn't. */
const EARLY_PAUSE_MS = MIN_AUTO_WAIT_MS - 30 * 1000
const MAX_EARLY_PAUSES = 3
const MAX_BLIND_RETRIES = 6

/**
 * When a paused phase continues by itself, and whether it may (BUG-090). An automatic continue waits
 * at least 5 minutes. Pauses that asked for less, three in a row, or six hourly retries in a row on
 * agy's limit with no reset time, block the phase instead of continuing again. A real reset time
 * (agy's, the daily image cap, the pacing gate's) clears the counts, and no time at all waits for the
 * person. The counts returned replace the saved ones; a missing count is cleared.
 */
export function nextPause(saved: Pick<PhaseState, 'earlyPauses' | 'blindRetries'>, resumeAfter: string | null, guessed: boolean, now: number): { resumeAfter: string | null; earlyPauses?: number; blindRetries?: number; blocked: string | null } {
  const at = resumeAfter ? Date.parse(resumeAfter) : Number.NaN
  if (!Number.isFinite(at)) return { resumeAfter: null, blocked: null }
  const resume = new Date(Math.max(at, now + MIN_AUTO_WAIT_MS)).toISOString()
  if (at < now + EARLY_PAUSE_MS) {
    const earlyPauses = (saved.earlyPauses ?? 0) + 1
    if (earlyPauses >= MAX_EARLY_PAUSES) {
      return { resumeAfter: null, blocked: `It paused ${earlyPauses} times in a row asking to continue straight away, so BridgeClip stopped continuing it by itself. Open its log to see why, then Continue when you’re ready.` }
    }
    return { resumeAfter: resume, earlyPauses, blocked: null }
  }
  if (guessed) {
    const blindRetries = (saved.blindRetries ?? 0) + 1
    if (blindRetries >= MAX_BLIND_RETRIES) {
      return { resumeAfter: null, blocked: `agy reported a limit ${blindRetries} times in a row without saying when it resets, so BridgeClip stopped retrying every hour. Continue when you’re ready.` }
    }
    return { resumeAfter: resume, blindRetries, blocked: null }
  }
  return { resumeAfter: resume, blocked: null }
}

export interface TaskState {
  status?: string
  finishedAt?: string
  account?: string
  agyConversations?: string[]
  claudeSessions?: string[]
  rounds?: number
  chapters?: Record<string, { status: string; finishedAt?: string }>
  [key: string]: unknown
}

/** project.json, schema 2 (the skill's references/project-contract.md § 2). Unknown fields are kept. */
export interface ProjectFile {
  schema: number
  createdAt: string
  topic: string
  workingTitle?: string
  slug: string
  targetMinutes: number
  /** "vertical" for a short (shorts plan Phase 2); missing or anything else is a 16:9 video. Read it with formatOf. */
  format?: unknown
  /** A short's `{ burn: boolean }` (shorts plan Phase 3). Read it with burnsCaptions. */
  captions?: unknown
  style: string
  newStyle: boolean
  autonomous: boolean
  runMode: RunMode
  youtube: { enabled: boolean }
  /** Checked when read: every task has a valid choice. Other fields (imageModel, voice) stay. */
  models: Record<LongformTaskId, LongformTaskChoice> & Record<string, unknown>
  approvals: Record<ApprovalId, Approval | null>
  tasks: Record<string, TaskState>
  phases: Record<string, PhaseState>
  /** The last music change that was carried out without a new video, by its record's id (change-music.ts). */
  musicSwap?: unknown
  [key: string]: unknown
}

/** A project's frame: "vertical" only when project.json says so, so every older project stays 16:9. */
export function formatOf(project: { format?: unknown } | null | undefined): VideoFormat {
  return project?.format === 'vertical' ? 'vertical' : 'landscape'
}

/**
 * Whether the final export burns captions in: only a short that says `captions.burn: true`. A short made before
 * captions existed has no block and keeps none; a 16:9 video never has them.
 */
export function burnsCaptions(project: { format?: unknown; captions?: unknown } | null | undefined): boolean {
  const captions = project?.captions
  return formatOf(project) === 'vertical' && !!captions && typeof captions === 'object' && (captions as { burn?: unknown }).burn === true
}

export interface ChapterInfo {
  id: string
  title: string
}

export interface PhaseDef {
  id: string
  kind: PhaseKind
  label: string
  chapter: string | null
  tasks: SkillTask[]
  approval: ApprovalId | null
  slot: RunnerSlot
  /** Phase ids that must be done (and approved, where they have an approval). */
  needs: string[]
  /** The "Chapters (set by the script)" row shown before a script exists. Never runs. */
  placeholder?: boolean
}

/** What the phase rules read from the video's folder besides project.json. */
export interface PhaseInputs {
  chapters: ChapterInfo[] | null
  /** Every image the chapter's shots use is done or skipped in assets/manifest.json. */
  /** `failedIsSettled`: a picture Images could not make holds nothing up, as after an Images step that is current. */
  chapterAssetsReady: (chapterId: string, failedIsSettled?: boolean) => boolean
  /** The chapter's note, or null when there is none or it can't be read. */
  chapterNote: (chapterId: string) => string | null
  /** What the phase's last run found wrong in other steps, from its log and the reason it stopped with, and when it said so (ms). */
  upstreamFixes: (def: PhaseDef, saved: PhaseState | undefined) => { fixes: PhaseFix[]; at: number }
}

export type LivePhase = 'queued' | 'running' | 'stopping'

/**
 * The voice task runs on this PC (the voice runner in `voice/`, Qwen3-TTS), so this choice is never
 * used to start anything. It only gives the task a value where every task needs one.
 */
export const VOICE_CHOICE: LongformTaskChoice = { provider: 'claude', model: 'sonnet', effort: 'low' }
export const MAX_REWRITE_ROUNDS = 2
export const CHAPTER_ID = /^ch\d{2}$/
const MAX_CHAPTERS = 60
const PLACEHOLDER_ID = 'chapters'
const PLACEHOLDER_LABEL = 'Chapters (set by the script)'

// ---- Chapters ---------------------------------------------------------------------------------

function chapterLabel(chapter: ChapterInfo): string {
  if (chapter.id === 'ch00') return 'Cold open'
  const number = Number(chapter.id.slice(2))
  return chapter.title ? `Chapter ${number}: ${chapter.title}` : `Chapter ${number}`
}

/** "Chapter 1: A brain in every arm (0:30–1:40)" → "A brain in every arm". */
export function cleanChapterTitle(heading: string): string {
  return heading
    .replace(/\s*\([^()]*\d:\d\d[^()]*\)\s*$/, '')
    .replace(/^chapter\s+\d+\s*[:.–-]\s*/i, '')
    .trim()
    .slice(0, 120)
}

/** `video/chapters.json`, written by the voice task. Null when it is missing or has no chapters. */
export function chaptersFromJson(raw: unknown): ChapterInfo[] | null {
  const list = raw && typeof raw === 'object' ? (raw as { chapters?: unknown }).chapters : null
  if (!Array.isArray(list)) return null
  const chapters: ChapterInfo[] = []
  for (const entry of list.slice(0, MAX_CHAPTERS)) {
    const { id, title } = (entry && typeof entry === 'object' ? entry : {}) as { id?: unknown; title?: unknown }
    if (typeof id !== 'string' || !CHAPTER_ID.test(id) || chapters.some((chapter) => chapter.id === id)) continue
    chapters.push({ id, title: typeof title === 'string' ? cleanChapterTitle(title) : '' })
  }
  return chapters.length ? chapters : null
}

/** `script/script.md`'s `##` headings, in order: ch00 (the cold open), ch01, …. */
export function chaptersFromScript(text: string): ChapterInfo[] | null {
  const chapters: ChapterInfo[] = []
  let fenced = false
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) fenced = !fenced
    if (fenced) continue
    const match = line.match(/^##\s+(.+?)\s*#*\s*$/)
    if (!match || chapters.length >= MAX_CHAPTERS) continue
    chapters.push({ id: `ch${String(chapters.length).padStart(2, '0')}`, title: cleanChapterTitle(match[1]) })
  }
  return chapters.length ? chapters : null
}

/** Shot ids per chapter from storyboard.json, and the generated images each shot uses from assets.json. */
export function chapterAssetsReady(chapterId: string, storyboard: unknown, assets: unknown, manifest: unknown, failedIsSettled = false): boolean {
  const chapters = storyboard && typeof storyboard === 'object' ? (storyboard as { chapters?: unknown }).chapters : null
  if (!Array.isArray(chapters) || !Array.isArray(assets)) return false
  const chapter = chapters.find((entry) => entry && typeof entry === 'object' && (entry as { id?: unknown }).id === chapterId) as { shots?: unknown } | undefined
  const shots = new Set<string>()
  if (chapter && Array.isArray(chapter.shots)) {
    for (const shot of chapter.shots) {
      const id = shot && typeof shot === 'object' ? (shot as { id?: unknown }).id : null
      if (typeof id === 'string') shots.add(id)
    }
  }
  const usedHere = (shot: unknown): boolean => typeof shot === 'string' && (shots.has(shot) || shot.startsWith(`${chapterId}-`))
  const status = manifest && typeof manifest === 'object' ? manifest as Record<string, unknown> : {}
  for (const asset of assets) {
    if (!asset || typeof asset !== 'object') continue
    const { id, reuse, usedIn } = asset as { id?: unknown; reuse?: unknown; usedIn?: unknown }
    // A reused file is never generated.
    if (typeof id !== 'string' || typeof reuse === 'string' || !Array.isArray(usedIn) || !usedIn.some(usedHere)) continue
    const entry = status[id]
    const state = entry && typeof entry === 'object' ? (entry as { status?: unknown }).status : null
    if (state !== 'done' && state !== 'skipped' && !(failedIsSettled && state === 'failed')) return false
  }
  return true
}

// ---- The phase table ----------------------------------------------------------------------------

/** For each task: this phase's own choice, else the video's. */
export function choiceFor(project: ProjectFile, phaseId: string, task: SkillTask): LongformTaskChoice {
  if (task === 'voice') return VOICE_CHOICE
  return project.phases[phaseId]?.choices?.[task] ?? project.models[task]
}

export function phaseDefs(project: ProjectFile, chapters: ChapterInfo[] | null): PhaseDef[] {
  const phase = (id: string, kind: PhaseKind, label: string, tasks: SkillTask[], approval: ApprovalId | null, needs: string[], slot: RunnerSlot = 'claude'): PhaseDef =>
    ({ id, kind, label, chapter: null, tasks, approval, slot, needs })
  const researchSlot: RunnerSlot = choiceFor(project, 'research', 'research').provider === 'antigravity' ? 'agy' : 'claude'
  const chapterDefs: PhaseDef[] = chapters
    ? chapters.map((chapter) => ({ ...phase(chapter.id, 'chapter', chapterLabel(chapter), ['animate'], null, ['storyboard', 'voice']), chapter: chapter.id }))
    : [{ ...phase(PLACEHOLDER_ID, 'chapter', PLACEHOLDER_LABEL, ['animate'], null, ['script']), placeholder: true }]
  const youtube = project.youtube.enabled
  return [
    phase('research', 'research', 'Research', ['research'], 'sources', [], researchSlot),
    phase('style', 'style', 'Style', ['style'], 'style', []),
    phase('script', 'script', 'Script', ['script', 'factcheck'], 'script', project.newStyle ? ['research', 'style'] : ['research']),
    phase('storyboard', 'storyboard', 'Storyboard', ['storyboard'], 'storyboard', ['script']),
    phase('voice', 'voice', 'Voice', ['voice'], null, ['script'], 'voice'),
    phase('images', 'images', 'Images', ['images'], null, ['storyboard'], 'images'),
    phase('sound', 'sound', 'Sound', ['sound'], null, ['storyboard', 'voice']),
    ...chapterDefs,
    phase('review', 'review', 'Review', ['review'], 'final', [...chapterDefs.map((def) => def.id), 'sound']),
    // Without YouTube files there is nothing to run: the phase is just marked done.
    phase('ending', 'ending', 'Ending', youtube ? ['youtube'] : [], null, ['review'], youtube ? 'claude' : 'none')
  ]
}

// ---- Status ---------------------------------------------------------------------------------------

/** Done, and approved where it has an approval (or the video doesn't stop for approvals). */
export function isSatisfied(project: ProjectFile, def: PhaseDef): boolean {
  if (def.placeholder) return false
  if (def.id === 'style' && !project.newStyle) return true
  const saved = project.phases[def.id]
  if (saved?.status !== 'done') return false
  return def.approval === null || project.approvals[def.approval] !== null || project.autonomous
}

/** The labels of what this phase still needs, in table order. */
export function missingNeeds(project: ProjectFile, def: PhaseDef, defs: PhaseDef[], inputs: PhaseInputs): string[] {
  const missing = def.needs
    .map((id) => defs.find((entry) => entry.id === id))
    .filter((need): need is PhaseDef => !!need && !isSatisfied(project, need))
    .map((need) => need.label)
  if (def.chapter) {
    const images = defs.find((entry) => entry.id === 'images')!
    const saved = project.phases.images
    // Finished for an earlier storyboard: a picture the new one asks for may not exist.
    const current = isSatisfied(project, images) && !saved?.outOfDate
    const complete = current && !saved?.kept
    // Being made again: the pictures there are the old ones, however complete they look.
    if (!complete && (saved?.remaking === true || !inputs.chapterAssetsReady(def.chapter, current))) missing.push('Images')
  }
  return missing
}

/** Its work was made from something that changed since, and it was neither made again nor kept (BUG-201). */
function isOld(saved: PhaseState | undefined): boolean {
  if (!saved) return false
  if (saved.outOfDate) return true
  // Apply style marks a step that isn't finished only this way.
  return saved.status !== 'done' && (saved.styleRedo === true || saved.inputsChanged === true || saved.remaking === true)
}

/**
 * The earlier steps, direct or further up, whose work is out of date (BUG-201). While there are any, `def` doesn't
 * start: it would use the old work and then look current. The person redoes them, or keeps them as they are. Apart
 * from isSatisfied, which also decides what is locked and what can be approved.
 */
export function oldInputs(project: ProjectFile, defs: PhaseDef[], def: PhaseDef): PhaseDef[] {
  return defs.filter((up) => up.id !== def.id && !up.placeholder && !(up.id === 'style' && !project.newStyle)
    && isOld(project.phases[up.id]) && downstreamOf(defs, up.id).includes(def.id))
}

/**
 * Why a chapter's sources can't be changed or rendered as they are, or null (BUG-217): they were made from material
 * that changed since, and the person didn't keep the chapter.
 */
export function oldSources(saved: PhaseState | undefined): string | null {
  if (!saved || saved.kept) return null
  if (saved.styleRedo) return 'This video’s style changed since the chapter was made, so its sources still have the old look. Redo the chapter: it’s rebuilt for the new style.'
  if (saved.inputsChanged) return 'An earlier phase changed since this chapter was made, so its sources still use the old material. Continue or redo the chapter: it’s rebuilt from the current files.'
  return null
}

/** Its work no longer matches what it was made from. */
export function markOutOfDate(saved: PhaseState): void {
  saved.outOfDate = true
  delete saved.kept
}

/**
 * “Keep as it is” (BUG-201): what comes after may use the step's work although something it was made from changed.
 * For a step with an approval it is the approval too, or what comes after would still wait for one.
 */
export function keepAsItIs(project: ProjectFile, def: PhaseDef, at: string): void {
  const saved = project.phases[def.id]
  if (!saved) return
  saved.outOfDate = false
  saved.kept = true
  saved.keptAt = at
  if (def.approval && project.approvals[def.approval] === null) project.approvals[def.approval] = { at, by: 'user', note: '' }
}

/** The status from project.json alone, before the runner's queued and running are laid over it. */
export function savedStatus(project: ProjectFile, def: PhaseDef, missing: string[]): PhaseStatus {
  if (def.placeholder) return 'locked'
  if (def.id === 'style' && !project.newStyle) return 'skipped'
  const saved = project.phases[def.id]
  switch (saved?.status) {
    case 'done':
      return def.approval && project.approvals[def.approval] === null && !project.autonomous ? 'waiting-approval' : 'done'
    case 'skipped':
    case 'paused':
    case 'blocked':
    case 'interrupted':
      return saved.status
    // Saved as running but not running now: BridgeClip closed during it.
    case 'running':
    case 'stopping':
      return 'interrupted'
    default:
      return missing.length ? 'locked' : 'ready'
  }
}

function costHint(def: PhaseDef): string {
  if (def.tasks.length === 0) return 'No usage: YouTube files are off for this video.'
  if (def.kind === 'voice') return 'Runs on this PC: about 12–14× slower than real time, no Claude usage.'
  return def.tasks
    .map((task) => LONGFORM_TASK_INFO.find((info) => info.id === task)?.costHint)
    .filter((hint): hint is string => !!hint)
    .join(' · ')
}

export function phaseViews(
  project: ProjectFile, defs: PhaseDef[], inputs: PhaseInputs, live: ReadonlyMap<string, LivePhase>,
  progress: ReadonlyMap<string, PhaseProgress> = new Map()
): PhaseView[] {
  /** Only steps that can run now and haven't since this one stopped: after that, Continue is the next thing to do. */
  const openFixes = (def: PhaseDef, saved: PhaseState | undefined): PhaseFix[] => {
    // A stopped step has no finishing time: what it wrote has one.
    const { fixes: all, at } = inputs.upstreamFixes(def, saved)
    // When it says what stopped it, that is the fix; the rest it only noticed, and a redo for it costs tokens for nothing.
    const blocking = all.filter((fix) => fix.blocks)
    return (blocking.length ? blocking : all).filter(({ phaseId }) => {
      const owner = defs.find((other) => other.id === phaseId)
      const state = project.phases[phaseId]
      return owner !== undefined && !live.has(phaseId) && state?.status === 'done'
        && !(Date.parse(state.finishedAt ?? '') > at)
    })
  }
  return defs.map((def) => {
    const missing = missingNeeds(project, def, defs, inputs)
    const base = savedStatus(project, def, missing)
    const status: PhaseStatus = live.get(def.id) ?? base
    const saved = project.phases[def.id]
    const choices: Partial<Record<SkillTask, LongformTaskChoice>> = {}
    // Voice runs on this PC (Qwen3-TTS), so it has no model or effort to choose.
    for (const task of def.tasks) if (task !== 'voice') choices[task] = choiceFor(project, def.id, task)
    return {
      id: def.id,
      kind: def.kind,
      label: def.label,
      chapter: def.chapter,
      status,
      needs: status === 'locked' ? missing : [],
      approval: def.approval,
      approved: def.approval ? project.approvals[def.approval] !== null : false,
      outOfDate: saved?.outOfDate === true,
      kept: saved?.kept === true,
      oldInputs: status === 'skipped' ? [] : oldInputs(project, defs, def).filter((up) => !missing.includes(up.label)).map((up) => up.id),
      tasks: def.tasks,
      choices,
      slot: def.slot,
      startedAt: saved?.startedAt ?? null,
      ranBefore: !!saved?.startedAt || !!saved?.stoppedRun,
      finishedAt: saved?.finishedAt ?? null,
      tokens: typeof saved?.tokens === 'number' ? saved.tokens : null,
      reason: saved?.reason ?? null,
      resumeAfter: saved?.resumeAfter ?? null,
      // Voice picks up at the next unfinished paragraph without a session.
      canContinue: (!!saved?.session || def.kind === 'voice' || (def.kind === 'chapter' && saved?.rendered === true)) && (status === 'interrupted' || status === 'paused' || status === 'blocked'),
      // Never a render of the wrong length (BUG-097).
      canKeep: def.kind === 'chapter' && saved?.rendered === true && saved.renderPending !== true && saved.fixRun !== true && status === 'blocked' && !frameCountMismatch(saved.scan?.detail ?? ''),
      note: def.chapter ? inputs.chapterNote(def.chapter) : null,
      renderPending: def.kind === 'chapter' && saved?.renderPending === true,
      fixRun: def.kind === 'chapter' && saved?.fixRun === true,
      oldSources: def.kind === 'chapter' ? oldSources(saved) : null,
      fixes: (status === 'blocked' && !(def.kind === 'chapter' && saved?.rendered === true)) || (status === 'interrupted' && !saved?.startedAt && saved?.stoppedRun?.blocked)
        ? openFixes(def, saved)
        : [],
      costHint: costHint(def),
      progress: status === 'running' || status === 'stopping' ? progress.get(def.id) ?? null : null
    }
  })
}

const CURRENT_ORDER: PhaseStatus[] = ['running', 'stopping', 'queued', 'blocked', 'interrupted', 'waiting-approval', 'paused']

/** The phase that best says where the video is. */
export function currentPhase(views: PhaseView[]): PhaseView | null {
  for (const status of CURRENT_ORDER) {
    const found = views.find((view) => view.status === status)
    if (found) return found
  }
  return null
}

export function videoStatus(views: PhaseView[]): VideoStatus {
  const has = (...statuses: PhaseStatus[]): boolean => views.some((view) => statuses.includes(view.status))
  if (has('running', 'stopping', 'queued')) return 'running'
  if (has('blocked')) return 'blocked'
  if (has('waiting-approval')) return 'waiting'
  if (has('interrupted')) return 'stopped'
  if (has('paused')) return 'paused'
  if (views.find((view) => view.id === 'ending')?.status === 'done') return 'done'
  // What is next waits for the person: redo the old step, or keep it.
  if (views.some((view) => view.status === 'ready' && view.oldInputs.length > 0)) return 'held'
  return 'idle'
}

// ---- Redo and rewrite rounds ------------------------------------------------------------------------

/** Every phase that uses this one's output, directly or further down. Chapters also use Images. */
export function downstreamOf(defs: PhaseDef[], phaseId: string): string[] {
  const uses = (def: PhaseDef, id: string): boolean => def.needs.includes(id) || (id === 'images' && def.chapter !== null)
  const found = new Set<string>()
  const pending = [phaseId]
  while (pending.length) {
    const id = pending.shift()!
    for (const def of defs) {
      if (def.id !== phaseId && !found.has(def.id) && uses(def, id)) {
        found.add(def.id)
        pending.push(def.id)
      }
    }
  }
  return defs.map((def) => def.id).filter((id) => found.has(id))
}

/**
 * A redo is starting: every finished phase downstream is out of date and loses its approval. The
 * phase being redone loses its own approval too, since what was approved is about to change.
 */
export function markRedo(project: ProjectFile, defs: PhaseDef[], phaseId: string): void {
  const own = defs.find((def) => def.id === phaseId)
  if (own?.approval) project.approvals[own.approval] = null
  for (const id of downstreamOf(defs, phaseId)) {
    const saved = project.phases[id]
    if (saved?.status !== 'done') continue
    markOutOfDate(saved)
    const approval = defs.find((def) => def.id === id)?.approval
    if (approval) project.approvals[approval] = null
  }
}

/**
 * Why a fact-check result can't be used, or null when it can (BUG-089): its summary must give the
 * counts needsRewrite reads as numbers, so "unreadable" never passes as "nothing unsupported".
 */
export function factcheckSummaryProblem(factcheck: unknown): string | null {
  const summary = factcheck && typeof factcheck === 'object' ? (factcheck as { summary?: unknown }).summary : null
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return 'script/factcheck.json has no summary of the claims it checked.'
  for (const key of ['partly', 'unsupported', 'contradicted']) {
    const value = (summary as Record<string, unknown>)[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return `script/factcheck.json doesn’t give the number of ${key} claims.`
  }
  return null
}

/**
 * A redo is starting (BUG-085): a later phase that is part-way (paused, interrupted or blocked) was
 * working from the old output, so it starts again from the beginning, out of date, instead of
 * carrying on and finishing as current. It is left stopped (interrupted), so nothing starts it by
 * itself; the person continues it when they're ready. Returns the phases reset.
 */
export function restartAfterRedo(project: ProjectFile, defs: PhaseDef[], phaseId: string): string[] {
  const label = defs.find((def) => def.id === phaseId)?.label ?? 'An earlier phase'
  return downstreamOf(defs, phaseId).filter((id) => {
    // Reset before and not run since: nothing is lost now, so nobody is told again (a second script edit).
    const again = alreadyReset(project.phases[id])
    return restartPartWay(project, defs, id, `${label} was redone, so this phase starts again from the beginning. Continue when you’re ready.`) && !again
  })
}

/** restartPartWay did this one before, and it hasn't run since. */
function alreadyReset(saved: PhaseState | undefined): boolean {
  return saved?.status === 'interrupted' && saved.outOfDate && !saved.startedAt && !saved.task
}

/** One phase that is part-way starts again from the beginning; false when it isn't part-way. */
function restartPartWay(project: ProjectFile, defs: PhaseDef[], id: string, reason: string): boolean {
  const saved = project.phases[id]
  if (!saved || (saved.status !== 'paused' && saved.status !== 'interrupted' && saved.status !== 'blocked')) return false
  // Reset before and not run since: the run before that is still the last one.
  if (saved.startedAt) saved.stoppedRun = { startedAt: saved.startedAt, task: saved.task ?? null, reason: saved.reason, blocked: saved.status === 'blocked' }
  Object.assign(saved, { status: 'interrupted', outOfDate: true, startedAt: null, finishedAt: null, task: null, session: null, rounds: 0, resumeAfter: null, reason, rendered: false })
  for (const key of ['scan', 'restoredRender', 'renderPending', 'fixRun', 'noRenderRuns', 'earlyPauses', 'blindRetries', 'redoPending', 'kept'] as const) delete saved[key]
  // Its task rows start again too, so nothing reads the old run's paused or blocked task as current.
  const def = defs.find((entry) => entry.id === id)
  for (const task of def?.tasks ?? []) {
    const state = project.tasks[task]
    if (!state) continue
    if (task === 'animate' && def?.chapter) {
      if (state.chapters?.[def.chapter]) state.chapters = { ...state.chapters, [def.chapter]: { status: 'pending' } }
    } else if (state.status !== 'done') state.status = 'pending'
  }
  return true
}

/**
 * The person picked other music and BridgeClip couldn't put it in the finished video itself: Review makes the
 * video again, from the new plan. One that is part-way starts again, so it doesn't finish with the old mix.
 */
export function reviewForNewMusic(project: ProjectFile, defs: PhaseDef[]): void {
  const review = project.phases.review
  if (!review) return
  if (review.status === 'done') markOutOfDate(review)
  else if (!restartPartWay(project, defs, 'review', 'You picked other music, so Review starts again from the beginning. Start it when you’re ready.')) return
  review.inputsChanged = true
  project.approvals.final = null
}

/**
 * Everything a redo of `phaseId` changes in project.json (BUG-084, BUG-085): finished later phases
 * are out of date and lose their approvals (markRedo), part-way ones start again, and every phase
 * marked either way is told on its next run that its inputs changed. Returns the phases reset.
 * `restart` is false for a phase's first run: nothing after it can have used output it never made.
 */
export function redoMarks(project: ProjectFile, defs: PhaseDef[], phaseId: string, restart = true): string[] {
  const later = downstreamOf(defs, phaseId)
  const marked = later.filter((id) => project.phases[id]?.status === 'done' || alreadyReset(project.phases[id]))
  markRedo(project, defs, phaseId)
  const reset = restart ? restartAfterRedo(project, defs, phaseId) : []
  for (const id of [...marked, ...reset]) {
    const saved = project.phases[id]
    if (saved) saved.inputsChanged = true
  }
  return reset
}

const PART_WAY: readonly SavedPhaseStatus[] = ['paused', 'interrupted', 'blocked']

/** Something after `phaseId` is finished or part-way, so a change to `phaseId` puts it out of date. */
export function usedByLater(project: ProjectFile, defs: PhaseDef[], phaseId: string): boolean {
  return downstreamOf(defs, phaseId).some((id) => {
    const status = project.phases[id]?.status
    return status === 'done' || (status !== undefined && PART_WAY.includes(status))
  })
}

/**
 * A later phase was made (or begun) before `changedAt`, when the file it was made from last changed, and nothing
 * has said so yet. One without a time counts, since it can't be shown to be newer. One the person kept after
 * that has been decided about, and one that never started has used nothing.
 */
export function madeBefore(project: ProjectFile, defs: PhaseDef[], phaseId: string, changedAt: number): boolean {
  return downstreamOf(defs, phaseId).some((id) => {
    const saved = project.phases[id]
    if (!saved || saved.outOfDate || (saved.kept && !(Date.parse(saved.keptAt ?? '') < changedAt))) return false
    if (saved.status !== 'done' && (!PART_WAY.includes(saved.status) || !saved.startedAt)) return false
    return !(Date.parse((saved.status === 'done' ? saved.finishedAt : saved.startedAt) ?? '') >= changedAt)
  })
}

/** `script/factcheck.json` `summary` asks for a rewrite when anything is not fully supported. */
export function needsRewrite(factcheck: unknown): boolean {
  const summary = factcheck && typeof factcheck === 'object' ? (factcheck as { summary?: unknown }).summary : null
  if (!summary || typeof summary !== 'object') return false
  const count = (key: string): number => {
    const value = (summary as Record<string, unknown>)[key]
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
  }
  return count('unsupported') + count('contradicted') + count('partly') > 0
}

/**
 * The task to run after `finished`, or null when the phase is done. Script runs script, then
 * factcheck, then up to two rewrite rounds of script and factcheck again.
 */
export function nextTask(def: PhaseDef, finished: SkillTask, rounds: number, factcheck: unknown): { task: SkillTask; rounds: number } | null {
  if (def.id === 'script') {
    if (finished === 'script') return { task: 'factcheck', rounds }
    if (finished === 'factcheck' && rounds < MAX_REWRITE_ROUNDS && needsRewrite(factcheck)) return { task: 'script', rounds: rounds + 1 }
    return null
  }
  const index = def.tasks.indexOf(finished)
  const next = index >= 0 ? def.tasks[index + 1] : undefined
  return next ? { task: next, rounds } : null
}
