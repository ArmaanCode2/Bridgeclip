import { useMemo } from 'react'
import { ImageOff, RefreshCw } from 'lucide-react'
import type { ImageItem, ImageStatus } from '../../shared/longform-look'
import { getApi } from '../lib/ipc'
import { cn } from '../lib/utils'
import { BackLink } from '../components/ClipList'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Badge, type Tone } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { ProgressBar } from '../components/ui/ProgressBar'
import { Skeleton } from '../components/ui/Skeleton'
import { phaseSignature, useVideoPhase } from './content-shared'
import { clockWithDate } from './format'
import { Checkerboard, MediaImage, baseName, useVideoData } from './look-shared'
import { useVideosStore } from './use-videos-store'

const LIVE = ['running', 'queued', 'stopping']

const STATUS: Record<ImageStatus, { label: string; tone: Tone }> = {
  done: { label: 'Done', tone: 'success' },
  todo: { label: 'To do', tone: 'neutral' },
  failed: { label: 'Failed', tone: 'danger' },
  skipped: { label: 'Skipped', tone: 'warning' }
}

const STATUS_ORDER: readonly ImageStatus[] = ['done', 'todo', 'failed', 'skipped']

/** Phase 5: every image of the video as it is made, grouped by batch, with the agy pacing. */
export function ImagesView({ videoId }: { videoId: string }): React.JSX.Element {
  const { detail, phase } = useVideoPhase(videoId, 'images')
  const running = phase ? LIVE.includes(phase.status) : false
  const { data, error, loading, reload } = useVideoData(
    videoId,
    (id) => getApi().longform.images(id),
    'Could not read the images.',
    { signature: phaseSignature(phase), watchFiles: true, watchRunner: running }
  )

  const batches = useMemo(() => {
    const groups = new Map<number | null, ImageItem[]>()
    for (const item of data?.items ?? []) {
      const list = groups.get(item.batch)
      if (list) list.push(item)
      else groups.set(item.batch, [item])
    }
    return [...groups.entries()].sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a - b))
  }, [data])

  const back = <BackLink label="Back to video" onClick={() => useVideosStore.getState().selectView(null)} />
  const header = (
    <PageHeader
      leading={back}
      eyebrow={detail?.title ?? 'Long-form'}
      title="Images"
      description="Every picture of this video, made one batch at a time by agy."
      actions={<Button variant="ghost" iconOnly aria-label="Refresh images" tooltip="Refresh images" disabled={loading} icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />} onClick={() => void reload()} />}
    />
  )

  if (!data) {
    return (
      <Page width="wide">
        {header}
        <div className="mt-4 space-y-3">
          {error ? (
            <Callout tone="danger" title="Could not open the images" action={<Button size="sm" onClick={() => void reload()}>Try again</Button>}>{error}</Callout>
          ) : (
            <div role="status" aria-label="Loading images" className="space-y-2">
              <Skeleton className="h-28 rounded-3xl" />
              <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))' }}>
                {Array.from({ length: 4 }).map((_, index) => <Skeleton key={index} className="h-56 rounded-2xl" />)}
              </div>
            </div>
          )}
        </div>
      </Page>
    )
  }

  const total = data.items.length
  const reused = data.items.filter((item) => item.reuse !== null).length
  const finished = data.counts.done + data.counts.skipped
  const { agy } = data
  const now = Date.now()
  const nextAllowed = agy.nextAllowedAt && new Date(agy.nextAllowedAt).getTime() > now ? agy.nextAllowedAt : null
  const progress = phase?.progress ?? null

  return (
    <Page width="wide">
      {header}

      <div className="mt-4 space-y-3">
        {error && <Callout tone="warning" title="Could not refresh the images" action={<Button size="sm" onClick={() => void reload()}>Try again</Button>}>{error}</Callout>}
        {data.problems.length > 0 && (
          <Callout tone="warning" title={data.problems.length === 1 ? 'One thing needs a look' : `${data.problems.length} things need a look`}>
            <ul className="list-disc space-y-0.5 pl-4">{data.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
          </Callout>
        )}

        <Panel>
          <PanelHeader
            title={running ? 'Images are being made' : 'Summary'}
            description={running ? (progress?.label ?? 'Each agy run makes a batch. The next one starts when the pacing allows.') : undefined}
          />
          <div className="mt-3 flex items-center gap-2">
            <ProgressBar value={total > 0 ? (finished / total) * 100 : 0} />
            <span className="shrink-0 font-mono text-2xs tabular text-ink-subtle">{finished}/{total}</span>
          </div>

          <ul className="mt-3 grid gap-2 sm:grid-cols-3 lg:grid-cols-6" aria-label="Image counts">
            {STATUS_ORDER.map((status) => <Figure key={status} value={data.counts[status]} label={STATUS[status].label} />)}
            <Figure value={data.newImages} label="New images" />
            <Figure value={reused} label="Reused" />
          </ul>

          <div className="mt-3 space-y-1 text-xs text-ink-muted" data-selectable>
            <p>
              agy made <span className="font-mono tabular text-ink">{agy.imagesToday}</span> {agy.imagesToday === 1 ? 'image' : 'images'} in{' '}
              <span className="font-mono tabular text-ink">{agy.runsToday}</span> {agy.runsToday === 1 ? 'run' : 'runs'} today.
              {agy.busy && ' A run is going now.'}
            </p>
            {agy.blockedUntil ? (
              <p className="text-warning">Blocked until <span className="font-mono tabular">{clockWithDate(agy.blockedUntil)}</span> (limit).</p>
            ) : nextAllowed ? (
              <p>Next agy run allowed at <span className="font-mono tabular text-ink">{clockWithDate(nextAllowed)}</span>.</p>
            ) : null}
            {agy.blockedUntil && (
              <p className="text-ink-subtle">Images continue by themselves after the limit resets, as long as BridgeClip is open.</p>
            )}
          </div>
        </Panel>

        {total === 0 ? (
          <p className="glass rounded-2xl p-4 text-sm text-ink-muted">The storyboard lists no images yet.</p>
        ) : (
          batches.map(([batch, items]) => (
            <section key={batch ?? 'none'} aria-label={batch === null ? 'Images without a batch' : `Batch ${batch}`}>
              <h2 className="mb-1.5 flex items-baseline gap-2 px-1">
                <span className="text-sm font-semibold text-ink">{batch === null ? 'No batch' : `Batch ${batch}`}</span>
                <span className="font-mono text-2xs tabular text-ink-subtle">{items.filter((item) => item.status === 'done').length}/{items.length} done</span>
              </h2>
              <ul className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))' }}>
                {items.map((item) => <ImageCard key={item.id} item={item} />)}
              </ul>
            </section>
          ))
        )}
      </div>
    </Page>
  )
}

