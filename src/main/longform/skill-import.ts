import { createHash, randomUUID } from 'crypto'
import { cpSync, existsSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, statSync, type Stats } from 'fs'
import { basename, join } from 'path'
import { dialog, type BrowserWindow } from 'electron'
import { spawnCli } from '../assistant/cli-process'
import { getEnginePath, resolvePythonPath, runtimeEnvironment } from '../pipeline-runner'
import { loadSettings } from '../settings-store'
import { logger, errorSummary } from '../logger'
import { isWithinDirectory } from '../security'
import { readJson, writeJsonAtomic } from './json-file'
import { loadLongformSettings, longformDataFolder } from './settings'
import { anyStyleChatRunning } from './style-busy'
import { claudeSkillNames, skillFrontMatter } from './style-skills'
import { claudeNameAdvice, type SkillImportReview, type SkillNameSource, type StyleSkill } from '../../shared/longform-style-chat'

/**
 * Skills added from a zip in the Style workspace (docs/LONGFORM_NEXT_PLAN.md Phase 8). The engine's
 * skill_zip.py checks the zip and unpacks it into a staging folder; nothing in it runs. The person reads
 * SKILL.md and the file list, then Install copies it to <storage>/skills/<name>/ with skill.json, never
 * into ~/.claude/skills or the .gemini copies. Every style lists it (unticked); a chat that ticks it
 * gets a fresh copy in the style's .chat/skills/ before each message.
 */

/** The zip itself; skill_zip.py lets it unpack to 200 MB. Raised from 20 MB for skills with footage or fonts. */
const ZIP_MAX = 80 * 1024 * 1024
const SKILL_MD_MAX = 256 * 1024
const UNPACK_TIMEOUT_MS = 2 * 60 * 1000
/** As skill_zip.py checks it: a letter or digit first, as the Skills list's own check wants (BUG-126). */
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
/** Names Windows keeps for devices: no folder can have one. skill_zip.py renames them; this is the second line. */
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i
const NAME_SOURCES: readonly SkillNameSource[] = ['skillmd', 'folder', 'zip', 'default']
const STAGING_ID = /^[0-9a-f]{32}$/

interface Staged {
  dir: string
  name: string
  /** SKILL.md's own name, '' when it has none. */
  originalName: string
  nameSource: SkillNameSource
  zipName: string
  sha256: string
  /** The SKILL.md the person reviewed, as main read it from the staging folder. */
  skillMdSha: string
}

const staged = new Map<string, Staged>()

const stagingRoot = (): string => join(longformDataFolder(), 'skill-import')

/**
 * <storage>/skills, or an error when no storage folder is set or it is a link: through one, installing and
 * removing a skill would change another folder's, such as Claude Code's own (BUG-059).
 */
export function importedSkillsFolder(): string {
  const storage = loadLongformSettings().storageFolder
  if (!storage) throw new Error('Choose a storage folder in Long-form Settings first.')
  const root = join(storage, 'skills')
  if (lstatSync(root, { throwIfNoEntry: false }) && !isWithinDirectory(root, storage)) throw new Error('The skills folder in your storage folder is a link to somewhere else, so BridgeClip doesn’t use it. Make it a plain folder, then try again.')
  return root
}


/** `name`: the folder's name; `originalName`: SKILL.md's own name, when it has one (shorts plan Phase 1). Both absent in older records. */
interface SkillRecord { zipName: string; installedAt: string; sha256: string; allowScripts: boolean; name?: string; originalName?: string }

function readRecord(folder: string): SkillRecord | null {
  const raw = readJson(join(folder, 'skill.json'), 64 * 1024, folder) as Partial<SkillRecord> | null
  if (!raw || typeof raw !== 'object') return null
  return {
    zipName: typeof raw.zipName === 'string' ? raw.zipName.slice(0, 200) : '',
    installedAt: typeof raw.installedAt === 'string' ? raw.installedAt : '',
    sha256: typeof raw.sha256 === 'string' ? raw.sha256 : '',
    allowScripts: raw.allowScripts === true,
    ...(typeof raw.name === 'string' && NAME.test(raw.name) ? { name: raw.name } : {}),
    ...(typeof raw.originalName === 'string' && raw.originalName ? { originalName: raw.originalName.slice(0, 200) } : {})
  }
}

