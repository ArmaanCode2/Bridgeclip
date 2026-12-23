import type { AgyLimits } from './longform-videos'

/**
 * Long-form mode: the tasks of the armaan-longform skill, their defaults and the shapes main and
 * the renderer exchange. Long-form keeps its own settings, separate from Clips (docs/LONGFORM_PLAN.md).
 */

export const LONGFORM_TASKS = [
  'planner', 'research', 'script', 'factcheck', 'style', 'storyboard', 'images', 'sound', 'animate', 'review', 'youtube'
] as const
export type LongformTaskId = (typeof LONGFORM_TASKS)[number]

/** Claude Code on the Claude plan, or Gemini through the Antigravity CLI (`agy`). */
export type LongformProvider = 'claude' | 'antigravity'
export const LONGFORM_PROVIDERS: readonly LongformProvider[] = ['claude', 'antigravity']
export const LONGFORM_PROVIDER_LABELS: Record<LongformProvider, string> = { claude: 'Claude', antigravity: 'Gemini (agy)' }

/** Both CLIs take `--effort` with these levels. */
export const LONGFORM_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type LongformEffort = (typeof LONGFORM_EFFORTS)[number]
export const LONGFORM_EFFORT_LABELS: Record<LongformEffort, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' }
/** The sample's xhigh subagents were 92% of the user's Claude usage. */
export const COSTLY_EFFORTS: readonly LongformEffort[] = ['xhigh', 'max']
export const DEFAULT_LONGFORM_EFFORT: LongformEffort = 'medium'

/** Claude Code maps each short name to the newest model of that family; any other id goes in "Other…". */
export const CLAUDE_MODEL_ALIASES = ['sonnet', 'opus', 'haiku', 'fable'] as const
export const CLAUDE_MODEL_LABELS: Record<(typeof CLAUDE_MODEL_ALIASES)[number], string> = { sonnet: 'Sonnet', opus: 'Opus', haiku: 'Haiku', fable: 'Fable' }
export const DEFAULT_CLAUDE_MODEL = 'sonnet'
export const DEFAULT_AGY_MODEL = 'gemini-3.8-flash-high'
/** Model names as Claude Code and agy print them: letters, digits and . _ - : [ ] only. */
export const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/

export interface LongformTaskInfo {
  id: LongformTaskId
  label: string
  /** The skill file the task follows, shown as small grey text. */
  skillFile: string
  /** Allowed providers, the default first. */
  providers: readonly LongformProvider[]
  costHint: string
}

/** Cost hints come from the sample run (Sonnet at xhigh); nothing at medium has been measured yet. */
export const LONGFORM_TASK_INFO: readonly LongformTaskInfo[] = [
  { id: 'planner', label: 'Planner (leader)', skillFile: 'SKILL.md', providers: ['claude'], costHint: 'Light: brief, angles and the final report' },
  { id: 'research', label: 'Researcher', skillFile: 'tasks/research.md', providers: ['antigravity', 'claude'], costHint: 'One agy run and a quote check, or 0.2–0.3 M tokens on Claude' },
  { id: 'script', label: 'Script writer', skillFile: 'tasks/script.md', providers: ['claude', 'antigravity'], costHint: 'About 0.2–0.7 M tokens' },
  { id: 'factcheck', label: 'Fact-checker', skillFile: 'tasks/factcheck.md', providers: ['antigravity', 'claude'], costHint: 'One agy run per round' },
  { id: 'style', label: 'Style', skillFile: 'tasks/style.md', providers: ['claude'], costHint: 'Only for a new style; uses the image quota' },
  { id: 'storyboard', label: 'Storyboard', skillFile: 'tasks/storyboard.md', providers: ['claude', 'antigravity'], costHint: 'About 0.2–0.4 M tokens' },
  { id: 'images', label: 'Image maker', skillFile: 'tasks/images.md', providers: ['claude'], costHint: 'About 0.23 M tokens per image run at xhigh; none when there is nothing to make' },
  { id: 'sound', label: 'Sound', skillFile: 'tasks/sound.md', providers: ['claude'], costHint: 'About 0.1–0.2 M tokens' },
  { id: 'animate', label: 'Animator', skillFile: 'tasks/animate.md', providers: ['claude'], costHint: 'About 0.3–1.2 M tokens per chapter at xhigh' },
  { id: 'review', label: 'Reviewer', skillFile: 'tasks/review.md', providers: ['claude'], costHint: 'About 0.1–0.4 M tokens' },
  { id: 'youtube', label: 'YouTube files', skillFile: 'tasks/youtube.md', providers: ['claude', 'antigravity'], costHint: 'Optional per video, off by default' }
]

