import { create } from 'zustand'

export type AppMode = 'clips' | 'longform'

const MODE_STORAGE_KEY = 'bridgeclip.mode'

function readMode(): AppMode {
  try {
    return localStorage.getItem(MODE_STORAGE_KEY) === 'longform' ? 'longform' : 'clips'
  } catch {
    return 'clips'
  }
}

function saveMode(mode: AppMode): void {
  try {
    localStorage.setItem(MODE_STORAGE_KEY, mode)
  } catch {
    // Only a convenience; the app opens on Clips next time.
  }
}

interface ModeState {
  /** Which half of the app is showing. Remembered across launches. */
  mode: AppMode
  setMode: (mode: AppMode) => void
}

export const useModeStore = create<ModeState>((set, get) => ({
  mode: readMode(),
  setMode: (mode) => {
    if (get().mode === mode) return
    saveMode(mode)
    set({ mode })
  }
}))
