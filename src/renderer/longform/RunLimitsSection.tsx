import { useState } from 'react'
import { Layers } from 'lucide-react'
import { CLAUDE_AT_ONCE, type LongformSettingsUpdate } from '../../shared/longform'
import { getApi } from '../lib/ipc'
import { IconTile } from '../components/ui/IconTile'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Segmented } from '../components/ui/Segmented'
import { SettingRow } from '../components/ui/SettingRow'
import { Switch } from '../components/ui/Switch'
import { useLongformStore } from './use-longform-store'
import { useVideosStore } from './use-videos-store'

const CHOICES = Array.from({ length: CLAUDE_AT_ONCE.max - CLAUDE_AT_ONCE.min + 1 }, (_, index) => String(CLAUDE_AT_ONCE.min + index))

/** How many Claude phases may run at the same time, over all videos, and how much of the PC they may take. */
export function RunLimitsSection(): React.JSX.Element {
  const saved = useLongformStore((s) => s.settings?.claudeAtOnce)
  const easy = useLongformStore((s) => s.settings?.easyOnPc)
  const extra = useLongformStore((s) => s.settings?.extraUsage)
  const limitOff = useVideosStore((s) => s.runner?.pcLimitOff === true)
  const [error, setError] = useState<string | null>(null)
  if (saved === undefined) return <></>
  const save = async (update: LongformSettingsUpdate): Promise<void> => {
    setError(null)
    setError(await useLongformStore.getState().commit(() => getApi().longform.updateSettings(update)))
  }
  return (
    <Panel>
      <PanelHeader
        icon={<IconTile><Layers /></IconTile>}
        title="Claude runs at once"
        description="How many steps Claude may work on at the same time, across your videos. More at once use up your Claude plan faster."
        action={<Segmented label="Claude runs at once" value={String(saved)} options={CHOICES.map((value) => ({ value, label: value }))} onChange={(value) => void save({ claudeAtOnce: Number(value) })} />}
      />
      <p className="mt-2 text-xs text-ink-subtle">Animating and putting the final video together fill the computer, so at most {easy ? 'one video does' : 'two videos do'} that at once. The others wait their turn.</p>
      <SettingRow
        className="mt-3"
        title="Go on with paid extra usage"
        description="When your Claude plan reaches its limit, Long-form steps wait until it resets. With this on, they go on and Anthropic bills the extra usage, if your Claude account has it switched on."
        control={<Switch label="Go on with paid extra usage" checked={extra === true} onChange={(on) => void save({ extraUsage: on })} />}
      />
      <SettingRow
        className="mt-3"
        title="Go easy on this PC"
        description="Long-form uses at most half of the processor, makes one video at a time, and slows down while the PC is hot. Renders take longer. Turn it on if this PC gets very hot or switches off."
        control={<Switch label="Go easy on this PC" checked={easy === true} onChange={(on) => void save({ easyOnPc: on })} />}
      />
      {easy && limitOff && <p role="status" className="mt-2 text-xs text-warning">Not active right now: the program that holds the limit isn’t running, so Long-form may use the whole processor. BridgeClip keeps trying to start it. If this stays, turn the setting off and on again.</p>}
      {error && <p role="alert" className="mt-2 text-xs text-danger">{error}</p>}
    </Panel>
  )
}
