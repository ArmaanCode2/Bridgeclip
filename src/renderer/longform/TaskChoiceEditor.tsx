import { useState } from 'react'
import type { AssistantProviderStatus } from '../../shared/assistant'
import {
  CLAUDE_MODEL_ALIASES, CLAUDE_MODEL_LABELS, COSTLY_EFFORTS, DEFAULT_CLAUDE_MODEL, DEFAULT_AGY_MODEL, LONGFORM_EFFORTS, LONGFORM_EFFORT_LABELS,
  LONGFORM_PROVIDER_LABELS, MODEL_NAME,
  type AgyModel, type AgyStatus, type LongformEffort, type LongformProvider, type LongformTaskChoice, type LongformTaskInfo
} from '../../shared/longform'
import { cn } from '../lib/utils'
import { Select, type SelectOption } from '../components/ui/Select'
import { Segmented } from '../components/ui/Segmented'
import { CommitInput } from './CommitInput'

const OTHER = '__other__'
const MODEL_NAME_HINT = 'Model ids use letters, digits and . _ - : [ ] only, up to 80 characters.'
const validateModel = (draft: string): string | null => (MODEL_NAME.test(draft) ? null : MODEL_NAME_HINT)

const EFFORT_OPTIONS: SelectOption[] = LONGFORM_EFFORTS.map((effort) => ({
  value: effort,
  label: LONGFORM_EFFORT_LABELS[effort],
  detail: COSTLY_EFFORTS.includes(effort) ? 'costly' : undefined
}))

const CLAUDE_OPTIONS: SelectOption[] = [
  ...CLAUDE_MODEL_ALIASES.map((alias) => ({ value: alias, label: CLAUDE_MODEL_LABELS[alias] })),
  { value: OTHER, label: 'Other…' }
]

/** Why a provider can't be used right now, or null when it can (or when that isn't known yet). */
function unavailableReason(provider: LongformProvider, claude: AssistantProviderStatus | null, agy: AgyStatus | null): string | null {
  if (provider === 'claude') {
    if (claude?.state === 'not-installed') return "Claude Code isn't installed"
    if (claude?.state === 'signed-out') return "Claude Code isn't signed in"
    return null
  }
  if (agy?.installed === false) return "agy isn't installed"
  if (agy?.signedIn === false) return "agy isn't signed in"
  return null
}

interface TaskChoiceEditorProps {
  info: LongformTaskInfo
  choice: LongformTaskChoice
  /** Saves a change. Resolves to null on success or to the real error message. */
  onSave: (next: LongformTaskChoice) => Promise<string | null>
  models: AgyModel[]
  claude: AssistantProviderStatus | null
  agy: AgyStatus | null
  /** Warns when this is the fact-checker and it matches the script writer's model. */
  factcheckClash?: boolean
  /** Without its own glass tile, for use inside another surface. */
  bare?: boolean
  /** Shows the skill file name under the title (Settings). */
  showSkillFile?: boolean
  /** Hides the cost hint line. */
  hideCost?: boolean
}

