import { existsSync, lstatSync } from 'fs'
import { join } from 'path'
import { agyPacingState } from './agy-gate'
import { readJson, fileTime } from './json-file'
import { MAX_LOOK_BYTES, loadAssets } from './storyboard'
import { findVideo } from './videos'
import { authorizeImage } from '../security'
import type { ImageItem, ImageStatus, ImagesView } from '../../shared/longform-look'

/**
 * A video's images (docs/LONGFORM_PLAN.md § 3 Phase 5): storyboard/assets.json merged with
 * assets/manifest.json, in asset order. Read only: the images task writes the manifest.
 */

const STATUSES: readonly ImageStatus[] = ['todo', 'done', 'failed', 'skipped']

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

/**
 * An image inside the video's folder, authorized for viewing, or null when the path is empty, is
 * missing, isn't a plain file, or leads outside the folder (a link). The path comes from
 * assets.json or manifest.json, which aren't trusted.
 */
function authorizedImage(folder: string, relativePath: unknown): string | null {
  if (typeof relativePath !== 'string' || !relativePath || relativePath.length > 300) return null
  const parts = relativePath.replace(/\\/g, '/').split('/')
  if (relativePath.includes(':') || relativePath.startsWith('/') || parts.some((part) => !part || part === '.' || part === '..')) return null
  try {
    const path = join(folder, ...parts)
    if (!lstatSync(path).isFile()) return null
    return authorizeImage(path, folder)
  } catch {
    return null
  }
}

function textOrNull(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null
}

export function imagesView(id: unknown): ImagesView {
  const video = findVideo(id)
  const problems: string[] = []

  const loaded = loadAssets(video.folder)
  if (!loaded.exists) problems.push('The storyboard’s assets.json is missing. Run the Storyboard phase first.')
  else if (!loaded.readable) problems.push('assets.json couldn’t be read as a list of images (it may be damaged or over 5 MB)')
  else if (!loaded.assets.length) problems.push('assets.json lists no images')
  if (loaded.skipped) problems.push(`${plural(loaded.skipped, 'entry', 'entries')} in assets.json ${loaded.skipped === 1 ? 'was' : 'were'} skipped`)

  const manifestPath = join(video.folder, 'assets', 'manifest.json')
  const manifestExists = existsSync(manifestPath)
  const manifest = manifestExists ? record(readJson(manifestPath, MAX_LOOK_BYTES, video.folder)) : null
  if (manifestExists && !manifest) problems.push('manifest.json couldn’t be read (it may be damaged or over 5 MB), so every image shows as to do')

  const items: ImageItem[] = []
  const counts: Record<ImageStatus, number> = { todo: 0, done: 0, failed: 0, skipped: 0 }
  let doneWithoutFile = 0
  let noCutOut = 0
  let reuseMissing = 0
  for (const asset of loaded.assets) {
    const entry = record(manifest?.[asset.id])
    const saved = entry?.status
    const reused = asset.reuse ? authorizedImage(video.folder, asset.reuse) : null
    let status: ImageStatus
    if (STATUSES.includes(saved as ImageStatus)) status = saved as ImageStatus
    // A reused file is never generated, so the images task may not list it: it is ready when the file is there.
    else status = asset.reuse && reused ? 'done' : 'todo'

    const raw = asset.reuse ? reused : authorizedImage(video.folder, entry?.raw ?? `assets/raw/${asset.id}.png`)
    const cut = asset.greenScreen && !asset.reuse ? authorizedImage(video.folder, entry?.cut ?? `assets/cut/${asset.id}.png`) : null
    if (asset.reuse && !reused) reuseMissing++
    else if (status === 'done' && !raw) doneWithoutFile++
    else if (status === 'done' && asset.greenScreen && !asset.reuse && !cut) noCutOut++

    counts[status]++
    const tries = entry?.tries
    items.push({
      id: asset.id,
      kind: asset.kind,
      size: asset.size,
      greenScreen: asset.greenScreen,
      priority: asset.priority,
      batch: asset.batch,
      fallback: asset.fallback,
      usedIn: asset.usedIn,
      reuse: asset.reuse,
      status,
      raw,
      cut,
      rawVersion: raw ? fileTime(raw) : null,
      cutVersion: cut ? fileTime(cut) : null,
      tries: typeof tries === 'number' && Number.isFinite(tries) && tries >= 0 ? Math.floor(tries) : 0,
      model: textOrNull(entry?.model, 200),
      note: textOrNull(entry?.note, 1000)
    })
  }

  if (reuseMissing) problems.push(`${plural(reuseMissing, 'reused image is', 'reused images are')} missing from the video’s folder`)
  if (doneWithoutFile) problems.push(`${plural(doneWithoutFile, 'image is', 'images are')} marked done but ${doneWithoutFile === 1 ? 'has' : 'have'} no file`)
  if (noCutOut) problems.push(`${plural(noCutOut, 'green-screen image', 'green-screen images')} ${noCutOut === 1 ? 'has' : 'have'} no cut-out yet`)
  if (manifest) {
    const known = new Set(loaded.assets.map((asset) => asset.id))
    const extra = Object.keys(manifest).filter((key) => !known.has(key)).length
    if (loaded.readable && extra) problems.push(`${plural(extra, 'entry', 'entries')} in manifest.json ${extra === 1 ? 'isn’t' : 'aren’t'} in assets.json`)
  }

  return {
    items,
    counts,
    newImages: items.filter((item) => !item.reuse).length,
    agy: agyPacingState(),
    problems
  }
}
