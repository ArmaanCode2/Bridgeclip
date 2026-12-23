import { randomUUID } from 'crypto'
import { constants as fsConstants, existsSync, lstatSync, readdirSync } from 'fs'
import { copyFile, mkdir, readFile, rename, rm, rmdir } from 'fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { flushFileAsync, readJsonFile, type JsonFile } from '../durable-file'
import { logger, errorSummary } from '../logger'
import { isWithinDirectory } from '../security'
import { readJson, writeJsonAtomic } from './json-file'
import type { StyleVersion, StyleVersionsView } from '../../shared/longform-style-chat'

/**
 * A style's versions (docs/LONGFORM_NEXT_PLAN.md Phase 3), in `<style>/.versions/`: one starting copy
 * (`baseline/`) and, for each change, only the files it wrote or removed (`<n>/files/`, `<n>/manifest.json`).
 * The state at version n is the starting copy with versions up to n laid over it. Going back writes that
 * state and records it as a new version, so it can be undone too. Changes made outside the chat are
 * recorded before each message, so going back never silently drops them. The last 30 versions are kept,
 * at most 500 MB: older ones fold into the starting copy.
 */

const MAX_VERSIONS = 30
const MAX_BYTES = 500 * 1024 * 1024
const MAX_FILES = 5000
/** Folders at the style's top that aren't part of the look: the app's own and a task's scratch space. */
const SKIPPED = new Set(['.chat', '.versions', '.work', 'runner'])
/** Tool folders skipped at any depth. */
const SKIPPED_ANYWHERE = new Set(['node_modules', '.git'])
const SAFE_PATH = /^(?!.*(?:^|\/)\.\.(?:\/|$))[^:*?"<>|\\]{1,300}$/

interface Tracked { size: number; mtimeMs: number }

interface Index {
  tracked: Record<string, Tracked>
  next: number
  baselineAt: string
}

interface Manifest {
  n: number
  at: string
  message: string
  files: { path: string; change: 'write' | 'delete' }[]
  bytes: number
}

const versionsFolder = (folder: string): string => join(folder, '.versions')
const indexPath = (folder: string): string => join(versionsFolder(folder), 'index.json')
const baselineFolder = (folder: string): string => join(versionsFolder(folder), 'baseline')
const toDisk = (root: string, path: string): string => join(root, ...path.split('/'))

/**
 * The style's files that make up its look, by forward-slash path, with size and time. Throws past
 * 5,000 files: a version that silently left files out could later write over them.
 */
export function trackedFiles(folder: string): Map<string, Tracked> {
  const files = new Map<string, Tracked>()
  const walk = (dir: string, prefix: string): void => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if ((!prefix && SKIPPED.has(entry.name)) || SKIPPED_ANYWHERE.has(entry.name)) continue
      if (files.size >= MAX_FILES) throw new Error(`This style has more than ${MAX_FILES.toLocaleString('en-US')} files, too many to keep versions of. Remove what it doesn’t need.`)
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full, path)
      else if (entry.isFile() && SAFE_PATH.test(path)) {
        try {
          const info = lstatSync(full)
          if (!info.isFile()) continue
          files.set(path, { size: info.size, mtimeMs: Math.floor(info.mtimeMs) })
        } catch { /* gone meanwhile */ }
      }
    }
  }
  walk(folder, '')
  return files
}

const isIndex = (value: unknown): boolean => {
  const raw = value as Partial<Index> | null
  return !!raw && typeof raw === 'object' && typeof raw.next === 'number' && !!raw.tracked && typeof raw.tracked === 'object'
}

/** The list of versions and what is wrong with it: a list that is damaged or held by another program is not a missing one (BUG-215). */
function indexFile(folder: string): JsonFile {
  if (existsSync(versionsFolder(folder)) && !landsInside(versionsFolder(folder), folder)) throw refusedLink('.versions')
  return readJsonFile(indexPath(folder), { maxBytes: 8 * 1024 * 1024, valid: isIndex })
}

