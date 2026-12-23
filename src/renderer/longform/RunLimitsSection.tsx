import { useState } from 'react'
import { Layers } from 'lucide-react'
import { CLAUDE_AT_ONCE } from '../../shared/longform'
import { getApi } from '../lib/ipc'
import { IconTile } from '../components/ui/IconTile'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Segmented } from '../components/ui/Segmented'
import { useLongformStore } from './use-longform-store'

const CHOICES = Array.from({ length: CLAUDE_AT_ONCE.max - CLAUDE_AT_ONCE.min + 1 }, (_, index) => String(CLAUDE_AT_ONCE.min + index))

/** How many Claude phases may run at the same time, over all videos. */
export function RunLimitsSection(): React.JSX.Element {
  const saved = useLongformStore((s) => s.settings?.claudeAtOnce)
  const [error, setError] = useState<string | null>(null)
  if (saved === undefined) return <></>
  const choose = async (value: string): Promise<void> => {
    setError(null)
    setError(await useLongformStore.getState().commit(() => getApi().longform.updateSettings({ claudeAtOnce: Number(value) })))
  }
  return (
    <Panel>
      <PanelHeader
        icon={<IconTile><Layers /></IconTile>}
        title="Claude runs at once"
        description="How many steps Claude may work on at the same time, across your videos. More at once use up your Claude plan faster."
        action={<Segmented label="Claude runs at once" value={String(saved)} options={CHOICES.map((value) => ({ value, label: value }))} onChange={(value) => void choose(value)} />}
      />
      <p className="mt-2 text-xs text-ink-subtle">Animating and putting the final video together fill the computer, so at most two videos do that at once. The others wait their turn.</p>
      {error && <p role="alert" className="mt-2 text-xs text-danger">{error}</p>}
    </Panel>
  )
}
