import { useEffect, useRef, useState } from 'react'
import { useSettingsStore } from '../store/use-settings-store'
import { createKeyDrafts, EMPTY_DRAFTS, type Drafts, type KeyName, type KeyProblems } from '../lib/api-key-drafts'
import { registerUnsavedWork, reportUnsavedWork } from '../lib/unsaved-work'

/**
 * Keep edited fields local until saved; never persist untouched stale keys. A key is saved when its field
 * is left (blur or Enter) or the form closes, never after a pause in typing (BUG-056): the rules are in
 * lib/api-key-drafts.ts.
 */
export function useApiKeyDrafts(): {
  drafts: Drafts
  setDraft: (key: KeyName, value: string) => void
  /** Resolves to why a key wasn't saved (refused or failed), or null. */
  persist: () => Promise<string | null>
  remove: (key: KeyName) => Promise<void>
  /** Refused drafts, for each key field to show. */
  problems: KeyProblems
  savedAt: number | null
  error: string | null
} {
  const replaceApiKey = useSettingsStore((s) => s.replaceApiKey)
  const replace = useRef(replaceApiKey)
  replace.current = replaceApiKey
  const [drafts, setDrafts] = useState<Drafts>(EMPTY_DRAFTS)
  const [problems, setProblems] = useState<KeyProblems>({})
  const [savedAt, setSavedAt] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(true)
  const [keys] = useState(() => createKeyDrafts({
    replaceApiKey: (key, value) => replace.current(key, value),
    onChange: (next) => {
      if (mounted.current) setDrafts(next)
      reportUnsavedWork()
    },
    onProblems: (next) => { if (mounted.current) setProblems(next) },
    onSaved: () => { if (mounted.current) setSavedAt(Date.now()) },
    onError: (message) => { if (mounted.current) setError(message) }
  }))

  useEffect(() => {
    mounted.current = true
    const unregister = registerUnsavedWork({
      kind: 'settings',
      dirty: () => keys.dirty(),
      save: async () => {
        const failure = await keys.persist()
        if (failure) throw new Error(failure)
      }
    })
    // Navigation may unmount this form while a key is still in its field.
    return () => {
      mounted.current = false
      if (keys.dirty()) void keys.persist().catch(() => {}).finally(unregister)
      else unregister()
    }
  }, [keys])

  return { drafts, setDraft: keys.setDraft, persist: keys.persist, remove: keys.remove, problems, savedAt, error }
}
