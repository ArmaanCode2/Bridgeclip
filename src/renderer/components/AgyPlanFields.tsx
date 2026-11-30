import { useCallback, useEffect, useId, useState, type ReactNode } from 'react'
import { useSettingsStore } from '../store/use-settings-store'
import { getApi } from '../lib/ipc'
import { AGY_LEVEL_LABELS, agyModelForGroup, agyModelGroups, agyModelParts, agyPlanBlock, type AgyModelGroup } from '../../shared/providers'
import type { AgyStatus } from '../../shared/longform'
import type { CommitSettings } from './ProviderSetup'
import { Badge } from './ui/Badge'
import { Button } from './ui/Button'
import { Callout } from './ui/Callout'
import { Select } from './ui/Select'
import { SettingRow } from './ui/SettingRow'

/** agy on this computer: installed, signed in, and the models it offers. Null until it has answered. */
function useAgyStatus(): { status: AgyStatus | null; checking: boolean; failed: boolean; check: (fresh: boolean) => Promise<void> } {
  const [status, setStatus] = useState<AgyStatus | null>(null)
  const [checking, setChecking] = useState(false)
  const [failed, setFailed] = useState(false)
  const check = useCallback(async (fresh: boolean): Promise<void> => {
    setChecking(true)
    try {
      setStatus(await getApi().longform.agyStatus(fresh))
      setFailed(false)
    } catch {
      setFailed(true)
    } finally {
      setChecking(false)
    }
  }, [])
  useEffect(() => { void check(false) }, [check])
  return { status, checking, failed, check }
}

/**
 * The model and thinking level of the Google plan, shown when its card is chosen. agy signs in on its
 * own, so there is no key here: only whether a job could use the plan right now.
 *
 * agy lists each level as its own model (gemini-4-hydrogen-high, ...-xhigh) and refuses a separate
 * effort that disagrees, so one value is saved: the listed id. The page splits agy's list into a model
 * and the levels agy offers for it, and both pickers save the matching id. New models appear without
 * an app update.
 */
export function AgyPlanFields({ commit, test, children }: {
  commit: CommitSettings
  /** Test connection for the plan. */
  test: ReactNode
  /** What the provider choice changes elsewhere. */
  children?: ReactNode
}): React.JSX.Element {
  const model = useSettingsStore((s) => s.agyPlanModel)
  const { status, checking, failed, check } = useAgyStatus()
  const [error, setError] = useState<string | null>(null)
  const modelId = useId()
  const effortId = useId()
  const problem = status && agyPlanBlock(status)
  const listed = status?.models ?? []
  const groups = agyModelGroups(listed)
  const saved = agyModelParts(model)
  // A saved model agy does not list (or before agy has answered) stays visible, so the choice is never
  // changed behind the person's back.
  const known = groups.find((group) => group.options.some((option) => option.id === model))
  const chosen: AgyModelGroup = known ?? { key: `saved:${model}`, label: model, options: [{ level: saved.level, id: model }] }
  const shown = known ? groups : [...groups, chosen]
  const option = chosen.options.find((item) => item.id === model) ?? chosen.options[0]
  const save = (id: string): void => { if (id !== model) void commit({ agyPlanModel: id }).then(setError) }

  return (
    <div className="space-y-3">
      {problem ? (
        <Callout tone="warning" stacked action={<Button size="sm" loading={checking} onClick={() => void check(true)}>Check again</Button>}>
          {status?.detail ?? problem}
        </Callout>
      ) : (
        <div className="flex flex-wrap items-center gap-2 px-1 text-xs text-ink-muted">
          {status
            ? <Badge tone="success">{status.label || status.email ? `Signed in · ${status.label || status.email}` : 'Signed in'}</Badge>
            : <span role="status">{failed ? 'Could not check agy.' : 'Checking agy…'}</span>}
          <span className="min-w-0 flex-1">Clips are picked by the Antigravity CLI (agy) on this computer, with your Google plan.</span>
          <Button size="sm" variant="ghost" loading={checking} onClick={() => void check(true)}>Check again</Button>
        </div>
      )}
      <SettingRow
        title={<label htmlFor={modelId}>Model</label>}
        description="Every model your agy sign-in offers."
        control={
          <Select id={modelId} size="sm" className="w-56" value={chosen.key}
            options={shown.map((group) => ({
              value: group.key, label: group.label,
              detail: group === chosen && !known && listed.length ? 'not listed by agy' : undefined
            }))}
            onChange={(key) => {
              const group = shown.find((item) => item.key === key)
              if (group) save(agyModelForGroup(group, option.level))
            }} />
        }
      />
      <SettingRow
        title={<label htmlFor={effortId}>Effort</label>}
        description={chosen.options.length > 1
          ? 'The thinking levels agy offers for this model. Higher thinks longer and uses more of your plan. Medium suits most videos.'
          : 'agy offers this model at one thinking level.'}
        control={
          <Select id={effortId} size="sm" className="w-32" value={option.id} disabled={chosen.options.length < 2}
            options={chosen.options.map((item) => ({ value: item.id, label: item.level ? AGY_LEVEL_LABELS[item.level] : 'Standard' }))}
            onChange={save} />
        }
      />
      <p className="px-1 text-xs text-ink-subtle">
        agy reads text only, so clips are picked from the transcript, framing uses built-in face tracking, and a video with no speech can’t be planned.
      </p>
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      {test}
      {children}
    </div>
  )
}
