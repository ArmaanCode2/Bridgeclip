import { useState } from 'react'
import { useSettingsStore } from '../store/use-settings-store'
import { GEMINI_DECISION_MODELS, type GeminiDecisionModel } from '../../shared/providers'
import { GeminiLimitFields, type CommitSettings } from './ProviderSetup'
import { Panel, PanelHeader } from './ui/Panel'
import { Segmented } from './ui/Segmented'
import { Switch } from './ui/Switch'
import { Callout } from './ui/Callout'

/**
 * Settings → Review by Gemini Decision: Google's Gemini Decision checks each clip with the Gemini key. With Jev off,
 * Automatic runs are reviewed by it alone; with Jev on, in Review & edit and in the clip editor, it checks the clips the
 * AI review passed. Decision 1 or Decision 2 (src/shared/providers.ts GEMINI_DECISION_MODELS).
 */
export function GeminiDecisionSettings({ commit }: { commit: CommitSettings }): React.JSX.Element {
  const enabled = useSettingsStore((s) => s.geminiDecisionReview === 'on')
  const model = useSettingsStore((s) => s.geminiDecisionModel) as GeminiDecisionModel
  const geminiConfigured = useSettingsStore((s) => s.geminiConfigured)
  const saving = useSettingsStore((s) => s.saving || !s.loaded)
  const [error, setError] = useState<string | null>(null)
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
              so it is turned down.
            </p>
            <Switch checked={enabled} disabled={saving} label="Review by Gemini Decision"
              onChange={(checked) => { void commit({ geminiDecisionReview: checked ? 'on' : 'off' }).then(setError) }} />
          </div>
          {enabled && !geminiConfigured && (
            <Callout tone="warning">Add your Google Gemini API key in Settings → AI &amp; transcription. Every run needs it while this review is on.</Callout>
          )}
          {enabled && (
            <div className="space-y-1.5">
              <Segmented label="Gemini Decision model" size="sm" value={model}
                options={GEMINI_DECISION_MODELS.map((option) => ({ value: option.id, label: option.label }))}
                onChange={(value) => { void commit({ geminiDecisionModel: value }).then(setError) }} />
              <p className="text-2xs text-ink-subtle">
                Decision 2 is newer, more accurate and faster, at the same price. Its answers are spread differently, so the same pass marks can keep or
                drop different clips than Decision 1. Both are previews from Google and count against the same limits below.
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
