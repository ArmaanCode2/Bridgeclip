import { app } from 'electron'
import { closeSync, existsSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { isAbsolute, join } from 'path'
import { randomUUID } from 'crypto'
import { decodeSecret, encodeSecret, type PersistedSecret } from '../settings-store'
import {
  CLAUDE_AT_ONCE, DEFAULT_QWEN, LONGFORM_EFFORTS, LONGFORM_TASKS, LONGFORM_TASK_INFO, MODEL_NAME, defaultTaskChoice,
  type LongformAccountLabel, type LongformQwenSettings, type LongformSettingsUpdate, type LongformSettingsView,
  type LongformTaskChoice, type LongformTaskId
} from '../../shared/longform'
import { AGY_LIMIT_DEFAULTS, stricterAgyLimits, type AgyLimits } from '../../shared/longform-videos'

/**
 * Long-form's own settings, in their own file (`<userData>/longform/settings.json`). Nothing here
 * is read or written by Clips, and Clips' settings.json is never touched. The Freesound key is
 * encrypted with the same safeStorage helpers as Clips' keys and never leaves main.
 */

const VERSION = 1
const MAX_LABELS = 10
const FREESOUND_KEY = /^[A-Za-z0-9]{16,128}$/
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/

export interface LongformSettings {
  storageFolder: string
  agyLimits: AgyLimits
  claudeAtOnce: number
  easyOnPc: boolean
  extraUsage: boolean
  tasks: Record<LongformTaskId, LongformTaskChoice>
  qwen: LongformQwenSettings
  freesoundKey: string
  freesoundKeyUnreadable: boolean
  accountLabels: LongformAccountLabel[]
}

interface PersistedLongformSettings extends Omit<LongformSettings, 'freesoundKey' | 'freesoundKeyUnreadable'> {
  version: number
  freesoundKey: PersistedSecret
}

/** Raw saved secret kept verbatim when the OS keychain fails to decrypt it, so unrelated saves never drop it. */
let unreadableFreesoundKey: PersistedSecret | null = null

export function longformDataFolder(): string {
  const folder = join(app.getPath('userData'), 'longform')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  return folder
}

function settingsPath(): string {
  return join(longformDataFolder(), 'settings.json')
}

function defaultTasks(): Record<LongformTaskId, LongformTaskChoice> {
  return Object.fromEntries(LONGFORM_TASKS.map((task) => [task, defaultTaskChoice(task)])) as Record<LongformTaskId, LongformTaskChoice>
}

/** ARMAAN_LONGFORM_ROOT and QWEN_TTS_DIR fill in the first values, as in a hand run. */
function defaults(): LongformSettings {
  const fromEnv = (name: string): string => {
    const value = process.env[name]
    return value && isAbsolute(value) ? value : ''
  }
  return { storageFolder: fromEnv('ARMAAN_LONGFORM_ROOT'), agyLimits: { ...AGY_LIMIT_DEFAULTS }, claudeAtOnce: CLAUDE_AT_ONCE.default, easyOnPc: false, extraUsage: false, tasks: defaultTasks(), qwen: { ...DEFAULT_QWEN, dir: fromEnv('QWEN_TTS_DIR') }, freesoundKey: '', freesoundKeyUnreadable: false, accountLabels: [] }
}

function checkedClaudeAtOnce(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= CLAUDE_AT_ONCE.min && raw <= CLAUDE_AT_ONCE.max ? raw : null
}

/** One task's choice, or null when it is not one this task allows. Videos use the same rules. */
export function checkedChoice(task: LongformTaskId, raw: unknown): LongformTaskChoice | null {
  if (!raw || typeof raw !== 'object') return null
  const { provider, model, effort } = raw as Record<string, unknown>
  const info = LONGFORM_TASK_INFO.find((entry) => entry.id === task)!
  if (typeof provider !== 'string' || !info.providers.includes(provider as LongformTaskChoice['provider'])) return null
  if (typeof model !== 'string' || !MODEL_NAME.test(model)) return null
  if (typeof effort !== 'string' || !LONGFORM_EFFORTS.includes(effort as LongformTaskChoice['effort'])) return null
  return { provider: provider as LongformTaskChoice['provider'], model, effort: effort as LongformTaskChoice['effort'] }
}

function checkedQwen(raw: unknown, fallback: LongformQwenSettings): LongformQwenSettings {
  if (!raw || typeof raw !== 'object') return fallback
  const value = raw as Record<string, unknown>
  const path = (key: 'dir' | 'python'): string => (typeof value[key] === 'string' && (value[key] === '' || isAbsolute(value[key] as string)) ? value[key] as string : fallback[key])
  const name = (key: 'designModel' | 'baseModel'): string => (typeof value[key] === 'string' && MODEL_NAME.test(value[key] as string) ? value[key] as string : fallback[key])
  const speed = typeof value.speed === 'number' && value.speed >= 0.5 && value.speed <= 2 ? value.speed : fallback.speed
  return { dir: path('dir'), python: path('python'), designModel: name('designModel'), baseModel: name('baseModel'), speed }
}

function checkedLabels(raw: unknown): LongformAccountLabel[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((entry): entry is LongformAccountLabel => !!entry && typeof entry === 'object'
    && typeof entry.email === 'string' && EMAIL.test(entry.email) && typeof entry.label === 'string' && entry.label.trim().length > 0 && entry.label.length <= 40)
    .slice(0, MAX_LABELS)
}

export function loadLongformSettings(): LongformSettings {
  const base = defaults()
  const path = settingsPath()
  if (!existsSync(path)) {
    unreadableFreesoundKey = null
    return base
  }
  let raw: Record<string, unknown>
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    raw = parsed as Record<string, unknown>
  } catch (error) {
    unreadableFreesoundKey = null
    throw new Error('Could not read the Long-form settings. The file was kept for recovery.', { cause: error })
  }
  const tasks = defaultTasks()
  const savedTasks = raw.tasks && typeof raw.tasks === 'object' ? raw.tasks as Record<string, unknown> : {}
  for (const task of LONGFORM_TASKS) tasks[task] = checkedChoice(task, savedTasks[task]) ?? tasks[task]
  let freesoundKey = ''
  let freesoundKeyUnreadable = false
  try {
    freesoundKey = decodeSecret(raw.freesoundKey).value
    unreadableFreesoundKey = null
  } catch {
    unreadableFreesoundKey = raw.freesoundKey as PersistedSecret
    freesoundKeyUnreadable = true
  }
  return {
    storageFolder: typeof raw.storageFolder === 'string' && (raw.storageFolder === '' || isAbsolute(raw.storageFolder)) ? raw.storageFolder : base.storageFolder,
    agyLimits: stricterAgyLimits(raw.agyLimits && typeof raw.agyLimits === 'object' ? raw.agyLimits as Partial<AgyLimits> : {}),
    claudeAtOnce: checkedClaudeAtOnce(raw.claudeAtOnce) ?? base.claudeAtOnce,
    easyOnPc: raw.easyOnPc === true,
    extraUsage: raw.extraUsage === true,
    tasks,
    qwen: checkedQwen(raw.qwen, base.qwen),
    freesoundKey,
    freesoundKeyUnreadable,
    accountLabels: checkedLabels(raw.accountLabels)
  }
}

