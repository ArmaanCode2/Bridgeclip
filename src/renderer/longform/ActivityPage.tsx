import { useEffect, useMemo, useState } from 'react'
import { Radio, RefreshCw } from 'lucide-react'
import { AGY_LIMIT_DEFAULTS, type ActivityEntry, type RunnerSnapshot } from '../../shared/longform-videos'
import { cn } from '../lib/utils'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Badge, StatusDot, type Tone } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { IconTile } from '../components/ui/IconTile'
import { Skeleton } from '../components/ui/Skeleton'
import { clockWithDate, elapsed, phaseName, taskName, tokenCount } from './format'
import { useLongformStore } from './use-longform-store'
import { useLongformLive, useVideosStore } from './use-videos-store'
import { useNow } from './use-now'

type Filter = 'all' | 'agy' | 'claude'

const FILTERS: { id: Filter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'agy', label: 'agy' },
  { id: 'claude', label: 'Claude' }
]

const EVENT_TONE: Record<ActivityEntry['event'], Tone> = {
  queued: 'neutral',
  started: 'accent',
  finished: 'success',
  kept: 'neutral',
  paused: 'warning',
  blocked: 'danger',
  interrupted: 'warning',
  stopped: 'neutral',
  waiting: 'warning',
  restored: 'warning',
  'extra-usage': 'warning'
}

const PROVIDER_LABEL: Record<ActivityEntry['provider'], string> = { claude: 'Claude', antigravity: 'agy', local: 'Local', app: 'App' }

function matchesFilter(entry: ActivityEntry, filter: Filter): boolean {
  return filter === 'all' || (filter === 'agy' ? entry.provider === 'antigravity' : entry.provider === 'claude')
}

