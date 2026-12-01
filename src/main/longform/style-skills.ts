import { lstatSync, readdirSync, readFileSync, statSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { readJson } from './json-file'
import type { StyleSkill } from '../../shared/longform-style-chat'

/**
 * The skills Claude Code has for this user, for "Skills for this style" (docs/LONGFORM_NEXT_PLAN.md
 * Phase 3): `~/.claude/skills/*` and the skills of enabled plugins, named as the Skill tool takes them.
 * Read-only: BridgeClip never installs, edits or removes a skill.
 */

const MAX_SKILLS = 300
const MAX_SKILL_BYTES = 512 * 1024
const SKILL_NAME = /^[A-Za-z0-9][\w.-]{0,63}(:[A-Za-z0-9][\w.-]{0,63})?$/
/** The pipeline's own skill: the style chat already follows its style-chat task. */
const OWN = 'armaan-longform'

function claudeFolder(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
}

/**
 * name and description from a SKILL.md's front matter. A YAML block value (`description: >-` and the
 * indented lines under it) is joined into one line. Also read for skills imported from a zip (Phase 8).
 */
export function skillFrontMatter(file: string, maxBytes = MAX_SKILL_BYTES): { name: string | null; description: string; bytes: number } | null {
  try {
    const info = lstatSync(file)
    if (!info.isFile() || info.size > maxBytes) return null
    // \s also matches a byte-order mark, so a SKILL.md saved with one still reads.
    const text = readFileSync(file, 'utf8').replace(/^\s+/, '')
    const lines = (/^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '').split(/\r?\n/)
    const field = (key: string): string | null => {
      const at = lines.findIndex((line) => line.startsWith(`${key}:`))
      if (at < 0) return null
      const value = lines[at].slice(key.length + 1).trim()
      if (!/^[>|][-+]?$/.test(value)) return value ? value.replace(/^["']|["']$/g, '') : null
      const block: string[] = []
      for (const line of lines.slice(at + 1)) {
        if (line.trim() && !/^\s/.test(line)) break
        if (line.trim()) block.push(line.trim())
      }
      return block.join(' ') || null
    }
    return { name: field('name'), description: (field('description') ?? '').slice(0, 400), bytes: info.size }
  } catch {
    return null
  }
}

/** Each `<folder>/<skill>/SKILL.md`, as [folder name, front matter]. */
function skillsIn(folder: string, limit: number): { dir: string; meta: NonNullable<ReturnType<typeof skillFrontMatter>> }[] {
  let names: string[] = []
  // A linked skill folder counts too (skills shared from another tool are often installed as links).
  const isFolder = (name: string): boolean => {
    try { return statSync(join(folder, name)).isDirectory() } catch { return false }
  }
  try { names = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory() || (entry.isSymbolicLink() && isFolder(entry.name))).map((entry) => entry.name) } catch { return [] }
  return names.slice(0, limit).flatMap((dir) => {
    const meta = skillFrontMatter(join(folder, dir, 'SKILL.md'))
    return meta ? [{ dir, meta }] : []
  })
}

export function installedSkills(): StyleSkill[] {
  return claudeSkills(MAX_SKILLS).slice(0, MAX_SKILLS)
}

/**
 * Every name Claude Code's Skill tool may answer to, lowercased and without the list's cap: its own
 * skills (folder and name), armaan-longform, and each plugin skill as `plugin:name` and bare. A skill
 * imported from a zip may not take one (Phase 8).
 */
export function claudeSkillNames(): Set<string> {
  const names = new Set<string>([OWN])
  for (const skill of claudeSkills(Infinity)) {
    names.add(skill.name.toLowerCase())
    if (skill.source === 'plugin') names.add(skill.name.slice(skill.name.indexOf(':') + 1).toLowerCase())
  }
  for (const { dir } of skillsIn(join(claudeFolder(), 'skills'), Infinity)) names.add(dir.toLowerCase())
  return names
}

function claudeSkills(limit: number): StyleSkill[] {
  const root = claudeFolder()
  const skills: StyleSkill[] = []
  for (const { dir, meta } of skillsIn(join(root, 'skills'), limit)) {
    const name = meta.name ?? dir
    if (name === OWN || !SKILL_NAME.test(name)) continue
    skills.push({ name, description: meta.description, source: 'user', bytes: meta.bytes })
  }
  // Enabled plugins, where Claude Code installed them.
  const settings = readJson(join(root, 'settings.json'), 2 * 1024 * 1024) as { enabledPlugins?: Record<string, unknown> } | null
  const installed = readJson(join(root, 'plugins', 'installed_plugins.json'), 4 * 1024 * 1024) as { plugins?: Record<string, unknown> } | null
  for (const [id, enabled] of Object.entries(settings?.enabledPlugins ?? {})) {
    if (enabled !== true) continue
    const records = installed?.plugins?.[id]
    const record = Array.isArray(records) ? records[0] as { installPath?: unknown } | undefined : undefined
    if (!record || typeof record.installPath !== 'string') continue
    const plugin = id.split('@')[0]
    for (const { dir, meta } of skillsIn(join(record.installPath, 'skills'), limit)) {
      const name = `${plugin}:${meta.name ?? dir}`
      if (SKILL_NAME.test(name) && !skills.some((skill) => skill.name === name)) skills.push({ name, description: meta.description, source: 'plugin', bytes: meta.bytes })
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name))
}

export function isSkillName(value: unknown): value is string {
  return typeof value === 'string' && SKILL_NAME.test(value)
}
