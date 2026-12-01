import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { getApi } from '../lib/ipc'
import { errorMessage } from '../lib/utils'
import { Switch } from '../components/ui/Switch'
import { SettingRow } from '../components/ui/SettingRow'
import { useVideosStore } from './use-videos-store'

/** The video's On/Off for YouTube files. Main may refuse (the phase is running, say); its message shows here. */
export function YouTubeSwitch({ videoId, enabled, bare = false }: { videoId: string; enabled: boolean; bare?: boolean }): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const change = async (next: boolean): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      useVideosStore.getState().applyDetail(await getApi().longform.setYoutube(videoId, next))
    } catch (err) {
      setError(errorMessage(err, 'Could not change the YouTube files setting.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div>
      <SettingRow
        bare={bare}
        title={
          <span className="flex items-center gap-2">
            YouTube files
            <span className="font-mono text-xs text-ink-muted" aria-hidden>{enabled ? 'On' : 'Off'}</span>
            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin text-ink-muted" aria-hidden />}
          </span>
        }
        description="Title options, description, chapters, tags, captions, thumbnails and an upload checklist. Turn this on, then run (or redo) the Ending phase."
        control={<Switch checked={enabled} disabled={busy} label="YouTube files" onChange={(next) => void change(next)} />}
      />
      {error && <p role="alert" className="mt-1.5 text-xs text-danger" data-selectable>{error}</p>}
    </div>
  )
}
