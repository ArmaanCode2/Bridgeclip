import { useCallback } from 'react'
import { create } from 'zustand'

/**
 * Text typed in Long-form that isn't used yet: the New video form, a chapter's note, a review note and
 * the style chat's message (BUG-209). It is kept as it is typed, in this browser profile, so another page,
 * closing BridgeClip or a power cut doesn't lose it. It goes once it is used or thrown away.
 */
const KEY = 'bridgeclip.longform.drafts'
/** Drafts remembered at most, the one changed longest ago forgotten first. */
const MAX_DRAFTS = 60
const MAX_CHARS = 60_000

type Drafts = Readonly<Record<string, unknown>>

function readSaved(): Drafts {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.fromEntries(Object.entries(raw).slice(-MAX_DRAFTS)) : {}
  } catch {
    return {}
  }
}

function save(drafts: Drafts): void {
  try { localStorage.setItem(KEY, JSON.stringify(drafts)) } catch { /* full or off: the drafts last until BridgeClip closes */ }
}

interface DraftsState {
  drafts: Drafts
  /** Undefined drops it. */
  keep: (name: string, value: unknown) => void
}

export const useDraftsStore = create<DraftsState>((set, get) => ({
  drafts: readSaved(),
  keep: (name, value) => {
    const { [name]: before, ...others } = get().drafts
    if (value === undefined && before === undefined) return
    // The changed one goes to the end, so the start holds the oldest.
    const drafts = value === undefined || JSON.stringify(value).length > MAX_CHARS
      ? others
      : Object.fromEntries(Object.entries({ ...others, [name]: value }).slice(-MAX_DRAFTS))
    // Text too long to keep still shows while its page is open.
    set({ drafts: value === undefined ? others : { ...others, [name]: value } })
    save(drafts)
  }
}))

/** One text box's draft, or null when nothing is waiting in it. Setting '' forgets it. */
export function useKeptText(name: string): [string | null, (next: string | ((current: string) => string)) => void] {
  const kept = useDraftsStore((s) => s.drafts[name])
  const text = typeof kept === 'string' ? kept : null
  const setText = useCallback((next: string | ((current: string) => string)): void => {
    const { drafts, keep } = useDraftsStore.getState()
    const current = drafts[name]
    const value = typeof next === 'function' ? next(typeof current === 'string' ? current : '') : next
    keep(name, value === '' ? undefined : value)
  }, [name])
  return [text, setText]
}

export const noteDraftName = (videoId: string, chapter: string): string => `note:${videoId}:${chapter}`
export const reviewDraftName = (videoId: string, chapter: string): string => `review:${videoId}:${chapter}`
export const styleDraftName = (style: string): string => `style:${style}`
export const NEW_VIDEO_DRAFT = 'new-video'
