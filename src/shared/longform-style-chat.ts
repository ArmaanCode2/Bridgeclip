import type { LongformEffort } from './longform'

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
  source: 'user' | 'plugin'
  /** The size of its SKILL.md: roughly what it adds to a message when used. */
  bytes: number
}

export interface StyleSkillsView {
  available: StyleSkill[]
  ticked: string[]
  /** Ticked skills that aren't installed any more. */
  missing: string[]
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
}

export type StyleChatEvent =
  | { type: 'delta'; style: string; messageId: string; text: string }
  | { type: 'activity'; style: string; messageId: string; line: string }
  | { type: 'done'; style: string }

export const STYLE_MESSAGE_MAX = 8000
export const STYLE_SKILLS_MAX = 8
export const STYLE_STARRED_MAX = 3
