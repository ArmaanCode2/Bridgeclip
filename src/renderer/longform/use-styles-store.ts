import { create } from 'zustand'
import type { StyleSummary } from '../../shared/longform-look'
import { getApi } from '../lib/ipc'
import { errorMessage } from '../lib/utils'

interface StylesState {
  styles: StyleSummary[] | null
  error: string | null
  loading: boolean
  /** The style whose detail the Styles page shows; null shows the grid. */
  openStyle: string | null
  /** When the list was last read: pictures use it in their address, so a changed file shows again. */
  loadedAt: number

  load: () => Promise<void>
  /** Takes the answer of any call that returns the library. */
  applyStyles: (styles: StyleSummary[]) => void
  selectStyle: (name: string | null) => void
}

let seq = 0

export const useStylesStore = create<StylesState>((set) => ({
  styles: null,
  error: null,
  loading: false,
  openStyle: null,
  loadedAt: Date.now(),

  load: async () => {
    const mine = ++seq
    set({ loading: true })
    try {
      const styles = await getApi().longform.styleLibrary()
      if (mine === seq) set({ styles, error: null, loadedAt: Date.now() })
    } catch (err) {
      if (mine === seq) set({ error: errorMessage(err, 'Could not read your styles.') })
    } finally {
      if (mine === seq) set({ loading: false })
    }
  },

  applyStyles: (styles) => { seq++; set({ styles, error: null, loading: false, loadedAt: Date.now() }) },

  selectStyle: (name) => set({ openStyle: name })
}))