/** One task's provider (when there is a choice), model, effort and cost hint. Used by Settings, New video and each phase. */
export function TaskChoiceEditor({ info, choice, onSave, models, claude, agy, factcheckClash, bare, showSkillFile, hideCost }: TaskChoiceEditorProps): React.JSX.Element {
  const [error, setError] = useState<string | null>(null)
  const isAlias = (CLAUDE_MODEL_ALIASES as readonly string[]).includes(choice.model)
  const [customOpen, setCustomOpen] = useState(!isAlias)
  const showCustom = customOpen || !isAlias

  const save = async (next: LongformTaskChoice): Promise<string | null> => {
    const failure = await onSave(next)
    setError(failure)
    return failure
  }

  const agyFallback = models.some((model) => model.id === DEFAULT_AGY_MODEL) || models.length === 0 ? DEFAULT_AGY_MODEL : models[0].id
  const setProvider = (provider: LongformProvider): void => {
    if (provider === choice.provider) return
    setCustomOpen(false)
    void save({ provider, model: provider === 'claude' ? DEFAULT_CLAUDE_MODEL : agyFallback, effort: choice.effort })
  }

  const reasons = info.providers.map((provider) => ({ provider, reason: unavailableReason(provider, claude, agy) }))
  const reasonFor = (provider: LongformProvider): string | null => reasons.find((entry) => entry.provider === provider)?.reason ?? null
  const unavailable = reasons.filter((entry): entry is { provider: LongformProvider; reason: string } => entry.reason !== null)

  const agyOptions: SelectOption[] = models.map((model) => ({ value: model.id, label: model.label }))
  if (models.length > 0 && !models.some((model) => model.id === choice.model)) {
    agyOptions.unshift({ value: choice.model, label: choice.model, detail: "not in agy's list" })
  }

  return (
    <div className={cn(!bare && 'glass-tile rounded-2xl p-3')}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <div className="min-w-0">
          <p className="text-sm font-medium text-ink">{info.label}</p>
          {showSkillFile && <p className="font-mono text-2xs text-ink-subtle">{info.skillFile}</p>}
        </div>
        {info.providers.length > 1 && (
          <Segmented<LongformProvider>
            size="sm"
            label={`${info.label} provider`}
            value={choice.provider}
            onChange={setProvider}
            options={info.providers.map((provider) => ({
              value: provider,
              label: LONGFORM_PROVIDER_LABELS[provider],
              // The chosen provider stays reachable by keyboard; its problem is shown below instead.
              disabled: provider !== choice.provider ? reasonFor(provider) ?? undefined : undefined
            }))}
          />
        )}
      </div>

      <div className="mt-2.5 grid gap-2 sm:grid-cols-[minmax(0,1fr)_170px]">
        <div className="min-w-0 space-y-1.5">
          {choice.provider === 'claude' ? (
            <>
              <Select
                size="sm"
                aria-label={`${info.label} Claude model`}
                value={showCustom ? OTHER : choice.model}
                options={CLAUDE_OPTIONS}
                onChange={(value) => {
                  if (value === OTHER) { setCustomOpen(true); return }
                  setCustomOpen(false)
                  void save({ ...choice, model: value })
                }}
              />
              {showCustom && (
                <CommitInput
                  label={`${info.label} Claude model id`}
                  placeholder="Full model id, for example claude-sonnet-5-5"
                  value={isAlias ? '' : choice.model}
                  validate={validateModel}
                  autoFocus={customOpen && isAlias}
                  onCommit={async (model) => {
                    const failure = await save({ ...choice, model })
                    if (!failure && (CLAUDE_MODEL_ALIASES as readonly string[]).includes(model)) setCustomOpen(false)
                    return failure
                  }}
                />
              )}
            </>
          ) : models.length > 0 ? (
            <Select
              size="sm"
              aria-label={`${info.label} agy model`}
              value={choice.model}
              options={agyOptions}
              searchable={agyOptions.length > 10}
              onChange={(model) => void save({ ...choice, model })}
            />
          ) : (
            <CommitInput
              label={`${info.label} agy model`}
              placeholder="agy model id, for example gemini-3.8-flash-high"
              value={choice.model}
              validate={validateModel}
              onCommit={(model) => save({ ...choice, model })}
            />
          )}
        </div>
        <Select
          size="sm"
          aria-label={`${info.label} effort`}
          value={choice.effort}
          options={EFFORT_OPTIONS}
          onChange={(effort) => void save({ ...choice, effort: effort as LongformEffort })}
        />
      </div>

      {!hideCost && <p className="mt-2 text-2xs text-ink-subtle">{info.costHint}</p>}

      {unavailable.map(({ provider, reason }) => (
        <p key={provider} className={cn('mt-1 text-2xs', provider === choice.provider ? 'text-warning' : 'text-ink-subtle')}>
          {provider === choice.provider
            ? `${LONGFORM_PROVIDER_LABELS[provider]} is chosen, but ${reason}. Fix it under Accounts in Long-form Settings.`
            : `${LONGFORM_PROVIDER_LABELS[provider]} can't be chosen: ${reason}.`}
        </p>
      ))}
      {factcheckClash && <p className="mt-1 text-2xs text-warning">Fact-check should run on a different model from the script.</p>}
      {error && <p role="alert" className="mt-1 text-2xs text-danger" data-selectable>{error}</p>}
    </div>
  )
}
