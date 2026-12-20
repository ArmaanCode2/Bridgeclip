/**
 * Long-form's look and sound: channel styles and a video's storyboard and images (Phase 5), the
 * shared sound library, the music folder and a video's sound cues (Phase 6). File formats follow
 * the skill's references/project-contract.md § 5–7. Every `file` here is an absolute path main has
 * authorized for viewing or playback through `local-file://media/…`, or null.
 */
import type { StyleLook3d } from './longform-look3d'
import type { AgyPacingState } from './longform-videos'
import type { VoiceUse } from './longform-voices'

// ---- Styles (Phase 5) --------------------------------------------------------------------------------

export interface StylePaletteColour {
  /** The palette key, for example "deep" or "primary". */
  key: string
  role: string
  hex: string
  shadow: string | null
  use: string
}

export interface StyleCharacter {
  id: string
  name: string
  role: string
  /** characters/<id>/sheet.png */
  sheet: string | null
  /** characters/<id>/cut/*.png, by pose name. */
  poses: { name: string; file: string }[]
}

export interface StyleSummary {
  /** The folder name under <storage>/styles. */
  name: string
  title: string
  direction: string
  createdAt: string | null
  palette: StylePaletteColour[]
  fonts: { role: string; family: string; weights: number[] }[]
  /** refs/style-sample.png */
  sample: string | null
  characters: StyleCharacter[]
  /**
   * `preset`: the saved voice it was given on the style page (style.json `voice.preset`), if any.
   * `version`: the clip's modified time, so a player reloads a clip replaced at the same path.
   */
  voice: { file: string | null; text: string | null; description: string | null; preset: VoiceUse | null; version: number | null }
  /** How many videos were made with this style (their own copies stay when it changes). */
  usedBy: number
  /** Has everything contract § 6 lists (style.json, frame.md, the sample, a voice). */
  complete: boolean
  problems: string[]
  /** style.json `look3d` (Next plan, Phase 6): null when the style has no 3D look, so its videos have no 3D shots. */
  look3d: StyleLook3d | null
  look3dProblems: string[]
  /** refs/3d-test.png, made with Make a 3D test. */
  test3d: string | null
}

// ---- Storyboard (Phase 5) ----------------------------------------------------------------------------

export interface StoryboardShot {
  id: string
  narration: string
  paragraph: string | null
  startWord: string | null
  approxSeconds: number | null
  place: string | null
  layers: { background: string | null; midground: string[]; foreground: string[] }
  /** What the animator draws in code. */
  code: string[]
  onScreen: { type: string; text: string; at: string | null }[]
  action: string | null
  camera: string | null
  transitionIn: string | null
  sfx: { what: string; word: string | null }[]
  claims: string[]
  /** A flat cartoon 3D shot (storyboard `"3d": true`, Next plan Phase 6). */
  threeD: boolean
}

export interface StoryboardChapter {
  id: string
  title: string
  kind: string | null
  dominantColor: string | null
  endsWith: { transition: string; color: string | null } | null
  shots: StoryboardShot[]
}

export interface StoryboardAsset {
  id: string
  kind: string
  size: string | null
  greenScreen: boolean
  priority: number | null
  batch: number | null
  dependsOn: string | null
  fallback: string | null
  prompt: string | null
  refs: string[]
  usedIn: string[]
  /** An existing file this entry reuses instead of a new image. */
  reuse: string | null
}

export interface StoryboardView {
  chapters: StoryboardChapter[]
  assets: StoryboardAsset[]
  /** storyboard/STORYBOARD.md exists (open it with openVideoFile). */
  hasMarkdown: boolean
  approved: boolean
  /** Sum of the shots' approxSeconds. */
  seconds: number
  problems: string[]
}

// ---- Images (Phase 5) --------------------------------------------------------------------------------

export type ImageStatus = 'todo' | 'done' | 'failed' | 'skipped'

export interface ImageItem {
  id: string
  kind: string
  size: string | null
  greenScreen: boolean
  priority: number | null
  batch: number | null
  fallback: string | null
  usedIn: string[]
  reuse: string | null
  status: ImageStatus
  /** assets/raw/<id>.png, or the reused file. */
  raw: string | null
  /** assets/cut/<id>.png for a green-screen image. */
  cut: string | null
  tries: number
  model: string | null
  note: string | null
}

export interface ImagesView {
  items: ImageItem[]
  counts: Record<ImageStatus, number>
  /** Images to make (entries without `reuse`). */
  newImages: number
  /** The app's agy pacing: runs and images today, the next allowed run, a limit's block. */
  agy: AgyPacingState
  problems: string[]
}

// ---- Sound library and music (Phase 6) ---------------------------------------------------------------

export interface LibrarySound {
  id: string
  file: string | null
  name: string
  tags: string[]
  duration: number | null
  license: string
  author: string
  source: string
  query: string
  addedAt: string | null
}

export interface MusicTrack {
  /** The file name inside library/music, the track's id. */
  name: string
  file: string | null
  title: string
  author: string
  source: string
  license: string
  mood: string[]
  bpm: number | null
  duration: number | null
}

export interface SoundLibraryView {
  /** <storage>/library */
  folder: string
  sfx: LibrarySound[]
  music: MusicTrack[]
  freesoundKeySaved: boolean
  freesoundKeyUnreadable?: boolean
  problems: string[]
}

export interface FreesoundResult {
  id: number
  name: string
  duration: number | null
  tags: string[]
  author: string
  url: string
  license: string
  /** Already in library/sfx or library/music. */
  inLibrary: boolean
}

export interface MusicEdit {
  title?: string
  author?: string
  source?: string
  license?: string
  mood?: string[]
  bpm?: number | null
}

// ---- A video's sound (Phase 6) -----------------------------------------------------------------------

export interface SoundCue {
  shot: string | null
  /** The chapter the cue falls in, from video/chapters.json. */
  chapter: string | null
  file: string | null
  name: string
  at: number
  offset: number
  duration: number | null
  fadeInS: number | null
  fadeOutS: number | null
  gainDb: number | null
  kind: string | null
  why: string | null
}

export interface VideoSoundView {
  music: {
    file: string | null
    title: string
    start: number
    underVoiceLufs: number | null
    gapsLufs: number | null
    fadeInS: number | null
    fadeOutS: number | null
    fadeOutEndsAt: number | null
  } | null
  cues: SoundCue[]
  credits: { kind: string; id: string; file: string; title: string; author: string; source: string; license: string; edit: string | null }[]
  /** audio/narration.wav, to listen beside the cues. */
  narration: string | null
  chapters: { id: string; title: string; start: number; end: number }[]
  problems: string[]
}

/**
 * A Long-form link to open in the browser, named by what it belongs to. Main looks the address up in
 * the video's or the library's own files, so the page never hands main a web address to open (BUG-020).
 * Only a Freesound search result carries its address, and main opens it only on freesound.org.
 */
export type LongformLink =
  | { kind: 'source'; videoId: string; sourceId: string }
  | { kind: 'credit'; videoId: string; creditKind: string; creditId: string; file: string }
  /** A sound's id can repeat (it falls back to the file name without its extension), so its file names it too. */
  | { kind: 'library-sound'; soundId: string; file: string }
  | { kind: 'music'; name: string }
  | { kind: 'freesound'; url: string }
