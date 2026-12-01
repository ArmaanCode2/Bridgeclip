import { Fragment, useState } from 'react'
import { Check, ChevronRight, FileText } from 'lucide-react'
import type { StoryboardAsset, StoryboardChapter, StoryboardShot } from '../../shared/longform-look'
import { getApi } from '../lib/ipc'
import { cn, errorMessage } from '../lib/utils'
import { BackLink } from '../components/ClipList'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { TextInput } from '../components/ui/Field'
import { Skeleton } from '../components/ui/Skeleton'
import { phaseSignature, useVideoPhase } from './content-shared'
import { ColourDot, useVideoData } from './look-shared'
import { useVideosStore } from './use-videos-store'

const assetAnchor = (videoId: string, assetId: string): string => `storyboard-asset-${videoId}-${assetId}`

/** Phase 5: every chapter as shots, every image that will be made, and the approval that starts the images. */
export function StoryboardView({ videoId }: { videoId: string }): React.JSX.Element {
  const { detail, phase } = useVideoPhase(videoId, 'storyboard')
  const { data, error: loadError, reload } = useVideoData(
    videoId,
    (id) => getApi().longform.storyboard(id),
    'Could not read the storyboard.',
    { signature: phaseSignature(phase) }
  )
  const [fileError, setFileError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [approveError, setApproveError] = useState<string | null>(null)
  const [approvedNow, setApprovedNow] = useState(false)
  const [note, setNote] = useState('')

  const waiting = phase?.status === 'waiting-approval' && phase.approval === 'storyboard'

  const openMarkdown = (): void => {
    setFileError(null)
    getApi().longform.openVideoFile(videoId, 'storyboard/STORYBOARD.md').then(
      (ok) => { if (!ok) setFileError('Could not open storyboard/STORYBOARD.md. The file may have been moved.') },
      (err) => setFileError(errorMessage(err, 'Could not open storyboard/STORYBOARD.md.'))
    )
  }

  const approve = async (): Promise<void> => {
    setBusy(true)
    setApproveError(null)
    try {
      useVideosStore.getState().applyDetail(await getApi().longform.approve(videoId, 'storyboard', note.trim() || undefined))
      setApprovedNow(true)
      setNote('')
    } catch (err) {
      setApproveError(errorMessage(err, 'Could not approve the storyboard.'))
    } finally {
      setBusy(false)
    }
  }

  const back = <BackLink label="Back to video" onClick={() => useVideosStore.getState().selectView(null)} />
  const chapterCount = data?.chapters.length ?? 0
  const shotCount = data ? data.chapters.reduce((sum, chapter) => sum + chapter.shots.length, 0) : 0
  const header = (
    <PageHeader
      leading={back}
      eyebrow={detail?.title ?? 'Long-form'}
      title="Storyboard"
      description="What happens on screen, shot by shot, and every image it needs."
      actions={
        <Button
          icon={<FileText className="h-3.5 w-3.5" />}
          disabled={data !== null && !data.hasMarkdown}
          tooltip={data !== null && !data.hasMarkdown ? 'There is no STORYBOARD.md yet' : undefined}
          onClick={openMarkdown}
        >
          Open STORYBOARD.md
        </Button>
      }
    />
  )

  if (!data) {
    return (
      <Page width="wide">
        {header}
        <div className="mt-4 space-y-3">
          {loadError ? (
            <Callout tone="danger" title="Could not open the storyboard" action={<Button size="sm" onClick={() => void reload()}>Try again</Button>}>{loadError}</Callout>
          ) : (
            <div role="status" aria-label="Loading storyboard" className="space-y-2">
              <Skeleton className="h-14 rounded-2xl" />
              <Skeleton className="h-48 rounded-3xl" />
              <Skeleton className="h-48 rounded-3xl" />
            </div>
          )}
        </div>
      </Page>
    )
  }

  return (
    <Page width="wide">
      {header}

      <div className="mt-4 space-y-3">
        {loadError && <Callout tone="warning" title="Could not refresh the storyboard" action={<Button size="sm" onClick={() => void reload()}>Try again</Button>}>{loadError}</Callout>}
        {fileError && <Callout tone="danger" onDismiss={() => setFileError(null)}>{fileError}</Callout>}
        {data.problems.length > 0 && (
          <Callout tone="warning" title={data.problems.length === 1 ? 'One thing needs a look' : `${data.problems.length} things need a look`}>
            <ul className="list-disc space-y-0.5 pl-4">{data.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
          </Callout>
        )}

        <p className="flex flex-wrap items-center gap-x-6 gap-y-1 px-1 text-xs text-ink-subtle">
          <Stat label={chapterCount === 1 ? 'chapter' : 'chapters'} value={String(chapterCount)} />
          <Stat label={shotCount === 1 ? 'shot' : 'shots'} value={String(shotCount)} />
          <Stat label="seconds" value={String(Math.round(data.seconds))} />
          <Stat label={data.assets.length === 1 ? 'image' : 'images'} value={String(data.assets.length)} />
          {data.approved && <Badge tone="success" icon={<Check className="h-3 w-3" />}>Approved</Badge>}
        </p>

        {data.chapters.length === 0 ? (
          <p className="glass rounded-2xl p-4 text-sm text-ink-muted">The storyboard has no chapters yet.</p>
        ) : (
          data.chapters.map((chapter) => <ChapterSection key={chapter.id} videoId={videoId} chapter={chapter} />)
        )}

        <AssetsTable videoId={videoId} assets={data.assets} />

        {(waiting || approvedNow) && (
          <Panel>
            {approvedNow && !waiting ? (
              <Callout tone="success" title="Storyboard approved">The images can start.</Callout>
            ) : (
              <div className="space-y-3">
                <PanelHeader title="Approve the storyboard" description="The images are made from this storyboard. Approving lets the Images phase start." />
                <TextInput inputSize="sm" aria-label="Note for approving the storyboard (optional)" placeholder="Add a note (optional)" value={note} maxLength={500} disabled={busy} onChange={(event) => setNote(event.target.value)} />
                {approveError && <p role="alert" className="text-xs text-danger" data-selectable>{approveError}</p>}
                <div className="flex justify-end">
                  <Button variant="primary" icon={<Check className="h-3.5 w-3.5" />} loading={busy} onClick={() => void approve()}>Approve storyboard</Button>
                </div>
              </div>
            )}
          </Panel>
        )}
      </div>
    </Page>
  )
}

function Stat({ label, value }: { label: string; value: string }): React.JSX.Element {
  return (
    <span className="flex items-baseline gap-1.5">
      <span className="font-mono text-sm tabular text-ink">{value}</span>
      <span>{label}</span>
    </span>
  )
}

// ---- Chapters and shots ---------------------------------------------------------------------------------

function ChapterSection({ videoId, chapter }: { videoId: string; chapter: StoryboardChapter }): React.JSX.Element {
  return (
    <section aria-label={`Chapter ${chapter.title}`}>
      <div className="mb-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 px-1">
        {chapter.dominantColor && <ColourDot hex={chapter.dominantColor} label="Dominant colour" />}
        <h2 className="flex min-w-0 items-baseline gap-2">
          <span className="font-mono text-xs text-ink-subtle">{chapter.id}</span>
          <span className="truncate text-sm font-semibold text-ink">{chapter.title}</span>
        </h2>
        {chapter.kind && <Badge>{chapter.kind}</Badge>}
        <span className="font-mono text-2xs tabular text-ink-subtle">{chapter.shots.length} {chapter.shots.length === 1 ? 'shot' : 'shots'}</span>
        {chapter.endsWith && (
          <span className="flex items-center gap-1.5 text-xs text-ink-subtle">
            Ends with {chapter.endsWith.transition}
            {chapter.endsWith.color && <ColourDot hex={chapter.endsWith.color} label="Ends on" />}
          </span>
        )}
      </div>
      <ul className="grid gap-2 xl:grid-cols-2" aria-label={`Shots in ${chapter.title}`}>
        {chapter.shots.map((shot) => <ShotCard key={shot.id} videoId={videoId} shot={shot} />)}
      </ul>
    </section>
  )
}

function AssetChip({ videoId, id, layer }: { videoId: string; id: string; layer: string }): React.JSX.Element {
  return (
    <button
      type="button"
      aria-label={`${layer} ${id}: show it in the assets table`}
      onClick={() => {
        const row = document.getElementById(assetAnchor(videoId, id))
        row?.scrollIntoView({ block: 'center', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
        row?.focus({ preventScroll: true })
      }}
      className="inline-flex h-5 items-center gap-1 rounded-full bg-white/[0.06] px-2 font-mono text-2xs text-ink-muted shadow-[inset_0_0_0_1px_rgb(255_255_255/0.1)] transition-colors hover:bg-white/[0.1] hover:text-ink"
    >
      <span className="text-ink-subtle">{layer}</span>
      {id}
    </button>
  )
}

function Row({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="flex gap-3">
      <dt className="w-[72px] shrink-0 pt-px text-2xs uppercase tracking-wide text-ink-subtle">{label}</dt>
      <dd className="min-w-0 flex-1 text-xs leading-relaxed text-ink-muted" data-selectable>{children}</dd>
    </div>
  )
}

function ShotCard({ videoId, shot }: { videoId: string; shot: StoryboardShot }): React.JSX.Element {
  const { background, midground, foreground } = shot.layers
  const hasLayers = background !== null || midground.length > 0 || foreground.length > 0
  return (
    <li className="glass-tile rounded-2xl p-3" aria-label={`Shot ${shot.id}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-mono text-xs font-medium text-ink">{shot.id}</span>
        {shot.approxSeconds !== null && <span className="font-mono text-2xs tabular text-ink-subtle">~{shot.approxSeconds} s</span>}
        {shot.threeD && <Badge tone="accent">3D</Badge>}
        {shot.place && <Badge>{shot.place}</Badge>}
        {shot.paragraph && <span className="font-mono text-2xs text-ink-subtle">{shot.paragraph}</span>}
      </div>
      {shot.narration && <p className="mt-1.5 text-sm leading-relaxed text-ink" data-selectable>&ldquo;{shot.narration}&rdquo;</p>}

      <dl className="mt-2 space-y-1.5">
        {hasLayers && (
          <Row label="Layers">
            <span className="flex flex-wrap gap-1">
              {background && <AssetChip videoId={videoId} id={background} layer="BG" />}
              {midground.map((id) => <AssetChip key={`m-${id}`} videoId={videoId} id={id} layer="MID" />)}
              {foreground.map((id) => <AssetChip key={`f-${id}`} videoId={videoId} id={id} layer="FG" />)}
            </span>
          </Row>
        )}
        {shot.code.length > 0 && (
          <Row label="In code">
            <ul className="list-disc space-y-0.5 pl-4">{shot.code.map((item, index) => <li key={index}>{item}</li>)}</ul>
          </Row>
        )}
        {shot.onScreen.length > 0 && (
          <Row label="On screen">
            <ul className="space-y-0.5">
              {shot.onScreen.map((item, index) => (
                <li key={index} className="flex flex-wrap items-baseline gap-x-2">
                  <span className="text-2xs text-ink-subtle">{item.type}</span>
                  <span className="text-ink">{item.text}</span>
                  {item.at && <span className="font-mono text-2xs tabular text-ink-subtle">at {item.at}</span>}
                </li>
              ))}
            </ul>
          </Row>
        )}
        {shot.action && <Row label="Action">{shot.action}</Row>}
        {shot.camera && <Row label="Camera">{shot.camera}</Row>}
        {shot.transitionIn && <Row label="Transition">{shot.transitionIn}</Row>}
        {shot.sfx.length > 0 && (
          <Row label="Sound">
            <ul className="space-y-0.5">
              {shot.sfx.map((item, index) => (
                <li key={index}>{item.what}{item.word && <span className="text-ink-subtle"> on &ldquo;{item.word}&rdquo;</span>}</li>
              ))}
            </ul>
          </Row>
        )}
        {shot.claims.length > 0 && (
          <Row label="Claims">
            <span className="flex flex-wrap gap-1">{shot.claims.map((claim) => <span key={claim} className="font-mono text-2xs text-ink-subtle">{claim}</span>)}</span>
          </Row>
        )}
      </dl>
    </li>
  )
}

// ---- Assets ---------------------------------------------------------------------------------------------

const dash = <span className="text-ink-faint" aria-label="none">-</span>

function AssetsTable({ videoId, assets }: { videoId: string; assets: StoryboardAsset[] }): React.JSX.Element {
  const [open, setOpen] = useState<Set<string>>(new Set())
  const toggle = (id: string): void => setOpen((current) => {
    const next = new Set(current)
    if (!next.delete(id)) next.add(id)
    return next
  })

  return (
    <Panel padded={false} className="overflow-hidden">
      <div className="p-4 pb-2 xl:p-5 xl:pb-2">
        <PanelHeader title="Assets" description="Every image the storyboard uses: the ones to make, and the ones reused." />
      </div>
      {assets.length === 0 ? (
        <p className="px-4 pb-4 text-xs text-ink-subtle xl:px-5 xl:pb-5">The storyboard lists no images.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[860px] border-collapse text-left text-xs">
            <caption className="sr-only">Assets of the storyboard</caption>
            <thead>
              <tr className="border-y border-white/[0.06] text-2xs uppercase tracking-wide text-ink-subtle">
                <th scope="col" className="w-8 py-2 pl-4 xl:pl-5"><span className="sr-only">Details</span></th>
                <th scope="col" className="px-2 py-2 font-medium">Id</th>
                <th scope="col" className="px-2 py-2 font-medium">Kind</th>
                <th scope="col" className="px-2 py-2 font-medium">Size</th>
                <th scope="col" className="px-2 py-2 font-medium">Green screen</th>
                <th scope="col" className="px-2 py-2 text-right font-medium">Priority</th>
                <th scope="col" className="px-2 py-2 text-right font-medium">Batch</th>
                <th scope="col" className="px-2 py-2 font-medium">Depends on</th>
                <th scope="col" className="px-2 py-2 font-medium">Fallback</th>
                <th scope="col" className="py-2 pl-2 pr-4 text-right font-medium xl:pr-5">Used in</th>
              </tr>
            </thead>
            <tbody>
              {assets.map((asset) => {
                const expanded = open.has(asset.id)
                return (
                  <Fragment key={asset.id}>
                    <tr id={assetAnchor(videoId, asset.id)} tabIndex={-1} className="border-b border-white/[0.04] align-top text-ink-muted focus-visible:bg-white/[0.04]">
                      <td className="py-1.5 pl-3 xl:pl-4">
                        <Button
                          size="sm"
                          variant="ghost"
                          iconOnly
                          aria-label={`${expanded ? 'Hide' : 'Show'} the prompt for ${asset.id}`}
                          aria-expanded={expanded}
                          icon={<ChevronRight className={cn('h-3.5 w-3.5 transition-transform duration-200', expanded && 'rotate-90')} />}
                          onClick={() => toggle(asset.id)}
                        />
                      </td>
                      <th scope="row" className="px-2 py-2 font-mono font-medium text-ink">{asset.id}</th>
                      <td className="px-2 py-2">{asset.reuse ? <span className="flex items-center gap-1.5">{asset.kind}<Badge>Reused</Badge></span> : asset.kind}</td>
                      <td className="px-2 py-2 font-mono tabular">{asset.size ?? dash}</td>
                      <td className="px-2 py-2">{asset.greenScreen ? <Badge>Green screen</Badge> : dash}</td>
                      <td className="px-2 py-2 text-right font-mono tabular">{asset.priority ?? dash}</td>
                      <td className="px-2 py-2 text-right font-mono tabular">{asset.batch ?? dash}</td>
                      <td className="px-2 py-2 font-mono">{asset.dependsOn ?? dash}</td>
                      <td className="max-w-[220px] px-2 py-2"><span className="block truncate" title={asset.fallback ?? undefined}>{asset.fallback ?? dash}</span></td>
                      <td className="py-2 pl-2 pr-4 text-right font-mono tabular xl:pr-5">{asset.usedIn.length}</td>
                    </tr>
                    {expanded && (
                      <tr className="border-b border-white/[0.04] bg-black/20">
                        <td />
                        <td colSpan={9} className="space-y-1.5 px-2 py-2.5 pr-4 xl:pr-5">
                          <p className="text-xs leading-relaxed text-ink-muted" data-selectable>{asset.prompt ?? 'This entry has no prompt.'}</p>
                          {asset.reuse && <p className="text-2xs text-ink-subtle">Reuses <span className="break-all font-mono" data-selectable>{asset.reuse}</span></p>}
                          {asset.refs.length > 0 && <p className="text-2xs text-ink-subtle">Reference images <span className="font-mono" data-selectable>{asset.refs.join(', ')}</span></p>}
                          {asset.usedIn.length > 0 && <p className="text-2xs text-ink-subtle">Used in <span className="font-mono" data-selectable>{asset.usedIn.join(', ')}</span></p>}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  )
}
