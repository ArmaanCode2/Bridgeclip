import type { LongformEffort } from './longform'
import type { StylePaletteColour, StyleSummary } from './longform-look'

/**
 * The Style workspace (docs/LONGFORM_NEXT_PLAN.md Phase 3): a chat with Claude Code inside one style's
 * folder, its versions, its reference board and the skills ticked for it. Every `file` is an absolute
 * path main has authorized for viewing, or null.
 */

export interface StyleChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  createdAt: string
  /** The model and effort the reply ran on. */
  model?: string
  effort?: LongformEffort
  /** Tokens the reply used (input, output and cache writes). */
  tokens?: number | null
  /** Why the reply stopped early, when it did. */
  error?: string | null
  /** The version this reply's changes made, or null when it changed no file. */
  version?: number | null
  /** Short lines for what the reply did besides writing (web searches, images). */
  activity?: string[]
  /** The reply is still being written. */
  running?: boolean
}

export interface StyleChatView {
  style: string
  messages: StyleChatMessage[]
  model: string
  effort: LongformEffort
  /** A reply is being written now. */
  running: boolean
  /** Skills ticked for this style. */
  skills: string[]
  /** Said above the chat: its saved history can't be read, and what the next change does about it (BUG-099). */
  notice?: string | null
}

export interface StyleChatSend {
  text: string
  model: string
  effort: LongformEffort
}

export interface StyleSkill {
  /** As the Skill tool takes it: `design-md`, `ui-ux-pro-max:ui-ux-pro-max`. */
  name: string
  description: string
  /** imported: added from a zip in the Style workspace (Next plan, Phase 8), kept in <storage>/skills/. */
  source: 'user' | 'plugin' | 'imported'
  /** The size of its SKILL.md: roughly what it adds to a message when used. */
  bytes: number
  /** Imported skills only: the chat may run its scripts. Off until the person turns it on. */
  allowScripts?: boolean
}

/** A video this style can be applied to (Next plan, Phase 9). */
export interface ApplyStyleChoice {
  videoId: string
  title: string
  /** The style the video uses now. */
  style: string
}

/** What applying this style to a video would do, or why it can't now. */
export interface ApplyStylePreview {
  videoId: string
  title: string
  currentStyle: string
  /** Phases besides chapters that are out of date afterwards (also those that already were), in table order. */
  phases: string[]
  /** Chapters out of date afterwards. */
  chapters: number
  /** Unfinished phases (stopped, paused or blocked) whose partial work, made in the old style, is dropped. */
  restarted: string[]
  /** The video has its own saved voice, which stays; otherwise the style's voice comes along and Voice is out of date. */
  keepsVoice: boolean
  /** The style's voice is the same as the video's copy's, so Voice stays as it is. */
  voiceSame: boolean
  /** Motion-kit pieces this video's chapters added aren't in the style yet: they stay only with the old copy. */
  kitWaiting: boolean
  refused: string | null
}

/** A skill zip checked and unpacked into staging, for the person to review before Install (Next plan, Phase 8). */
export interface SkillImportReview {
  /** Null when the zip was refused: `problems` says why. */
  stagingId: string | null
  zipName: string
  name: string | null
  description: string
  /** SKILL.md as plain text (at most 256 KB). */
  skillMd: string
  files: { path: string; size: number }[]
  licence: string | null
  /** Files Claude could run (.py, .js, .sh, .ps1 …). */
  scripts: string[]
  /** claude: an installed Claude Code skill has the name (refused); imported: an imported skill has it (Replace asks). */
  conflict: 'claude' | 'imported' | null
  problems: string[]
  /** What BridgeClip did to a zip with a SKILL.md problem (docs/LONGFORM_SHORTS_PLAN.md Phase 1), one sentence each. */
  fixes: string[]
  /** True when the zip had no SKILL.md of its own (none, or several side by side) and BridgeClip wrote the one shown. */
  generatedSkillMd: boolean
  /** Where the skill's name came from, for the advice when Claude Code already has it. */
  nameSource: SkillNameSource
  /** Files outside the skill's folder, left out (paths in the zip, at most 500). */
  leftOut: string[]
}

export type SkillNameSource = 'skillmd' | 'folder' | 'zip' | 'default'

/** Refusal text when an imported skill's name is one Claude Code already has: what to change depends on where the name came from. */
export function claudeNameAdvice(name: string, source: SkillNameSource): string {
  const how = {
    skillmd: 'Change the name in the skill’s SKILL.md, zip it again',
    folder: 'Rename the skill’s folder in the zip (or give it a SKILL.md with another name), zip it again',
    zip: 'Rename the zip file (or give the skill a SKILL.md with another name)',
    default: 'Give the skill a SKILL.md with another name, zip it again'
  }[source]
  return `Claude Code already has a skill named ${name}. ${how} and add it.`
}