function readIndex(folder: string): Index | null {
  const read = isWithinDirectory(indexPath(folder), folder) ? readJsonFile(indexPath(folder), { maxBytes: 8 * 1024 * 1024, valid: isIndex }) : null
  if (read?.state !== 'ok') return null
  const raw = read.value as Partial<Index>
  return { tracked: raw.tracked as Record<string, Tracked>, next: Math.max(1, Math.floor(raw.next!)), baselineAt: typeof raw.baselineAt === 'string' ? raw.baselineAt : new Date(0).toISOString() }
}

function checkedManifest(raw: unknown): Manifest | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  if (typeof value.n !== 'number' || !Number.isInteger(value.n) || value.n < 1 || !Array.isArray(value.files)) return null
  const files = value.files.filter((entry): entry is Manifest['files'][number] => !!entry && typeof entry === 'object'
    && typeof (entry as Record<string, unknown>).path === 'string' && SAFE_PATH.test((entry as Record<string, unknown>).path as string)
    && ((entry as Record<string, unknown>).change === 'write' || (entry as Record<string, unknown>).change === 'delete'))
  return {
    n: value.n,
    at: typeof value.at === 'string' ? value.at : new Date(0).toISOString(),
    message: typeof value.message === 'string' ? value.message.slice(0, 300) : '',
    files,
    bytes: typeof value.bytes === 'number' && Number.isFinite(value.bytes) ? value.bytes : 0
  }
}

/** Every kept version, oldest first. A folder that isn't a version (or a damaged manifest) is skipped. */
function manifests(folder: string): Manifest[] {
  let names: string[] = []
  try { names = readdirSync(versionsFolder(folder)).filter((name) => /^\d{1,7}$/.test(name)) } catch { return [] }
  return names
    .map((name) => checkedManifest(readJson(join(versionsFolder(folder), name, 'manifest.json'), 4 * 1024 * 1024, folder)))
    .filter((manifest): manifest is Manifest => !!manifest)
    .sort((a, b) => a.n - b.n)
}

/** A file inside the versions folder, or null when the path leads elsewhere or through a link. */
function storedFile(folder: string, root: string, path: string): string | null {
  if (!SAFE_PATH.test(path)) return null
  const file = toDisk(root, path)
  try {
    return landsInside(file, folder) && lstatSync(file).isFile() ? file : null
  } catch {
    return null
  }
}

type RefusedLinkError = NodeJS.ErrnoException & { linkPath: string }

export function refusedLink(label: string): RefusedLinkError {
  const error = new Error(`${label} goes through a link, so nothing was changed there.`) as RefusedLinkError
  error.code = 'ELOOP'
  error.linkPath = label
  return error
}

