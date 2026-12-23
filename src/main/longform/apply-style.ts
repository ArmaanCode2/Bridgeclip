import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, type Dirent } from 'fs'
import { cp, readFile, readdir, rm } from 'fs/promises'
import { createHash, randomUUID } from 'crypto'
import { join, relative, sep } from 'path'
import { logger, errorSummary } from '../logger'
import { readJson, writeJsonAtomic } from './json-file'
import { downstreamOf, markOutOfDate, markRedo, type PhaseDef, type ProjectFile } from './phases'
import { MUSIC_HALF_DONE, musicHalfDone } from './music-swap'
import { voiceChanging, whileVoiceChanges } from './qwen-turn'
import { isVideoBusy, runnerSnapshot } from './runner'
import { holdStyleToCopy } from './style-busy'
import { kitWaiting, recordKitBase } from './style-kit'
import { styleFolder } from './styles'
import { landsInside } from './style-versions'
import { LINK_REFUSED, findVideo, loadRegistry, readProject, styleCopyFilter, tryReadProject, updateProject, videoPhases, type VideoEntry } from './videos'
import { videoVoice } from './voices'
import type { ApplyStyleChoice, ApplyStylePreview } from '../../shared/longform-style-chat'

/**
 * Apply this style to a video (docs/LONGFORM_NEXT_PLAN.md Phase 9). Never automatic: the person picks the
 * video, reads what goes out of date and confirms. The video's style copy is replaced by a fresh copy of
 * the style (without the workspace's own folders and its reference board, as for a new video); the old
 * copy is kept in `.work/previous/` (the last 3).
 *
 * What goes out of date: Storyboard and Images (the storyboard's prompts carry the palette, and its
 * shots name the characters and their poses), Voice unless the video keeps its own saved voice or the
 * style's voice is the same, Script when the characters differ, and every finished phase after them.
 * Unfinished ones of those lose their partial work, made in the old style. Each such phase is told on its
 * next run to make everything again for the new style. Nothing runs until the person redoes them.
 *
 * The swap is journaled in `.work/apply-style.json`: a crash or a failed project.json write between the
 * folder swap and the project write is put back at the next start (recoverStyleApplies).
 */

const VIDEO_BUSY = 'A phase of this video is running, queued or waiting for a reset. Wait for it to finish, or stop it, then apply the style.'
const STYLE_BEING_MADE = 'This style is still being made by a video’s Style phase. Apply it once that phase is done.'
const KEEP_PREVIOUS = 3
const JOURNAL = 'apply-style.json'
const LOCKED = new Set(['EPERM', 'EBUSY', 'EACCES'])

/** Every video in BridgeClip's list whose project.json reads, newest first. */
export function applyStyleChoices(name: unknown): ApplyStyleChoice[] {
  styleFolder(name)
  return loadRegistry().flatMap((video) => {
    const project = tryReadProject(video.folder)
    return project ? [{ videoId: video.id, title: video.title, style: project.style }] : []
  })
}

/** A real folder inside the video (not a link), or missing. */
function plainFolderOrMissing(path: string): boolean {
  try {
    const stat = lstatSync(path)
    return stat.isDirectory() && !stat.isSymbolicLink()
  } catch {
    return true
  }
}

/**
 * Why the video can't take a style now, or null. The style's own holds are checked when it is copied.
 * `locked`: Apply holds the video's voice lock itself, so that check is skipped.
 */
function videoRefusal(video: VideoEntry, project: ProjectFile | null, locked = false): string | null {
  if (!project) return 'This video’s project.json can’t be read.'
  if (isVideoBusy(video.id)) return VIDEO_BUSY
  if (!locked && voiceChanging(`video:${video.id}`)) return 'This video’s voice, style or music is being changed. Try again in a moment.'
  if (musicHalfDone(video.folder)) return MUSIC_HALF_DONE
  if (project.newStyle && project.phases.style?.status !== 'done') return 'This video is still making its own new style (its Style phase). Apply a style once that phase is done.'
  for (const folder of [join(video.folder, 'style'), join(video.folder, '.work'), join(video.folder, '.work', 'previous')]) {
    if (!plainFolderOrMissing(folder)) return `This video’s ${relative(video.folder, folder).split(sep).join('/')} isn’t a plain folder (it’s a link), so BridgeClip won’t move its style.`
  }
  if (existsSync(join(video.folder, '.work', JOURNAL))) return 'An earlier Apply on this video didn’t finish. Restart BridgeClip so it can put things back, then try again.'
  return null
}