export interface StyleSkillsView {
  available: StyleSkill[]
  ticked: string[]
  /** Ticked skills that aren't installed any more. */
  missing: string[]
  /** Imported skills hidden by a Claude Code skill of the same name, which is the one used (BUG-124). They can still be removed. */
  shadowed: string[]
  /** Why no imported skill is listed: the skills folder in the storage folder can't be used. */
  importedProblem?: string | null
}

export interface StyleVersion {
  /** 0 is the starting point, before the first change BridgeClip saw. */
  n: number
  at: string
  /** The chat message that made it, or what else did ("Changed outside the chat", "Went back to v3"). */
  message: string
  files: string[]
  bytes: number
}

export interface StyleVersionsView {
  versions: StyleVersion[]
  /** The newest version: what the style looks like now. */
  current: number
}

export interface StyleRefColour {
  hex: string
  /** 0–1, how much of the picture it covers; null for a website's declared colours. */
  share: number | null
  /** Where a website colour came from: "background", "heading", "button", "--brand-500"… */
  role?: string
}

export interface StyleRef {
  id: string
  kind: 'image' | 'site' | 'link'
  /** The file's name in refs/inputs/. */
  name: string
  /** A website's or picture link's address. */
  source: string | null
  title: string | null
  colours: StyleRefColour[]
  /** A website's font families (names only; website fonts are never downloaded). */
  fonts: string[]
  starred: boolean
  addedAt: string
  file: string | null
}

export interface StyleBoardView {
  refs: StyleRef[]
  /** board.json is there but can't be read: nothing is saved over it. */
  problem: string | null
  /** After adding pictures: how many of the chosen ones were not added, in words. */
  leftOut?: string
}

/** How many pictures go on the board in one go. */
export const STYLE_PICTURES_AT_ONCE = 6

export function picturesLeftOut(count: number): string | undefined {
  return count > 0 ? `${count} ${count === 1 ? 'file was' : 'files were'} left out. At most ${STYLE_PICTURES_AT_ONCE} PNG, JPG or WebP pictures are added at a time: add the others next.` : undefined
}

/** One piece of a style's motion kit (`kit/kit.js`), with its catalog entry from `kit/kit.md`. */
export interface StyleKitPiece {
  /** The function's name in the kit, without `K.`. */
  name: string
  use: string
  /** The function's arguments, as written. */
  settings: string
  /** Where it was first made, for example "ch05 of …". */
  addedIn: string | null
  /** A preview picture, authorized for viewing. */
  preview: string | null
}

/** A video that uses the style and has chapter kits to fill the style's kit from. */
export interface StyleKitVideo {
  videoId: string
  title: string
  chapters: number
  /** The style's pieces its newest chapter kit doesn't have, and those it has in another version: what filling from it would undo. */
  drops: string[]
  replaces: string[]
}

/** A video whose kit gained pieces BridgeClip didn't copy into the style by itself. */
export interface StyleKitPending {
  videoId: string
  title: string
  /**
   * changed: the style's kit changed since the video started; unknown: the video doesn't know which kit
   * it started from; busy: the Style workspace was changing the style; missing: the video's kit lacks
   * pieces the style has.
   */
  reason: 'changed' | 'unknown' | 'busy' | 'missing'
  chapter: string | null
  at: string
  /** The style's pieces the video's kit doesn't have: what using it would drop. */
  drops: string[]
  /** Pieces both have in different versions: using it would undo the style's. */
  replaces: string[]
  /** Drawing files (kit/<engine>/…) both the video and the style changed: the style keeps its own. */
  keeps: string[]
}

export interface StyleKitView {
  hasKit: boolean
  pieces: StyleKitPiece[]
  /** kit.js is there but can't be read. */
  problem: string | null
  candidates: StyleKitVideo[]
  pending: StyleKitPending[]
}

/** One version's look for Compare versions (Next plan, Phase 8). */
export interface StyleVersionLook {
  n: number
  message: string
  at: string | null
  title: string
  palette: StylePaletteColour[]
  fonts: StyleSummary['fonts']
  /** The sample picture as it was then, authorized for viewing. */
  sample: string | null
  /** The version had a style.json (a reply may have removed it). */
  hasStyleJson: boolean
}

export type StyleChatEvent =
  | { type: 'delta'; style: string; messageId: string; text: string }
  | { type: 'activity'; style: string; messageId: string; line: string }
  | { type: 'done'; style: string }

export const STYLE_MESSAGE_MAX = 8000
export const STYLE_SKILLS_MAX = 8
export const STYLE_STARRED_MAX = 3
export const STYLE_IMAGE_MAX_BYTES = 15 * 1024 * 1024