export interface LongformTaskChoice {
  provider: LongformProvider
  model: string
  effort: LongformEffort
}

export function defaultTaskChoice(task: LongformTaskId): LongformTaskChoice {
  const info = LONGFORM_TASK_INFO.find((entry) => entry.id === task)!
  const provider = info.providers[0]
  return { provider, model: provider === 'claude' ? DEFAULT_CLAUDE_MODEL : DEFAULT_AGY_MODEL, effort: DEFAULT_LONGFORM_EFFORT }
}

export interface LongformQwenSettings {
  /** The Qwen3-TTS folder holding speak.py (QWEN_TTS_DIR). */
  dir: string
  /** Its Python; empty means `<dir>/venv/Scripts/python.exe` (or `bin/python`). */
  python: string
  designModel: string
  baseModel: string
  speed: number
}

export const DEFAULT_QWEN: LongformQwenSettings = {
  dir: '', python: '', designModel: 'Qwen3-TTS-12Hz-1.7B-VoiceDesign', baseModel: 'Qwen3-TTS-12Hz-1.7B-Base', speed: 1
}

export interface LongformAccountLabel {
  email: string
  label: string
}

/** How many Claude phases may run at once, over all videos. */
export const CLAUDE_AT_ONCE = { min: 1, max: 5, default: 5 } as const
/** Of those, the videos being animated or put together: they fill the computer, so this one is fixed. One with "Go easy on this PC". */
export const VIDEOS_MADE_AT_ONCE = 2

/** What the renderer sees. The Freesound key itself never leaves main. */
export interface LongformSettingsView {
  storageFolder: string
  /** The agy pacing rules; stricter than the defaults only. */
  agyLimits: AgyLimits
  /** CLAUDE_AT_ONCE */
  claudeAtOnce: number
  /** "Go easy on this PC": half the processor at most, one video made at a time, slower while the PC is hot. */
  easyOnPc: boolean
  /** Past the Claude plan's limit, steps go on with the paid extra usage of the person's Claude account. Off: they wait. */
  extraUsage: boolean
  tasks: Record<LongformTaskId, LongformTaskChoice>
  qwen: LongformQwenSettings
  freesoundKeySaved: boolean
  freesoundKeyUnreadable?: boolean
  accountLabels: LongformAccountLabel[]
}

/** The fields the renderer may change. The storage folder only changes through the folder picker. */
export interface LongformSettingsUpdate {
  tasks?: Partial<Record<LongformTaskId, LongformTaskChoice>>
  agyLimits?: Partial<AgyLimits>
  claudeAtOnce?: number
  easyOnPc?: boolean
  extraUsage?: boolean
  qwen?: Partial<LongformQwenSettings>
}

export interface LongformSkillCopy {
  dir: string
  version: string | null
  matches: boolean
}

export interface LongformSkillInfo {
  found: boolean
  dir: string
  version: string | null
  /** The copies agy reads, in ~/.gemini/skills and ~/.gemini/antigravity/skills. */
  copies: LongformSkillCopy[]
}

export interface LongformSkillCheck {
  ran: boolean
  lines: { level: 'READY' | 'LIMITED' | 'BLOCKED'; text: string }[]
  error: string | null
  copiesMatch: boolean
}

export interface AgyModel {
  id: string
  label: string
}

export interface AgyStatus {
  installed: boolean
  version: string | null
  /** null when it could not be read. */
  signedIn: boolean | null
  email: string | null
  /** The user's saved name for this account, or null for an account seen for the first time. */
  label: string | null
  models: AgyModel[]
  detail: string | null
  checkedAt: string
}

export type AgySignInStatus = 'idle' | 'waiting' | 'succeeded' | 'failed'

export interface AgyAccountAction {
  status: AgySignInStatus
  message: string | null
}

export interface QwenCheck {
  ok: boolean
  dir: string
  python: string | null
  speakScript: boolean
  detail: string
}
