import { create } from 'zustand'
import type { getApi } from '../lib/ipc'
import { errorMessage } from '../lib/utils'

export type StartResult = Awaited<ReturnType<ReturnType<typeof getApi>['job']['start']>>

/** Where a job is started from: Create, or Run again and Continue on Jobs. */
export type StartPlace = 'create' | 'jobs'
interface StartState { starting: boolean; error: string | null }

interface JobStartState {
  create: StartState
  jobs: StartState
  /**
   * Starts a job once. It outlives the page: leaving and coming back while the start is being checked
   * still shows "Starting…", then the reason it was refused (BUG-207). Null when nothing was started.
   */
  start: (place: StartPlace, start: () => Promise<StartResult>, fallback: string) => Promise<StartResult | null>
  setError: (place: StartPlace, error: string | null) => void
}

const idle: StartState = { starting: false, error: null }

export const useJobStartStore = create<JobStartState>((set, get) => ({
  create: idle,
  jobs: idle,

  start: async (place, start, fallback) => {
    if (get()[place].starting) return null
    const now = (state: StartState): void => set({ [place]: state })
    now({ starting: true, error: null })
    try {
      const result = await start()
      now({ starting: false, error: result.error ?? null })
      return result.error ? null : result
    } catch (err) {
      now({ starting: false, error: errorMessage(err, fallback) })
      return null
    }
  },

  setError: (place, error) => set({ [place]: { ...get()[place], error } })
}))
