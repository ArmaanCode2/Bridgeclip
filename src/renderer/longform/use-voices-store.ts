import { create } from 'zustand'
import type { SavedVoice, VoiceLabState } from '../../shared/longform-voices'
import { getApi } from '../lib/ipc'
import { errorMessage } from '../lib/utils'

interface VoicesState {
  voices: SavedVoice[] | null
  error: string | null
  loading: boolean
  /** The voice lab as main last reported it. */
  lab: VoiceLabState | null
  /** The words typed for the lab's clip, by the clip's file. */
  clipWords: { file: string; text: string } | null

  load: () => Promise<void>
  /** Takes the answer of any call that returns the list. */
  applyVoices: (voices: SavedVoice[]) => void
  applyLab: (lab: VoiceLabState) => void
  /** Follows the lab's background jobs. Returns the unsubscribe. */
  watchLab: () => () => void
}

let seq = 0

export const useVoicesStore = create<VoicesState>((set) => ({
  voices: null,
  error: null,
  loading: false,
  lab: null,
  clipWords: null,

  load: async () => {
    const mine = ++seq
    set({ loading: true })
    try {
      const voices = await getApi().longform.voices()
      if (mine === seq) set({ voices, error: null })
    } catch (err) {
      if (mine === seq) set({ error: errorMessage(err, 'Could not read your voices.') })
    } finally {
      if (mine === seq) set({ loading: false })
    }
  },

  applyVoices: (voices) => { seq++; set({ voices, error: null, loading: false }) },

  applyLab: (lab) => set({ lab }),

  watchLab: () => {
    const api = getApi().longform
    const off = api.onVoiceLab((lab) => set({ lab }))
    api.voiceLab().then((lab) => set({ lab }), () => {})
    return off
  }
}))
