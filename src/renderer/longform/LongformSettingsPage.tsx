import { useEffect, useState } from 'react'
import { Check, Loader2 } from 'lucide-react'
import { getApi } from '../lib/ipc'
import { cn } from '../lib/utils'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { Skeleton } from '../components/ui/Skeleton'
import { useLongformStore } from './use-longform-store'
import { SkillSection } from './SkillSection'
import { StorageSection } from './StorageSection'
import { AccountsSection } from './AccountsSection'
import { AgyPacingSection } from './AgyPacingSection'
import { RunLimitsSection } from './RunLimitsSection'
import { TasksSection } from './TasksSection'
import { VoiceSection } from './VoiceSection'
import { FreesoundSection } from './FreesoundSection'

/** Long-form Settings. Changes save as they are made; nothing here is shared with Clips. */
export function LongformSettingsPage(): React.JSX.Element {
  const loaded = useLongformStore((s) => s.loaded)
  const settings = useLongformStore((s) => s.settings)
  const loadError = useLongformStore((s) => s.loadError)
  const saving = useLongformStore((s) => s.saving)
  const savedAt = useLongformStore((s) => s.savedAt)
  const saveError = useLongformStore((s) => s.saveError)

  useEffect(() => {
    const store = useLongformStore.getState()
    // Subscribe before reading, so a sign-in that finishes in between is not missed.
    const unsubscribe = getApi().longform.onAgyAccountAction((state) => useLongformStore.getState().applyAgyAction(state))
    void store.load()
    void store.loadQwen()
    void store.refreshAgyAction()
    // agy's first check can take up to a minute; later visits reuse the session's last check.
    void store.loadAgy()
    return unsubscribe
  }, [])

  return (
    <Page width="narrow">
      <PageHeader
        eyebrow="Long-form"
        title="Settings"
        description="Long-form keeps its own settings, separate from Clips. Changes save automatically."
        actions={<SaveIndicator saving={saving} savedAt={savedAt} error={saveError} />}
      />

      <div className="mt-5 space-y-4">
        {loadError && (
          <Callout tone="danger" title="Could not load Long-form settings" action={<Button size="sm" onClick={() => void useLongformStore.getState().load()}>Try again</Button>}>
            {loadError}
          </Callout>
        )}
        <SkillSection />
        {settings ? (
          <>
            <StorageSection />
            <AccountsSection />
            <RunLimitsSection />
            <AgyPacingSection />
            <TasksSection />
            <VoiceSection />
            <FreesoundSection />
          </>
        ) : !loadError && !loaded ? (
          <div className="space-y-4" role="status" aria-label="Loading Long-form settings">
            <Skeleton className="h-28 rounded-3xl" />
            <Skeleton className="h-40 rounded-3xl" />
            <Skeleton className="h-64 rounded-3xl" />
          </div>
        ) : null}
      </div>
    </Page>
  )
}

function SaveIndicator({ saving, savedAt, error }: { saving: boolean; savedAt: number | null; error: string | null }): React.JSX.Element {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!savedAt) return
    setVisible(true)
    const timer = setTimeout(() => setVisible(false), 2200)
    return () => clearTimeout(timer)
  }, [savedAt])

  if (error) return <Badge tone="danger" className="max-w-[320px] truncate" >{error}</Badge>
  if (saving) return <Badge icon={<Loader2 className="h-3 w-3 animate-spin" />}>Saving…</Badge>
  return (
    <span className={cn('transition-opacity duration-300', visible ? 'opacity-100' : 'opacity-0')} aria-live="polite">
      <Badge tone="success" icon={<Check className="h-3 w-3" strokeWidth={3} />}>Saved</Badge>
    </span>
  )
}
