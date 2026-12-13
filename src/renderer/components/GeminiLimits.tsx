import { useState } from 'react'
import { useSettingsStore } from '../store/use-settings-store'
import { GeminiLimitFields, type CommitSettings } from './ProviderSetup'
import { Panel, PanelHeader } from './ui/Panel'
import { Switch } from './ui/Switch'
import { Callout } from './ui/Callout'

/**
 * Settings → Gemini Decision 1: a second review after the AI review. A clip the AI review passes must also
 * pass Gemini Decision 1 on the same checks, with the Gemini key. Used wherever clips are reviewed.
 */
export function GeminiDecisionSettings({ commit }: { commit: CommitSettings }): React.JSX.Element {
  const enabled = useSettingsStore((s) => s.geminiDecisionReview === 'on')
  const geminiConfigured = useSettingsStore((s) => s.geminiConfigured)
  const saving = useSettingsStore((s) => s.saving || !s.loaded)
  const [error, setError] = useState<string | null>(null)
  return (
    <section id="settings-gemini-decision" className="scroll-mt-14">
      <Panel>
        <PanelHeader title="Final review by Gemini Decision 1" description="A second, independent check after the AI review." />
        <div className="space-y-3">
          <div className="flex items-start justify-between gap-3">
            <p id="gemini-decision-help" className="text-xs text-ink-subtle">
              Each clip the AI review passes then goes to Google’s Gemini Decision 1 with the same checks: a clear opening, a complete ending, a point a
              viewer can follow, faithful to the source, an accurate title and no sponsor reads. A clip is kept only when both pass it, so a run can end with
              fewer clips. It uses your Gemini key and works with Review &amp; edit and with Jev on. Gemini Decision 1 is in Beta, and its pass marks are the
              ones set for Jev above.
            </p>
            <Switch checked={enabled} disabled={saving} label="Final review by Gemini Decision 1"
              onChange={(checked) => { void commit({ geminiDecisionReview: checked ? 'on' : 'off' }).then(setError) }} />
          </div>
          {enabled && !geminiConfigured && (
            <Callout tone="warning">Add your Google Gemini API key in Settings → AI &amp; transcription. Jobs that review clips need it.</Callout>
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
