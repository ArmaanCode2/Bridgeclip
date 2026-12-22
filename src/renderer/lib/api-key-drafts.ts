import { errorMessage } from './utils'

export type KeyName = 'openrouterApiKey' | 'zernioApiKey' | 'geminiApiKey' | 'openaiCompatibleApiKey' | 'transcriptionEndpointApiKey'
export type Drafts = Record<KeyName, string>

export const EMPTY_DRAFTS: Drafts = {
  openrouterApiKey: '',
  zernioApiKey: '',
  geminiApiKey: '',
  openaiCompatibleApiKey: '',
  transcriptionEndpointApiKey: ''
}

/** Hosted providers' keys never contain a space. A custom server decides what its own keys look like. */
const HOSTED: Partial<Record<KeyName, string>> = { openrouterApiKey: 'OpenRouter', geminiApiKey: 'Gemini', zernioApiKey: 'Zernio' }

/** Why a key draft can't be stored, or null: a hosted key with a space inside was pasted in pieces (BUG-056). */
export function keyDraftProblem(key: KeyName, value: string): string | null {
  const provider = HOSTED[key]
  return provider && /\s/.test(value.trim()) ? `That isn’t a whole ${provider} key: it has a space in it. Paste the key again.` : null
}

export type KeyProblems = Partial<Record<KeyName, string>>

export interface KeyDraftHandlers {
  replaceApiKey: (key: KeyName, value: string) => Promise<void>
  /** Why a key can't be saved as things are, or null. Asked just before saving it. */
  refuse?: (key: KeyName) => Promise<string | null>
  onChange: (drafts: Drafts) => void
  /** Why drafts weren't saved (refused or failed), each shown at its own field until the key is edited or saved. */
  onProblems: (problems: KeyProblems) => void
  /** At least one key was stored (or removed). */
  onSaved: () => void
  /** A removal that failed in main, or null. */
  onError: (message: string | null) => void
}

export interface KeyDrafts {
  setDraft: (key: KeyName, value: string) => void
  /** True when at least one edited key field has non-whitespace text waiting to save. */
  dirty: () => boolean
  /**
   * Saves every edited key; resolves to why one wasn't saved (refused or failed), or null. `needed` limits the
   * answer to the keys the caller uses, since another page's key may be waiting here too.
   */
  persist: (needed?: readonly KeyName[]) => Promise<string | null>
  remove: (key: KeyName) => Promise<void>
  /** Forgets every typed key and refusal. */
  clear: () => void
}

/**
 * The key fields' drafts, kept until they are saved: when the field is left (blur or Enter) or the form
 * closes. Never after a pause in typing, which stored half a key and emptied the field (BUG-056). Untouched
 * fields are never saved. Saves run one after another, so a caller such as Test connection waits for one
 * already under way.
 */
export function createKeyDrafts(handlers: KeyDraftHandlers): KeyDrafts {
  let drafts: Drafts = { ...EMPTY_DRAFTS }
  let problems: KeyProblems = {}
  const dirty = new Set<KeyName>()
  let queue: Promise<KeyProblems> = Promise.resolve({})
  const update = (next: Drafts): void => {
    drafts = next
    handlers.onChange(drafts)
  }
  const setProblem = (key: KeyName, problem: string | null): void => {
    if ((problems[key] ?? null) === problem) return
    const next = { ...problems }
    if (problem) next[key] = problem
    else delete next[key]
    problems = next
    handlers.onProblems(problems)
  }

  /** One key that can't be saved doesn't hold up the others. */
  const saveDirty = async (): Promise<KeyProblems> => {
    const pending = [...dirty].filter((key) => drafts[key].trim())
    const unsaved: KeyProblems = {}
    let savedAny = false
    for (const key of pending) {
      const value = drafts[key].trim()
      let problem = keyDraftProblem(key, value)
      try {
        problem ??= await handlers.refuse?.(key) ?? null
        if (!problem) await handlers.replaceApiKey(key, value)
      } catch (err) {
        problem = errorMessage(err, 'Could not save this API key')
      }
      if (problem) unsaved[key] = problem
      else savedAny = true
      // Typing that went on during the save stays in the field, to be saved next time.
      if (drafts[key].trim() !== value) continue
      setProblem(key, problem)
      if (problem) continue
      dirty.delete(key)
      update({ ...drafts, [key]: '' })
    }
    if (savedAny) {
      handlers.onError(null)
      handlers.onSaved()
    }
    return unsaved
  }

  const persist = async (needed?: readonly KeyName[]): Promise<string | null> => {
    queue = queue.then(saveDirty)
    const unsaved = await queue
    return (needed ?? Object.keys(unsaved) as KeyName[]).map((key) => unsaved[key]).find(Boolean) ?? null
  }

  return {
    setDraft: (key, value) => {
      dirty.add(key)
      setProblem(key, null)
      update({ ...drafts, [key]: value })
    },
    dirty: () => [...dirty].some((key) => drafts[key].trim().length > 0),
    persist,
    remove: async (key) => {
      try {
        await persist()
        await handlers.replaceApiKey(key, '')
        dirty.delete(key)
        setProblem(key, null)
        update({ ...drafts, [key]: '' })
        handlers.onError(null)
        handlers.onSaved()
      } catch (err) {
        handlers.onError(errorMessage(err, 'Could not remove the API key'))
      }
    },
    clear: () => {
      dirty.clear()
      for (const key of Object.keys(problems) as KeyName[]) setProblem(key, null)
      update({ ...EMPTY_DRAFTS })
    }
  }
}