async function copyInto(source: string, target: string, root: string): Promise<void> {
  if (!landsInside(target, root)) throw refusedLink(basename(target))
  const sourceInfo = lstatSync(source)
  if (!sourceInfo.isFile()) throw refusedLink(basename(source))
  await mkdir(dirname(target), { recursive: true })
  if (!landsInside(target, root)) throw refusedLink(basename(target))
  const afterMkdirInfo = lstatSync(source)
  if (!afterMkdirInfo.isFile()) throw refusedLink(basename(source))
  const temp = join(dirname(target), `.bc-${randomUUID().slice(0, 8)}.tmp`)
  let tempCreated = false
  try {
    await copyFile(source, temp, fsConstants.COPYFILE_EXCL)
    tempCreated = true
    await flushFileAsync(temp)
    if (!landsInside(target, root)) throw refusedLink(basename(target))
    await rename(temp, target)
    tempCreated = false
  } catch (error) {
    if (tempCreated) await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

const versionNames = (folder: string): string[] => {
  try { return readdirSync(versionsFolder(folder)).filter((name) => /^\d{1,7}$/.test(name)) } catch { return [] }
}
const stamp = (): string => new Date().toISOString().replace(/[:.]/g, '-')

/**
 * The list is damaged (a power cut) but the versions are there (BUG-215): the list is made again from them. What the
 * style's files are compared with is the last version, so a change made since is still seen as one. Versions that
 * can't rebuild a state are moved aside inside .versions, where nothing copies them into a video, and never deleted:
 * `aside` is the folder they are in then.
 */
async function rebuildIndex(folder: string): Promise<{ rebuilt: boolean; aside: string | null }> {
  const versions = versionsFolder(folder)
  const names = versionNames(folder)
  try {
    assertIntact(folder)
  } catch (error) {
    logger.warn('longform.style_versions.kept_aside', errorSummary(error))
    const name = `damaged-${stamp()}`
    const aside = join(versions, name)
    await mkdir(aside, { recursive: true })
    // The list goes last: stopped halfway, the next try still finds it damaged and moves the rest.
    for (const item of [...names, 'baseline', 'index.json']) {
      if (lstatSync(join(versions, item), { throwIfNoEntry: false })) await rename(join(versions, item), join(aside, item))
    }
    return { rebuilt: false, aside: names.length ? name : null }
  }
  const kept = manifests(folder)
  const last = stateAt(folder, kept.length ? kept[kept.length - 1].n : 0)
  const changed: Tracked = { size: -1, mtimeMs: -1 }
  const tracked: Record<string, Tracked> = {}
  const now = trackedFiles(folder)
  for (const [path, source] of last) {
    if (source === null) continue
    const info = now.get(path)
    tracked[path] = info && await sameContent(source, toDisk(folder, path)) ? info : changed
  }
  await copyFile(indexPath(folder), join(versions, `index.damaged-${stamp()}.json`))
  writeJsonAtomic(indexPath(folder), {
    tracked, next: Math.max(0, ...names.map(Number)) + 1, baselineAt: lstatSync(baselineFolder(folder)).mtime.toISOString()
  } satisfies Index)
  logger.warn('longform.style_versions.list_rebuilt', { versions: kept.length })
  return { rebuilt: true, aside: null }
}

/**
 * The starting copy, made the first time: every file of the style as it is now. Without an index,
 * older version folders can't be trusted (they would lay stale files over the new start), so they go.
 * Returns the folder in .versions that damaged versions were just moved to, or null.
 */
export async function ensureBaseline(folder: string): Promise<string | null> {
  const index = indexFile(folder)
  if (index.state === 'ok') return null
  if (index.state === 'unreadable') throw new Error('The saved versions of this style can’t be read right now, so nothing was changed. Try again in a moment.')
  if (!landsInside(baselineFolder(folder), folder)) throw refusedLink('.versions/baseline')
  const { rebuilt, aside } = index.state === 'damaged' ? await rebuildIndex(folder) : { rebuilt: false, aside: null }
  if (rebuilt) return null
  const files = trackedFiles(folder)
  try {
    for (const name of readdirSync(versionsFolder(folder))) {
      if (/^\d{1,7}$/.test(name)) await rm(join(versionsFolder(folder), name), { recursive: true, force: true, maxRetries: 3 })
    }
  } catch { /* no versions folder yet */ }
  await rm(baselineFolder(folder), { recursive: true, force: true, maxRetries: 3 })
  await mkdir(baselineFolder(folder), { recursive: true })
  for (const path of files.keys()) await copyInto(toDisk(folder, path), toDisk(baselineFolder(folder), path), folder)
  await mkdir(versionsFolder(folder), { recursive: true })
  writeJsonAtomic(indexPath(folder), { tracked: Object.fromEntries(files), next: 1, baselineAt: new Date().toISOString() } satisfies Index)
  return aside
}

/** The newest folder of versions that were moved aside because they were damaged, for the page to name (BUG-215). */
function versionsAside(folder: string): string | null {
  try {
    const versions = versionsFolder(folder)
    const names = readdirSync(versions).filter((name) => name.startsWith('damaged-') && readdirSync(join(versions, name)).some((item) => /^\d{1,7}$/.test(item)))
    return names.sort().at(-1) ?? null
  } catch {
    return null
  }
}

/**
 * Records what changed since the last version (written or removed files) as a new version. Null when
 * nothing did. The caller makes sure nothing else writes the style meanwhile.
 */
export async function recordVersion(folder: string, message: string, options: { prune?: boolean } = {}): Promise<number | null> {
  await ensureBaseline(folder)
  const index = readIndex(folder)!
  const now = trackedFiles(folder)
  const changes: Manifest['files'] = []
  for (const [path, info] of now) {
    const before = index.tracked[path]
    if (!before || before.size !== info.size || before.mtimeMs !== info.mtimeMs) changes.push({ path, change: 'write' })
  }
  for (const path of Object.keys(index.tracked)) if (!now.has(path)) changes.push({ path, change: 'delete' })
  if (!changes.length) return null
  const n = index.next
  const root = join(versionsFolder(folder), String(n))
  if (!landsInside(versionsFolder(folder), folder)) throw refusedLink('.versions')
  if (!landsInside(root, folder)) throw refusedLink(`.versions/${n}`)
  // Made here too: a change that only removes files writes no file into it.
  await mkdir(root, { recursive: true })
  let bytes = 0
  for (const change of changes) {
    if (change.change !== 'write') continue
    await copyInto(toDisk(folder, change.path), toDisk(join(root, 'files'), change.path), folder)
    bytes += now.get(change.path)?.size ?? 0
  }
  writeJsonAtomic(join(root, 'manifest.json'), { n, at: new Date().toISOString(), message: message.replace(/\s+/g, ' ').trim().slice(0, 300), files: changes, bytes } satisfies Manifest)
  writeJsonAtomic(indexPath(folder), { tracked: Object.fromEntries(now), next: n + 1, baselineAt: index.baselineAt } satisfies Index)
  if (options.prune !== false) await prune(folder)
  return n
}

/** Folds the oldest versions into the starting copy while there are more than 30, or they take over 500 MB. */
async function prune(folder: string): Promise<void> {
  // Folding into a starting copy that's gone or replaced by a link would corrupt it or write outside.
  if (!landsInside(baselineFolder(folder), folder) || !isFolder(baselineFolder(folder))) return
  let kept = manifests(folder)
  const total = (): number => kept.reduce((sum, manifest) => sum + manifest.bytes, 0)
  while (kept.length > 1 && (kept.length > MAX_VERSIONS || total() > MAX_BYTES)) {
    const oldest = kept[0]
    const root = join(versionsFolder(folder), String(oldest.n))
    const base = baselineFolder(folder)
    // Validate every removal and write before touching baseline/, so a missing or linked entry never leaves a partial fold.
    const deletes: string[] = []
    const writes: { source: string; dest: string }[] = []
    for (const change of oldest.files) {
      const dest = toDisk(base, change.path)
      if (!landsInside(dest, folder)) return
      if (change.change === 'delete') deletes.push(dest)
      else {
        const source = storedFile(folder, join(root, 'files'), change.path)
        if (!source) return // A damaged version stays as it is; going back refuses rather than guess.
        writes.push({ source, dest })
      }
    }
    // Removals first: a case-only rename (Hero.png → hero.png) is the same file on Windows.
    for (const dest of deletes) {
      if (!landsInside(dest, folder)) return
      await rm(dest, { force: true })
    }
    for (const { source, dest } of writes) {
      if (!landsInside(dest, folder)) return
      await copyInto(source, dest, folder)
    }
    // The manifest goes first, so a removal cut short leaves a folder that isn't a version, never a version without its files.
    const manifestFile = join(root, 'manifest.json')
    if (!landsInside(root, folder) || !landsInside(manifestFile, folder)) return
    try {
      await rm(manifestFile, { force: true, maxRetries: 3 })
    } catch {
      return
    }
    if (!landsInside(root, folder)) return
    await rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => {})
    const index = readIndex(folder)
    if (index) writeJsonAtomic(indexPath(folder), { ...index, baselineAt: oldest.at })
    kept = kept.slice(1)
  }
}

/**
 * Refuses before anything changes when the saved versions can't rebuild a state: the starting copy is
 * gone, a numbered folder has no readable manifest, or a version lists a file it doesn't hold. Going
 * back would otherwise take a missing file for a removed one, and delete the real file.
 */
function assertIntact(folder: string): void {
  const damaged = (what: string): Error => new Error(`The saved versions are damaged (${what}), so going back would lose files. Nothing was changed. Copy the style folder somewhere safe before anything else.`)
  try {
    if (!landsInside(baselineFolder(folder), folder) || !lstatSync(baselineFolder(folder)).isDirectory()) throw damaged('the starting copy is missing')
  } catch (error) {
    throw error instanceof Error && error.message.startsWith('The saved versions') ? error : damaged('the starting copy is missing')
  }
  let names: string[] = []
  try { names = readdirSync(versionsFolder(folder)).filter((name) => /^\d{1,7}$/.test(name)) } catch { names = [] }
  const kept = manifests(folder)
  if (kept.length !== names.length) {
    // A folder left by a removal cut short (no manifest at all) is harmless; one with a broken manifest isn't.
    for (const name of names) {
      if (!kept.some((manifest) => String(manifest.n) === name) && existsSync(join(versionsFolder(folder), name, 'manifest.json'))) throw damaged(`v${name} can’t be read`)
    }
  }
  for (const manifest of kept) {
    const root = join(versionsFolder(folder), String(manifest.n), 'files')
    for (const change of manifest.files) {
      if (change.change === 'write' && !storedFile(folder, root, change.path)) throw damaged(`v${manifest.n} is missing ${change.path}`)
    }
  }
}

/** Which stored file (or none) each path has at version n: the starting copy with versions up to n over it. */
function stateAt(folder: string, n: number): Map<string, string | null> {
  const state = new Map<string, string | null>()
  const base = baselineFolder(folder)
  const walk = (dir: string, prefix: string): void => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(join(dir, entry.name), path)
      else if (entry.isFile() && SAFE_PATH.test(path)) state.set(path, join(dir, entry.name))
    }
  }
  walk(base, '')
  for (const manifest of manifests(folder)) {
    if (manifest.n > n) break
    const root = join(versionsFolder(folder), String(manifest.n), 'files')
    for (const change of manifest.files) {
      if (change.change === 'delete') {
        state.set(change.path, null)
        continue
      }
      const stored = storedFile(folder, root, change.path)
      if (!stored) throw new Error(`The saved versions are damaged (v${manifest.n} is missing ${change.path}), so going back would lose files. Nothing was changed.`)
      state.set(change.path, stored)
    }
  }
  return state
}

