import { useState } from 'react'
import { useSettingsStore } from '../store/use-settings-store'
import type { useApiKeyDrafts } from '../hooks/use-api-key-drafts'
import { PROVIDER_LINKS } from '../config/brand'
import { GEMINI_DECISION_CHOICES, type GeminiDecisionChoice } from '../../shared/providers'
import { ApiKeyInput } from './ApiKeyInput'
import { GeminiLimitFields, type CommitSettings } from './ProviderSetup'
import { Panel, PanelHeader } from './ui/Panel'
import { Segmented } from './ui/Segmented'
import { Switch } from './ui/Switch'
import { Callout } from './ui/Callout'

/**
 * Settings → Review by Gemini Decision: Google's Gemini Decision checks each clip with the Gemini key. With Jev off,
 * Automatic runs are reviewed by it alone; with Jev on, in Review & edit and in the clip editor, it checks the clips the
 * AI review passed. Decision 1, Decision 2, or both in turn (src/shared/providers.ts GEMINI_DECISION_CHOICES).
 */
export function GeminiDecisionSettings({ commit, keys }: { commit: CommitSettings; keys: ReturnType<typeof useApiKeyDrafts> }): React.JSX.Element {
  const enabled = useSettingsStore((s) => s.geminiDecisionReview === 'on')
  const model = useSettingsStore((s) => s.geminiDecisionModel) as GeminiDecisionChoice
  const geminiConfigured = useSettingsStore((s) => s.geminiConfigured)
  const aiProvider = useSettingsStore((s) => s.aiProvider)
  const transcriptionSource = useSettingsStore((s) => s.transcriptionSource)
  const saving = useSettingsStore((s) => s.saving || !s.loaded)
  const [error, setError] = useState<string | null>(null)
  const sharesKey = aiProvider === 'gemini' || transcriptionSource === 'gemini'
  return (
    <section id="settings-gemini-decision" className="scroll-mt-14">
      <Panel>
        <PanelHeader title="Review by Gemini Decision" description="Google’s Gemini Decision checks each clip before it is made." />
        <div className="space-y-3">
          <div className="flex items-start justify-between gap-3">
            <p id="gemini-decision-help" className="text-xs text-ink-subtle">
              Each clip goes to Google’s Gemini Decision with the clip checks: a clear opening, a complete ending, a point a viewer can follow, faithful to
              the source, an accurate title and no sponsor reads. A clip it turns down isn’t made, so a run can end with fewer clips. With Jev off,
              Automatic runs are reviewed by Gemini Decision alone and keep their planned cuts. With Jev on, and in Review &amp; edit, it checks the clips
              the AI review passed. It uses your Gemini key, its pass marks are the ones set for Jev above, and a clip with no speech can’t be checked,
              so it is turned down while Gemini is reviewing.
            </p>
            <Switch checked={enabled} disabled={saving} label="Review by Gemini Decision"
              onChange={(checked) => { void commit({ geminiDecisionReview: checked ? 'on' : 'off' }).then(setError) }} />
          </div>
          {enabled && !geminiConfigured && (
            <Callout tone="warning">Every run needs a Google Gemini API key while Review by Gemini Decision is on. Add it below or turn the review off.</Callout>
          )}
          {enabled && (
            <div className="glass-tile rounded-2xl px-3 py-2.5">
              <ApiKeyInput
                label="Google Gemini API key (Gemini Decision)"
                value={keys.drafts.geminiApiKey}
                configured={geminiConfigured}
                onChange={(v) => keys.setDraft('geminiApiKey', v)}
                onRemove={() => void keys.remove('geminiApiKey')}
                onBlur={() => void keys.persist()}
                problem={keys.problems.geminiApiKey}
                placeholder="AIzaSy…"
                description={sharesKey ? 'Same saved Google Gemini API key.' : 'Used by Review by Gemini Decision to check each clip before it is made.'}
                getKeyUrl={PROVIDER_LINKS.gemini}
              />
            </div>
          )}
          {enabled && (
            <div className="space-y-1.5">
              <Segmented label="Gemini Decision model" size="sm" value={model}
                options={GEMINI_DECISION_CHOICES.map((option) => ({ value: option.id, label: option.label }))}
                onChange={(value) => { void commit({ geminiDecisionModel: value }).then(setError) }} />
              <p className="text-2xs text-ink-subtle">
                {model === 'both'
                  ? 'Decision 2 reviews each clip. When today’s Decision 2 requests are used, Decision 1 reviews the rest. When Decision 1’s are used too, the rest of the clips go ahead without Gemini’s review, and the result says how many.'
                  : 'When today’s requests for this model are used, the job stops and keeps its transcript, so you can continue after the reset. With Both, Decision 1 takes over when Decision 2’s requests are used, and then the rest go ahead without review.'}
              </p>
              <p className="text-2xs text-ink-subtle">
                Decision 2 is newer, more accurate and faster, at the same price. Its answers are spread differently, so the same pass marks can keep or
                drop different clips than Decision 1. Both models are previews from Google. If Google stops answering for 3 clips in a row, the job stops
                and keeps its transcript.
              </p>
            </div>
          )}
          {enabled && (
            <GeminiLimitFields model="decision" commit={commit} free={{ rpm: 200, tpm: 50_000, rpd: 10_000 }}
              keys={{ rpm: 'geminiDecisionRpm', tpm: 'geminiDecisionTpm', rpd: 'geminiDecisionRpd' }} />
          )}
          {error && <p role="alert" className="text-xs text-danger">{error}</p>}
        </div>
      </Panel>
    </section>
  )
}
