import { SettingDraft, type SettingDraftOptions } from './setting-draft'
import { registerUnsavedWork, reportUnsavedWork } from './unsaved-work'

export interface KeptDraft {
  draft: SettingDraft
  /** The field's name, for saying what couldn't be saved. */
  label: string
  /** Fields showing it now: none once its page is left. */
  shown: number
  unregister: (() => void) | null
}

/**
 * Settings text by setting name. It outlives its field (BUG-052): text that is invalid, or that main refused,
 * is still there with its error when the field is shown again, and a close still asks about it. In memory only.
 */
const kept = new Map<string, KeptDraft>()

/** The draft for a setting's field, called on each render: the one already kept, or a new one. */
export function keptDraft(name: string, value: string, options: SettingDraftOptions & { label: string }): KeptDraft {
  const found = kept.get(name)
  if (found && (found.shown > 0 || found.draft.dirty())) {
    found.draft.update(options)
    found.label = options.label
    return found
  }
  const made: KeptDraft = { draft: new SettingDraft(value, options), label: options.label, shown: 0, unregister: null }
  kept.set(name, made)
  return made
}

/** The text of a setting whose field is shown, or that is waiting to be saved. */
export const keptText = (name: string): SettingDraft | undefined => kept.get(name)?.draft

/** The field is on screen. Call the result when it goes away: unsaved text is saved then, or kept when it can't be. */
export function showDraft(name: string, entry: KeptDraft): () => void {
  const { draft } = entry
  kept.set(name, entry)
  entry.shown++
  entry.unregister ??= registerUnsavedWork({
    kind: 'settings',
    dirty: () => draft.dirty(),
    save: () => draft.save().catch((error: Error) => { throw new Error(`${entry.label}: ${error.message}`) })
  })
  const release = (): void => {
    if (entry.shown > 0 || draft.dirty()) return reportUnsavedWork()
    entry.unregister?.()
    entry.unregister = null
    if (kept.get(name) === entry) kept.delete(name)
  }
  return () => {
    entry.shown--
    // A page shortcut or a mode switch unmounts the field without a blur. It stays registered until its
    // save ends, so a close meanwhile waits for it.
    if (draft.dirty()) void draft.save().then(release, release)
    else release()
  }
}
