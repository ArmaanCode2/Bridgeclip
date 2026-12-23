import { existsSync } from 'fs'
import { join } from 'path'

/**
 * The part of a music change (change-music.ts) that others look at too: its record on disk while files are
 * replaced, and the mixes running now. Apart from it, so the runner and Apply style don't load the whole feature.
 */
export const swapPath = (folder: string): string => join(folder, '.work', 'music', 'swap.json')

/** Videos whose record has served its purpose though it couldn't be removed yet: it must not undo anything. */
export const finishedSwaps = new Set<string>()

export const MUSIC_HALF_DONE = 'A music change of this video stopped halfway, and its files can’t be put back yet because another program is using them. Close it and try again in a moment.'

/** A change was cut short and isn't undone yet: the video's sound plan, credits and description may not belong together. */
export function musicHalfDone(folder: string): boolean {
  return !finishedSwaps.has(folder) && existsSync(swapPath(folder))
}

/** The mix or export running for a video, by its id. */
export const musicJobs = new Map<string, AbortController>()

/** will-quit: a mix would go on without BridgeClip and leave gigabytes behind. */
export function stopMusicForQuit(): void {
  for (const job of musicJobs.values()) job.abort()
}
