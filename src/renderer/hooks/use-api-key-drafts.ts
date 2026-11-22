import { useCallback, useEffect, useRef, useState } from 'react'
import { useSettingsStore } from '../store/use-settings-store'
import { errorMessage } from '../lib/utils'

type KeyName = 'openrouterApiKey' | 'zernioApiKey' | 'geminiApiKey' | 'openaiCompatibleApiKey' | 'transcriptionEndpointApiKey'
type Drafts = Record<KeyName, string>

/** Keep edited fields local until saved; never persist untouched stale keys. */
export function useApiKeyDrafts(): {
  drafts: Drafts
  setDraft: (key: KeyName, value: string) => void
  persist: () => Promise<void>
  remove: (key: KeyName) => Promise<void>
  savedAt: number | null
  error: string | null
} {
  const replaceApiKey = useSettingsStore((s) => s.replaceApiKey)
  const [drafts, setDrafts] = useState<Drafts>({
    openrouterApiKey: '',
    zernioApiKey: '',
    geminiApiKey: '',
    openaiCompatibleApiKey: '',
    transcriptionEndpointApiKey: ''
  })
  const [savedAt, setSavedAt] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const dirty = useRef(new Set<KeyName>())
  const draftsRef = useRef(drafts)
  draftsRef.current = drafts

  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const persist = useCallback(async (): Promise<void> => {
    const next = [...dirty.current].filter((key) => draftsRef.current[key].trim())
    if (next.length === 0) return
    try {
      for (const key of next) {
        const value = draftsRef.current[key].trim()
        await replaceApiKey(key, value)
        if (draftsRef.current[key].trim() === value) {
          dirty.current.delete(key)
          draftsRef.current = { ...draftsRef.current, [key]: '' }
          if (mounted.current) setDrafts(draftsRef.current)
        }
      }
      if (mounted.current) {
        setError(null)
        setSavedAt(Date.now())
      }
    } catch (err) {
      if (mounted.current) {
        setError(errorMessage(err, 'Could not save your API keys'))
      }
    }
  }, [replaceApiKey])

  useEffect(() => {
    const timeout = setTimeout(() => void persist(), 600)
    return () => clearTimeout(timeout)
  }, [drafts, persist])

  // Navigation may unmount this form before the debounce fires.
  useEffect(() => () => { void persist() }, [persist])

  const setDraft = useCallback((key: KeyName, value: string) => {
    dirty.current.add(key)
    draftsRef.current = { ...draftsRef.current, [key]: value }
    setDrafts(draftsRef.current)
  }, [])

  const remove = useCallback(async (key: KeyName): Promise<void> => {
    try {
      await persist()
      await replaceApiKey(key, '')
      dirty.current.delete(key)
      draftsRef.current = { ...draftsRef.current, [key]: '' }
      if (mounted.current) {
        setDrafts(draftsRef.current)
        setError(null)
        setSavedAt(Date.now())
      }
    } catch (err) {
      if (mounted.current) {
        setError(errorMessage(err, 'Could not remove the API key'))
      }
    }
  }, [persist, replaceApiKey])

  return { drafts, setDraft, persist, remove, savedAt, error }
}
