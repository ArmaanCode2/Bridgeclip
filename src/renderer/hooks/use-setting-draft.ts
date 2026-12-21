import { useEffect, useRef, useState } from 'react'
import { SettingDraft, type SettingDraftOptions } from '../lib/setting-draft'
import { registerUnsavedWork, reportUnsavedWork } from '../lib/unsaved-work'

/**
 * A Settings text field's draft (BUG-062). It saves on blur (call `save`), on unmount when the text
 * changed and is valid, and before the window closes, which asks Save / Discard / Cancel first.
 */
export function useSettingDraft(value: string, options: Omit<SettingDraftOptions, 'onError'>): {
  text: string
  setText: (text: string) => void
  error: string | null
  save: () => Promise<void>
} {
  const [text, setTextState] = useState(value)
  const [error, setError] = useState<string | null>(null)
  const draftRef = useRef<SettingDraft | null>(null)
  draftRef.current ??= new SettingDraft(value, { ...options, onError: setError })
  const draft = draftRef.current
  draft.update({ ...options, onError: setError })

  useEffect(() => {
    if (draft.sync(value)) {
      setTextState(value)
      setError(null)
    }
    reportUnsavedWork()
  }, [value, draft])

  useEffect(() => {
    const unregister = registerUnsavedWork({ kind: 'settings', dirty: () => draft.dirty(), save: () => draft.save() })
    return () => {
      // A page shortcut or a mode switch unmounts the field without a blur. It stays registered
      // until its save ends, so a close meanwhile waits for it.
      if (draft.dirty() && draft.valid()) void draft.save().catch(() => {}).finally(unregister)
      else unregister()
    }
  }, [draft])

  return {
    text,
    setText: (next) => {
      draft.type(next)
      setTextState(next)
      setError(null)
      reportUnsavedWork()
    },
    error,
    save: () => draft.save().finally(reportUnsavedWork)
  }
}
