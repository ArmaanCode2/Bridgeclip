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

/** name and description from a SKILL.md's front matter (single-line values). */
function frontMatter(file: string): { name: string | null; description: string; bytes: number } | null {
  try {
    const info = lstatSync(file)
    if (!info.isFile() || info.size > MAX_SKILL_BYTES) return null
    const text = readFileSync(file, 'utf8')
    const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? ''
    const field = (key: string): string | null => {
      const match = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(block)
      return match ? match[1].trim().replace(/^["']|["']$/g, '') : null
    }
    return { name: field('name'), description: (field('description') ?? '').slice(0, 400), bytes: info.size }
  } catch {
    return null
  }
}

/** Each `<folder>/<skill>/SKILL.md`, as [folder name, front matter]. */
function skillsIn(folder: string): { dir: string; meta: NonNullable<ReturnType<typeof frontMatter>> }[] {
  let names: string[] = []
  // A linked skill folder counts too (skills shared from another tool are often installed as links).
  const isFolder = (name: string): boolean => {
    try { return statSync(join(folder, name)).isDirectory() } catch { return false }
  }
  try { names = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory() || (entry.isSymbolicLink() && isFolder(entry.name))).map((entry) => entry.name) } catch { return [] }
  return names.slice(0, MAX_SKILLS).flatMap((dir) => {
    const meta = frontMatter(join(folder, dir, 'SKILL.md'))
    return meta ? [{ dir, meta }] : []
  })
}

export function installedSkills(): StyleSkill[] {
  const root = claudeFolder()
  const skills: StyleSkill[] = []
  for (const { dir, meta } of skillsIn(join(root, 'skills'))) {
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
    for (const { dir, meta } of skillsIn(join(record.installPath, 'skills'))) {
      const name = `${plugin}:${meta.name ?? dir}`
      if (SKILL_NAME.test(name) && !skills.some((skill) => skill.name === name)) skills.push({ name, description: meta.description, source: 'plugin', bytes: meta.bytes })
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name)).slice(0, MAX_SKILLS)
}

export function isSkillName(value: unknown): value is string {
  return typeof value === 'string' && SKILL_NAME.test(value)
}
