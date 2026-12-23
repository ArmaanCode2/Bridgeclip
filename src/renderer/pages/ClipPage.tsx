import { useCallback, useEffect, useRef } from 'react'
import { useSetupState } from '../store/use-settings-store'
import { useDraftStore } from '../store/use-draft-store'
import { useJobStore } from '../store/use-job-store'
import { useJobStartStore } from '../store/use-job-start-store'
import { getApi } from '../lib/ipc'
import type { ClipJobRequest } from '../../shared/jobs'
import { JobForm } from '../components/JobForm'
import { SetupCard } from '../components/SetupCard'
import { PageHeader } from '../components/ui/PageHeader'
import { Page } from '../components/ui/Page'
import { Callout } from '../components/ui/Callout'
import type { Page as PageId } from '../components/Sidebar'

/**
 * Create: the setup card (until a provider and transcription are set up) and the clipping wizard. Runs go
 * to the main process's queue and are followed on the Jobs page, so this page
 * is always ready for the next video.
 */
export function ClipPage({ onNavigate }: { onNavigate: (page: PageId) => void }): React.JSX.Element {
  const setup = useSetupState()
  const { starting, error: startError } = useJobStartStore((s) => s.create)
  const setStartError = useJobStartStore((s) => s.setError)
  const here = useRef(true)
  useEffect(() => {
    here.current = true
    return () => { here.current = false }
  }, [])

  const handleSubmit = useCallback(async (config: ClipJobRequest) => {
    const result = await useJobStartStore.getState().start('create', () => getApi().job.start(config), 'Could not start the job. Please try again.')
    if (!result?.jobId) return
    // Starting must not depend on an event arriving before navigation.
    if (result.job) useJobStore.getState().upsert(result.job)
    else await getApi().job.list().then(useJobStore.getState().hydrate).catch(() => {})
    useDraftStore.getState().markStarted({ jobId: result.jobId, source: config.videoUrl, queued: Boolean(result.queued) })
    // Only from this page: whoever went on to another one isn't taken away from it.
    if (config.workflow === 'review' && here.current) { useJobStore.getState().focusJob(result.jobId); onNavigate('jobs') }
  }, [onNavigate])

  const viewJob = useCallback((jobId: string) => {
    useJobStore.getState().focusJob(jobId)
    onNavigate('jobs')
  }, [onNavigate])

  const blockedReason =
    setup.gaps.length > 0
      ? `${setup.gaps[0].blocked ?? setup.gaps[0].message}${setup.gaps.length > 1 ? ` ${setup.gaps.length - 1} more step${setup.gaps.length > 2 ? 's' : ''} to go.` : ''}`
      : setup.toolsOk === false
        ? 'Fix the missing tools in Settings to start.'
        : !setup.ready ? 'Checking required tools…' : undefined

  return (
    <Page width="narrow">
      <PageHeader
        eyebrow="Studio"
        title="Create clips"
        description="Pick a long video and a few options. BridgeClip finds the strongest moments and cuts them into captioned clips."
      />

      <SetupCard className="mt-4" onOpenSettings={() => onNavigate('settings')} />

      {startError && (
        <Callout tone="danger" className="mt-3" onDismiss={() => setStartError('create', null)}>
          <span className="whitespace-pre-line">{startError}</span>
        </Callout>
      )}

      <JobForm className="mt-4" onSubmit={handleSubmit} onViewJob={viewJob} blockedReason={blockedReason} submitting={starting} />
    </Page>
  )
}
