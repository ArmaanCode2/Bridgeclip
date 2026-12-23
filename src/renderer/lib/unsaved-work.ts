import { create } from 'zustand'
import { getApi } from './ipc'
import { errorMessage } from './utils'

/** Work a close or quit must not drop silently (BUG-062). Main allows exactly these kinds. */
export type UnsavedKind = 'editor' | 'script' | 'settings'

export interface UnsavedWork {
  kind: UnsavedKind
  /** Read when asked, so it is never a stale copy of React state. */
  dirty: () => boolean
  /** Resolves once this work is saved and `dirty()` reads false; rejects if it can't be saved. */
  save: () => Promise<void>
}

const works = new Set<UnsavedWork>()
let reported: string | null = null

export function registerUnsavedWork(work: UnsavedWork): () => void {
  works.add(work)
  reportUnsavedWork()
  return () => { works.delete(work); reportUnsavedWork() }
}

export function unsavedKinds(): UnsavedKind[] {
  const dirty = new Set([...works].filter((work) => work.dirty()).map((work) => work.kind))
  return (['editor', 'script', 'settings'] as const).filter((kind) => dirty.has(kind))
}

/**
 * What Settings couldn't save before the last close, so the window stayed open. Its field may be on another
 * page or hidden by another choice, so Settings lists these at the top (BUG-052).
 */
export const useUnsavedProblems = create<{ problems: readonly string[] }>(() => ({ problems: [] }))
export const unsavedProblems = (): readonly string[] => useUnsavedProblems.getState().problems

function setProblems(problems: readonly string[]): void {
  if (problems.length > 0 || unsavedProblems().length > 0) useUnsavedProblems.setState({ problems })
}

/** Leaving Settings: they have been read. */
export const clearUnsavedProblems = (): void => setProblems([])

/** Tells main which kinds are unsaved, so its close prompt can name them. Sends only changes. */
export function reportUnsavedWork(): void {
  const kinds = unsavedKinds()
  const key = kinds.join(',')
  if (key === reported) return
  reported = key
  if (!kinds.includes('settings')) setProblems([])
  getApi().app?.setUnsavedWork?.(kinds).catch(() => { reported = null })
}

/** Save before closing: saves every piece of unsaved work. True when all of it is saved. */
export async function saveAllUnsavedWork(): Promise<boolean> {
  const dirty = [...works].filter((work) => work.dirty())
  const results = await Promise.allSettled(dirty.map((work) => work.save()))
  reportUnsavedWork()
  setProblems(results.flatMap((result, index) =>
    result.status === 'rejected' && dirty[index].kind === 'settings' ? [errorMessage(result.reason, 'A setting could not be saved.')] : []))
  return results.every((result) => result.status === 'fulfilled') && unsavedKinds().length === 0
}
