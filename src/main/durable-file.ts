import { randomUUID } from 'crypto'
import { closeSync, constants, copyFileSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, type Stats } from 'fs'
import { open, rename, rm } from 'fs/promises'
import { basename, dirname, join } from 'path'

/**
 * Files that must survive a power cut (BUG-203). Writing a temp file and renaming it over the old one keeps a
 * reader from seeing half a file, but Windows may save the rename before the bytes: after a power cut the file then
 * has its full size and holds only zeros. So the bytes go to the disk first, then the rename.
 *
 * A few files nothing can be rebuilt from also keep a good copy, `<name>.last-good.json`: what the file held before
 * its last change, which has been on the disk for a while when the power goes. When the file itself turns out
 * damaged, the copy takes its place, and the damaged one stays beside it. A file that only can't be read right now
 * (another program holds it) is never replaced.
 */

/** A disk that can't flush (some network drives) still takes the file, as before. */
const NO_FLUSH = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'])
/** On Windows a rename over a file another process has open fails for a moment. */
const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? ''

function flush(fd: number): void {
  try { fsyncSync(fd) } catch (error) { if (!NO_FLUSH.has(codeOf(error))) throw error }
}

export interface WriteOptions { mode?: number }

/** Writes a new file and has the disk save it. The caller renames it into place. */
export function writeFlushed(path: string, data: string | Uint8Array, { mode }: WriteOptions = {}): void {
  const fd = openSync(path, 'wx', mode ?? 0o666)
  try {
    writeFileSync(fd, data)
    flush(fd)
  } finally {
    closeSync(fd)
  }
}

/** The same for a file that is already written, such as a copy or what another program made. */
export function flushFile(path: string): void {
  let fd: number
  // A copy of a read-only file can't be opened for writing: it is kept as it is.
  try { fd = openSync(path, 'r+') } catch { return }
  try { flush(fd) } finally { closeSync(fd) }
}

export async function flushFileAsync(path: string): Promise<void> {
  const handle = await open(path, 'r+').catch(() => null)
  if (!handle) return
  try {
    await handle.sync().catch((error: unknown) => { if (!NO_FLUSH.has(codeOf(error))) throw error })
  } finally {
    await handle.close()
  }
}

function pause(ms: number): void {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* not allowed here: try again at once */ }
}

/** Replaces the file in one step: after a crash or a power cut it holds the old content or the new. */
export function writeFileDurable(path: string, data: string | Uint8Array, options: WriteOptions = {}): void {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFlushed(temp, data, options)
    for (let attempt = 1; ; attempt++) {
      try {
        renameSync(temp, path)
        return
      } catch (error) {
        if (attempt >= 4 || !RETRY_CODES.has(codeOf(error))) throw error
        pause(attempt * 15)
      }
    }
  } finally {
    try { rmSync(temp, { force: true }) } catch { /* left behind; harmless */ }
  }
}

/** The same without holding up the app, and with more patience for a program that is reading the file. */
export async function writeFileDurableAsync(path: string, data: string | Uint8Array, { mode }: WriteOptions = {}): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    const handle = await open(temp, 'wx', mode ?? 0o666)
    try {
      await handle.writeFile(data)
      await handle.sync().catch((error: unknown) => { if (!NO_FLUSH.has(codeOf(error))) throw error })
    } finally {
      await handle.close()
    }
    for (let attempt = 1; ; attempt++) {
      try {
        await rename(temp, path)
        return
      } catch (error) {
        if (attempt >= 8 || !RETRY_CODES.has(codeOf(error))) throw error
        await new Promise((resolve) => setTimeout(resolve, attempt * 75))
      }
    }
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

// ---- The good copy ---------------------------------------------------------------------------------------------

/**
 * - ok
 * - missing: there is no such file
 * - unreadable: it is there, but can't be read now, isn't a plain file or is too big. Never a reason to replace it.
 * - damaged: its bytes were read, and they aren't the JSON it should hold
 */
export type JsonFile = { state: 'ok'; value: unknown; text: string } | { state: 'missing' } | { state: 'unreadable'; error: unknown } | { state: 'damaged' }

