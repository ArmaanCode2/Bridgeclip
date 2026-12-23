export interface EditorSaveRunnerOptions<TSession extends { project: { revision: number } }, TEdit> {
  lock?: { current: Promise<void> | null }
  getSession: () => TSession | null
  getEdits: () => TEdit[]
  getKey: (edits: TEdit[]) => string
  getSavedKey: () => string
  setSavedKey: (key: string) => void
  setSessionRef: (session: TSession) => void
  saveRemote: (revision: number, edits: TEdit[]) => Promise<TSession>
  onSaving: (saving: boolean) => void
  onSession: (session: TSession) => void
  isConflict: (error: unknown) => boolean
  onConflict: () => void
  isMounted: () => boolean
}

/** A save that tells how it went: its error, or null once a save has worked, so the message goes too (BUG-287). */
export function reportedSave(save: () => Promise<void>, report: (error: unknown) => void): () => Promise<void> {
  return async () => {
    try { await save() } catch (error) { report(error); throw error }
    report(null)
  }
}

/**
 * Serializes editor saves across autosave, navigation commit, unload flush, and unmount:
 * waits in a loop until no prior save IPC is in flight, snapshots edits and key from the
 * same reference before sending, and skips React state updates after unmount.
 */
export function createEditorSaveRunner<TSession extends { project: { revision: number } }, TEdit>(
  options: EditorSaveRunnerOptions<TSession, TEdit>
): () => Promise<void> {
  const lock = options.lock ?? { current: null }
  return async () => {
    while (lock.current) {
      const pending = lock.current
      try {
        await pending
      } catch (error) {
        if (options.isConflict(error)) throw error
      }
    }
    if (!options.getSession() || options.getKey(options.getEdits()) === options.getSavedKey()) return
    let settled = false
    const task = async (): Promise<void> => {
      try {
        if (options.isMounted()) options.onSaving(true)
        while (options.getSession()) {
          const snapshotEdits = options.getEdits()
          const sentKey = options.getKey(snapshotEdits)
          if (sentKey === options.getSavedKey()) break
          const next = await options.saveRemote(options.getSession()!.project.revision, snapshotEdits)
          options.setSavedKey(sentKey)
          options.setSessionRef(next)
          if (options.isMounted()) options.onSession(next)
        }
      } catch (error) {
        if (options.isConflict(error) && options.isMounted()) options.onConflict()
        throw error
      } finally {
        settled = true
        if (options.isMounted()) options.onSaving(false)
        lock.current = null
      }
    }
    const promise = task()
    if (!settled) lock.current = promise
    await promise
  }
}
