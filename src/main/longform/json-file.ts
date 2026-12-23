import { lstatSync, readFileSync } from 'fs'
import { isWithinDirectory } from '../security'
import { writeFileDurable, writeFileDurableAsync } from '../durable-file'

/**
 * Small JSON files for Long-form. Every write goes to a temp file in the same folder and is then
 * renamed over the old file, so a crash, a power cut or a reader never sees half a file (durable-file.ts).
 */

/** When the file last changed (ms), so a page shows one made again under the same name; null when it can't be read. */
export function fileTime(path: string): number | null {
  try { return lstatSync(path).mtimeMs } catch { return null }
}

/**
 * The file's text, or null when it is missing, too big or not a plain file. With `within`, also null
 * unless the file's real path is inside that folder (a linked parent folder is refused).
 */
export function readPlainText(path: string, maxBytes: number, within?: string): string | null {
  try {
    if (within && !isWithinDirectory(path, within)) return null
    const info = lstatSync(path)
    return info.isFile() && info.size <= maxBytes ? readFileSync(path, 'utf8') : null
  } catch {
    return null
  }
}

/** The parsed file, or null when readPlainText has nothing to give or it isn't JSON. */
export function readJson(path: string, maxBytes = 4 * 1024 * 1024, within?: string): unknown {
  try {
    // \s also matches a byte-order mark, which JSON.parse refuses.
    return JSON.parse((readPlainText(path, maxBytes, within) ?? '').replace(/^\s+/, ''))
  } catch {
    return null
  }
}

/** For BridgeClip's own files in the app data folder, where nothing else holds them open. */
export function writeJsonAtomic(path: string, value: unknown): void {
  writeFileDurable(path, JSON.stringify(value, null, 2), { mode: 0o600 })
}

/** For files a task may be reading at the same moment: it waits for that longer. */
export async function writeJsonAtomicAsync(path: string, value: unknown): Promise<void> {
  await writeFileDurableAsync(path, `${JSON.stringify(value, null, 2)}\n`)
}
