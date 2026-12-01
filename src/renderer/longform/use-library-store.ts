import { create } from 'zustand'
import type { LibraryEntry } from '../../shared/longform-final'
import { getApi } from '../lib/ipc'
import { errorMessage } from '../lib/utils'

interface LibraryState {
  entries: LibraryEntry[] | null
  error: string | null
  loading: boolean
  load: () => Promise<void>
}

let seq = 0

/** Finished videos newest first: the finish date, else the day the video was made. */
function newestFirst(entries: LibraryEntry[]): LibraryEntry[] {
  const stamp = (entry: LibraryEntry): number => {
    const time = new Date(entry.finishedAt ?? entry.createdAt).getTime()
    return Number.isNaN(time) ? 0 : time
  }
  return [...entries].sort((a, b) => stamp(b) - stamp(a))
}

export const useLibraryStore = create<LibraryState>((set) => ({
  entries: null,
  error: null,
  loading: false,
  load: async () => {
    const mine = ++seq
    set({ loading: true })
    try {
      const entries = await getApi().longform.library()
      if (mine === seq) set({ entries: newestFirst(entries), error: null })
    } catch (err) {
      if (mine === seq) set({ error: errorMessage(err, 'Could not load the Library.') })
    } finally {
      if (mine === seq) set({ loading: false })
    }
  }
}))