/**
 * A Style phase making this style, for any video: running or queued, and also paused (an image limit),
 * stopped or blocked, since it may not have written the characters yet.
 */
function styleBeingMade(name: string): boolean {
  const snapshot = runnerSnapshot()
  const inRunner = [...snapshot.running, ...snapshot.queued].some((run) => {
    if (run.phaseId !== 'style') return false
    try { return readProject(findVideo(run.videoId).folder).style === name } catch { return true }
  })
  if (inRunner) return true
  return loadRegistry().some((video) => {
    const project = tryReadProject(video.folder)
    return project?.newStyle === true && project.style === name && project.phases.style?.status !== 'done'
  })
}

// ---- Comparing the two copies -------------------------------------------------------------------------

function sha(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

async function fileHash(path: string): Promise<string | null> {
  try { return sha(await readFile(path)) } catch { return null }
}

/** Every file a video's copy would hold, by path relative to the style, with its hash. Throws on a link. */
async function copyFiles(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>()
  const walk = async (folder: string): Promise<void> => {
    let entries: Dirent[]
    try { entries = await readdir(folder, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const path = join(folder, entry.name)
      if (!styleCopyFilter(root, path)) continue
      if (entry.isSymbolicLink()) throw new Error(LINK_REFUSED)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) files.set(relative(root, path).split(sep).join('/'), (await fileHash(path)) ?? '')
    }
  }
  await walk(root)
  return files
}

function characterIds(files: Map<string, string>): string[] {
  const ids = new Set<string>()
  for (const path of files.keys()) {
    const match = /^characters\/([^/]+)\//.exec(path)
    if (match) ids.add(match[1])
  }
  return [...ids].sort()
}

interface Comparison {
  /** The video's copy already is this style, file for file: nothing would change. */
  identical: boolean
  voiceSame: boolean
  charactersChanged: boolean
}

async function compareCopies(source: string, videoFolder: string): Promise<Comparison> {
  const incoming = await copyFiles(source)
  const current = await copyFiles(join(videoFolder, 'style')).catch(() => new Map<string, string>())
  const same = (path: string): boolean => incoming.get(path) === current.get(path)
  const identical = incoming.size === current.size && [...incoming.keys()].every(same)
  const voiceSame = same('voice/ref.wav') && same('voice/ref.txt')
  return { identical, voiceSame, charactersChanged: characterIds(incoming).join('\n') !== characterIds(current).join('\n') }
}

// ---- What goes out of date ----------------------------------------------------------------------------

interface ApplyPlan extends Comparison {
  keepsVoice: boolean
}

/** The phases Apply redoes itself; everything after them follows. */
function styledPhases(plan: ApplyPlan): string[] {
  return [
    ...(plan.charactersChanged ? ['script'] : []),
    'storyboard',
    ...(plan.keepsVoice || plan.voiceSame ? [] : ['voice']),
    'images'
  ]
}

const UNFINISHED = new Set(['interrupted', 'paused', 'blocked'])

/**
 * Marks what goes out of date, and takes partial work made in the old style off unfinished phases, so
 * Continue and Keep can't carry it on. Returns the ids of those unfinished phases.
 */
function markApplied(project: ProjectFile, defs: PhaseDef[], plan: ApplyPlan): string[] {
  const own = styledPhases(plan)
  const affected = new Set(own)
  for (const id of own) for (const later of downstreamOf(defs, id)) affected.add(later)
  for (const id of own) {
    // A chapter can be done with its own assets before Images is: markRedo marks what's after either way.
    markRedo(project, defs, id)
    const saved = project.phases[id]
    if (saved?.status === 'done') markOutOfDate(saved)
  }
  const restarted: string[] = []
  for (const def of defs) {
    const saved = project.phases[def.id]
    if (!affected.has(def.id) || !saved) continue
    if (saved.status === 'done' && saved.outOfDate) saved.styleRedo = true
    else if (UNFINISHED.has(saved.status)) {
      Object.assign(saved, { session: null, task: null, rendered: false, styleRedo: true, reason: 'The video’s style changed. Start this phase again: it’s made for the new style.', resumeAfter: null })
      delete saved.scan
      delete saved.restoredRender
      delete saved.renderPending
      delete saved.fixRun
      delete saved.kept
      restarted.push(def.id)
    }
  }
  return restarted
}

/** What applying would put out of date, worked out on a copy of project.json. */
function outOfDateAfter(video: VideoEntry, project: ProjectFile, name: string, plan: ApplyPlan): Pick<ApplyStylePreview, 'phases' | 'chapters' | 'restarted'> {
  const after = structuredClone(project)
  after.style = name
  after.newStyle = false
  const defs = videoPhases(video, after, new Map()).defs
  const restarted = new Set(markApplied(after, defs, plan))
  // Everything out of date afterwards, also what already was: all of it needs redoing for this style.
  const stale = defs.filter((def) => after.phases[def.id]?.outOfDate === true)
  return {
    phases: stale.filter((def) => def.chapter === null).map((def) => def.label),
    chapters: stale.filter((def) => def.chapter !== null).length,
    restarted: defs.filter((def) => restarted.has(def.id)).map((def) => def.label)
  }
}

async function planFor(source: string, video: VideoEntry): Promise<ApplyPlan> {
  return { ...(await compareCopies(source, video.folder)), keepsVoice: videoVoice(video.folder) !== null }
}

export async function applyStylePreview(name: unknown, videoId: unknown): Promise<ApplyStylePreview> {
  const source = styleFolder(name)
  const video = findVideo(videoId)
  const project = tryReadProject(video.folder)
  let refused = videoRefusal(video, project) ?? (styleBeingMade(name as string) ? STYLE_BEING_MADE : null)
  let plan: ApplyPlan = { identical: false, voiceSame: false, charactersChanged: false, keepsVoice: videoVoice(video.folder) !== null }
  try {
    plan = await planFor(source, video)
    if (!refused && plan.identical && project?.style === name) refused = 'This video already has this exact copy of the style: nothing would change.'
  } catch (error) {
    refused ??= error instanceof Error && error.message === LINK_REFUSED ? LINK_REFUSED : 'BridgeClip couldn’t read the style’s files.'
  }
  return {
    videoId: video.id,
    title: video.title,
    currentStyle: project?.style ?? '',
    ...(project ? outOfDateAfter(video, project, name as string, plan) : { phases: [], chapters: 0, restarted: [] }),
    keepsVoice: plan.keepsVoice,
    voiceSame: plan.voiceSame,
    kitWaiting: kitWaiting(video.folder),
    refused
  }
}

// ---- The swap -----------------------------------------------------------------------------------------

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** A rename a scanner or an indexer may hold for a moment: retried for about 5 seconds. */
async function rename(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      if (attempt >= 10 || !LOCKED.has((error as NodeJS.ErrnoException).code ?? '')) throw error
      await wait(attempt * 100)
    }
  }
}