function writeLongformSettings(settings: LongformSettings, { replaceFreesoundKey = false }: { replaceFreesoundKey?: boolean } = {}): void {
  const path = settingsPath()
  const temp = `${path}.${randomUUID()}.tmp`
  const { freesoundKeyUnreadable: _ignored, ...rest } = settings
  void _ignored
  const secret: PersistedSecret = !replaceFreesoundKey && settings.freesoundKeyUnreadable && unreadableFreesoundKey !== null
    ? unreadableFreesoundKey
    : encodeSecret(settings.freesoundKey)
  const persisted: PersistedLongformSettings = { version: VERSION, ...rest, freesoundKey: secret }
  let fd: number | undefined
  try {
    fd = openSync(temp, 'wx', 0o600)
    writeFileSync(fd, JSON.stringify(persisted, null, 2), { encoding: 'utf-8' })
    fchmodSync(fd, 0o600)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temp, path)
    if (replaceFreesoundKey) {
      unreadableFreesoundKey = null
      settings.freesoundKeyUnreadable = false
    }
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (existsSync(temp)) unlinkSync(temp)
  }
}

export function longformSettingsView(settings: LongformSettings = loadLongformSettings()): LongformSettingsView {
  return {
    storageFolder: settings.storageFolder,
    agyLimits: settings.agyLimits,
    claudeAtOnce: settings.claudeAtOnce,
    easyOnPc: settings.easyOnPc,
    extraUsage: settings.extraUsage,
    tasks: settings.tasks,
    qwen: settings.qwen,
    freesoundKeySaved: settings.freesoundKey.length > 0,
    freesoundKeyUnreadable: settings.freesoundKeyUnreadable,
    accountLabels: settings.accountLabels
  }
}

