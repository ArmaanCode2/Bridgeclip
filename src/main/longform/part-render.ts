import { join } from 'path'
import { runSkillScript, skillScript } from './skill-script'

/**
 * Rendering a chapter again without rendering all of it (the skill's scripts/part_render.py): only the
 * shots whose sources changed since the last render, joined into that render on whole frames. Every
 * answer that isn't a clear yes means "render the whole chapter".
 */

const SCRIPT = 'part_render.py'
const PLAN_TIMEOUT_MS = 3 * 60 * 1000
const JOIN_TIMEOUT_MS = 10 * 60 * 1000
const MAX_PARTS = 40

export interface RenderPart {
  /** Frames of the chapter, `to` not included. */
  from: number
  to: number
  /** The same in seconds, written so HyperFrames lands on the frame. */
  start: string
  end: string
  shots: string[]
}

export interface PartPlan {
  parts: RenderPart[]
  /** All frames of the chapter, and the ones to render. */
  frames: number
  renderFrames: number
}

function lastJson(stdout: string): Record<string, unknown> | null {
  const line = stdout.trim().split(/\r?\n/).pop() ?? ''
  try {
    const value: unknown = JSON.parse(line)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
  } catch {
    return null
  }
}

function checkedPart(raw: unknown, frames: number): RenderPart | null {
  if (!raw || typeof raw !== 'object') return null
  const { from, to, shots } = raw as Record<string, unknown>
  if (typeof from !== 'number' || typeof to !== 'number' || !Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to <= from || to > frames) return null
  // The times are worked out here, from the checked frames, and never taken from the file's text.
  return { from, to, start: (from / 30).toFixed(6), end: (to / 30).toFixed(6), shots: Array.isArray(shots) ? shots.filter((shot): shot is string => typeof shot === 'string' && /^[\w-]{1,60}$/.test(shot)).slice(0, 60) : [] }
}

/** Reads the plan the script printed. Null unless it says parts, and every part is in order and inside the chapter. Exported for tests. */
export function readPlan(stdout: string): PartPlan | null {
  const value = lastJson(stdout)
  if (!value || value.mode !== 'parts' || !Array.isArray(value.parts) || value.parts.length === 0 || value.parts.length > MAX_PARTS) return null
  const frames = value.frames
  if (typeof frames !== 'number' || !Number.isInteger(frames) || frames <= 0) return null
  const parts: RenderPart[] = []
  for (const raw of value.parts as unknown[]) {
    const part = checkedPart(raw, frames)
    if (!part || (parts.length > 0 && part.from < parts[parts.length - 1].to)) return null
    parts.push(part)
  }
  return { parts, frames, renderFrames: parts.reduce((sum, part) => sum + part.to - part.from, 0) }
}

const chapterFolder = (videoFolder: string, chapter: string): string => join(videoFolder, 'video', chapter)

/** What to render again so that `render` matches the chapter's sources, or null for the whole chapter. */
export async function planParts(videoFolder: string, chapter: string, render: string, signal: AbortSignal): Promise<PartPlan | null> {
  if (!skillScript(SCRIPT)) return null
  const result = await runSkillScript(SCRIPT, ['plan', chapterFolder(videoFolder, chapter), render], { cwd: videoFolder, timeoutMs: PLAN_TIMEOUT_MS, signal })
  return result.problem || result.code !== 0 ? null : readPlan(result.stdout)
}

/**
 * Notes the sources a render is about to be made from. True when a render of exactly these sources began
 * before and never finished (the PC switched off, a stop), so its finished pieces can be used. A failure
 * only means the next render is a whole one.
 */
export async function noteSources(videoFolder: string, chapter: string, signal: AbortSignal): Promise<boolean> {
  if (!skillScript(SCRIPT)) return false
  const result = await runSkillScript(SCRIPT, ['snapshot', chapterFolder(videoFolder, chapter)], { cwd: videoFolder, timeoutMs: PLAN_TIMEOUT_MS, signal })
  return !result.problem && result.code === 0 && lastJson(result.stdout)?.continues === true
}

/** The noted sources were rendered into this file: the next render compares with them. */
export async function sourcesRendered(videoFolder: string, chapter: string, render: string): Promise<void> {
  if (!skillScript(SCRIPT)) return
  await runSkillScript(SCRIPT, ['done', chapterFolder(videoFolder, chapter), render], { cwd: videoFolder, timeoutMs: PLAN_TIMEOUT_MS })
}

/** Puts the rendered parts into the earlier render. Null when joined and checked, otherwise why not. */
export async function joinParts(videoFolder: string, earlier: string, output: string, parts: { part: RenderPart; file: string }[], signal: AbortSignal): Promise<string | null> {
  const args = ['join', earlier, output, ...parts.flatMap(({ part, file }) => ['--part', `${part.from}:${part.to}:${file}`])]
  const result = await runSkillScript(SCRIPT, args, { cwd: videoFolder, timeoutMs: JOIN_TIMEOUT_MS, signal })
  if (result.problem) return result.problem.detail
  const answer = lastJson(result.stdout)
  if (result.code === 0 && answer?.ok === true) return null
  return typeof answer?.why === 'string' ? answer.why.slice(0, 300) : 'the parts could not be joined'
}
