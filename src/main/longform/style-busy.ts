import { voiceChanging } from './qwen-turn'
import { assertStyleIdle } from './styles'

/**
 * Which styles the Style workspace is changing now (docs/LONGFORM_NEXT_PLAN.md Phase 3): a chat reply
 * being written, a reference being added or removed, or going back to a version. While one is, the
 * style's files belong to it: nothing else may write them, start a video with them, delete them or run
 * a Style phase on them.
 */

type StyleWork = 'chat' | 'board' | 'restore' | 'kit' | '3d' | 'sample' | 'copy'

const WORK_LABEL: Record<Exclude<StyleWork, 'chat'>, string> = { board: 'a reference', restore: 'going back to a version', kit: 'its motion kit', '3d': 'its 3D look', sample: 'its sample picture', copy: 'copying it into a video' }

const holders = new Map<string, StyleWork>()

/** Styles with a video link being read for their board (Phase 9): the style can't be deleted meanwhile. */
const videoLinks = new Set<string>()

export function markVideoLinkRunning(name: string, on: boolean): void {
  if (on) videoLinks.add(name)
  else videoLinks.delete(name)
}

export function videoLinkRunning(name: string): boolean {
  return videoLinks.has(name)
}

export function styleChatBusy(name: string): boolean {
  return holders.has(name)
}

/** A chat reply is being written for some style (imported skills aren't installed or removed meanwhile). */
export function anyStyleChatRunning(): boolean {
  return [...holders.values()].includes('chat')
}

export function markStyleChatting(name: string, on: boolean): void {
  if (on) holders.set(name, 'chat')
  else if (holders.get(name) === 'chat') holders.delete(name)
}

/** Nothing of the workspace on the style, and its voice not being changed. */
function assertStyleFree(name: string): void {
  const work = holders.get(name)
  if (work === 'chat') throw new Error('The chat is changing this style right now. Wait for its reply to finish, or stop it.')
  if (work) throw new Error(`BridgeClip is changing this style right now (${WORK_LABEL[work]}). Wait a moment, then try again.`)
  if (voiceChanging(`style:${name}`)) throw new Error('This style’s voice is being changed. Wait a moment, then try again.')
}

/** Before the Style workspace changes a style's files: idle, nothing else of the workspace on it, and its voice not being changed. */
export function assertStyleWritable(name: string): void {
  assertStyleFree(name)
  assertStyleIdle(name)
}

/**
 * For copying the style into a video (Next plan, Phase 9). The copy only reads the style, so videos
 * using it may run meanwhile; the workspace, a chapter's kit copy and a voice being written are kept
 * off it until the copy is done.
 */
export async function holdStyleToCopy<T>(name: string, run: () => Promise<T>): Promise<T> {
  assertStyleFree(name)
  holders.set(name, 'copy')
  try {
    return await run()
  } finally {
    if (holders.get(name) === 'copy') holders.delete(name)
  }
}

/**
 * For a video copying its kit into the style when a chapter finishes (Next plan, Phase 5). The video is
 * busy itself, so only the workspace's own hold is checked: the chat, the board and going back are
 * refused while any video using the style runs, so nothing else of the workspace can be on it. Null
 * when the workspace holds the style; the caller leaves the copy for later.
 */
export async function holdStyleForVideo<T>(name: string, run: () => Promise<T>): Promise<T | null> {
  // A voice being written halfway would go into the version recorded around the copy.
  if (holders.has(name) || voiceChanging(`style:${name}`)) return null
  holders.set(name, 'kit')
  try {
    return await run()
  } finally {
    if (holders.get(name) === 'kit') holders.delete(name)
  }
}

/** Holds the style for one change made by hand, start to finish, so nothing lands halfway through it. */
export async function holdStyle<T>(name: string, work: Exclude<StyleWork, 'chat'>, run: () => Promise<T>): Promise<T> {
  assertStyleWritable(name)
  holders.set(name, work)
  try {
    return await run()
  } finally {
    if (holders.get(name) === work) holders.delete(name)
  }
}
