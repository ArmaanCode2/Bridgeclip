import { voiceChanging } from './qwen-turn'
import { assertStyleIdle } from './styles'

/**
 * Which styles the Style workspace is changing now (docs/LONGFORM_NEXT_PLAN.md Phase 3): a chat reply
 * being written, a reference being added or removed, or going back to a version. While one is, the
 * style's files belong to it: nothing else may write them, start a video with them, delete them or run
 * a Style phase on them.
 */

type StyleWork = 'chat' | 'board' | 'restore'

const holders = new Map<string, StyleWork>()

export function styleChatBusy(name: string): boolean {
  return holders.has(name)
}

export function markStyleChatting(name: string, on: boolean): void {
  if (on) holders.set(name, 'chat')
  else if (holders.get(name) === 'chat') holders.delete(name)
}

/** Before the Style workspace changes a style's files: idle, nothing else of the workspace on it, and its voice not being changed. */
export function assertStyleWritable(name: string): void {
  const work = holders.get(name)
  if (work === 'chat') throw new Error('The chat is changing this style right now. Wait for its reply to finish, or stop it.')
  if (work) throw new Error(`BridgeClip is changing this style right now (${work === 'board' ? 'a reference' : 'going back to a version'}). Wait a moment, then try again.`)
  if (voiceChanging(`style:${name}`)) throw new Error('This style’s voice is being changed. Wait a moment, then try again.')
  assertStyleIdle(name)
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
