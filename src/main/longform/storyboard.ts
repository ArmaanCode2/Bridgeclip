import { existsSync } from 'fs'
import { join } from 'path'
import { readJson } from './json-file'
import { findVideo, readProject } from './videos'
import type { StoryboardAsset, StoryboardChapter, StoryboardShot, StoryboardView } from '../../shared/longform-look'

/**
 * A video's storyboard (docs/LONGFORM_PLAN.md § 3 Phase 5): storyboard/storyboard.json and
 * assets.json as the storyboard task wrote them, read only. Both files are read tolerantly: a field
 * that is missing or the wrong type is left out and reported, never an error.
 */

export const MAX_LOOK_BYTES = 5 * 1024 * 1024
export const MAX_ASSETS = 300
const MAX_CHAPTERS = 60
const MAX_SHOTS = 1000
const MAX_ITEMS = 40
/** Ids that must be in assets.json. "code-…" ids are drawn in code. */
const ASSET_LAYER = /^(bg|char|prop|thumb)-/

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function cleanText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

function textOrNull(value: unknown, max: number): string | null {
  return cleanText(value, max) || null
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** A list of texts; a single text counts as a list of one. */
function textList(value: unknown, max: number): string[] {
  const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value.slice(0, MAX_ITEMS) : []
  return list.map((entry) => cleanText(entry, max)).filter(Boolean)
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

// ---- assets.json ------------------------------------------------------------------------------------------

/** assets.json in asset order. `exists` is false when the file isn't there, `readable` when it parsed as a list. */
export function loadAssets(folder: string): { assets: StoryboardAsset[]; exists: boolean; readable: boolean; skipped: number } {
  const path = join(folder, 'storyboard', 'assets.json')
  const exists = existsSync(path)
  const raw = exists ? readJson(path, MAX_LOOK_BYTES, folder) : null
  if (!Array.isArray(raw)) return { assets: [], exists, readable: false, skipped: 0 }
  const assets: StoryboardAsset[] = []
  let skipped = 0
  for (const entry of raw.slice(0, MAX_ASSETS)) {
    const value = record(entry)
    const id = cleanText(value?.id, 80)
    if (!value || !id || assets.some((other) => other.id === id)) {
      skipped++
      continue
    }
    assets.push({
      id,
      kind: cleanText(value.kind, 40) || 'other',
      size: textOrNull(value.size, 40),
      greenScreen: value.greenScreen === true,
      priority: numberOrNull(value.priority),
      batch: numberOrNull(value.batch),
      dependsOn: textOrNull(value.dependsOn, 80),
      fallback: textOrNull(value.fallback, 1000),
      prompt: textOrNull(value.prompt, 6000),
      refs: textList(value.refs, 300),
      usedIn: textList(value.usedIn, 40).slice(0, 200),
      reuse: textOrNull(value.reuse, 300)
    })
  }
  return { assets, exists, readable: true, skipped: skipped + Math.max(0, raw.length - MAX_ASSETS) }
}

// ---- storyboard.json -----------------------------------------------------------------------------------------

function onScreenOf(raw: unknown): StoryboardShot['onScreen'] {
  if (!Array.isArray(raw)) return []
  const events: StoryboardShot['onScreen'] = []
  for (const entry of raw.slice(0, MAX_ITEMS)) {
    const value = record(entry)
    if (value) events.push({ type: cleanText(value.type, 40) || 'text', text: cleanText(value.text, 500), at: textOrNull(value.at, 200) })
    else if (typeof entry === 'string' && entry.trim()) events.push({ type: 'text', text: entry.trim().slice(0, 500), at: null })
  }
  return events
}

/** A cue is either a plain text or `{ what, word }`. */
function sfxOf(raw: unknown): StoryboardShot['sfx'] {
  if (!Array.isArray(raw)) return typeof raw === 'string' && raw.trim() ? [{ what: raw.trim().slice(0, 300), word: null }] : []
  const cues: StoryboardShot['sfx'] = []
  for (const entry of raw.slice(0, MAX_ITEMS)) {
    const value = record(entry)
    const what = typeof entry === 'string' ? entry.trim().slice(0, 300) : cleanText(value?.what, 300)
    if (what) cues.push({ what, word: value ? textOrNull(value.word, 100) : null })
  }
  return cues
}

function shotOf(raw: unknown): StoryboardShot | null {
  const value = record(raw)
  const id = cleanText(value?.id, 80)
  if (!value || !id) return null
  // Layers may be missing, or hold a single id where a list is expected.
  const layers = record(value.layers)
  const seconds = numberOrNull(value.approxSeconds)
  return {
    id,
    narration: cleanText(value.narration, 4000),
    paragraph: textOrNull(value.paragraph, 40),
    startWord: textOrNull(value.startWord, 100),
    approxSeconds: seconds !== null && seconds >= 0 ? seconds : null,
    place: textOrNull(value.place, 300),
    layers: { background: textOrNull(layers?.background, 100), midground: textList(layers?.midground, 100), foreground: textList(layers?.foreground, 100) },
    code: textList(value.code, 1000),
    onScreen: onScreenOf(value.onScreen),
    action: textOrNull(value.action, 2000),
    camera: textOrNull(value.camera, 500),
    transitionIn: textOrNull(value.transitionIn, 500),
    sfx: sfxOf(value.sfx),
    claims: textList(value.claims, 40),
    threeD: value['3d'] === true
  }
}

function endsWithOf(raw: unknown): StoryboardChapter['endsWith'] {
  if (typeof raw === 'string') return raw.trim() ? { transition: raw.trim().slice(0, 500), color: null } : null
  const value = record(raw)
  const transition = cleanText(value?.transition, 500)
  return value && transition ? { transition, color: textOrNull(value.color, 40) } : null
}

function chaptersOf(raw: unknown, problems: string[]): StoryboardChapter[] {
  const list = Array.isArray(raw) ? raw : []
  const chapters: StoryboardChapter[] = []
  let skippedChapters = 0
  let skippedShots = 0
  let shotCount = 0
  for (const entry of list.slice(0, MAX_CHAPTERS)) {
    const value = record(entry)
    const id = cleanText(value?.id, 40)
    if (!value || !id) {
      skippedChapters++
      continue
    }
    const shots: StoryboardShot[] = []
    for (const rawShot of Array.isArray(value.shots) ? value.shots : []) {
      if (shotCount >= MAX_SHOTS) break
      const shot = shotOf(rawShot)
      if (shot) {
        shots.push(shot)
        shotCount++
      } else {
        skippedShots++
      }
    }
    chapters.push({
      id,
      title: cleanText(value.title, 300) || id,
      kind: textOrNull(value.kind, 40),
      dominantColor: textOrNull(value.dominantColor, 40),
      endsWith: endsWithOf(value.endsWith),
      shots
    })
  }
  if (skippedChapters) problems.push(`${plural(skippedChapters, 'chapter', 'chapters')} in storyboard.json had no id and ${skippedChapters === 1 ? 'was' : 'were'} skipped`)
  if (skippedShots) problems.push(`${plural(skippedShots, 'shot', 'shots')} in storyboard.json had no id and ${skippedShots === 1 ? 'was' : 'were'} skipped`)
  if (list.length > MAX_CHAPTERS) problems.push(`storyboard.json has more than ${MAX_CHAPTERS} chapters; only the first ${MAX_CHAPTERS} are shown`)
  if (shotCount >= MAX_SHOTS) problems.push(`storyboard.json has more than ${MAX_SHOTS} shots; only the first ${MAX_SHOTS} are shown`)
  return chapters
}

// ---- The view -----------------------------------------------------------------------------------------------------

export function storyboardView(id: unknown): StoryboardView {
  const video = findVideo(id)
  const project = readProject(video.folder)
  const problems: string[] = []

  const storyboardPath = join(video.folder, 'storyboard', 'storyboard.json')
  const hasStoryboard = existsSync(storyboardPath)
  const file = hasStoryboard ? record(readJson(storyboardPath, MAX_LOOK_BYTES, video.folder)) : null
  if (!hasStoryboard) problems.push('storyboard.json is missing')
  else if (!file) problems.push('storyboard.json couldn’t be read (it may be damaged or over 5 MB)')
  const chapters = chaptersOf(file?.chapters, problems)
  if (file && !chapters.length) problems.push('storyboard.json has no chapters')

  const loaded = loadAssets(video.folder)
  if (!loaded.exists) problems.push('assets.json is missing')
  else if (!loaded.readable) problems.push('assets.json couldn’t be read as a list of images (it may be damaged or over 5 MB)')
  if (loaded.skipped) problems.push(`${plural(loaded.skipped, 'entry', 'entries')} in assets.json ${loaded.skipped === 1 ? 'was' : 'were'} skipped (no id, the same id twice, or past the first ${MAX_ASSETS})`)

  const shots = chapters.flatMap((chapter) => chapter.shots)
  const repeated = shots.length - new Set(shots.map((shot) => shot.id)).size
  if (repeated > 0) problems.push(`${plural(repeated, 'shot id is', 'shot ids are')} used more than once`)
  if (loaded.readable) {
    const known = new Set(loaded.assets.map((asset) => asset.id))
    const unknown = shots.filter((shot) => {
      const { background, midground, foreground } = shot.layers
      return [background, ...midground, ...foreground].some((layer) => layer !== null && ASSET_LAYER.test(layer) && !known.has(layer))
    }).length
    if (unknown) problems.push(`${plural(unknown, 'shot references', 'shots reference')} images that aren’t in assets.json`)
  }

  const hasMarkdown = existsSync(join(video.folder, 'storyboard', 'STORYBOARD.md'))
  if (hasStoryboard && !hasMarkdown) problems.push('STORYBOARD.md is missing')

  return {
    chapters,
    assets: loaded.assets,
    hasMarkdown,
    approved: !!project.approvals.storyboard,
    seconds: Math.round(shots.reduce((sum, shot) => sum + (shot.approxSeconds ?? 0), 0) * 10) / 10,
    problems
  }
}
