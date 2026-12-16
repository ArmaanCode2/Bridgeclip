import type { ReactNode } from 'react'
import { RefreshCw } from 'lucide-react'
import type { YouTubeView } from '../../shared/longform-final'
import { getApi } from '../lib/ipc'
import { cn } from '../lib/utils'
import { BackLink } from '../components/ClipList'
import { AssistantMarkdown } from '../components/assistant/AssistantMarkdown'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { Skeleton } from '../components/ui/Skeleton'
import { phaseSignature } from './content-shared'
import { CopyButton, SheetGrid, useVideoDetail } from './final-shared'
import { useVideoData } from './look-shared'
import { useVideosStore } from './use-videos-store'
import { YouTubeSwitch } from './YouTubeSwitch'

const LIVE = ['running', 'queued', 'stopping']

/** Whether the upload folder holds anything to show. */
function hasFiles(view: YouTubeView): boolean {
  return view.ready || view.titles.length > 0 || view.description !== null || view.chapters !== null || view.tags !== null ||
    view.captions !== null || view.thumbnails.length > 0 || view.cover !== null || view.pinnedComment !== null || view.checklist !== null
}

/** The checklist's [ ] and [x] marks as plain boxes, since the Markdown subset has no checkboxes. */
function withBoxes(markdown: string): string {
  return markdown.replace(/^(\s*(?:[-*]|\d+[.)])\s+)\[( |x|X)\]/gm, (_match, lead: string, mark: string) => `${lead}${mark === ' ' ? '☐' : '☑'}`)
}

/** Phase 8: the YouTube files for a finished video, each with a Copy button. */
export function YouTubeFilesView({ videoId }: { videoId: string }): React.JSX.Element {
  const detail = useVideoDetail(videoId)
  const ending = detail?.phases.find((entry) => entry.kind === 'ending') ?? null
  const live = ending ? LIVE.includes(ending.status) : false
  const { data, error, loading, reload } = useVideoData(
    videoId,
    (id) => getApi().longform.youtube(id),
    'Could not read the YouTube files.',
    { signature: `${phaseSignature(ending)}|${detail?.youtube ? 1 : 0}`, watchFiles: live, watchRunner: live }
  )

  const back = <BackLink label="Back to video" onClick={() => useVideosStore.getState().selectView(null)} />
  const header = (
    <PageHeader
      leading={back}
      eyebrow={detail?.title ?? 'Long-form'}
      title="YouTube files"
      description={data?.format === 'vertical' ? 'What to paste and upload to YouTube for this Short.' : 'What to paste and upload to YouTube for this video.'}
      actions={<Button variant="ghost" iconOnly aria-label="Refresh the YouTube files" tooltip="Refresh the YouTube files" disabled={loading} icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />} onClick={() => void reload()} />}
    />
  )

  if (!data) {
    return (
      <Page width="default">
        {header}
        <div className="mt-4 space-y-3">
          {error ? (
            <Callout tone="danger" title="Could not open the YouTube files" action={<Button size="sm" onClick={() => void reload()}>Try again</Button>}>{error}</Callout>
          ) : (
            <div role="status" aria-label="Loading YouTube files" className="space-y-2">
              <Skeleton className="h-16 rounded-2xl" />
              <Skeleton className="h-40 rounded-3xl" />
            </div>
          )}
        </div>
      </Page>
    )
  }

  const enabled = detail ? detail.youtube : data.enabled
  const files = hasFiles(data)

  return (
    <Page width="default">
      {header}

      <div className="mt-4 space-y-3">
        {error && <Callout tone="warning" title="Could not refresh the YouTube files" action={<Button size="sm" onClick={() => void reload()}>Try again</Button>}>{error}</Callout>}

        <YouTubeSwitch videoId={videoId} enabled={enabled} />

        {data.problems.length > 0 && (
          <Callout tone="warning" title={data.problems.length === 1 ? 'One thing needs a look' : `${data.problems.length} things need a look`}>
            <ul className="list-disc space-y-0.5 pl-4">{data.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
          </Callout>
        )}

        {!enabled || !files ? (
          <Callout tone="info" title={enabled ? 'There are no YouTube files yet' : 'YouTube files are off for this video'}>
            Turn this on, then run (or redo) the Ending phase.
          </Callout>
        ) : (
          <>
            {data.titles.length > 0 && (
              <Section title="Title options" description="Pick one. Each can be copied on its own.">
                <ul className="space-y-1.5" aria-label="Title options">
                  {data.titles.map((title, index) => (
                    <li key={`${index}-${title}`} className="glass-tile flex items-center justify-between gap-3 rounded-xl px-3 py-2">
                      <span className="min-w-0 text-sm text-ink" data-selectable>{title}</span>
                      <span className="flex shrink-0 items-center gap-2">
                        <span className="font-mono text-2xs tabular text-ink-subtle" title="Characters, for YouTube's 100 character limit">{title.length}</span>
                        <CopyButton text={title} label={`title option ${index + 1}`} />
                      </span>
                    </li>
                  ))}
                </ul>
              </Section>
            )}

            {data.description && <TextSection title="Description" text={data.description} copyLabel="the description" />}
            {data.chapters && <TextSection title="Chapters" text={data.chapters} copyLabel="the chapters" mono />}
            {data.tags && <TextSection title="Tags" text={data.tags} copyLabel="the tags" />}

            {data.captions && (
              <Section title="Captions">
                <p className="text-sm text-ink-muted"><span className="font-mono tabular text-ink">{data.captions.cues.toLocaleString('en-US')}</span> {data.captions.cues === 1 ? 'cue' : 'cues'}</p>
              </Section>
            )}

            {data.cover && (
              <Section title="Cover frame" description="For the Short’s cover in the YouTube app. Select it to see it full size.">
                <SheetGrid sheets={[data.cover]} label="Cover frame" />
              </Section>
            )}

            {data.thumbnails.length > 0 && (
              <Section title="Thumbnails" description="Select one to see it full size.">
                <SheetGrid sheets={data.thumbnails} label="Thumbnails" />
              </Section>
            )}

            {data.pinnedComment && <TextSection title="Pinned comment" text={data.pinnedComment} copyLabel="the pinned comment" />}

            {data.checklist && (
              <Section title="Upload checklist">
                <div className="glass-well rounded-xl p-3" data-selectable>
                  <AssistantMarkdown text={withBoxes(data.checklist)} />
                </div>
              </Section>
            )}
          </>
        )}
      </div>
    </Page>
  )
}

function Section({ title, description, action, children }: { title: string; description?: string; action?: ReactNode; children: ReactNode }): React.JSX.Element {
  return (
    <Panel>
      <PanelHeader title={title} description={description} action={action} />
      <div className="mt-3">{children}</div>
    </Panel>
  )
}

function TextSection({ title, text, copyLabel, mono = false }: { title: string; text: string; copyLabel: string; mono?: boolean }): React.JSX.Element {
  return (
    <Section title={title} action={<><Badge>{`${text.length.toLocaleString('en-US')} characters`}</Badge><CopyButton text={text} label={copyLabel} /></>}>
      <pre
        className={cn('glass-well max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-xl p-3 leading-relaxed text-ink', mono ? 'font-mono text-xs' : 'font-sans text-sm')}
        data-selectable
        tabIndex={0}
        aria-label={title}
      >
        {text}
      </pre>
    </Section>
  )
}
