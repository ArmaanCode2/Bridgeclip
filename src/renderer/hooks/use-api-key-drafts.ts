import { useEffect, useState } from 'react'
import type { Drafts, KeyName, KeyProblems } from '../lib/api-key-drafts'
import { keyDrafts, keyDraftState, showKeyDrafts } from '../lib/kept-key-drafts'

/**
 * Keep edited fields local until saved; never persist untouched stale keys. A key is saved when its field
 * is left (blur or Enter) or the form closes, never after a pause in typing (BUG-056): the rules are in
 * lib/api-key-drafts.ts. One that can't be saved is still there when a form with its field opens (BUG-052).
 */
export function useApiKeyDrafts(): {
  drafts: Drafts
  setDraft: (key: KeyName, value: string) => void
  /** Resolves to why a key wasn't saved (refused or failed), or null: any key, or one of those needed. */
  persist: (needed?: readonly KeyName[]) => Promise<string | null>
  remove: (key: KeyName) => Promise<void>
  /** Why drafts weren't saved, for each key field to show. */
  problems: KeyProblems
  savedAt: number | null
  error: string | null
} {
  const { drafts, problems, savedAt, error } = keyDraftState()
  const [openedAt] = useState(() => Date.now())
  useEffect(showKeyDrafts, [])

  return {
    drafts, setDraft: keyDrafts.setDraft, persist: keyDrafts.persist, remove: keyDrafts.remove, problems, error,
    // A key saved on an earlier visit isn't news.
    savedAt: savedAt !== null && savedAt >= openedAt ? savedAt : null
  }
}
