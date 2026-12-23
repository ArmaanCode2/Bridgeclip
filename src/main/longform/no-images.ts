import { existsSync } from 'fs'
import { mkdir } from 'fs/promises'
import { join } from 'path'
import { readJson, writeJsonAtomicAsync } from './json-file'
import { outcome, type TaskOutcome } from './task-common'

/**
 * A storyboard that draws everything in code lists no images, and Images still started Claude to find that
 * out: 55,000 and 84,000 tokens in two Shorts. BridgeClip writes that answer itself.
 */

/** True only for a readable, empty list; anything else is the task's to judge. */
export function nothingToMake(videoFolder: string): boolean {
  const assets = readJson(join(videoFolder, 'storyboard', 'assets.json'), undefined, videoFolder)
  return Array.isArray(assets) && assets.length === 0
}

/** What the images task leaves when there is nothing to do: an empty manifest and a finished log. */
export async function finishWithoutImages(videoFolder: string, startedAt: string): Promise<TaskOutcome> {
  try {
    const manifest = join(videoFolder, 'assets', 'manifest.json')
    await Promise.all([mkdir(join(videoFolder, 'assets'), { recursive: true }), mkdir(join(videoFolder, 'logs'), { recursive: true })])
    if (!existsSync(manifest)) await writeJsonAtomicAsync(manifest, {})
    await writeJsonAtomicAsync(join(videoFolder, 'logs', 'images.json'), {
      task: 'images', status: 'done', startedAt, finishedAt: new Date().toISOString(), ranOn: { provider: 'local', model: 'BridgeClip' }, agyRuns: [],
      outputs: ['assets/manifest.json'], summary: 'Nothing to make: storyboard/assets.json is an empty list, so every picture is drawn in code. No Claude run, no image quota used.',
      images: { planned: 0, done: 0, failed: 0, skipped: 0 }, needsFixingUpstream: [], notVerified: []
    })
    return outcome('done')
  } catch (error) {
    return outcome('blocked', `There are no images to make, but that couldn’t be written down: ${error instanceof Error ? error.message : 'unknown error'}`)
  }
}