/** Never throws: what can't be removed now is removed at the next start. */
async function removeQuietly(path: string): Promise<void> {
  try { await rm(path, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }) } catch (error) { logger.warn('longform.apply_style.not_removed', errorSummary(error)) }
}

/** The newest `style-<stamp>` copies stay; older ones go. */
function prunePrevious(folder: string): void {
  let names: string[] = []
  try { names = readdirSync(folder).filter((entry) => entry.startsWith('style-') && STAMP_PATTERN.test(entry.slice('style-'.length))).sort() } catch { return }
  for (const old of names.slice(0, Math.max(0, names.length - KEEP_PREVIOUS))) {
    try { rmSync(join(folder, old), { recursive: true, force: true }) } catch (error) { logger.warn('longform.apply_style.previous_not_removed', errorSummary(error)) }
  }
}

/** True when `path` exists as anything (including a dangling symlink). False only on ENOENT. */
function entryExists(path: string): boolean {
  try { lstatSync(path); return true } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

interface Journal { stamp: string; style: string; hadPrevious?: boolean }

const STAMP_PATTERN = /^[\dT-]+Z(?:-[0-9a-f]{8})?$/

/** Puts the video's old style copy back (or moves the new copy aside when none existed before). */
async function rollBack(videoFolder: string, journal: Journal): Promise<void> {
  const target = join(videoFolder, 'style')
  const previous = join(videoFolder, '.work', 'previous', `style-${journal.stamp}`)
  const hasTarget = entryExists(target)
  const hasPrevious = entryExists(previous)
  if (!hasTarget && !hasPrevious) return
  if (hasTarget && !landsInside(target, videoFolder)) throw new Error('The video style path goes through a link.')
  if (hasPrevious && !landsInside(previous, videoFolder)) throw new Error('The saved previous style path goes through a link.')
  const movedAside = join(videoFolder, '.work', `style-incoming-${journal.stamp}-${randomUUID().slice(0, 6)}`)
  if (hasTarget && !landsInside(movedAside, videoFolder)) throw new Error('The video style backup path goes through a link.')
  if (hasTarget && (hasPrevious || journal.hadPrevious === false)) await rename(target, movedAside)
  if (hasPrevious) await rename(previous, target)
  else if (journal.hadPrevious === false) await removeQuietly(movedAside)
}

/**
 * Replaces the video's style copy with this style and marks what goes out of date. The style is held for
 * the copy and the video is locked against phases starting (the voice lock the runner waits on).
 */
export async function applyStyleToVideo(name: unknown, videoId: unknown): Promise<ApplyStylePreview> {
  const source = styleFolder(name)
  const style = name as string
  const video = findVideo(videoId)
  const refused = videoRefusal(video, tryReadProject(video.folder))
  if (refused) throw new Error(refused)
  if (styleBeingMade(style)) throw new Error(STYLE_BEING_MADE)
  return holdStyleToCopy(style, () => whileVoiceChanges(`video:${video.id}`, async () => {
    const project = readProject(video.folder)
    // Checked again inside the locks: a phase may have been queued meanwhile.
    const again = videoRefusal(video, project, true)
    if (again) throw new Error(again)
    const plan = await planFor(source, video)
    if (plan.identical && project.style === style) throw new Error('This video already has this exact copy of the style: nothing would change.')
    const result = outOfDateAfter(video, project, style, plan)
    const waiting = kitWaiting(video.folder)

    const target = join(video.folder, 'style')
    const work = join(video.folder, '.work')
    const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`
    const incoming = join(work, `style-incoming-${stamp}`)
    const previousFolder = join(work, 'previous')
    const previous = join(previousFolder, `style-${stamp}`)
    const journalPath = join(work, JOURNAL)
    mkdirSync(previousFolder, { recursive: true })
    try {
      // The new copy is made beside the old one and swapped in, so a failed copy leaves the video as it was.
      await cp(source, incoming, {
        recursive: true,
        dereference: false,
        force: true,
        filter: (path) => {
          if (!styleCopyFilter(source, path)) return false
          if (lstatSync(path).isSymbolicLink()) throw new Error(LINK_REFUSED)
          return true
        }
      })
      const hadPrevious = entryExists(target)
      writeJsonAtomic(journalPath, { stamp, style, hadPrevious } satisfies Journal)
      try {
        if (hadPrevious) await rename(target, previous)
      } catch (error) {
        rmSync(journalPath, { force: true })
        throw error
      }
      try {
        await rename(incoming, target)
      } catch (error) {
        if (entryExists(previous) && !entryExists(target)) {
          try { await rename(previous, target) } catch (undo) {
            logger.warn('longform.apply_style.undo_failed', errorSummary(undo))
            throw new Error('The style couldn’t be swapped in, and the old copy couldn’t be put back yet (a file is held by another program). Restart BridgeClip: it puts the old copy back.')
          }
        }
        rmSync(journalPath, { force: true })
        throw error
      }
      try {
        await updateProject(video, (saved) => {
          saved.style = style
          // The video now uses a style from the library: a Style phase must never run again and write into it.
          saved.newStyle = false
          // Which Apply this write belongs to: the start-up check compares it with the journal.
          saved.styleApplied = stamp
          markApplied(saved, videoPhases(video, saved, new Map()).defs, plan)
        })
      } catch (error) {
        // project.json still names the old style: the old copy goes back with it.
        try {
          await rollBack(video.folder, { stamp, style, hadPrevious })
          rmSync(journalPath, { force: true })
        } catch (undo) {
          logger.warn('longform.apply_style.undo_failed', errorSummary(undo))
        }
        throw error
      }
      rmSync(journalPath, { force: true })
    } finally {
      await removeQuietly(incoming)
    }
    prunePrevious(previousFolder)
    // As for a new video: without the record a later kit copy only waits for the person.
    try { recordKitBase(video.folder) } catch (error) { logger.warn('longform.style_kit.base_not_recorded', errorSummary(error)) }
    logger.info('longform.apply_style.done', { keepsVoice: plan.keepsVoice, voiceSame: plan.voiceSame, charactersChanged: plan.charactersChanged, chapters: result.chapters, restarted: result.restarted.length })
    return { videoId: video.id, title: video.title, currentStyle: style, ...result, keepsVoice: plan.keepsVoice, voiceSame: plan.voiceSame, kitWaiting: waiting, refused: null }
  }))
}

/**
 * At start, before the runner: an Apply cut off by a crash, or one whose project.json write failed and
 * couldn't be undone, is put back (the old copy returns unless project.json has that Apply's stamp), and
 * leftover `style-incoming-*` copies go. Never throws; a rename that fails leaves the journal, so Apply
 * stays refused for that video and the next start tries again.
 */
export function recoverStyleApplies(): void {
  let videos: VideoEntry[] = []
  try { videos = loadRegistry() } catch { return }
  for (const video of videos) {
    const work = join(video.folder, '.work')
    try {
      if (!existsSync(work) || !plainFolderOrMissing(work)) continue
      const journalPath = join(work, JOURNAL)
      if (existsSync(journalPath)) {
        const journal = readJson(journalPath, 4096, video.folder) as Partial<Journal> | null
        if (journal && typeof journal.stamp === 'string' && STAMP_PATTERN.test(journal.stamp)) {
          const project = tryReadProject(video.folder)
          if (!project && entryExists(join(video.folder, 'project.json'))) {
            logger.warn('longform.apply_style.recover_skipped_corrupt_project', { stamp: journal.stamp })
            continue
          }
          if (project?.styleApplied !== journal.stamp) {
            const previous = join(work, 'previous', `style-${journal.stamp}`)
            const target = join(video.folder, 'style')
            if (entryExists(previous)) {
              if (!landsInside(previous, video.folder) || (entryExists(target) && !landsInside(target, video.folder))) continue
              if (entryExists(target)) renameSync(target, join(work, `style-incoming-${journal.stamp}-${randomUUID().slice(0, 6)}`))
              renameSync(previous, target)
            } else if (journal.hadPrevious === false && entryExists(target)) {
              if (!landsInside(target, video.folder)) continue
              renameSync(target, join(work, `style-incoming-${journal.stamp}-${randomUUID().slice(0, 6)}`))
            }
            logger.warn('longform.apply_style.recovered', { stamp: journal.stamp })
          }
        }
        rmSync(journalPath, { force: true })
      }
      for (const entry of readdirSync(work)) {
        if (/^style-incoming-[\dT-]+Z(?:-[0-9a-f]{8})?(?:-[0-9a-f]{6})?$/.test(entry)) void removeQuietly(join(work, entry))
      }
    } catch (error) {
      logger.warn('longform.apply_style.recover_failed', errorSummary(error))
    }
  }
}