/** Task choices and Qwen fields from the renderer. A value a task doesn't allow is refused, not dropped. */
export function updateLongformSettings(update: unknown): LongformSettingsView {
  if (!update || typeof update !== 'object') throw new Error('Invalid Long-form settings')
  const { tasks, qwen, agyLimits, claudeAtOnce, easyOnPc, extraUsage } = update as LongformSettingsUpdate
  const settings = loadLongformSettings()
  if (tasks !== undefined) {
    if (!tasks || typeof tasks !== 'object') throw new Error('Invalid task settings')
    for (const [task, choice] of Object.entries(tasks)) {
      if (!LONGFORM_TASKS.includes(task as LongformTaskId)) throw new Error('Unknown task')
      const checked = checkedChoice(task as LongformTaskId, choice)
      if (!checked) throw new Error('That model, provider or effort is not allowed for this task.')
      settings.tasks[task as LongformTaskId] = checked
    }
  }
  if (qwen !== undefined) {
    if (!qwen || typeof qwen !== 'object') throw new Error('Invalid voice settings')
    // Folders change only through the folder picker.
    const rest: Partial<LongformQwenSettings> = { ...(qwen as Partial<LongformQwenSettings>) }
    delete rest.dir
    delete rest.python
    const next = checkedQwen({ ...settings.qwen, ...rest }, settings.qwen)
    if (rest.designModel !== undefined && next.designModel !== rest.designModel) throw new Error('Enter a model folder name, such as Qwen3-TTS-12Hz-1.7B-Base.')
    if (rest.baseModel !== undefined && next.baseModel !== rest.baseModel) throw new Error('Enter a model folder name, such as Qwen3-TTS-12Hz-1.7B-Base.')
    if (rest.speed !== undefined && next.speed !== rest.speed) throw new Error('Speed must be between 0.5 and 2.')
    settings.qwen = next
  }
  if (agyLimits !== undefined) {
    if (!agyLimits || typeof agyLimits !== 'object') throw new Error('Invalid agy limits')
    // Only stricter than the defaults: a looser value falls back to the default.
    settings.agyLimits = stricterAgyLimits({ ...settings.agyLimits, ...agyLimits })
  }
  if (claudeAtOnce !== undefined) {
    const checked = checkedClaudeAtOnce(claudeAtOnce)
    if (checked === null) throw new Error(`Choose a number from ${CLAUDE_AT_ONCE.min} to ${CLAUDE_AT_ONCE.max}.`)
    settings.claudeAtOnce = checked
  }
  if (easyOnPc !== undefined) {
    if (typeof easyOnPc !== 'boolean') throw new Error('Invalid setting')
    settings.easyOnPc = easyOnPc
  }
  if (extraUsage !== undefined) {
    if (typeof extraUsage !== 'boolean') throw new Error('Invalid setting')
    settings.extraUsage = extraUsage
  }
  writeLongformSettings(settings)
  return longformSettingsView(settings)
}

/** Called by main after the folder picker; the renderer never sends a path. */
export function setLongformFolder(which: 'storage' | 'qwen', folder: string): LongformSettingsView {
  if (!isAbsolute(folder)) throw new Error('Choose a folder with the folder picker')
  const settings = loadLongformSettings()
  if (which === 'storage') settings.storageFolder = folder
  else settings.qwen = { ...settings.qwen, dir: folder, python: '' }
  writeLongformSettings(settings)
  return longformSettingsView(settings)
}

export function setFreesoundKey(value: unknown): LongformSettingsView {
  const key = typeof value === 'string' ? value.trim() : ''
  if (key && !FREESOUND_KEY.test(key)) throw new Error('That doesn’t look like a Freesound API key. Copy it from freesound.org/home/app_new.')
  const settings = loadLongformSettings()
  settings.freesoundKey = key
  writeLongformSettings(settings, { replaceFreesoundKey: true })
  return longformSettingsView(settings)
}

/** For main-process code that calls Freesound (Phase 6). Never sent to the renderer or a task. */
export function freesoundKey(): string {
  return loadLongformSettings().freesoundKey
}

export function saveAccountLabel(email: unknown, label: unknown): LongformSettingsView {
  if (typeof email !== 'string' || !EMAIL.test(email)) throw new Error('Invalid account')
  const name = typeof label === 'string' ? label.trim() : ''
  if (!name || name.length > 40) throw new Error('Name the account in 1–40 characters, for example “Account A”.')
  const settings = loadLongformSettings()
  const others = settings.accountLabels.filter((entry) => entry.email.toLowerCase() !== email.toLowerCase())
  settings.accountLabels = [{ email, label: name }, ...others].slice(0, MAX_LABELS)
  writeLongformSettings(settings)
  return longformSettingsView(settings)
}

export function accountLabel(email: string | null, settings: LongformSettings = loadLongformSettings()): string | null {
  if (!email) return null
  return settings.accountLabels.find((entry) => entry.email.toLowerCase() === email.toLowerCase())?.label ?? null
}
