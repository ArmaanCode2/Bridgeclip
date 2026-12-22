import { useEffect, useReducer } from 'react'
import type { SettingDraftOptions } from '../lib/setting-draft'
import { keptDraft, showDraft } from '../lib/kept-drafts'
import { reportUnsavedWork } from '../lib/unsaved-work'

/**
 * A Settings text field's draft (BUG-062). It saves on blur (call `save`), when the field goes away, and
 * before the window closes, which asks Save / Discard / Cancel first. Text that can't be saved is kept
 * under `name`, the setting it is for, until the field is shown again (BUG-052).
 */
export function useSettingDraft(name: string, value: string, options: Omit<SettingDraftOptions, 'onError'> & { label: string }): {
  text: string
  setText: (text: string) => void
  error: string | null
  save: () => Promise<void>
} {
  // The text and its error live in the draft, which can outlast this field.
  const [, redraw] = useReducer((count: number) => count + 1, 0)
  const kept = keptDraft(name, value, { ...options, onError: redraw })
  const { draft } = kept

  useEffect(() => {
    if (draft.sync(value)) redraw()
    reportUnsavedWork()
  }, [value, draft])

  useEffect(() => showDraft(name, kept), [name, kept])

  return {
    text: draft.value,
    setText: (next) => {
      draft.type(next)
      redraw()
      reportUnsavedWork()
    },
    error: draft.error,
    save: () => draft.save().finally(reportUnsavedWork)
  }
}
