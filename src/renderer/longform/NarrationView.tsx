import { useCallback, useEffect, useRef, useState } from 'react'
import { AudioLines, FileText, Pause, Play } from 'lucide-react'
import type { NarrationParagraph, NarrationView as NarrationData } from '../../shared/longform-content'
import { getApi } from '../lib/ipc'
import { errorMessage, formatTimecode, localFileUrl } from '../lib/utils'
import { BackLink } from '../components/ClipList'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { ProgressBar } from '../components/ui/ProgressBar'
import { Skeleton } from '../components/ui/Skeleton'
import { NARRATION_STATUS, phaseSignature, useVideoPhase } from './content-shared'
import { elapsed } from './format'
import { useVideosStore } from './use-videos-store'

const LIVE = ['running', 'queued', 'stopping']
/** While Voice runs, changes arrive many times a second; one read a second is plenty. */
const REFRESH_MS = 1000

/** 12.4 s, or 1m 05s from a minute up. */
const length = (seconds: number): string => (seconds >= 60 ? elapsed(seconds * 1000) : `${seconds.toFixed(1)} s`)

/** Phase 4: the narrator's voice, the joined narration and every paragraph with how it was checked. */
export function NarrationView({ videoId }: { videoId: string }): React.JSX.Element {
  const { detail, phase } = useVideoPhase(videoId, 'voice')
  const [data, setData] = useState<NarrationData | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [playError, setPlayError] = useState<string | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [playing, setPlaying] = useState<string | null>(null)
  const ready = data !== null
  const rootRef = useRef<HTMLDivElement>(null)
  const audioRef = useRef<HTMLAudioElement>(null)
  const seq = useRef(0)
  const lastRead = useRef(0)
  const timer = useRef(0)

  const load = useCallback(async (): Promise<void> => {
    const mine = ++seq.current
    lastRead.current = Date.now()
    try {
      const next = await getApi().longform.narration(videoId)
      if (mine === seq.current) { setData(next); setLoadError(null) }
    } catch (err) {
      if (mine === seq.current) setLoadError(errorMessage(err, 'Could not read the narration.'))
    }
  }, [videoId])

  const signature = phaseSignature(phase)
  useEffect(() => { void load() }, [load, signature])

  // Voice announces each finished paragraph; read the files again, at most once a second.
  useEffect(() => {
    const off = getApi().longform.onVideoChanged(({ videoId: changed }) => {
      if (changed !== videoId || timer.current) return
      const wait = Math.max(0, REFRESH_MS - (Date.now() - lastRead.current))
      timer.current = window.setTimeout(() => { timer.current = 0; void load() }, wait)
    })
    return () => { off(); window.clearTimeout(timer.current); timer.current = 0 }
  }, [videoId, load])

  // Whatever starts playing, everything else stops: the reference clip, the narration and the paragraphs.
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const onPlay = (event: Event): void => {
      for (const element of root.querySelectorAll('audio')) if (element !== event.target) element.pause()
    }
    root.addEventListener('play', onPlay, true)
    return () => {
      root.removeEventListener('play', onPlay, true)
      for (const element of root.querySelectorAll('audio')) element.pause()
    }
  }, [ready])

  const togglePlay = (paragraph: NarrationParagraph): void => {
    const audio = audioRef.current
    if (!audio || !paragraph.file) return
    setPlayError(null)
    if (playing === paragraph.id) { audio.pause(); return }
    audio.src = localFileUrl(paragraph.file)
    setPlaying(paragraph.id)
    audio.play().catch((err: unknown) => {
      setPlaying(null)
      setPlayError(`Could not play ${paragraph.id}: ${errorMessage(err, 'the file may be missing or not finished.')}`)
    })
  }

  const openLog = (): void => {
    setFileError(null)
    getApi().longform.openVideoFile(videoId, 'logs/voice.md').then(
      (ok) => { if (!ok) setFileError('Could not open logs/voice.md. The file may not exist yet.') },
      (err) => setFileError(errorMessage(err, 'Could not open logs/voice.md.'))
    )
  }

  const back = <BackLink label="Back to video" onClick={() => useVideosStore.getState().selectView(null)} />
  const header = (
    <PageHeader
      leading={back}
      eyebrow={detail?.title ?? 'Long-form'}
      title="Narration"
      description="The narrator's voice, made on this PC."
      actions={
        <Button icon={<FileText className="h-3.5 w-3.5" />} disabled={data !== null && data.log === null} tooltip={data !== null && data.log === null ? 'There is no voice log yet' : undefined} onClick={openLog}>
          Open voice log
        </Button>
      }
    />
  )

  if (!data) {
    return (
      <Page width="default">
        {header}
        <div className="mt-4 space-y-3">
          {loadError ? (
            <Callout tone="danger" title="Could not open the narration" action={<Button size="sm" onClick={() => void load()}>Try again</Button>}>{loadError}</Callout>
          ) : (
            <div role="status" aria-label="Loading narration" className="space-y-2">
              <Skeleton className="h-24 rounded-3xl" />
              <Skeleton className="h-24 rounded-3xl" />
              <Skeleton className="h-40 rounded-2xl" />
            </div>
          )}
        </div>
      </Page>
    )
  }

  const running = phase ? LIVE.includes(phase.status) : false
  const progress = phase?.progress ?? null
  const done = data.paragraphs.filter((paragraph) => paragraph.status === 'passed' || paragraph.status === 'noted').length
  const groups: { chapter: string; items: NarrationParagraph[] }[] = []
  for (const paragraph of data.paragraphs) {
    const last = groups[groups.length - 1]
    if (last && last.chapter === paragraph.chapter) last.items.push(paragraph)
    else groups.push({ chapter: paragraph.chapter, items: [paragraph] })
  }

  return (
    <Page width="default">
      {header}

      <div ref={rootRef} className="mt-4 space-y-3">
        {loadError && <Callout tone="warning" title="Could not refresh the narration" action={<Button size="sm" onClick={() => void load()}>Try again</Button>}>{loadError}</Callout>}
        {fileError && <Callout tone="danger" onDismiss={() => setFileError(null)}>{fileError}</Callout>}
        {playError && <Callout tone="danger" onDismiss={() => setPlayError(null)}>{playError}</Callout>}

        {running && (
          <Panel>
            <PanelHeader title="Voice is running" description="Paragraphs appear below as they finish. You can play them while it works." />
            <div className="mt-3 flex items-center gap-2">
              <ProgressBar value={progress && progress.total > 0 ? (progress.done / progress.total) * 100 : 0} />
              {progress && <span className="shrink-0 font-mono text-2xs tabular text-ink-subtle">{progress.done}/{progress.total}</span>}
            </div>
            <p className="mt-1.5 text-xs text-ink-muted" data-selectable>{progress ? progress.label : 'Starting up. The first paragraph takes a little longer.'}</p>
          </Panel>
        )}

        <div className="grid gap-3 md:grid-cols-2">
          <Panel>
            <PanelHeader title="Reference clip" description="The narrator's voice for this video's style. Every paragraph is read to match it." />
            {data.ref.file ? (
              <audio controls preload="metadata" src={localFileUrl(data.ref.file)} aria-label="Reference clip" className="mt-3 h-10 w-full" />
            ) : (
              <p className="mt-3 text-xs text-ink-subtle">The reference clip has not been made yet.</p>
            )}
            {(data.ref.seconds !== null || data.ref.text || data.ref.description) && (
              <div className="mt-3 space-y-1.5 text-xs">
                {data.ref.seconds !== null && <p className="font-mono tabular text-ink-subtle">{length(data.ref.seconds)}</p>}
                {data.ref.text && <p className="leading-relaxed text-ink-muted" data-selectable>&ldquo;{data.ref.text}&rdquo;</p>}
                {data.ref.description && <p className="leading-relaxed text-ink-subtle" data-selectable>{data.ref.description}</p>}
              </div>
            )}
          </Panel>

          <Panel>
            <PanelHeader title="Narration" description="Every paragraph joined into one file." />
            {data.narration ? (
              <>
                <audio controls preload="metadata" src={localFileUrl(data.narration.file)} aria-label="Full narration" className="mt-3 h-10 w-full" />
                <p className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-subtle">
                  <span><span className="font-mono tabular text-ink-muted">{length(data.narration.seconds)}</span> long</span>
                  <span>{data.narration.lufs !== null ? <><span className="font-mono tabular text-ink-muted">{data.narration.lufs.toFixed(1)}</span> LUFS</> : 'Loudness not measured'}</span>
                </p>
              </>
            ) : (
              <p className="mt-3 text-xs text-ink-subtle">{running ? 'The joined narration is made once every paragraph is read.' : 'There is no joined narration yet.'}</p>
            )}
          </Panel>
        </div>

        {data.chapters && data.chapters.length > 0 && (
          <Panel>
            <PanelHeader title="Chapters" description="Where each chapter starts and ends in the narration, and how many frames it takes." />
            <ul className="mt-3 space-y-1.5" aria-label="Chapters">
              {data.chapters.map((chapter) => (
                <li key={chapter.id} className="glass-tile flex flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-xl px-3 py-1.5">
                  <span className="flex min-w-0 items-baseline gap-2">
                    <span className="shrink-0 font-mono text-xs text-ink-subtle">{chapter.id}</span>
                    <span className="truncate text-sm text-ink">{chapter.title}</span>
                  </span>
                  <span className="flex shrink-0 gap-4 font-mono text-xs tabular text-ink-muted">
                    <span>{formatTimecode(chapter.start * 1000)} to {formatTimecode(chapter.end * 1000)}</span>
                    <span>{chapter.frames.toLocaleString('en-US')} frames</span>
                  </span>
                </li>
              ))}
            </ul>
          </Panel>
        )}

        <Panel>
          <PanelHeader
            icon={<AudioLines className="mt-0.5 h-4 w-4 text-ink-muted" aria-hidden />}
            title="Paragraphs"
            description={data.paragraphs.length > 0 ? <><span className="font-mono tabular">{done}</span> of <span className="font-mono tabular">{data.paragraphs.length}</span> read</> : undefined}
          />
          {data.paragraphs.length === 0 ? (
            <p className="mt-3 text-xs text-ink-subtle">No paragraphs have been read yet.</p>
          ) : (
            <div className="mt-3 space-y-3">
              {groups.map((group, groupIndex) => (
                <section key={`${groupIndex}-${group.chapter}`} aria-label={`Chapter ${group.chapter}`}>
                  {group.chapter && <h3 className="mb-1.5 px-1 font-mono text-2xs uppercase tracking-wide text-ink-subtle">{group.chapter}</h3>}
                  <ul className="space-y-1.5">
                    {group.items.map((paragraph) => (
                      <ParagraphRow key={paragraph.id} paragraph={paragraph} playing={playing === paragraph.id} onToggle={togglePlay} />
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </Panel>

        {/* One shared player, so only one paragraph speaks at a time. */}
        <audio
          ref={audioRef}
          className="hidden"
          onEnded={() => setPlaying(null)}
          onPause={() => setPlaying(null)}
          onError={() => { if (playing) { setPlayError(`Could not play ${playing}. The file may be missing or not finished.`); setPlaying(null) } }}
        />
      </div>
    </Page>
  )
}

function ParagraphRow({ paragraph, playing, onToggle }: { paragraph: NarrationParagraph; playing: boolean; onToggle: (paragraph: NarrationParagraph) => void }): React.JSX.Element {
  const status = NARRATION_STATUS[paragraph.status]
  return (
    <li className="glass-tile rounded-xl px-3 py-2" aria-label={`Paragraph ${paragraph.id}`}>
      <div className="flex items-center gap-3">
        <Button
          size="sm"
          variant="secondary"
          iconOnly
          aria-label={`${playing ? 'Pause' : 'Play'} paragraph ${paragraph.id}`}
          aria-pressed={playing}
          disabled={!paragraph.file}
          tooltip={paragraph.file ? undefined : 'No audio for this paragraph yet'}
          icon={playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
          onClick={() => onToggle(paragraph)}
        />
        <span className="w-10 shrink-0 font-mono text-xs text-ink-subtle">{paragraph.id}</span>
        <Badge tone={status.tone}>{status.label}</Badge>
        <span className="flex min-w-0 flex-1 flex-wrap items-center justify-end gap-x-4 gap-y-0.5 font-mono text-xs tabular text-ink-muted">
          <span title="Length">{paragraph.seconds !== null ? `${paragraph.seconds.toFixed(1)} s` : '-'}</span>
          <span title="Words per second">{paragraph.wps !== null ? `${paragraph.wps.toFixed(2)} wps` : '-'}</span>
          <span title="Words heard as written">{paragraph.match !== null ? `${Math.round(paragraph.match * 100)}% match` : '-'}</span>
          <span title="Seed">{paragraph.seed !== null ? `seed ${paragraph.seed}` : '-'}</span>
          <span title="Tries">{paragraph.tries} {paragraph.tries === 1 ? 'try' : 'tries'}</span>
        </span>
      </div>
      {paragraph.note && <p className="mt-1.5 pl-[60px] text-xs leading-relaxed text-ink-muted" data-selectable>{paragraph.note}</p>}
    </li>
  )
}