export interface JsonRules {
  maxBytes: number
  /** What the file must hold at least; anything else counts as damaged. */
  valid: (value: unknown) => boolean
}

export const isJsonObject = (value: unknown): boolean => !!value && typeof value === 'object' && !Array.isArray(value)

export function lastGoodPath(path: string): string {
  return `${path.replace(/\.json$/i, '')}.last-good.json`
}

export function readJsonFile(path: string, { maxBytes, valid }: JsonRules): JsonFile {
  let info: Stats
  let text: string
  try {
    info = lstatSync(path)
    if (!info.isFile() || info.size > maxBytes) return { state: 'unreadable', error: new Error(info.isFile() ? 'It is too big.' : 'It is not a plain file.') }
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return codeOf(error) === 'ENOENT' ? { state: 'missing' } : { state: 'unreadable', error }
  }
  try {
    // \s also matches a byte-order mark, which JSON.parse refuses.
    const value: unknown = JSON.parse(text.replace(/^\s+/, ''))
    return valid(value) ? { state: 'ok', value, text } : { state: 'damaged' }
  } catch {
    return { state: 'damaged' }
  }
}

export interface RestoredFile {
  /** The file that was damaged. */
  path: string
  /** When the copy that took its place was saved. */
  savedAt: Date
  /** The damaged file, kept beside it. */
  keptAs: string
}

let listener: ((file: RestoredFile) => void) | null = null
let untold: RestoredFile[] = []

/** Tells the person which file was put back. One restored before anybody listened is told then. */
export function onFileRestored(tell: (file: RestoredFile) => void): void {
  listener = tell
  const waiting = untold
  untold = []
  for (const file of waiting) tell(file)
}

/** Reads the file; when it is damaged and there is a good copy, puts the copy in its place first. */
export function readRestoring(path: string, rules: JsonRules): JsonFile {
  const read = readJsonFile(path, rules)
  if (read.state !== 'damaged') return read
  const goodPath = lastGoodPath(path)
  const good = readJsonFile(goodPath, rules)
  if (good.state !== 'ok') return read
  const keptAs = join(dirname(path), `${basename(path).replace(/\.json$/i, '')}.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 4)}.json`)
  try {
    const savedAt = lstatSync(goodPath).mtime
    // Copied, never moved: a file that is missing for a moment would read as "nothing there".
    copyFileSync(path, keptAs, constants.COPYFILE_EXCL)
    writeFileDurable(path, good.text)
    const restored = { path, savedAt, keptAs }
    if (listener) listener(restored)
    else untold.push(restored)
  } catch { /* held by another program: the content is right, and the next read tries again */ }
  return good
}

/** What the file holds now, when that is worth keeping as its good copy. */
function currentText(path: string, rules: JsonRules): string | null {
  const read = readJsonFile(path, rules)
  return read.state === 'ok' ? read.text : null
}

/** Replaces the file; what it held becomes its good copy. Without one the file is still saved. */
export function writeWithLastGood(path: string, data: string, rules: JsonRules, options: WriteOptions = {}): void {
  const text = currentText(path, rules)
  if (text !== null) try { writeFileDurable(lastGoodPath(path), text, options) } catch { /* the older copy stays */ }
  writeFileDurable(path, data, options)
}

export async function writeWithLastGoodAsync(path: string, data: string, rules: JsonRules, options: WriteOptions = {}): Promise<void> {
  const text = currentText(path, rules)
  if (text !== null) await writeFileDurableAsync(lastGoodPath(path), text, options).catch(() => {})
  await writeFileDurableAsync(path, data, options)
}

/** Makes the copy as new as the file, when something else (the clipping engine) wrote the file since. Never throws. */
export function refreshLastGood(path: string, rules: JsonRules, options: WriteOptions = {}): void {
  try {
    const copy = lastGoodPath(path)
    const saved = lstatSync(copy, { throwIfNoEntry: false })
    if (saved && saved.mtimeMs >= lstatSync(path).mtimeMs) return
    const text = currentText(path, rules)
    if (text !== null) writeFileDurable(copy, text, options)
  } catch { /* nothing lost: the older copy stays */ }
}