/** Why the skills folder isn't used, so no imported skill is listed; null when it is fine or not there yet. */
export function importedSkillsProblem(): string | null {
  if (!loadLongformSettings().storageFolder) return null
  try { importedSkillsFolder(); return null } catch (error) { return error instanceof Error ? error.message : String(error) }
}

/** The installed imported skills, for every style's Skills list. */
export function importedSkills(): StyleSkill[] {
  let root: string
  try { root = importedSkillsFolder() } catch { return [] }
  let names: string[] = []
  try { names = readdirSync(root).filter((name) => NAME.test(name)) } catch { return [] }
  return names.flatMap((name) => {
    const folder = join(root, name)
    try {
      if (!lstatSync(folder).isDirectory() || !isWithinDirectory(folder, root)) return []
    } catch {
      return []
    }
    // The folder's name is the skill's name: SKILL.md may say another (BridgeClip made a safe one from it).
    const meta = skillFrontMatter(join(folder, 'SKILL.md'), SKILL_MD_MAX)
    if (!meta) return []
    return [{ name, description: meta.description, source: 'imported' as const, bytes: meta.bytes, allowScripts: readRecord(folder)?.allowScripts === true }]
  }).sort((a, b) => a.name.localeCompare(b.name))
}

/** The folder of an imported skill, or an error. */
export function importedSkillFolder(name: unknown): string {
  if (typeof name !== 'string' || !NAME.test(name)) throw new Error('Invalid skill')
  const root = importedSkillsFolder()
  const folder = join(root, name)
  if (!existsSync(join(folder, 'SKILL.md')) || !isWithinDirectory(folder, root)) throw new Error('That skill is no longer installed.')
  return folder
}

function conflictOf(name: string): SkillImportReview['conflict'] {
  if (claudeSkillNames().has(name)) return 'claude'
  return importedSkills().some((skill) => skill.name === name) ? 'imported' : null
}

/** Runs the engine's skill_zip.py: its one JSON line, or null. */
async function unpack(zip: string, out: string): Promise<Record<string, unknown> | null> {
  const python = resolvePythonPath(getEnginePath(), loadSettings().pythonPath)
  const script = join(getEnginePath(), 'longform', 'skill_zip.py')
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(runtimeEnvironment())) if (typeof value === 'string') env[key] = value
  env.PYTHONIOENCODING = 'utf-8'
  env.PYTHONDONTWRITEBYTECODE = '1'
  // -I: the script reads untrusted data, so nothing from the folders around it is imported.
  const run = spawnCli({ command: python, prefixArgs: [], pathValue: env.PATH ?? '' }, ['-I', script, zip, out], { cwd: getEnginePath(), env })
  run.child.stdin?.end()
  const chunks: Buffer[] = []
  let stdoutBytes = 0
  run.child.stdout?.on('data', (chunk: Buffer) => {
    if (stdoutBytes < 2 * 1024 * 1024) {
      chunks.push(chunk)
      stdoutBytes += chunk.length
    }
  })
  const timer = setTimeout(() => run.stop(), UNPACK_TIMEOUT_MS)
  await run.exited
  clearTimeout(timer)
  const stdout = Buffer.concat(chunks).toString('utf8')
  try {
    const parsed = JSON.parse(stdout.trim().split(/\r?\n/).pop() ?? '') as unknown
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

function strings(value: unknown, max: number): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string').slice(0, max).map((entry) => entry.slice(0, 300)) : []
}

/** Leftover staging folders from a review that was never finished (BridgeClip closed meanwhile): at start and before each new zip. */
export function clearSkillImportStaging(): void {
  let names: string[] = []
  try { names = readdirSync(stagingRoot()) } catch { return }
  for (const name of names) {
    if (!STAGING_ID.test(name) || staged.has(name)) continue
    try {
      rmSync(join(stagingRoot(), name), { recursive: true, force: true })
    } catch (error) {
      logger.warn('longform.skill_import.not_cleared', errorSummary(error))
    }
  }
}

const sha256Of = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex')

