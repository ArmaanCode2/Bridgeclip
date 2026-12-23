import { lstatSync, mkdirSync } from 'fs'
import { join } from 'path'
import { cliEnvironment } from '../assistant/cli-process'
import { readJson } from './json-file'
import { readChapterNote, readNoteHistory } from './chapter-notes'
import { loadLongformSettings } from './settings'
import { qwenPython } from './qwen'
import { skillFolder } from './skill'
import type { LongformTaskChoice } from '../../shared/longform'
import type { SkillTask } from '../../shared/longform-videos'

/** What the Claude and agy task launchers share: the prompt, the environment, and reading the task's log. */

/** One agy run, as the gate and the Activity page see it. */
export interface AgyRunReport {
  conversationId: string | null
  images: number
  result: 'ok' | 'limit' | 'error'
  account: string | null
  startedAt: string
  endedAt: string
  detail: string | null
}

export interface TaskContext {
  videoId: string
  videoFolder: string
  storageFolder: string
  phaseId: string
  task: SkillTask
  chapter: string | null
  /** A chapter's fix run: the animate task applies `review/notes/<chapter>.json` and doesn't render. */
  fix?: boolean
  choice: LongformTaskChoice
  /** Continue: the Claude session to resume. */
  resumeSession: string | null
  /** Continue found the saved session gone, so this new session picks up from the files (BUG-021). */
  resumeLost?: boolean
  /** Apply style replaced the video's style since this phase last finished (Next plan, Phase 9). */
  styleRedo?: boolean
  /** A phase it was made from was redone since (BUG-085): make the work again, don't skip what exists. */
  inputsChanged?: boolean
  /** With inputsChanged, when making the work again began: files older than this are old, newer ones are kept (BUG-050). Null in the run that begins it. */
  remakeSince?: string | null
  /** The person started this phase again (Redo, Start over), so work that failed its checks is tried again (BUG-211). */
  startedOver?: boolean
  /** Continue: when this attempt at the phase began. A log it wrote as done before it was cut short still counts, if this run finds nothing left to do. */
  attemptSince?: string | null
  /** Stop. A Claude task ends at once; an agy run finishes first (only its time limit or the quit dialog ends it), the waits around it end. */
  signal: AbortSignal
  /** How long an agy run may take before it is ended (BUG-026); AGY_RUN_LIMIT_MS when not set. */
  agyRunLimitMs?: number
  /** How long to wait between the tries when agy gives no answer (BUG-319); AGY_CHECK_WAITS_MS when not set. */
  agyCheckWaitsMs?: readonly number[]
  /** True once BridgeClip is quitting, so a cut-short task says why. */
  quitting: () => boolean
  /** Claude really answered this run, so the plan's limit doesn't stand in the way. May be called many times. */
  onAnswer?: () => void
  /** The plan's limit is reached and the run goes on with paid extra usage, as Long-form Settings allows (BUG-248). */
  onExtraUsage?: () => void
  onSession: (sessionId: string) => void
  onTokens: (tokens: number) => void
  onConversation: (conversationId: string) => void
  onAccount: (account: string) => void
  /** `images` for an image run through BridgeClip's tool, `task` for the task's own agy run. */
  onAgyRun: (run: AgyRunReport, kind: 'task' | 'images') => void
}

export interface TaskOutcome {
  status: 'done' | 'paused' | 'blocked' | 'interrupted'
  reason: string | null
  resumeAfter: string | null
  /** Keep the Claude session, so Continue resumes it (the task was cut short). */
  keepSession: boolean
  /** Claude Code no longer has the session it was asked to resume, and the run did nothing (BUG-021). */
  sessionLost?: boolean
  /** resumeAfter is BridgeClip's guess (agy gave no reset time), not a time the provider gave (BUG-090). */
  resumeGuessed?: boolean
  /** This run wrote no log: an earlier one of the same attempt had finished the work already (finishedEarlier). */
  earlier?: boolean
  /** The Claude plan's usage limit stopped it: other Claude phases would only hit it too. */
  planLimit?: boolean
  /** When that limit resets (ms), if Claude Code said so. */
  limitResetsAt?: number
}

export const NO_LOG = 'The task ended without writing its log.'

export function outcome(status: TaskOutcome['status'], reason: string | null = null, resumeAfter: string | null = null, keepSession = false): TaskOutcome {
  return { status, reason, resumeAfter, keepSession }
}

export function interruptedOutcome(context: TaskContext): TaskOutcome {
  return outcome('interrupted', context.quitting() ? 'BridgeClip closed while this ran.' : 'Stopped by you.', null, true)
}

