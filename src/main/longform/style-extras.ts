import { mkdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { dialog, nativeImage, type BrowserWindow } from 'electron'
import { authorizeImage } from '../security'
import { readJson } from './json-file'
import { imageType } from './review-notes'
import { assertStyleWritable, holdStyle } from './style-busy'
import { asVersion, fileAtVersion, styleVersions } from './style-versions'
import { styleFolder, styleLibrary, styleLookOf, workspaceStyleFolder } from './styles'
import type { StyleSummary } from '../../shared/longform-look'
import type { StyleVersionLook } from '../../shared/longform-style-chat'

/**
 * Style workspace extras (docs/LONGFORM_NEXT_PLAN.md Phase 8): the person's own picture as the style
 * sample (no AI cost), and two versions' look side by side.
 */

const PICTURE_MAX = 15 * 1024 * 1024
const SIXTEEN_NINE = 16 / 9
/** Smaller than this, the sample would look soft on a 1920×1080 frame. */
const MIN_WIDTH = 960
/** Larger than this is refused before decoding (a small file can still hold a huge picture). */
const MAX_SIDE = 8192
/** Bigger pictures are scaled down to this width, the size the videos use. */
const SAMPLE_WIDTH = 1920

/**
 * A picture the person picks in main's own file picker becomes refs/style-sample.png: a PNG or JPG of
 * at most 15 MB, 16:9 within 1%, 960 to 8192 px wide, converted to PNG and scaled down to 1920 px wide
 * when bigger. One version. Null when the picker was cancelled.
 */
export async function setSamplePicture(window: BrowserWindow | null, name: unknown): Promise<StyleSummary[] | null> {
  const folder = styleFolder(name)
  assertStyleWritable(name as string)
  if (!window) return null
  const picked = await dialog.showOpenDialog(window, {
    title: 'Use a picture as the style sample',
    properties: ['openFile'],
    filters: [{ name: 'Pictures (16:9)', extensions: ['png', 'jpg', 'jpeg'] }]
  })
  if (picked.canceled || picked.filePaths.length === 0) return null
  const png = samplePng(picked.filePaths[0])
  await holdStyle(name as string, 'sample', () => asVersion(folder, 'Used my picture as the sample', () => {
    mkdirSync(join(folder, 'refs'), { recursive: true })
    writeFileSync(join(folder, 'refs', 'style-sample.png'), png)
  }))
  return styleLibrary()
}

/** The picture checked by its bytes and size, as PNG bytes; an error that says what to fix otherwise. */
function samplePng(file: string): Buffer {
  const info = statSync(file)
  if (!info.isFile() || info.size > PICTURE_MAX) throw new Error('Pick a picture of at most 15 MB.')
  const bytes = readFileSync(file)
  const type = imageType(bytes)
  if (type !== 'png' && type !== 'jpg') throw new Error('Only PNG and JPG pictures can be the sample.')
  const header = headerSize(bytes, type)
  if (!header) throw new Error('That picture couldn’t be read.')
  if (header.width > MAX_SIDE || header.height > MAX_SIDE) throw new Error(`That picture is ${header.width}×${header.height}. Use one at most ${MAX_SIDE} px on each side (1920×1080 is best).`)
  const image = nativeImage.createFromBuffer(bytes)
  if (image.isEmpty()) throw new Error('That picture couldn’t be read.')
  const { width, height } = image.getSize()
  if (Math.abs(width / height - SIXTEEN_NINE) / SIXTEEN_NINE > 0.01) throw new Error(`That picture is ${width}×${height}, not 16:9. Crop it to 16:9 (for example 1920×1080) first.`)
  if (width < MIN_WIDTH) throw new Error(`That picture is only ${width} px wide. Use one at least ${MIN_WIDTH} px wide (1920 is best).`)
  return (width > SAMPLE_WIDTH ? image.resize({ width: SAMPLE_WIDTH, quality: 'best' }) : image).toPNG()
}

/** Width and height from a PNG's IHDR or a JPG's frame header, read without decoding the picture. */
export function headerSize(bytes: Buffer, type: 'png' | 'jpg'): { width: number; height: number } | null {
  if (type === 'png') {
    if (bytes.length < 24 || bytes.toString('latin1', 12, 16) !== 'IHDR') return null
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
  }
  let at = 2
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return null
    const marker = bytes[at + 1]
    if (marker === 0xff) { at += 1; continue }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { at += 2; continue }
    // SOF0 to SOF15 hold the size; C4, C8 and CC are other markers in the same range.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) }
    }
    at += 2 + bytes.readUInt16BE(at + 2)
  }
  return null
}

/** One version's look: its title, palette and fonts from style.json, and its sample picture. */
export function styleVersionLook(name: unknown, version: unknown): StyleVersionLook {
  const folder = workspaceStyleFolder(name)
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 0) throw new Error('Invalid version')
  const json = fileAtVersion(folder, version, 'style.json')
  const look = styleLookOf(json ? readJson(json, 5 * 1024 * 1024, folder) : null)
  const sampleFile = fileAtVersion(folder, version, 'refs/style-sample.png')
  let sample: string | null = null
  if (sampleFile) {
    try { sample = authorizeImage(sampleFile, folder) } catch { sample = null }
  }
  const entry = styleVersions(folder).versions.find((item) => item.n === version)
  return { n: version, message: entry?.message ?? '', at: entry?.at ?? null, title: look.title, palette: look.palette, fonts: look.fonts, sample, hasStyleJson: json !== null }
}