/** True when `file` stays inside `folder` and no existing segment (including `file` itself) is a symlink or junction. */
export function landsInside(file: string, folder: string): boolean {
  const root = resolve(folder)
  const target = resolve(file)
  const rel = relative(root, target)
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) return false
  const segments = rel.split(sep)
  let current = root
  for (let i = 0; i < segments.length; i++) {
    current = join(current, segments[i])
    const isLast = i === segments.length - 1
    try {
      const info = lstatSync(current)
      if (info.isSymbolicLink()) return false
      if (!isLast && !info.isDirectory()) return isWithinDirectory(dirname(current), root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return false
      return isWithinDirectory(dirname(current), root)
    }
  }
  return isWithinDirectory(dirname(target), root)
}

async function sameContent(a: string, b: string): Promise<boolean> {
  try {
    const infoA = lstatSync(a)
    const infoB = lstatSync(b)
    if (!infoA.isFile() || !infoB.isFile() || infoA.size !== infoB.size) return false
    return (await readFile(a)).equals(await readFile(b))
  } catch {
    return false
  }
}

/**
 * Makes the style look as it did at version n (0 is the starting point) and records that as a new
 * version. Changes made outside the chat are recorded first. Returns the new version, or null when
 * the style already looked like that.
 */
export async function restoreVersion(folder: string, n: number): Promise<number | null> {
  // A damaged list is made again first, and one that can't be read now stops here.
  const aside = indexFile(folder).state !== 'missing' ? await ensureBaseline(folder) : null
  if (aside) throw new Error(`The saved versions of this style are damaged, so it can’t go back. They are kept in the style’s folder, in .versions/${aside}, and new versions are counted from the style as it is now.`)
  if (readIndex(folder)) {
    assertIntact(folder)
    const preKept = manifests(folder)
    if (n !== 0 && !preKept.some((manifest) => manifest.n === n)) throw new Error('That version is no longer kept.')
    // Refuse symlink destinations before recording outside changes, so a rejected restore never writes a bogus version or prunes.
    for (const [path, source] of stateAt(folder, n)) {
      if (source !== null && !landsInside(toDisk(folder, path), folder)) throw refusedLink(path)
    }
  }
  // Old versions are folded only once the style is back: folding now could take the chosen one, or move the starting point (BUG-261).
  await recordVersion(folder, 'Changed outside the chat', { prune: false })
  assertIntact(folder)
  const kept = manifests(folder)
  if (n !== 0 && !kept.some((manifest) => manifest.n === n)) throw new Error('That version is no longer kept.')
  const target = stateAt(folder, n)
  // The style as it is now: the version just recorded. A go-back that can't finish is put back to it.
  const before = stateAt(folder, kept.length ? kept[kept.length - 1].n : 0)
  const current = trackedFiles(folder)
  const paths = [...new Set([...current.keys(), ...target.keys()])]
  // Refuse before changing anything if any path this restore touches goes through a link.
  for (const path of paths) {
    const source = target.get(path) ?? null
    if (source === null && !current.has(path)) continue
    if (!landsInside(toDisk(folder, path), folder)) throw refusedLink(path)
  }
  const changed: string[] = []
  try {
    for (const path of paths) {
      const source = target.get(path) ?? null
      const file = toDisk(folder, path)
      if (source === null) {
        if (!current.has(path)) continue
        if (!landsInside(file, folder)) throw refusedLink(path)
        changed.push(path)
        await rm(file, { force: true })
      } else if (!current.has(path) || !(await sameContent(source, file))) {
        if (!landsInside(file, folder)) throw refusedLink(path)
        changed.push(path)
        // A path that was a folder and is a file at version n: its files were removed above, so the
        // folder is empty now (rmdir refuses one that isn't).
        if (isFolder(file)) await rmdir(file)
        await copyInto(source, file, folder)
      }
    }
  } catch (error) {
    // One file can be open in another program on Windows (BUG-123). Earlier files are already changed.
    const stopped = (error as Partial<RefusedLinkError>)?.linkPath ?? changed[changed.length - 1] ?? 'A file'
    const code = (error as NodeJS.ErrnoException)?.code ?? 'unknown error'
    const locked = code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
    const why = code === 'ELOOP' ? 'goes through a link' : code === 'EBUSY' ? 'is open in another program' : locked ? `is open in another program or can’t be changed (${code})` : `couldn’t be changed (${code})`
    const then = locked ? 'Close it, then' : 'Then'
    if (await putBack(folder, before, changed)) {
      // Each path put back is as recorded: its new time must not read as a change made outside the chat.
      const index = readIndex(folder)
      if (index) {
        const now = trackedFiles(folder)
        const tracked = { ...index.tracked }
        for (const path of changed) {
          const info = now.get(path)
          if (info) tracked[path] = info
          else delete tracked[path]
        }
        writeJsonAtomic(indexPath(folder), { ...index, tracked } satisfies Index)
      }
      throw new Error(`${stopped} ${why}, so BridgeClip couldn’t go back. Nothing was changed. ${then} try again.`)
    }
    // Recorded under its own name, without folding old versions away: version n stays there to go back to.
    const recorded = await recordVersion(folder, n === 0 ? 'Going back to the starting point stopped partway' : `Going back to v${n} stopped partway`, { prune: false })
      .then(() => true, (recordError) => {
        logger.warn('longform.style_versions.partial_not_recorded', errorSummary(recordError))
        return false
      })
    throw new Error(recorded
      ? `${stopped} ${why}, so going back stopped partway. The style is recorded as it is now. ${then} go back again.`
      : `${stopped} ${why}, so going back stopped partway, and BridgeClip couldn’t record the style as it is now. ${then} go back again.`)
  }
  const recorded = await recordVersion(folder, n === 0 ? 'Went back to the starting point' : `Went back to v${n}`)
  if (recorded === null) await prune(folder)
  return recorded
}

