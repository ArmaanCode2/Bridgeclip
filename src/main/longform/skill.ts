import { execFile } from 'child_process'
import { existsSync, readFileSync, realpathSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { shell } from 'electron'
import { cliEnvironment } from '../assistant/cli-process'
import { isWithinDirectory } from '../security'
import { LONGFORM_TASK_INFO, type LongformSkillCheck, type LongformSkillInfo, type LongformTaskId } from '../../shared/longform'
import { shortsSkillProblemOf } from '../../shared/longform-videos'
import type { LongformSettings } from './settings'
import { qwenPython } from './qwen'

/**
 * The armaan-longform skill: where it is, its version, the two copies agy reads, and its own
 * read-only preflight script. Long-form tasks follow this skill; the app only starts them.
 */

const SKILL_NAME = 'armaan-longform'
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/
const PREFLIGHT_TIMEOUT_MS = 90_000

export function skillFolder(): string {
  return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'skills', SKILL_NAME)
}

function copyFolders(): string[] {
  const gemini = join(homedir(), '.gemini')
  return [join(gemini, 'skills', SKILL_NAME), join(gemini, 'antigravity', 'skills', SKILL_NAME)]
}

function readVersion(folder: string): string | null {
  try {
    const text = readFileSync(join(folder, 'VERSION'), 'utf8').trim()
    return VERSION_PATTERN.test(text) ? text : null
  } catch {
    return null
  }
}

export function skillInfo(): LongformSkillInfo {
  const dir = skillFolder()
  const found = existsSync(join(dir, 'SKILL.md'))
  const version = found ? readVersion(dir) : null
  return {
    found,
    dir,
    version,
    copies: copyFolders().map((copy) => {
      const copyVersion = readVersion(copy)
      return { dir: copy, version: copyVersion, matches: copyVersion !== null && copyVersion === version }
    })
  }
}

/** Why a vertical short (with captions or not) can't be made or run now, or null: shortsSkillProblemOf, on the skill as installed now. */
export function shortsSkillProblem(captions = false): string | null {
  return shortsSkillProblemOf(skillInfo(), captions)
}

export async function openSkillFolder(): Promise<boolean> {
  const dir = skillFolder()
  if (!existsSync(dir)) return false
  return (await shell.openPath(dir)) === ''
}

/** Opens one task's instructions in the default editor. Only files inside the skill folder. */
export async function openTaskFile(task: unknown): Promise<boolean> {
  const info = LONGFORM_TASK_INFO.find((entry) => entry.id === task as LongformTaskId)
  if (!info) throw new Error('Unknown task')
  const dir = skillFolder()
  const file = join(dir, info.skillFile)
  if (!existsSync(file) || !isWithinDirectory(file, dir)) return false
  return (await shell.openPath(realpathSync(file))) === ''
}

/** "- READY …", "- LIMITED …" and "- **BLOCKED** …" lines from the preflight's Verdicts section. */
export function parsePreflight(output: string): LongformSkillCheck['lines'] {
  const lines: LongformSkillCheck['lines'] = []
  for (const raw of output.split(/\r?\n/)) {
    const match = raw.match(/^-\s+(?:\*\*)?(READY|LIMITED|BLOCKED)(?:\*\*)?\s+(.+)$/)
    if (match) lines.push({ level: match[1] as 'READY' | 'LIMITED' | 'BLOCKED', text: match[2].replace(/`/g, '').trim().slice(0, 400) })
  }
  return lines
}

function runPython(command: string, args: string[], env: Record<string, string>, cwd: string): Promise<{ ok: boolean; missing: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { env, cwd, timeout: PREFLIGHT_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => {
      const code = (error as NodeJS.ErrnoException | null)?.code
      resolve({ ok: !error || String(stdout).includes('## Verdicts'), missing: code === 'ENOENT', stdout: String(stdout ?? '') })
    })
  })
}

/**
 * Runs the skill's preflight.py with the Long-form folders the app uses. The Freesound key is never
 * passed: when the app holds one, the preflight's "key unset" line is replaced by what is true.
 */
export async function checkSkills(settings: LongformSettings): Promise<LongformSkillCheck> {
  const info = skillInfo()
  const copiesMatch = info.copies.every((copy) => copy.matches)
  const script = join(info.dir, 'scripts', 'preflight.py')
  if (!info.found || !existsSync(script)) {
    return { ran: false, lines: [], error: 'armaan-longform skill not found', copiesMatch }
  }
  const extra: Record<string, string> = { PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' }
  if (settings.storageFolder) extra.ARMAAN_LONGFORM_ROOT = settings.storageFolder
  if (settings.qwen.dir) extra.QWEN_TTS_DIR = settings.qwen.dir
  const qwenPy = qwenPython(settings.qwen)
  if (qwenPy) extra.QWEN_TTS_PYTHON = qwenPy
  const env = cliEnvironment(process.env.PATH ?? '', extra)
  const cwd = settings.storageFolder && existsSync(settings.storageFolder) ? settings.storageFolder : homedir()
  const candidates: [string, string[]][] = process.platform === 'win32'
    ? [['python', [script]], ['py', ['-3', script]], ['python3', [script]]]
    : [['python3', [script]], ['python', [script]]]
  for (const [command, args] of candidates) {
    const result = await runPython(command, args, env, cwd)
    if (result.missing) continue
    if (!result.ok) return { ran: false, lines: [], error: 'The skill’s check did not finish. Run scripts/preflight.py in a terminal to see why.', copiesMatch }
    let lines = parsePreflight(result.stdout)
    if (settings.freesoundKey) {
      lines = lines.filter((line) => !line.text.includes('FREESOUND_API_KEY'))
      lines.push({ level: 'READY', text: 'sound effects: Freesound key saved in BridgeClip.' })
    } else if (settings.freesoundKeyUnreadable) {
      lines = lines.filter((line) => !line.text.includes('FREESOUND_API_KEY'))
      lines.push({ level: 'LIMITED', text: 'sound effects: the saved Freesound key could not be unlocked. Unlock your keychain, or replace or remove it in Long-form Settings → Freesound.' })
    }
    if (!copiesMatch) {
      lines.push({ level: 'LIMITED', text: 'agy tasks: the skill copies in ~/.gemini have a different VERSION. Copy the skill folder there again.' })
    }
    return { ran: true, lines, error: null, copiesMatch }
  }
  return { ran: false, lines: [], error: 'Python was not found. Install Python 3 and make sure “python” runs in a terminal.', copiesMatch }
}
