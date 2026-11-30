import { useCallback, useEffect, useId, useState, type ReactNode } from 'react'
import { useSettingsStore } from '../store/use-settings-store'
import { getApi } from '../lib/ipc'
import { AGY_PLAN_EFFORTS, CLAUDE_PLAN_EFFORT_LABELS, agyPlanBlock, type AgyPlanEffort } from '../../shared/providers'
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
 * The model and effort of the Google plan, shown when its card is chosen. agy signs in on its own,
 * so there is no key here: only whether a job could use the plan right now. The models are the ones
 * `agy models` lists, so new ones appear without an app update.
 */
export function AgyPlanFields({ commit, test, children }: {
  commit: CommitSettings
  /** Test connection for the plan. */
  test: ReactNode
  /** What the provider choice changes elsewhere. */
  children?: ReactNode
}): React.JSX.Element {
  const model = useSettingsStore((s) => s.agyPlanModel)
  const effort = useSettingsStore((s) => s.agyPlanEffort)
  const { status, checking, failed, check } = useAgyStatus()
  const [error, setError] = useState<string | null>(null)
  const modelId = useId()
  const effortId = useId()
  const problem = status && agyPlanBlock(status)
  const models = status?.models ?? []
  // A saved model agy no longer lists stays visible, so the choice is never changed behind the person's back.
  const modelOptions = [
    ...models.map((item) => ({ value: item.id, label: item.label })),
    ...(models.some((item) => item.id === model) ? [] : [{ value: model, label: model, detail: models.length ? 'not listed by agy' : undefined }])
  ]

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
        description="Every model your agy sign-in offers. Gemini names carry their own thinking level."
        control={
          <Select id={modelId} size="sm" className="w-56" value={model} options={modelOptions}
            onChange={(value) => void commit({ agyPlanModel: value }).then(setError)} />
        }
      />
      <SettingRow
        title={<label htmlFor={effortId}>Effort</label>}
        description="Higher effort thinks longer and uses more of your plan. Medium suits most videos."
        control={
          <Select id={effortId} size="sm" className="w-32" value={effort}
            options={AGY_PLAN_EFFORTS.map((id) => ({ value: id, label: CLAUDE_PLAN_EFFORT_LABELS[id] }))}
            onChange={(value) => void commit({ agyPlanEffort: value as AgyPlanEffort }).then(setError)} />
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