function isFolder(file: string): boolean {
  try { return lstatSync(file).isDirectory() } catch { return false }
}

/**
 * Puts the given paths back as they are in `state`, then checks each one is. False when one isn't.
 * Last change first: on Windows a rename that only changes letter case (Hero.png, hero.png) is two
 * paths for one file, and undoing in the same order would delete it.
 */
async function putBack(folder: string, state: Map<string, string | null>, paths: string[]): Promise<boolean> {
  let safe = true
  for (const path of [...paths].reverse()) {
    const source = state.get(path) ?? null
    const file = toDisk(folder, path)
    if (!landsInside(file, folder)) { safe = false; continue }
    try {
      if (source === null) await rm(file, { force: true })
      else {
        if (isFolder(file)) await rmdir(file)
        if (!(await sameContent(source, file))) await copyInto(source, file, folder)
      }
    } catch { /* checked below */ }
  }
  if (!safe) return false
  const now = trackedFiles(folder)
  for (const path of paths) {
    const source = state.get(path) ?? null
    const file = toDisk(folder, path)
    if (!landsInside(file, folder)) return false
    if (source === null ? now.has(path) : !now.has(path) || !(await sameContent(source, file))) return false
  }
  return true
}

export function styleVersions(folder: string): StyleVersionsView {
  const index = readIndex(folder)
  const kept = manifests(folder)
  const aside = versionsAside(folder)
  // While the list is damaged, the starting copy itself says when it was made.
  const started = index?.baselineAt ?? (lstatSync(baselineFolder(folder), { throwIfNoEntry: false })?.mtime ?? new Date(0)).toISOString()
  const versions: StyleVersion[] = [
    { n: 0, at: started, message: aside ? `Starting point. The versions before it were damaged and are kept in .versions/${aside}.` : 'Starting point', files: [], bytes: 0 },
    ...kept.map(({ n, at, message, files, bytes }) => ({ n, at, message, files: files.map((file) => `${file.change === 'delete' ? '− ' : ''}${file.path}`).slice(0, 200), bytes }))
  ]
  return { versions, current: kept.length ? kept[kept.length - 1].n : 0 }
}