export function clip(text: string, max = 600): string {
  const single = text.replace(/\s+/g, ' ').trim()
  return single.length > max ? `${single.slice(0, max - 1)}…` : single
}

export function isoOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

/**
 * After Apply style (Next plan, Phase 9): what was made in the old style must be made again, not skipped
 * or rendered as it is. The task's own files would otherwise say it's done.
 */
const STYLE_REDO_DEFAULT = 'This video’s style was replaced since this phase last ran: style/ now holds the new style. Use it, not anything made for the old one.'

/** After a redo of an earlier phase (BUG-085): files from before were made from the old input. */
const INPUTS_CHANGED = 'An earlier phase changed since this phase’s files were made: make this phase’s work again from the current files. Before anything else, mark everything this phase made before as not done in its progress files (for images, assets/manifest.json), then make it again; a later continue then carries on with only what this run hasn’t remade.'
/** The same for a run that continues one. That run may have ended before it did anything, so the time decides, not the progress files. */
const inputsChangedSince = (since: string): string => `An earlier phase changed, so this phase’s work is being made again from the current files since ${since} (UTC). Every file this phase made before that time is old, even if a progress file marks it done: make it again. Keep what was made since.`
const STYLE_REDO: Partial<Record<SkillTask, string>> = {
  script: 'This video’s style was replaced since the script was written, and its characters changed: write for the characters in style/ now.',
  storyboard: 'This video’s style was replaced since the storyboard was made: plan it again for the style in style/ now (its characters and poses, palette and look). Nothing may name the old style’s characters, poses or colours.',
  images: 'This video’s style was replaced since these images were made: make every asset again in the style in style/ now. Don’t skip assets that assets/manifest.json marks done; they are in the old style.',
  animate: 'This video’s style was replaced since this chapter was made: rebuild the chapter in video/ for the style in style/ now (fonts, palette, characters, motion kit) before rendering. Rendering the old sources again changes nothing.'
}

/**
 * Two videos may each have a run going. Earlier runs ended every headless Chrome by name after a check, and
 * one served its pages on a fixed port. A bare `npx hyperframes` installs an update into the folder another
 * run may be rendering from; an exact version has a folder of its own.
 */
const OTHER_RUNS = 'Another video may be made on this computer at the same time. End only processes this run started, each by its process id, never by program name (no taskkill /IM, no Stop-Process on every Chrome, node or ffmpeg). Give a local server a free port, never a fixed one. Name HyperFrames’ exact version in every command, as in npx --yes hyperframes@<version>: the one in the chapter’s package.json, or the newest one when there is none yet.'

/**
 * The skill's task mode, exactly as the skill takes it. A chapter with a note gets
 * `note=notes/<chapter>.md`; a note that can't be read stops the task here, so it never runs without it.
 * A fix run gets `fix=review/notes/<chapter>.json`.
 */
export function taskPrompt(context: TaskContext, account: string | null): string {
  const skill = skillFolder()
  const parts = [`task=${context.task}`, `project=${context.videoFolder}`]
  if (context.chapter) parts.push(`chapter=${context.chapter}`)
  // A fix run follows the review notes only, so the chapter note stays out of it.
  const note = context.task === 'animate' && context.chapter && !context.fix && readChapterNote(context.videoFolder, context.chapter) ? `notes/${context.chapter}.md` : null
  if (note) parts.push(`note=${note}`)
  if (context.fix && context.task === 'animate' && context.chapter) parts.push(`fix=review/notes/${context.chapter}.json`)
  if (account) parts.push(`account=${account}`)
  let prompt = `Use the armaan-longform skill in task mode: ${parts.join(' ')}. Skill folder: ${skill}. Read ${join(skill, 'SKILL.md')} first. ${OTHER_RUNS}`
  if (context.styleRedo && !context.fix) prompt += ` ${STYLE_REDO[context.task] ?? STYLE_REDO_DEFAULT}`
  if (context.inputsChanged && !context.fix) prompt += ` ${context.remakeSince ? inputsChangedSince(context.remakeSince) : INPUTS_CHANGED}`
  if (context.resumeSession) prompt += ' You were stopped partway; continue from where the files show you got to.'
  else if (context.resumeLost) prompt += ' An earlier run of this task was stopped partway; continue from where the files show it got to.'
  if (context.resumeSession && note) prompt += ' Read the note again: it may have changed.'
  // A resumed session may still hold a note the person has since cleared.
  else if (context.resumeSession && context.task === 'animate' && context.chapter && readNoteHistory(context.videoFolder, context.chapter).length > 0) {
    prompt += ' This chapter has no note now: if you read one earlier, stop following it.'
  }
  return prompt
}

