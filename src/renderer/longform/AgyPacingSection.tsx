import { useState } from 'react'
import { Gauge } from 'lucide-react'
import { AGY_LIMIT_DEFAULTS, type AgyLimits } from '../../shared/longform-videos'
import { getApi } from '../lib/ipc'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { IconTile } from '../components/ui/IconTile'
import { Field } from '../components/ui/Field'
import { CommitInput } from './CommitInput'
import { useLongformStore } from './use-longform-store'

const FIELDS: { key: keyof AgyLimits; label: string; unit: string }[] = [
  { key: 'gapSeconds', label: 'Seconds between runs', unit: 's' },
  { key: 'runsPerHour', label: 'Runs per hour', unit: 'runs' },
  { key: 'runsPerDay', label: 'Runs per day', unit: 'runs' },
  { key: 'imagesPerDay', label: 'Images per day', unit: 'images' }
]

const validateWholeNumber = (draft: string): string | null => (/^[1-9]\d{0,5}$/.test(draft) ? null : 'Use a whole number of 1 or more.')

/** How often BridgeClip may start an agy run. Main keeps these at least as strict as the plan's defaults. */
export function AgyPacingSection(): React.JSX.Element {
  const limits = useLongformStore((s) => s.settings?.agyLimits)
  if (!limits) return <></>
  return (
    <Panel>
      <PanelHeader
        icon={<IconTile><Gauge /></IconTile>}
        title="agy pacing"
        description="You can make these stricter, never looser. The defaults are the plan's: 60 s, 10 an hour, 40 a day, 60 images a day."
      />
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        {FIELDS.map((field) => <LimitField key={field.key} field={field} saved={limits[field.key]} />)}
      </div>
    </Panel>
  )
}

function LimitField({ field, saved }: { field: (typeof FIELDS)[number]; saved: number }): React.JSX.Element {
  const [note, setNote] = useState<string | null>(null)
  // Remounts the box after a save, so a value main clamped replaces what was typed even when the saved number didn't change.
  const [tick, setTick] = useState(0)
  const id = `lf-pacing-${field.key}`

  const commit = async (draft: string): Promise<string | null> => {
    const wanted = Number(draft)
    const failure = await useLongformStore.getState().commit(() => getApi().longform.updateSettings({ agyLimits: { [field.key]: wanted } }))
    if (failure) return failure
    const now = useLongformStore.getState().settings?.agyLimits[field.key] ?? wanted
    setNote(now !== wanted ? `Saved as ${now} ${field.unit}. ${wanted} is looser than the default of ${AGY_LIMIT_DEFAULTS[field.key]}.` : null)
    setTick((value) => value + 1)
    return null
  }

  return (
    <Field label={field.label} htmlFor={id} hint={`Default ${AGY_LIMIT_DEFAULTS[field.key]} ${field.unit}`}>
      <CommitInput
        key={tick}
        id={id}
        label={field.label}
        type="number"
        min={1}
        step={1}
        value={String(saved)}
        validate={validateWholeNumber}
        onCommit={commit}
      />
      {note && <p className="text-2xs text-warning" role="status">{note}</p>}
    </Field>
  )
}
