import { getApi } from './ipc'

/** Work a close or quit must not drop silently (BUG-062). Main allows exactly these kinds. */
export type UnsavedKind = 'editor' | 'settings'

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
  return (['editor', 'settings'] as const).filter((kind) => dirty.has(kind))
}

/** Tells main which kinds are unsaved, so its close prompt can name them. Sends only changes. */
export function reportUnsavedWork(): void {
  const kinds = unsavedKinds()
  const key = kinds.join(',')
  if (key === reported) return
  reported = key
  getApi().app?.setUnsavedWork?.(kinds).catch(() => { reported = null })
}

/** Save before closing: saves every piece of unsaved work. True when all of it is saved. */
export async function saveAllUnsavedWork(): Promise<boolean> {
  const results = await Promise.allSettled([...works].filter((work) => work.dirty()).map((work) => work.save()))
  reportUnsavedWork()
  return results.every((result) => result.status === 'fulfilled') && unsavedKinds().length === 0
}
