import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'fs'
import { join } from 'path'
import { logger, errorSummary } from '../logger'
import { markRedo, type PhaseDef, type ProjectFile } from './phases'
import { voiceChanging, whileVoiceChanges } from './qwen-turn'
import { isVideoBusy, runnerSnapshot } from './runner'
import { holdStyleToCopy } from './style-busy'
import { recordKitBase } from './style-kit'
import { styleFolder } from './styles'
import { findVideo, loadRegistry, readProject, styleCopyFilter, tryReadProject, updateProject, videoPhases, type VideoEntry } from './videos'
import { videoVoice } from './voices'
import type { ApplyStyleChoice, ApplyStylePreview } from '../../shared/longform-style-chat'

/**
 * Apply this style to a video (docs/LONGFORM_NEXT_PLAN.md Phase 9). Never automatic: the person picks the
 * video, reads what goes out of date and confirms. The video's style copy is replaced by a fresh copy of
 * the style (without the workspace's own folders, as for a new video); the old copy is kept in
 * `.work/previous/` (the last 3). Images go out of date, and so does Voice unless the video has its own
 * saved voice, with every finished phase after them. Nothing runs until the person redoes them.
 */

const VIDEO_BUSY = 'A phase of this video is running, queued or waiting for a reset. Wait for it to finish, or stop it, then apply the style.'
const KEEP_PREVIOUS = 3

/** Every video in BridgeClip's list whose project.json reads, newest first. */
export function applyStyleChoices(name: unknown): ApplyStyleChoice[] {
  styleFolder(name)
  return loadRegistry().flatMap((video) => {
    const project = tryReadProject(video.folder)
    return project ? [{ videoId: video.id, title: video.title, style: project.style }] : []
  })
}

/** Why the video can't take a style now, or null. The style's own holds are checked when it is copied. */
function videoRefusal(video: VideoEntry, project: ProjectFile | null): string | null {
  if (!project) return 'This video’s project.json can’t be read.'
  if (isVideoBusy(video.id)) return VIDEO_BUSY
  if (voiceChanging(`video:${video.id}`)) return 'This video’s voice or style is being changed. Try again in a moment.'
  if (project.newStyle && project.phases.style?.status !== 'done') return 'This video is still making its own new style (its Style phase). Apply a style once that phase is done.'
  return null
}

/** A Style phase making this style, running or queued, for any video. */
function styleBeingMade(name: string): boolean {
  const snapshot = runnerSnapshot()
  return [...snapshot.running, ...snapshot.queued].some((run) => {
    if (run.phaseId !== 'style') return false
    try { return readProject(findVideo(run.videoId).folder).style === name } catch { return true }
  })
}

/** Images, and Voice unless the video keeps its own, go out of date with every finished phase after them. */
function markApplied(project: ProjectFile, defs: PhaseDef[], keepsVoice: boolean): void {
  for (const id of keepsVoice ? ['images'] : ['images', 'voice']) {
    // A chapter can be done with its own assets before Images is: markRedo marks what's after either way.
    markRedo(project, defs, id)
    const saved = project.phases[id]
    if (saved?.status === 'done') saved.outOfDate = true
  }
}

/** What applying would put out of date, worked out on a copy of project.json. */
function outOfDateAfter(video: VideoEntry, project: ProjectFile, name: string, keepsVoice: boolean): Pick<ApplyStylePreview, 'phases' | 'chapters'> {
  const after = structuredClone(project)
  after.style = name
  after.newStyle = false
  const defs = videoPhases(video, after, new Map()).defs
  markApplied(after, defs, keepsVoice)
  const changed = defs.filter((def) => after.phases[def.id]?.outOfDate === true && project.phases[def.id]?.outOfDate !== true)
  return { phases: changed.filter((def) => def.chapter === null).map((def) => def.label), chapters: changed.filter((def) => def.chapter !== null).length }
}

export function applyStylePreview(name: unknown, videoId: unknown): ApplyStylePreview {
  styleFolder(name)
  const video = findVideo(videoId)
  const project = tryReadProject(video.folder)
  const keepsVoice = videoVoice(video.folder) !== null
  const refused = videoRefusal(video, project) ?? (styleBeingMade(name as string) ? 'This style is still being made by a video’s Style phase.' : null)
  return {
    videoId: video.id,
    title: video.title,
    currentStyle: project?.style ?? '',
    ...(project ? outOfDateAfter(video, project, name as string, keepsVoice) : { phases: [], chapters: 0 }),
    keepsVoice,
    refused
  }
}

/** The newest `style-<stamp>` copies stay; older ones go. */
function prunePrevious(folder: string): void {
  let names: string[] = []
  try { names = readdirSync(folder).filter((entry) => entry.startsWith('style-')).sort() } catch { return }
  for (const old of names.slice(0, Math.max(0, names.length - KEEP_PREVIOUS))) {
    try { rmSync(join(folder, old), { recursive: true, force: true }) } catch (error) { logger.warn('longform.apply_style.previous_not_removed', errorSummary(error)) }
  }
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
  if (styleBeingMade(style)) throw new Error('This style is still being made by a video’s Style phase.')
  return holdStyleToCopy(style, () => whileVoiceChanges(`video:${video.id}`, async () => {
    const project = readProject(video.folder)
    // Checked again inside the locks: a phase may have been queued meanwhile.
    if (isVideoBusy(video.id)) throw new Error(VIDEO_BUSY)
    const keepsVoice = videoVoice(video.folder) !== null
    const result = outOfDateAfter(video, project, style, keepsVoice)

    const target = join(video.folder, 'style')
    const work = join(video.folder, '.work')
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const incoming = join(work, `style-incoming-${stamp}`)
    const previousFolder = join(work, 'previous')
    const previous = join(previousFolder, `style-${stamp}`)
    mkdirSync(previousFolder, { recursive: true })
    try {
      // The new copy is made beside the old one and swapped in, so a failed copy leaves the video as it was.
      cpSync(source, incoming, { recursive: true, dereference: true, force: true, filter: (path) => styleCopyFilter(source, path) })
      if (existsSync(target)) renameSync(target, previous)
      try {
        renameSync(incoming, target)
      } catch (error) {
        if (existsSync(previous) && !existsSync(target)) renameSync(previous, target)
        throw error
      }
    } finally {
      rmSync(incoming, { recursive: true, force: true })
    }
    prunePrevious(previousFolder)
    // As for a new video: without the record a later kit copy only waits for the person.
    try { recordKitBase(video.folder) } catch (error) { logger.warn('longform.style_kit.base_not_recorded', errorSummary(error)) }

    await updateProject(video, (saved) => {
      saved.style = style
      // The video now uses a style from the library: a Style phase must never run again and write into it.
      saved.newStyle = false
      markApplied(saved, videoPhases(video, saved, new Map()).defs, keepsVoice)
    })
    logger.info('longform.apply_style.done', { keepsVoice, chapters: result.chapters })
    return { videoId: video.id, title: video.title, currentStyle: style, ...result, keepsVoice, refused: null }
  }))
}