function Figure({ value, label }: { value: number; label: string }): React.JSX.Element {
  return (
    <li className="glass-tile rounded-xl px-3 py-2">
      <span className="block font-mono text-lg tabular text-ink">{value}</span>
      <span className="block text-xs text-ink-subtle">{label}</span>
    </li>
  )
}

const WAITING: Record<ImageStatus, string> = {
  todo: 'Not made yet',
  failed: 'No image was made',
  skipped: 'Skipped',
  done: 'The file is missing'
}

function ImageCard({ item }: { item: ImageItem }): React.JSX.Element {
  const status = STATUS[item.status]
  const sheet = item.greenScreen && item.cut
  return (
    <li className="glass rounded-2xl p-1.5" aria-label={`Image ${item.id}`}>
      <div className={cn('grid gap-1.5', sheet && 'grid-cols-2')}>
        <div className="aspect-video overflow-hidden rounded-xl bg-black/30">
          {item.raw ? (
            <MediaImage file={item.raw} version={item.rawVersion ?? undefined} alt={`${item.id}${item.greenScreen ? ', green screen original' : ''}`} />
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-1 px-2 text-center text-ink-subtle">
              <ImageOff className="h-4 w-4" aria-hidden />
              <span className="text-2xs">{WAITING[item.status]}</span>
            </div>
          )}
        </div>
        {sheet && item.cut && (
          <Checkerboard className="aspect-video rounded-xl">
            <MediaImage file={item.cut} version={item.cutVersion ?? undefined} alt={`${item.id}, cut-out`} />
          </Checkerboard>
        )}
      </div>

      <div className="space-y-1.5 px-2 pb-2 pt-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-mono text-xs font-medium text-ink">{item.id}</span>
          <span className="flex items-center gap-1.5">
            {item.greenScreen && <Badge>Green screen</Badge>}
            <Badge tone={status.tone}>{status.label}</Badge>
          </span>
        </div>

        <p className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-ink-subtle">
          <span>{item.kind}</span>
          {item.size && <span className="font-mono tabular">{item.size}</span>}
          {item.priority !== null && <span>Priority <span className="font-mono tabular text-ink-muted">{item.priority}</span></span>}
          <span><span className="font-mono tabular text-ink-muted">{item.tries}</span> {item.tries === 1 ? 'try' : 'tries'}</span>
        </p>

        {item.model && <p className="truncate font-mono text-2xs text-ink-subtle" title={item.model}>{item.model}</p>}
        {item.reuse && <p className="truncate text-2xs text-ink-subtle" title={item.reuse}>Reuses <span className="font-mono">{baseName(item.reuse)}</span></p>}
        {item.status === 'skipped' && item.fallback && <p className="text-xs leading-relaxed text-warning" data-selectable>Fallback: {item.fallback}</p>}
        {item.note && <p className="text-xs leading-relaxed text-ink-muted" data-selectable>{item.note}</p>}
        {item.usedIn.length > 0 && (
          <p className="flex flex-wrap items-center gap-1 text-2xs text-ink-subtle">
            Used in
            {item.usedIn.map((shot) => <span key={shot} className="font-mono text-ink-muted">{shot}</span>)}
          </p>
        )}
      </div>
    </li>
  )
}
