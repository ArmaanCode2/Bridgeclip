import { create } from 'zustand'
import { checkEndpointUrl } from '../../shared/providers'
import { useSettingsStore } from '../store/use-settings-store'
import { createKeyDrafts, EMPTY_DRAFTS, type Drafts, type KeyDrafts, type KeyProblems } from './api-key-drafts'
import { keptText } from './kept-drafts'
import type { SettingDraft } from './setting-draft'
import { registerUnsavedWork, reportUnsavedWork } from './unsaved-work'

export interface KeyDraftState {
  drafts: Drafts
  /** Why drafts weren't saved, for each key field to show. */
  problems: KeyProblems
  savedAt: number | null
  error: string | null
}

/**
 * The typed API keys, shared by every form that shows key fields, so a key that couldn't be saved is still
 * in its field, with the error, after leaving the page (BUG-052). Held in memory only: never written to disk
 * or logged.
 */
export const keyDraftState = create<KeyDraftState>(() => ({ drafts: EMPTY_DRAFTS, problems: {}, savedAt: null, error: null }))

const ENDPOINT_KEY = 'transcriptionEndpointApiKey'
const OTHER_SERVER = 'The transcription endpoint key was typed for a different server address than the saved one, so it wasn’t saved. Check the address, or paste the key again.'
const ADDRESS_FIRST = 'The transcription endpoint’s address isn’t saved yet, so its key wasn’t saved either.'

const savedAddress = (): string => useSettingsStore.getState().transcriptionEndpointUrl
const addressField = (): SettingDraft | undefined => keptText('transcriptionEndpointUrl')
const originOf = (address: string): string | null => { try { return new URL(address).origin } catch { return null } }
/** The server an address shown in the field names, or null: none, or one that can't be saved as it is. */
const serverShown = (address: string): string | null =>
  address.trim() === savedAddress() || checkEndpointUrl(address).ok ? originOf(address.trim()) : null

/**
 * The server the typed transcription endpoint key is for: the one whose address was shown beside it. With no
 * address there, or a mistyped one, it is null until the field's next address is saved. The key goes nowhere else.
 */
let typedKey: { server: string | null } = { server: null }

const drafts = createKeyDrafts({
  replaceApiKey: (key, value) => useSettingsStore.getState().replaceApiKey(key, value),
  refuse: async (key) => {
    if (key !== ENDPOINT_KEY) return null
    const typed = typedKey
    const address = addressField()
    // Every save of the address asked for so far, since main would take them before this key.
    let saving: Promise<void> | undefined
    do {
      saving = address?.saving()
      await saving
    } while (address?.saving() !== saving)
    if (typed.server !== null && typed.server === originOf(savedAddress())) return null
    if (address?.dirty()) return ADDRESS_FIRST
    // Typed before there was any address: main keeps it for the first one.
    return typed.server === null && !savedAddress() ? null : OTHER_SERVER
  },
  onChange: (next) => {
    keyDraftState.setState({ drafts: next })
    reportUnsavedWork()
  },
  onProblems: (problems) => keyDraftState.setState({ problems }),
  onSaved: () => keyDraftState.setState({ savedAt: Date.now() }),
  onError: (error) => keyDraftState.setState({ error })
})

useSettingsStore.subscribe(({ transcriptionEndpointUrl: address }, before) => {
  if (address === before.transcriptionEndpointUrl) return
  // Only the address shown beside the key: one saved from elsewhere says nothing about it.
  const shown = addressField()
  if (!shown || serverShown(shown.value) === originOf(address)) typedKey.server ??= originOf(address)
  // What the key's message says was about the address before this one.
  const { problems, drafts: typed } = keyDraftState.getState()
  if (problems[ENDPOINT_KEY] === ADDRESS_FIRST || problems[ENDPOINT_KEY] === OTHER_SERVER) drafts.setDraft(ENDPOINT_KEY, typed[ENDPOINT_KEY])
})

export const keyDrafts: KeyDrafts = {
  ...drafts,
  setDraft: (key, value) => {
    if (key === ENDPOINT_KEY) typedKey = { server: serverShown(addressField()?.value ?? savedAddress()) }
    drafts.setDraft(key, value)
  }
}

let registered = false

/** A form with key fields is on screen. Call the result when it goes away: typed keys are saved then, or kept. */
export function showKeyDrafts(): () => void {
  if (!registered) {
    registered = true
    registerUnsavedWork({
      kind: 'settings',
      dirty: keyDrafts.dirty,
      save: async () => {
        const problem = await keyDrafts.persist()
        if (problem) throw new Error(problem)
      }
    })
  }
  return () => {
    // Navigation may unmount the form while a key is still in its field.
    if (keyDrafts.dirty()) {
      void keyDrafts.persist()
      return
    }
    keyDrafts.clear()
    keyDraftState.setState({ error: null })
  }
}