/**
 * A change BridgeClip makes to a style (a picture, a kit, a 3D look), as one version that can be undone:
 * the starting copy is made first when the style has none, and any change made outside the chat is
 * recorded before it. When versions can't be recorded (a style over the file limit, a damaged copy) the
 * change still happens, without a version, and the reason is logged.
 */
export async function asVersion(folder: string, message: string, write: () => void | Promise<void>): Promise<void> {
  const record = async (what: string): Promise<boolean> => {
    try {
      await recordVersion(folder, what)
      return true
    } catch (error) {
      logger.warn('longform.style_versions.not_recorded', errorSummary(error))
      return false
    }
  }
  const versioned = await record('Changed outside the chat')
  await write()
  if (versioned) await record(message)
}

/**
 * The saved copy of one file as it was at version n (0 is the starting point), inside `.versions`, or
 * null when the style had no such file then. Throws when the version isn't kept or the store is damaged.
 */
export function fileAtVersion(folder: string, n: number, path: string): string | null {
  if (!Number.isInteger(n) || n < 0) throw new Error('Invalid version')
  if (n !== 0 && !manifests(folder).some((manifest) => manifest.n === n)) throw new Error('That version is no longer kept.')
  assertIntact(folder)
  return stateAt(folder, n).get(path) ?? null
}

/** True once the style has a starting copy (it was opened in the workspace). */
export function hasVersions(folder: string): boolean {
  return existsSync(indexPath(folder))
}
