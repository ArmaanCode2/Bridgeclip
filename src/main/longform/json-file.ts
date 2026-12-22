import { existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { rename, unlink, writeFile } from 'fs/promises'
import { randomUUID } from 'crypto'
import { isWithinDirectory } from '../security'

/**
 * Small JSON files for Long-form. Every write goes to a temp file in the same folder and is then
 * renamed over the old file, so a crash or a reader never sees half a file.
 */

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
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, path)
  } finally {
    if (existsSync(temp)) {
      try { unlinkSync(temp) } catch { /* left for the next start */ }
    }
  }
}

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * For files a task may be reading at the same moment (project.json). On Windows a rename over a
 * file another process has open fails for a moment, so it tries a few more times.
 */
export async function writeJsonAtomicAsync(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8' })
    for (let attempt = 1; ; attempt++) {
      try {
        await rename(temp, path)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? ''
        if (attempt >= 8 || !RETRY_CODES.has(code)) throw error
        await wait(attempt * 75)
      }
    }
  } finally {
    await unlink(temp).catch(() => {})
  }
}
