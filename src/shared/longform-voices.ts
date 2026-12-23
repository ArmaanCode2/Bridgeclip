/**
 * Long-form's saved narrator voices (docs/LONGFORM_PLAN.md § 12): the voice list in
 * `<storage>/voices`, and the voice lab that designs a voice or copies one from a file. Every
 * `file` here is an absolute path main has authorized for playback through `local-file://media/…`.
 */

/** Designed from a description with VoiceDesign, or copied from the user's own file. */
export type VoiceKind = 'designed' | 'copied'

export interface SavedVoice {
  /** The folder name in `<storage>/voices`. */
  name: string
  title: string
  kind: VoiceKind
  /** ref.wav, or null when it is missing. */
  file: string | null
  seconds: number | null
  /** ref.txt: the exact words in the clip. */
  text: string
  /** The VoiceDesign description (designed voices). */
  description: string | null
  /** The file it was copied from, name only (copied voices). */
  sourceName: string | null
  /** preview.wav: the test sentence in this voice, when one was made. */
  preview: string | null
  previewText: string | null
  createdAt: string | null
  /** Why the clip may not copy well (it stops mid-word, or has noise behind it), or null. */
  advice: string | null
}

export type VoiceLabStep = 'design' | 'open' | 'cut' | 'test'

/** The voice being made. One at a time, kept in `<storage>/voices/.draft/`. */
export interface VoiceLabDraft {
  kind: VoiceKind
  /** Designed: the description and the seed of the current take. */
  description: string | null
  seed: number | null
  /** Copied: the whole file, decoded for playback (at most its first 20 minutes). */
  source: { file: string; name: string; seconds: number; decodedSeconds: number } | null
  /** Copied: the part that was cut, in seconds of the source. */
  cut: { start: number; end: number } | null
  /** The clip that becomes ref.wav, once made. */
  clip: { file: string; seconds: number } | null
  /** The words in the clip: the ones given to VoiceDesign, or Whisper's for a copied clip, as corrected at the last test. */
  text: string
  /** Designed: the words VoiceDesign was asked to say, for another take. */
  said: string | null
  /** Whisper's check of a designed clip against its words, 0–1; null when not checked. */
  match: number | null
  heard: string | null
  /** The Base model saying a test sentence from this clip and these words. */
  test: { file: string; sentence: string; text: string } | null
  notes: string[]
}

export interface VoiceLabState {
  /** The job running now, if any. */
  busy: { step: VoiceLabStep; label: string; startedAt: string } | null
  draft: VoiceLabDraft | null
  /** Why the last job failed. */
  error: string | null
}

export interface DesignVoiceRequest {
  description: string
  /** The words VoiceDesign speaks; they become ref.txt. */
  text: string
  seed: number
}

export interface TestVoiceRequest {
  /** The words in the clip, as the user fixed them. */
  text: string
  sentence: string
}

export interface SaveVoiceRequest {
  title: string
  text: string
  /** "This is my voice, or I have permission to use it." Needed for a copied voice. */
  permission: boolean
}

/** The saved voice a style or a video uses, when it came from the list. */
export interface VoiceUse {
  name: string
  title: string
}

/** Limits main checks, shown on the page too. */
export const VOICE_LIMITS = {
  description: 1000,
  text: 600,
  sentence: 300,
  title: 60,
  minCut: 3,
  maxCut: 20,
  bestLow: 10,
  bestHigh: 15.5
} as const

export const DEFAULT_TEST_SENTENCE = 'Here is a short test of this voice. If it sounds right, every paragraph of the video will be read like this.'
export const DEFAULT_DESIGN_TEXT = 'Every good story starts with a simple question. What happened here, and why does it still matter? Let\'s take our time, look closely at the details, and follow the thread wherever it leads.'