/**
 * The child's environment: temp files and the Python cache inside the video's `.work/`, the npm
 * cache shared in the storage folder, and the Qwen folder. Nothing else from BridgeClip's own
 * environment (cliEnvironment allowlists it, so no API keys).
 */
export function taskEnvironment(pathValue: string, context: Pick<TaskContext, 'videoFolder' | 'storageFolder'> & { task?: TaskContext['task'] }, extra: Record<string, string> = {}): Record<string, string> {
  const settings = loadLongformSettings()
  // Images may run beside another phase of its video, so its temporary files are kept apart.
  const temp = join(context.videoFolder, '.work', context.task === 'images' ? 'tmp-images' : 'tmp')
  const pycache = join(context.videoFolder, '.work', 'pycache')
  const npmCache = join(context.storageFolder, '.cache', 'npm')
  for (const folder of [temp, pycache, npmCache]) mkdirSync(folder, { recursive: true })
  const env: Record<string, string> = {
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    PYTHONPYCACHEPREFIX: pycache,
    npm_config_cache: npmCache,
    ARMAAN_LONGFORM_ROOT: context.storageFolder,
    PYTHONIOENCODING: 'utf-8'
  }
  // "Go easy on this PC": one render worker, and a slower start of the page isn't taken for a hang.
  if (settings.easyOnPc) Object.assign(env, { PRODUCER_MAX_WORKERS: '1', PRODUCER_PLAYER_READY_TIMEOUT_MS: '180000' })
  if (settings.qwen.dir) env.QWEN_TTS_DIR = settings.qwen.dir
  const python = qwenPython(settings.qwen)
  if (python) env.QWEN_TTS_PYTHON = python
  return cliEnvironment(pathValue, { ...env, ...extra })
}

/**
 * A run that continued an attempt and ended well without writing a log: the attempt may have been finished
 * already, its log written before it was cut short (the app closed, a stop). That is done, not blocked.
 */
export function finishedEarlier(context: TaskContext): TaskOutcome | null {
  const since = Date.parse(context.attemptSince ?? '')
  if (!Number.isFinite(since)) return null
  const log = readTaskLog(context, since)
  return log?.status === 'done' ? { ...log, earlier: true } : null
}

/**
 * `logs/<task>.json` as the task left it, read after it exits. A log older than this run is from
 * an earlier run and doesn't count. Animate reads its own chapter's entry. Null when the log is
 * missing, stale or still says running.
 */
/** This task's own part of its log as text, to tell whether a run wrote it; null when there is none. */
export function taskLogText(context: TaskContext): string | null {
  const raw = readJson(join(context.videoFolder, 'logs', `${context.task}.json`))
  const chapters = raw && typeof raw === 'object' ? (raw as { chapters?: unknown }).chapters : null
  const own = context.task === 'animate' && context.chapter ? (chapters && typeof chapters === 'object' ? (chapters as Record<string, unknown>)[context.chapter] : null) : raw
  return own ? JSON.stringify(own) : null
}

export function readTaskLog(context: TaskContext, sinceMs: number): TaskOutcome | null {
  const file = join(context.videoFolder, 'logs', `${context.task}.json`)
  try {
    // A little slack for file systems that store times coarsely.
    if (lstatSync(file).mtimeMs < sinceMs - 2000) return null
  } catch {
    return null
  }
  const raw = readJson(file)
  if (!raw || typeof raw !== 'object') return null
  let entry = raw as Record<string, unknown>
  if (context.task === 'animate' && context.chapter) {
    const chapters = entry.chapters && typeof entry.chapters === 'object' ? entry.chapters as Record<string, unknown> : {}
    const own = chapters[context.chapter]
    if (!own || typeof own !== 'object') return null
    entry = { reason: (raw as Record<string, unknown>).reason, ...own as Record<string, unknown> }
  }
  const reason = typeof entry.reason === 'string' && entry.reason.trim() ? clip(entry.reason) : null
  switch (entry.status) {
    case 'done':
      return outcome('done')
    case 'paused':
      return outcome('paused', reason ?? 'The task paused. Continue when you’re ready.', isoOrNull(entry.resumeAfter))
    case 'blocked':
      return outcome('blocked', reason ?? `The task stopped and needs you. Open logs/${context.task}.md to see why.`)
    default:
      return null
  }
}