/** Checks a zip and unpacks it for review. Exported for tests; the page goes through pickSkillZip. */
export async function stageSkillZip(zip: string): Promise<SkillImportReview> {
  const zipName = basename(zip).slice(0, 200)
  const refused = (problems: string[]): SkillImportReview => ({
    stagingId: null, zipName, name: null, description: '', skillMd: '', files: [], licence: null, scripts: [], conflict: null, problems,
    fixes: [], generatedSkillMd: false, nameSource: 'default', leftOut: []
  })
  const unreadable = 'The zip can’t be read. It may have been moved or deleted, or another program is using it.'
  let info: Stats
  try { info = statSync(zip) } catch { return refused([unreadable]) }
  if (!info.isFile()) return refused(['That isn’t a file.'])
  if (info.size > ZIP_MAX) return refused([`The zip is over ${ZIP_MAX / 1024 / 1024} MB.`])
  clearSkillImportStaging()
  const id = randomUUID().replace(/-/g, '')
  const dir = join(stagingRoot(), id)
  const result = await unpack(zip, join(dir, 'files'))
  if (!result || result.ok !== true) {
    rmSync(dir, { recursive: true, force: true })
    return refused(result ? strings(result.problems, 40) : ['BridgeClip couldn’t check the zip (its Python didn’t answer).'])
  }
  // What the person reviews is the SKILL.md as unpacked (or as BridgeClip wrote it), read here, not the checker's
  // own reading of the zip. The checker's name is the folder name; it only has to be a safe one.
  const skillFile = join(dir, 'files', 'SKILL.md')
  const meta = skillFrontMatter(skillFile, SKILL_MD_MAX)
  const name = typeof result.name === 'string' && NAME.test(result.name) && !DEVICE_NAME.test(result.name) && meta ? result.name : null
  if (!name) {
    rmSync(dir, { recursive: true, force: true })
    return refused(['BridgeClip couldn\u2019t name this skill or read its SKILL.md.'])
  }
  const skillMd = readFileSync(skillFile, 'utf8').replace(/^\uFEFF/, '')
  const originalName = typeof result.originalName === 'string' ? result.originalName.slice(0, 200) : ''
  const nameSource = NAME_SOURCES.find((source) => source === result.nameSource) ?? 'default'
  let sha256: string
  try {
    sha256 = sha256Of(zip)
  } catch {
    rmSync(dir, { recursive: true, force: true })
    return refused([unreadable])
  }
  staged.set(id, { dir, name, originalName, nameSource, zipName, sha256, skillMdSha: sha256Of(skillFile) })
  // 501: the checker's 500 files, plus a SKILL.md it wrote.
  const files = Array.isArray(result.files)
    ? result.files.filter((entry): entry is { path: string; size: number } => !!entry && typeof (entry as { path?: unknown }).path === 'string' && typeof (entry as { size?: unknown }).size === 'number').slice(0, 501)
    : []
  return {
    stagingId: id,
    zipName,
    name,
    description: meta?.description ?? '',
    skillMd,
    files,
    licence: typeof result.licence === 'string' ? result.licence.slice(0, 200) : null,
    scripts: strings(result.scripts, 500),
    conflict: conflictOf(name),
    problems: [],
    fixes: strings(result.fixes, 20),
    generatedSkillMd: result.generatedSkillMd === true,
    nameSource,
    leftOut: strings(result.leftOut, 500)
  }
}

/** Add skill from zip: main's own file picker (.zip only). Null when the picker was cancelled. */
export async function pickSkillZip(window: BrowserWindow | null): Promise<SkillImportReview | null> {
  if (!window) return null
  const picked = await dialog.showOpenDialog(window, { title: 'Add a skill from a zip', properties: ['openFile'], filters: [{ name: 'Skill zip', extensions: ['zip'] }] })
  if (picked.canceled || !picked.filePaths.length) return null
  return stageSkillZip(picked.filePaths[0])
}

function takeStaged(stagingId: unknown): Staged {
  if (typeof stagingId !== 'string' || !STAGING_ID.test(stagingId)) throw new Error('Invalid skill import')
  const entry = staged.get(stagingId)
  if (!entry || !existsSync(join(entry.dir, 'files', 'SKILL.md'))) throw new Error('That skill import is no longer waiting. Add the zip again.')
  return entry
}

