import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { getApi } from '../lib/ipc'
import { errorMessage } from '../lib/utils'
import { Switch } from '../components/ui/Switch'
import { SettingRow } from '../components/ui/SettingRow'
import { useVideosStore } from './use-videos-store'

/**
 * A vertical short's captions, burned in or not (docs/LONGFORM_SHORTS_PLAN.md Phase 3). They go in at the final
 * export, so they can change until the Review phase has really started (it has a start time; a Review refused or stopped
 * while queued has none). Main may refuse (a phase is running, say); its message shows here.
 */
export function CaptionsSwitch({ videoId, burn, reviewStarted }: { videoId: string; burn: boolean; reviewStarted: boolean }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const locked = reviewStarted

  const change = async (next: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      useVideosStore.getState().applyDetail(await getApi().longform.setCaptions(videoId, next))
    } catch (err) {
      setError(errorMessage(err, 'Could not change the captions.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      <SettingRow
        bare
        title={
          <span className="flex items-center gap-2">
            Captions
            <span className="font-mono text-xs text-ink-muted" aria-hidden>{burn ? 'On' : 'Off'}</span>
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin text-ink-muted" aria-hidden />}
          </span>
        }
        description={locked
          ? 'The Review phase has started, and it is where captions are burned in, so this can’t change now.'
          : 'Burned into the short at the final export, in the style’s caption look. Can change until the Review phase starts; set it before the chapters are animated, so they keep the caption band clear.'}
        control={<Switch checked={burn} disabled={busy || locked} label="Captions" onChange={(next) => void change(next)} />}
      />
      {error && <p role="alert" className="mt-1.5 text-xs text-danger" data-selectable>{error}</p>}
    </div>
  )
}
