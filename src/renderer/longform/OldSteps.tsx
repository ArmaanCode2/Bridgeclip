import { useCallback, useState } from 'react'
import { Check, RotateCcw } from 'lucide-react'
import type { VideoDetail } from '../../shared/longform-videos'
import { getApi } from '../lib/ipc'
import { errorMessage } from '../lib/utils'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { ConfirmDialog, type ConfirmRequest } from '../components/ui/ConfirmDialog'
import { LIVE_STEP, keepRequest, stepNames } from './old-steps'
import { redoHint } from './PhaseRow'
import { useVideosStore } from './use-videos-store'

/** Steps whose work is out of date hold everything made from them; the person redoes them or keeps them (BUG-201). */
export function OldSteps({ video }: { video: VideoDetail }): React.JSX.Element | null {
  const [busy, setBusy] = useState<'redo' | 'keep' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const closeConfirm = useCallback(() => setConfirm(null), [])
  // Review and Ending come last and say it themselves: the final video is made again, never kept.
  const old = video.phases.filter((step) => step.outOfDate && (step.status === 'done' || step.status === 'waiting-approval') && step.kind !== 'review' && step.kind !== 'ending')
  if (old.length === 0) return null
  const first = old[0]
  const one = old.length === 1
  const anyLive = video.phases.some((step) => LIVE_STEP.includes(step.status))

  const run = async (name: 'redo' | 'keep', call: () => Promise<VideoDetail>): Promise<void> => {
    setBusy(name)
    setError(null)
    try {
      useVideosStore.getState().applyDetail(await call())
    } catch (err) {
      setError(errorMessage(err, 'That did not work.'))
    } finally {
      setBusy(null)
    }
  }
  const api = getApi().longform

  return (
    <>
      <Callout tone="warning" title={one ? `${first.label} is out of date` : `${old.length} steps are out of date`} action={
        <span className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" variant="secondary" icon={<RotateCcw className="h-3.5 w-3.5" />} loading={busy === 'redo'} disabled={busy !== null || anyLive}
            tooltip={anyLive ? 'Wait for the running step of this video to finish' : undefined}
            onClick={() => setConfirm({
              title: `Redo ${first.label}?`,
              body: redoHint(first),
              confirmLabel: `Redo ${first.label}`,
              tone: 'primary',
              onConfirm: () => void run('redo', () => api.startPhase(video.id, first.id))
            })}>
            Redo {first.label}
          </Button>
          <Button size="sm" icon={<Check className="h-3.5 w-3.5" />} loading={busy === 'keep'} disabled={busy !== null || anyLive}
            tooltip={anyLive ? 'Wait for the running step of this video to finish' : undefined}
            onClick={() => setConfirm(keepRequest(video, old, () => void run('keep', () => api.keepSteps(video.id, old.map((step) => step.id)))))}>
            {one ? 'Keep as it is' : 'Keep all as they are'}
          </Button>
        </span>
      }>
        {one ? 'It was' : `${stepNames(old)} were`} made before something {one ? 'it uses' : 'they use'} changed. Nothing is made from {one ? 'it' : 'them'} until you redo {one ? 'it' : 'them'} or keep {one ? 'it as it is' : 'them as they are'}.
        {error && <span role="alert" className="mt-1 block text-danger" data-selectable>{error}</span>}
      </Callout>
      {confirm && <ConfirmDialog request={confirm} onClose={closeConfirm} />}
    </>
  )
}