/**
 * Installs a reviewed skill into <storage>/skills/<name>/. A name Claude Code's Skill tool answers to is
 * refused; one an imported skill uses needs `replace`. Not while a style chat reply runs: it may be
 * using the skill. The copy is made beside the old skill and swapped in, so a failed copy leaves the old
 * one; and its SKILL.md must still be the one the person reviewed.
 */
export function installSkillImport(stagingId: unknown, replace: unknown): StyleSkill[] {
  const entry = takeStaged(stagingId)
  const conflict = conflictOf(entry.name)
  if (conflict === 'claude') throw new Error(claudeNameAdvice(entry.name, entry.nameSource))
  if (conflict === 'imported' && replace !== true) throw new Error(`A skill named ${entry.name} is already imported. Confirm to replace it.`)
  if (anyStyleChatRunning()) throw new Error('A style chat reply is being written and may be using skills. Install once it has finished.')
  const root = importedSkillsFolder()
  const target = join(root, entry.name)
  // A link there is the person's own: it isn't listed as a skill, so nothing asked before replacing it.
  if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory() === false) throw new Error(`skills/${entry.name} is a link or a file, not a skill’s folder, so nothing was installed. Move it away, then try again.`)
  // Names starting with "." aren't skill names, so the skills list never shows these two.
  const incoming = join(root, `.${entry.name}.new-${stagingId as string}`)
  const outgoing = join(root, `.${entry.name}.old-${stagingId as string}`)
  try {
    cpSync(join(entry.dir, 'files'), incoming, { recursive: true, dereference: false, errorOnExist: false })
    if (sha256Of(join(incoming, 'SKILL.md')) !== entry.skillMdSha) throw new Error('The skill changed after you reviewed it. Add the zip again.')
    writeJsonAtomic(join(incoming, 'skill.json'), {
      zipName: entry.zipName, installedAt: new Date().toISOString(), sha256: entry.sha256, allowScripts: false, name: entry.name,
      ...(entry.originalName ? { originalName: entry.originalName } : {})
    } satisfies SkillRecord)
    if (existsSync(target)) renameSync(target, outgoing)
    try {
      renameSync(incoming, target)
    } catch (error) {
      if (existsSync(outgoing)) renameSync(outgoing, target)
      throw error
    }
  } finally {
    rmSync(incoming, { recursive: true, force: true })
    // The old copy goes only once a skill stands in its place.
    if (existsSync(target)) rmSync(outgoing, { recursive: true, force: true })
  }
  rmSync(entry.dir, { recursive: true, force: true })
  staged.delete(stagingId as string)
  logger.info('longform.skill_import.installed', { replaced: conflict === 'imported' })
  return importedSkills()
}

export function cancelSkillImport(stagingId: unknown): void {
  if (typeof stagingId !== 'string' || !STAGING_ID.test(stagingId)) return
  const entry = staged.get(stagingId)
  staged.delete(stagingId)
  try {
    rmSync(entry?.dir ?? join(stagingRoot(), stagingId), { recursive: true, force: true })
  } catch (error) {
    logger.warn('longform.skill_import.not_cleared', errorSummary(error))
  }
}

/** Remove skill: its folder goes. Styles that ticked it show it as missing and leave it out. */
export function removeImportedSkill(name: unknown): StyleSkill[] {
  const folder = importedSkillFolder(name)
  if (anyStyleChatRunning()) throw new Error('A style chat reply is being written and may be using this skill. Remove it once it has finished.')
  rmSync(folder, { recursive: true, force: true })
  return importedSkills()
}

/** Allow scripts: the chat is told it may run the skill's scripts (a rule it follows, not a lock). */
export function setImportedSkillScripts(name: unknown, allow: unknown): StyleSkill[] {
  const folder = importedSkillFolder(name)
  if (anyStyleChatRunning()) throw new Error('A style chat reply is being written. Change Allow scripts once it has finished.')
  const record = readRecord(folder) ?? { zipName: '', installedAt: '', sha256: '', allowScripts: false }
  writeJsonAtomic(join(folder, 'skill.json'), { ...record, allowScripts: allow === true })
  return importedSkills()
}
