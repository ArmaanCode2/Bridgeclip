import type { ClipArtifact } from '../store/use-job-store'

/**
 * Keep or skip, clip by clip (components/ClipSorter.tsx). The choices are saved per run in this browser
 * profile, by the clip's file, so a long run can be sorted in more than one sitting.
 */
export type Choice = 'keep' | 'skip'
export type Choices = Record<string, Choice>

const KEY = 'bridgeclip.sorting'
/** Runs remembered at most, the least recently sorted ones forgotten first. */
const MAX_RUNS = 40

export const clipKey = (clip: Pick<ClipArtifact, 's3_url'>): string => clip.s3_url.split(/[\\/]/).pop() ?? clip.s3_url

function readAll(): [string, Choices][] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    if (!Array.isArray(raw)) return []
    return raw.flatMap((entry: unknown): [string, Choices][] => {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !entry[1] || typeof entry[1] !== 'object') return []
      return [[entry[0], Object.fromEntries(Object.entries(entry[1] as Record<string, unknown>).filter((item): item is [string, Choice] => item[1] === 'keep' || item[1] === 'skip'))]]
    })
  } catch {
    return []
  }
}

export function savedChoices(run: string): Choices {
  return readAll().find(([name]) => name === run)?.[1] ?? {}
}

export function saveChoices(run: string, choices: Choices): void {
  const others = readAll().filter(([name]) => name !== run)
  const next = Object.keys(choices).length ? [[run, choices], ...others] : others
  try { localStorage.setItem(KEY, JSON.stringify(next.slice(0, MAX_RUNS))) } catch { /* full or off: the choices last until the page closes */ }
}

/** Where sorting starts: the first clip without a choice, or the end when all have one. */
export function firstOpen(clips: readonly ClipArtifact[], choices: Choices): number {
  const index = clips.findIndex((clip) => choices[clipKey(clip)] === undefined)
  return index < 0 ? clips.length : index
}

export function pickedBy(clips: readonly ClipArtifact[], choices: Choices, choice: Choice): ClipArtifact[] {
  return clips.filter((clip) => choices[clipKey(clip)] === choice)
}

export type SortAction = Choice | 'back' | 'play' | 'close'

/** The keys: → keep, ← skip, ↑ back, Space play or pause, Escape close. Null for any other, and with a modifier held. */
export function actionFor(event: Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>): SortAction | null {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null
  switch (event.key) {
    case 'ArrowRight': return 'keep'
    case 'ArrowLeft': return 'skip'
    case 'ArrowUp': case 'Backspace': return 'back'
    case ' ': return 'play'
    case 'Escape': return 'close'
    default: return null
  }
}
