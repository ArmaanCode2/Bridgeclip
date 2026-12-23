import type { PhaseStatus, PhaseView, VideoDetail } from '../../shared/longform-videos'
import type { ConfirmRequest } from '../components/ui/ConfirmDialog'

/** The words around out-of-date steps (BUG-201), shared by the step rows, the video, chapter and review pages. */

export const LIVE_STEP: readonly PhaseStatus[] = ['running', 'queued', 'stopping']

/** "Voice, Images and 3 chapters". */
export function stepNames(steps: Pick<PhaseView, 'kind' | 'label'>[]): string {
  const chapters = steps.filter((step) => step.kind === 'chapter')
  const names = steps.filter((step) => step.kind !== 'chapter').map((step) => step.label)
  if (chapters.length > 2) names.push(`${chapters.length} chapters`)
  else names.push(...chapters.map((step) => step.label))
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0] ?? ''
}

/** The out-of-date steps that hold this one (BUG-201), or null. One being made again now is only waited for. */
export function heldHint(video: Pick<VideoDetail, 'phases'>, phase: Pick<PhaseView, 'oldInputs'>): string | null {
  const old = video.phases.filter((step) => phase.oldInputs.includes(step.id) && !LIVE_STEP.includes(step.status))
  return old.length === 0 ? null : `${stepNames(old)} ${old.length === 1 ? 'is' : 'are'} out of date. Redo ${old.length === 1 ? 'it' : 'them'} first, or choose Keep as it is.`
}

/** What the person agrees to with Keep as it is. */
export function keepRequest(video: Pick<VideoDetail, 'runMode'>, steps: PhaseView[], onConfirm: () => void): ConfirmRequest {
  const one = steps.length === 1
  return {
    title: one ? `Keep ${steps[0].label} as it is?` : `Keep these ${steps.length} steps as they are?`,
    body: `Something ${one ? 'it was' : 'they were'} made from changed since. The steps after ${one ? 'it' : 'them'} will use the old work anyway, so check that it still fits.${video.runMode === 'one-go' ? ' What waited for this starts by itself.' : ''}`,
    confirmLabel: one ? 'Keep as it is' : 'Keep as they are',
    tone: 'primary',
    onConfirm
  }
}
