import { join } from 'path'
import { readFileSync } from 'fs'
import { getVideo, isVideoBusy } from './runner'
import { writeTextAtomic } from './research'
import { shortsSkillProblem } from './skill'
import { formatOf, type ProjectFile } from './phases'
import { findVideo, readProject, updateProject } from './videos'
import type { VideoDetail } from '../../shared/longform-videos'

/**
 * A vertical short's captions, on or off (docs/LONGFORM_SHORTS_PLAN.md Phase 3). The review task burns them into
 * the final export, so they can change until the Review phase starts, and never while a phase of the video runs,
 * is queued or waits to continue (the phase could read the old setting).
 */

const BUSY_MESSAGE = 'A phase of this video is running, queued or waiting to continue after a limit. Stop it first, then change the captions.'
const STARTED_MESSAGE = 'The Review phase has started for this short, and it is where captions are burned in, so they can’t change now.'

/**
 * True once the Review phase has really run and is still current: it has a start time and hasn't been marked
 * out of date by a redo or style change. A Review refused at pickup or stopped while queued never got one.
 */
function reviewStarted(project: ProjectFile): boolean {
  return !!project.phases.review?.startedAt && project.phases.review.outOfDate !== true
}

/** brief.md's captions line says the new setting (it was written when the short was made). */
function updateBrief(folder: string, burn: boolean): void {
  const path = join(folder, 'brief.md')
  try {
    const text = readFileSync(path, 'utf8')
    const next = text.replace(/^- Captions burned in: (yes|no)(?=\r?$)/m, `- Captions burned in: ${burn ? 'yes' : 'no'}`)
    if (next !== text) writeTextAtomic(path, next)
  } catch { /* no brief.md: nothing to say */ }
}

export async function setCaptions(id: unknown, burn: unknown): Promise<VideoDetail> {
  if (typeof burn !== 'boolean') throw new Error('Invalid captions setting')
  const video = findVideo(id)
  if (formatOf(readProject(video.folder)) !== 'vertical') throw new Error('Captions are burned in only for vertical shorts.')
  if (isVideoBusy(video.id)) throw new Error(BUSY_MESSAGE)
  // Turning them on needs a skill that burns them in, so the choice is never ignored silently.
  const problem = burn ? shortsSkillProblem(true) : null
  if (problem) throw new Error(problem)
  await updateProject(video, (project) => {
    // Checked again in the write's turn, so a phase queued or started a moment ago is seen.
    if (isVideoBusy(video.id)) throw new Error(BUSY_MESSAGE)
    if (reviewStarted(project)) throw new Error(STARTED_MESSAGE)
    project.captions = { burn }
  })
  updateBrief(video.folder, burn)
  return getVideo(video.id)
}