/** Activity: what the runner is doing now, agy's pacing, and the log of what every run did. */
export function ActivityPage({ onOpenVideo }: { onOpenVideo: (videoId: string) => void }): React.JSX.Element {
  const runner = useVideosStore((s) => s.runner)
  const videos = useVideosStore((s) => s.videos)
  const entries = useVideosStore((s) => s.activity)
  const activityError = useVideosStore((s) => s.activityError)
  const limits = useLongformStore((s) => s.settings?.agyLimits) ?? AGY_LIMIT_DEFAULTS
  const [filter, setFilter] = useState<Filter>('all')
  const [refreshing, setRefreshing] = useState(false)
  useLongformLive()

  useEffect(() => {
    const store = useVideosStore.getState()
    void store.loadRunner()
    void store.loadActivity()
    void store.loadVideos()
    void useLongformStore.getState().load()
  }, [])

  const titles = useMemo(() => new Map((videos ?? []).map((video) => [video.id, video.title])), [videos])
  const visible = useMemo(() => (entries ?? []).filter((entry) => matchesFilter(entry, filter)), [entries, filter])
  const counts = useMemo(() => ({
    all: entries?.length ?? 0,
    agy: (entries ?? []).filter((entry) => matchesFilter(entry, 'agy')).length,
    claude: (entries ?? []).filter((entry) => matchesFilter(entry, 'claude')).length
  }), [entries])

  const refresh = async (): Promise<void> => {
    setRefreshing(true)
    const store = useVideosStore.getState()
    await Promise.all([store.loadRunner(), store.loadActivity(), store.loadVideos()])
    setRefreshing(false)
  }

  return (
    <Page width="default">
      <PageHeader
        eyebrow="Long-form"
        title="Activity"
        description="What the models are doing right now, and what each run did."
        className="items-center"
        actions={<Button variant="ghost" iconOnly aria-label="Refresh activity" tooltip="Refresh activity" disabled={refreshing} icon={<RefreshCw className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />} onClick={() => void refresh()} />}
      />

      <div className="mt-4 space-y-3">
        <RunnerCard runner={runner} titles={titles} limits={limits} onOpenVideo={onOpenVideo} />

        {activityError && (
          <Callout tone="danger" title="Could not load the activity log" action={<Button size="sm" onClick={() => void useVideosStore.getState().loadActivity()}>Try again</Button>}>
            {activityError}
          </Callout>
        )}

        <Panel padded={false} className="overflow-hidden">
          <section aria-label="Activity log">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] py-1.5 pl-4 pr-1.5">
              <h2 className="text-sm font-semibold text-ink">Log <span className="ml-1 font-mono text-2xs font-normal tabular text-ink-subtle">{counts.all}</span></h2>
              <div className="inline-flex items-center gap-0.5" role="group" aria-label="Filter the log">
                {FILTERS.map((option) => {
                  const selected = filter === option.id
                  return (
                    <button
                      key={option.id}
                      type="button"
                      onClick={() => setFilter(option.id)}
                      aria-pressed={selected}
                      className={cn(
                        'inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors duration-150',
                        selected ? 'bg-white/[0.1] text-ink' : 'text-ink-muted hover:bg-white/[0.05] hover:text-ink'
                      )}
                    >
                      {option.label}
                      <span className={cn('font-mono text-2xs tabular', selected ? 'text-ink-muted' : 'text-ink-faint')}>{counts[option.id]}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            {entries === null ? (
              <div className="space-y-px p-3" role="status" aria-label="Loading the activity log">
                {Array.from({ length: 5 }).map((_, index) => <Skeleton key={index} className="h-7 rounded-lg" />)}
              </div>
            ) : visible.length === 0 ? (
              <p className="px-4 py-6 text-center text-sm text-ink-subtle">
                {entries.length === 0 ? 'Nothing has run yet. Runs show up here as they start and finish.' : 'No entries for this filter.'}
              </p>
            ) : (
              <ul className="divide-y divide-white/[0.05]">
                {visible.map((entry) => <EntryRow key={entry.id} entry={entry} />)}
              </ul>
            )}
          </section>
        </Panel>
      </div>
    </Page>
  )
}

function RunnerCard({ runner, titles, limits, onOpenVideo }: {
  runner: RunnerSnapshot | null
  titles: Map<string, string>
  limits: { gapSeconds: number; runsPerHour: number; runsPerDay: number; imagesPerDay: number }
  onOpenVideo: (videoId: string) => void
}): React.JSX.Element {
  const running = runner?.running ?? []
  const queued = runner?.queued ?? []
  const now = useNow(running.length > 0 || runner?.agy.nextAllowedAt != null || runner?.agy.blockedUntil != null)
  const title = (videoId: string): string => titles.get(videoId) ?? 'A video'

  return (
    <Panel>
      <PanelHeader icon={<IconTile><Radio /></IconTile>} title="Right now" description={runner ? `${running.length} running · ${queued.length} queued` : 'Reading the runner…'} />

      {!runner ? (
        <Skeleton className="mt-3 h-16 rounded-xl" />
      ) : (
        <div className="mt-3 grid gap-3 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
          <div className="space-y-2">
            {runner.pcHot !== null && running.length > 0 && <p role="status" className="glass-tile rounded-xl px-3 py-2 text-xs text-warning">Slowed down until the PC has cooled: it reached {runner.pcHot} °C.</p>}
            {running.length === 0 && queued.length === 0 && <p className="glass-tile rounded-xl px-3 py-2 text-xs text-ink-subtle">Nothing is running or waiting.</p>}
            {running.length > 0 && (
              <ul className="space-y-1.5" aria-label="Running phases">
                {running.map((item) => (
                  <li key={`${item.videoId}/${item.phaseId}`}>
                    <button type="button" onClick={() => onOpenVideo(item.videoId)} aria-label={`${title(item.videoId)}, ${phaseName(item.phaseId)}, running. Open the video`} className="glass-tile glass-tile-hover flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left">
                      <StatusDot tone="accent" pulse />
                      <span className="min-w-0 flex-1 truncate text-sm text-ink">
                        {title(item.videoId)}
                        <span className="text-ink-muted"> · {phaseName(item.phaseId)}{item.task ? ` · ${taskName(item.task)}` : ''}</span>
                      </span>
                      <span className="shrink-0 text-2xs text-ink-subtle">{item.slot}</span>
                      <span className="shrink-0 font-mono text-xs tabular text-ink-muted">{elapsed(now - new Date(item.startedAt).getTime())}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {queued.length > 0 && (
              <ul className="space-y-1.5" aria-label="Queued phases">
                {queued.map((item, index) => (
                  <li key={`${item.videoId}/${item.phaseId}`}>
                    <button type="button" onClick={() => onOpenVideo(item.videoId)} aria-label={`${title(item.videoId)}, ${phaseName(item.phaseId)}, queued. Open the video`} className="glass-tile glass-tile-hover flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left">
                      <StatusDot tone="idle" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm text-ink-muted">{title(item.videoId)} · {phaseName(item.phaseId)}</span>
                        {item.waits && <span className="block truncate text-2xs text-ink-subtle" title={item.waits}>{item.waits}</span>}
                      </span>
                      <span className="shrink-0 text-2xs text-ink-subtle">queued {index + 1} · {item.slot}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <AgyPacing agy={runner.agy} limits={limits} now={now} />
        </div>
      )}
    </Panel>
  )
}

function AgyPacing({ agy, limits, now }: { agy: RunnerSnapshot['agy']; limits: { gapSeconds: number; runsPerHour: number; runsPerDay: number; imagesPerDay: number }; now: number }): React.JSX.Element {
  const blockedUntil = agy.blockedUntil && new Date(agy.blockedUntil).getTime() > now ? agy.blockedUntil : null
  const nextAt = agy.nextAllowedAt && new Date(agy.nextAllowedAt).getTime() > now ? agy.nextAllowedAt : null
  return (
    <div className="glass-tile rounded-xl p-3" aria-label="agy pacing" role="group">
      <p className="text-xs font-medium text-ink">agy pacing</p>
      <dl className="mt-2 grid grid-cols-3 gap-2">
        <Stat label="This hour" used={agy.runsLastHour} limit={limits.runsPerHour} />
        <Stat label="Today" used={agy.runsToday} limit={limits.runsPerDay} />
        <Stat label="Images today" used={agy.imagesToday} limit={limits.imagesPerDay} />
      </dl>
      <p className="mt-2 text-xs" role="status">
        {blockedUntil
          ? <span className="text-warning">Blocked until {clockWithDate(blockedUntil)} (limit)</span>
          : agy.busy
            ? <span className="text-ink-muted">An agy run is in progress.</span>
            : nextAt
              ? <span className="text-ink-muted">Next agy run allowed at {clockWithDate(nextAt)}</span>
              : <span className="text-ink-subtle">An agy run can start now.</span>}
      </p>
    </div>
  )
}

function Stat({ label, used, limit }: { label: string; used: number; limit: number }): React.JSX.Element {
  return (
    <div>
      <dt className="text-2xs text-ink-subtle">{label}</dt>
      <dd className="font-mono text-sm tabular text-ink">{used}<span className="text-ink-subtle"> / {limit}</span></dd>
    </div>
  )
}

function EntryRow({ entry }: { entry: ActivityEntry }): React.JSX.Element {
  const who = [PROVIDER_LABEL[entry.provider], entry.model].filter(Boolean).join(' · ')
  const what = [phaseName(entry.phaseId), taskName(entry.task)].filter(Boolean).join(' · ')
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-4 py-1.5 text-xs lg:grid lg:grid-cols-[112px_minmax(0,1.4fr)_minmax(0,1.2fr)_92px_52px_62px_minmax(0,1.3fr)]">
      <time dateTime={entry.at} className="font-mono text-2xs tabular text-ink-subtle">{clockWithDate(entry.at)}</time>
      <span className="min-w-0 truncate text-ink" title={`${entry.videoTitle} · ${what}`}>
        {entry.videoTitle}<span className="text-ink-muted"> · {what}</span>
      </span>
      <span className="min-w-0 truncate text-ink-muted" title={[who, entry.account].filter(Boolean).join(' · ')}>
        {who}{entry.account ? <span className="text-ink-subtle"> · {entry.account}</span> : null}
      </span>
      <span><Badge tone={EVENT_TONE[entry.event]}>{entry.event.charAt(0).toUpperCase() + entry.event.slice(1).replace('-', ' ')}</Badge></span>
      <span className="font-mono text-2xs tabular text-ink-subtle">{entry.durationMs !== null ? elapsed(entry.durationMs) : ''}</span>
      <span className="font-mono text-2xs tabular text-ink-subtle">{entry.tokens !== null ? tokenCount(entry.tokens) : ''}</span>
      <span className="min-w-0 truncate text-ink-muted" title={entry.detail ?? undefined} data-selectable>{entry.detail ?? ''}</span>
    </li>
  )
}
