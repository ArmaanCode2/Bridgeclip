import { useEffect, useMemo, useRef, useState } from 'react'
import { ExternalLink, Pause, Play } from 'lucide-react'
import type { LongformLink, SoundCue, VideoMusicView, VideoSoundView } from '../../shared/longform-look'
import { getApi } from '../lib/ipc'
import { localFileUrl } from '../lib/utils'
import { BackLink } from '../components/ClipList'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { Skeleton } from '../components/ui/Skeleton'
import { phaseSignature, useVideoPhase } from './content-shared'
import { decibels, openInBrowser, stamp, useExclusiveAudio, useSharedAudio, useVideoData } from './look-shared'
import { ChangeMusicPanel } from './ChangeMusicPanel'
import { useVideosStore } from './use-videos-store'

const seconds = (value: number): string => `${value.toFixed(1)} s`

/** Phase 6: the music bed, the narration and every sound effect cue with when it plays and why. */
export function SoundView({ videoId }: { videoId: string }): React.JSX.Element {
  const { detail, phase } = useVideoPhase(videoId, 'sound')
  const { data, error, reload } = useVideoData(
    videoId,
    (id) => getApi().longform.videoSound(id),
    'Could not read the sound plan.',
    // The page plays the narration too, which Voice makes (BUG-263).
    { signature: `${phaseSignature(phase)}|${phaseSignature(detail?.phases.find((entry) => entry.id === 'voice') ?? null)}` }
  )
  const { data: choices, error: choicesError, reload: reloadChoices } = useVideoData(
    videoId,
    (id) => getApi().longform.videoMusic(id),
    'Could not read the music choices.',
    { signature: `${phaseSignature(phase)}|${detail?.phases.map((entry) => `${entry.status}${entry.outOfDate ? '!' : ''}`).join() ?? ''}`, watchRunner: true }
  )
  const [changed, setChanged] = useState<VideoMusicView | null>(null)
  // The answer to the last change, until the files are read again.
  useEffect(() => setChanged(null), [choices])
  const rootRef = useRef<HTMLDivElement>(null)
  const audio = useSharedAudio()
  const [linkError, setLinkError] = useState<string | null>(null)
  useExclusiveAudio(rootRef, data !== null)

  const groups = useMemo(() => (data ? groupCues(data) : []), [data])

  const back = <BackLink label="Back to video" onClick={() => useVideosStore.getState().selectView(null)} />
  const header = <PageHeader leading={back} eyebrow={detail?.title ?? 'Long-form'} title="Sound" description="The music under the voice, and where each sound effect plays." />

  if (!data) {
    return (
      <Page width="default">
        {header}
        <div className="mt-4 space-y-3">
          {error ? (
            <Callout tone="danger" title="Could not open the sound plan" action={<Button size="sm" onClick={() => void reload()}>Try again</Button>}>{error}</Callout>
          ) : (
            <div role="status" aria-label="Loading sound" className="space-y-2">
              <Skeleton className="h-28 rounded-3xl" />
              <Skeleton className="h-20 rounded-3xl" />
              <Skeleton className="h-48 rounded-3xl" />
            </div>
          )}
        </div>
      </Page>
    )
  }

  const music = data.music
  const openLink = (link: LongformLink): void => {
    setLinkError(null)
    openInBrowser(link).then(
      (ok) => { if (!ok) setLinkError('Could not open that link in the browser.') },
      () => setLinkError('Could not open that link in the browser.')
    )
  }

  return (
    <Page width="default">
      {header}

      <div ref={rootRef} className="mt-4 space-y-3">
        {error && <Callout tone="warning" title="Could not refresh the sound plan" action={<Button size="sm" onClick={() => void reload()}>Try again</Button>}>{error}</Callout>}
        {audio.error && <Callout tone="danger" onDismiss={audio.clearError}>{audio.error}</Callout>}
        {linkError && <Callout tone="danger" onDismiss={() => setLinkError(null)}>{linkError}</Callout>}
        {data.problems.length > 0 && (
          <Callout tone="warning" title={data.problems.length === 1 ? 'One thing needs a look' : `${data.problems.length} things need a look`}>
            <ul className="list-disc space-y-0.5 pl-4">{data.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
          </Callout>
        )}

        <div className="grid gap-3 md:grid-cols-2">
          <Panel>
            <PanelHeader title="Music bed" description={music ? music.title : 'No music was picked for this video.'} />
            {music && (
              <>
                {music.file ? (
                  <audio controls preload="metadata" src={localFileUrl(music.file)} aria-label={`Music bed: ${music.title}`} className="mt-3 h-10 w-full" />
                ) : (
                  <p className="mt-3 text-xs text-ink-subtle">The music file is missing.</p>
                )}
                <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
                  <Fact label="Starts at" value={stamp(music.start)} />
                  <Fact label="Under the voice" value={music.underVoiceLufs !== null ? `${music.underVoiceLufs.toFixed(1)} LUFS` : null} />
                  <Fact label="In the gaps" value={music.gapsLufs !== null ? `${music.gapsLufs.toFixed(1)} LUFS` : null} />
                  <Fact label="Fade in" value={music.fadeInS !== null ? seconds(music.fadeInS) : null} />
                  <Fact label="Fade out" value={music.fadeOutS !== null ? seconds(music.fadeOutS) : null} />
                  <Fact label="Fade out ends" value={music.fadeOutEndsAt !== null ? stamp(music.fadeOutEndsAt) : null} />
                </dl>
              </>
            )}
          </Panel>

          <Panel>
            <PanelHeader title="Narration" description="Listen to the voice, then the cues below." />
            {data.narration ? (
              <audio key={data.narrationVersion ?? ''} controls preload="metadata" src={localFileUrl(data.narration, data.narrationVersion ?? undefined)} aria-label="Full narration" className="mt-3 h-10 w-full" />
            ) : (
              <p className="mt-3 text-xs text-ink-subtle">There is no narration file yet.</p>
            )}
          </Panel>
        </div>

        {choicesError && <Callout tone="warning" title="Could not read the music choices" action={<Button size="sm" onClick={() => void reloadChoices()}>Try again</Button>}>{choicesError}</Callout>}
        {choices && (
          <ChangeMusicPanel
            key={videoId}
            videoId={videoId}
            view={changed ?? choices}
            audio={audio}
            onChanged={(next) => { setChanged(next); void reload(); void reloadChoices() }}
          />
        )}

        <Panel>
          <PanelHeader
            title="Sound effects"
            description={<><span className="font-mono tabular">{data.cues.length}</span> {data.cues.length === 1 ? 'cue' : 'cues'}, by when they play in the video.</>}
          />
          {data.cues.length === 0 ? (
            <p className="mt-3 text-xs text-ink-subtle">No sound effect cues yet.</p>
          ) : (
            <div className="mt-3 space-y-4">
              {groups.map((group) => (
                <section key={group.id} aria-label={group.title}>
                  <h3 className="mb-1.5 flex flex-wrap items-baseline gap-x-2 px-1 text-xs">
                    <span className="font-semibold text-ink">{group.title}</span>
                    {group.range && <span className="font-mono text-2xs tabular text-ink-subtle">{stamp(group.range.start)} to {stamp(group.range.end)}</span>}
                  </h3>
                  <ul className="space-y-1.5">
                    {group.cues.map((cue, index) => {
                      const key = `${group.id}:${index}:${cue.name}`
                      return <CueRow key={key} cue={cue} playing={audio.playing === key} onToggle={() => audio.toggle(key, cue.file, cue.name)} />
                    })}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </Panel>

        <Panel>
          <PanelHeader title="Credits" description="What the YouTube description credits." />
          {data.credits.length === 0 ? (
            <p className="mt-3 text-xs text-ink-subtle">No credits yet.</p>
          ) : (
            <ul className="mt-3 space-y-1.5" aria-label="Credits">
              {data.credits.map((credit) => (
                <li key={`${credit.kind}-${credit.id}-${credit.file}`} className="glass-tile flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl px-3 py-2">
                  <Badge>{credit.kind}</Badge>
                  <span className="min-w-[140px] flex-1">
                    <span className="block truncate text-sm text-ink" title={credit.title}>{credit.title}</span>
                    <span className="block truncate text-2xs text-ink-subtle">{credit.author}{credit.edit ? ` · ${credit.edit}` : ''}</span>
                  </span>
                  <Badge>{credit.license}</Badge>
                  {/^https?:\/\//i.test(credit.source) && (
                    <Button size="sm" variant="ghost" iconOnly aria-label={`Open the source page of ${credit.title} in the browser`} tooltip="Open the source page" icon={<ExternalLink className="h-3.5 w-3.5" />} onClick={() => openLink({ kind: 'credit', videoId, creditKind: credit.kind, creditId: credit.id, file: credit.file })} />
                  )}
                </li>
              ))}
            </ul>
          )}
        </Panel>

        {audio.element}
      </div>
    </Page>
  )
}

function Fact({ label, value }: { label: string; value: string | null }): React.JSX.Element {
  return (
    <div>
      <dt className="text-2xs uppercase tracking-wide text-ink-subtle">{label}</dt>
      <dd className="mt-0.5 font-mono tabular text-ink-muted">{value ?? '-'}</dd>
    </div>
  )
}

interface CueGroup {
  id: string
  title: string
  range: { start: number; end: number } | null
  cues: SoundCue[]
}

/** Cues under their chapter, in the order of the video; cues with no chapter go last. */
function groupCues(data: VideoSoundView): CueGroup[] {
  const byTime = (a: SoundCue, b: SoundCue): number => a.at - b.at
  const groups: CueGroup[] = []
  const claimed = new Set<SoundCue>()
  for (const chapter of data.chapters) {
    const cues = data.cues.filter((cue) => cue.chapter === chapter.id).sort(byTime)
    cues.forEach((cue) => claimed.add(cue))
    if (cues.length > 0) groups.push({ id: chapter.id, title: chapter.title || chapter.id, range: { start: chapter.start, end: chapter.end }, cues })
  }
  const rest = data.cues.filter((cue) => !claimed.has(cue)).sort(byTime)
  if (rest.length > 0) groups.push({ id: '__other__', title: groups.length > 0 ? 'Other cues' : 'All cues', range: null, cues: rest })
  return groups
}

function CueRow({ cue, playing, onToggle }: { cue: SoundCue; playing: boolean; onToggle: () => void }): React.JSX.Element {
  const fades = [cue.fadeInS !== null && cue.fadeInS > 0 ? `in ${cue.fadeInS.toFixed(2)}` : null, cue.fadeOutS !== null && cue.fadeOutS > 0 ? `out ${cue.fadeOutS.toFixed(2)}` : null].filter(Boolean).join(' / ')
  return (
    <li className="glass-tile rounded-xl px-3 py-2" aria-label={`Cue ${cue.name} at ${stamp(cue.at)}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Button
          size="sm"
          variant="secondary"
          iconOnly
          aria-label={`${playing ? 'Pause' : 'Play'} ${cue.name}`}
          aria-pressed={playing}
          disabled={!cue.file}
          tooltip={cue.file ? undefined : 'The file is missing'}
          icon={playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
          onClick={onToggle}
        />
        <span className="w-14 shrink-0 font-mono text-xs tabular text-ink">{stamp(cue.at)}</span>
        <span className="w-[4.5rem] shrink-0 whitespace-nowrap font-mono text-xs text-ink-subtle">{cue.shot ?? '-'}</span>
        <span className="min-w-[120px] flex-1 truncate text-sm text-ink" title={cue.name}>{cue.name}</span>
        {cue.kind && <Badge>{cue.kind}</Badge>}
        <span className="flex shrink-0 flex-wrap items-center justify-end gap-x-3 font-mono text-xs tabular text-ink-muted">
          <span title="Gain">{cue.gainDb !== null ? decibels(cue.gainDb) : '-'}</span>
          <span title="Fades in and out, in seconds">{fades || 'no fades'}</span>
          {cue.duration !== null && <span title="Length">{cue.duration.toFixed(1)} s</span>}
        </span>
      </div>
      {cue.why && <p className="mt-1.5 pl-[36px] text-xs leading-relaxed text-ink-muted" data-selectable>{cue.why}</p>}
    </li>
  )
}
