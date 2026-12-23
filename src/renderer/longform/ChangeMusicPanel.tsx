import { useEffect, useRef, useState } from 'react'
import { Check, Headphones, RotateCcw, Square } from 'lucide-react'
import type { MusicChanged, MusicChoice, MusicLevel, MusicPreview, VideoMusicView } from '../../shared/longform-look'
import { getApi } from '../lib/ipc'
import { cn, errorMessage, localFileUrl } from '../lib/utils'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { onRadioKeyDown, Segmented } from '../components/ui/Segmented'
import { CopyButton } from './final-shared'
import { lengthLabel, PlayButton, type SharedAudio } from './look-shared'

const LEVELS: { value: MusicLevel; label: string }[] = [
  { value: 'quieter', label: 'Quieter' },
  { value: 'normal', label: 'Normal' },
  { value: 'louder', label: 'Louder' }
]

const SAYS: Record<VideoMusicView['mode'], string> = {
  remix: 'Pick a track, listen to it under the voice, then use it. The picture stays as it is, and no AI runs.',
  plan: 'Pick a track here and the Review phase puts it in the video.',
  review: 'Pick a track here, then run Review again to put it in the video.'
}

type Busy = 'listen' | 'use' | 'back'

/** A video's Sound page: other music from the library, heard in the whole mix before it is used. */
export function ChangeMusicPanel({ videoId, view, audio, onChanged }: {
  videoId: string
  view: VideoMusicView
  audio: SharedAudio
  onChanged: (next: VideoMusicView) => void
}): React.JSX.Element {
  const [choice, setChoice] = useState<MusicChoice>({ track: view.current, level: view.level })
  // Nothing is picked yet when the video's track isn't in the library.
  const [picked, setPicked] = useState(view.current !== null || !view.hasMusic)
  const [preview, setPreview] = useState<MusicPreview | null>(null)
  const [busy, setBusy] = useState<Busy | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<{ text: string; paste: string | null; stale: boolean } | null>(null)
  const stopped = useRef(false)

  const [step, setStep] = useState<string | null>(null)
  useEffect(() => getApi().longform.onMusicStep((next) => { if (next.videoId === videoId) setStep(next.step) }), [videoId])
  // Leaving the page stops a mix nobody will hear; a change being saved finishes.
  useEffect(() => () => { void getApi().longform.leaveMusic(videoId).catch(() => {}) }, [videoId])

  const heard = preview !== null && preview.id === view.heard && preview.choice.track === choice.track && preview.choice.level === choice.level ? preview : null
  const same = picked && choice.track === view.current && choice.level === view.level && (choice.track !== null || !view.hasMusic)
  const locked = busy !== null || view.blocked !== null

  const pick = (next: Partial<MusicChoice>): void => {
    setChoice((current) => ({ ...current, ...next }))
    if (next.track !== undefined) setPicked(true)
    setError(null)
    setDone(null)
  }

  const working = useRef(false)
  const run = async (kind: Busy, work: () => Promise<void>, failure: string): Promise<void> => {
    // A second click can land before the buttons are off.
    if (working.current) return
    working.current = true
    stopped.current = false
    setBusy(kind)
    setStep(null)
    // Main drops the heard mix when anything else starts, so the player goes with it.
    if (kind !== 'use' || heard === null) setPreview(null)
    setError(null)
    setDone(null)
    try {
      await work()
    } catch (err) {
      if (!stopped.current) setError(errorMessage(err, failure))
    } finally {
      // Read again before the buttons come back: the last read was made while this ran, or Review has to run again now.
      await getApi().longform.videoMusic(videoId).then(onChanged, () => {})
      working.current = false
      setBusy(null)
    }
  }

  const listen = (): Promise<void> => run('listen', async () => setPreview(await getApi().longform.previewMusic(videoId, choice)), 'Could not mix that track.')

  const settle = (answer: MusicChanged, text: string): void => {
    setPreview(null)
    setChoice({ track: answer.music.current, level: answer.music.level })
    setPicked(answer.music.current !== null || !answer.music.hasMusic)
    setDone({ text, paste: answer.paste, stale: answer.stale })
    onChanged(answer.music)
  }

  const use = (): Promise<void> => run('use', async () => {
    const answer = await getApi().longform.changeMusic(videoId, choice, heard?.id ?? null)
    settle(answer, answer.mode === 'remix' ? 'The finished video has the new music.' : answer.mode === 'review' ? 'Saved. Run Review again to put it in the video.' : 'Saved. Review will put it in the video.')
  }, 'Could not change the music.')

  const goBack = (): Promise<void> => run('back', async () => settle(await getApi().longform.musicBack(videoId), 'The earlier music is back.'), 'Could not go back to the earlier music.')

  const stop = (): void => {
    stopped.current = true
    getApi().longform.stopMusic(videoId).catch(() => {})
  }

  const rows = [{ key: null, title: 'No music', about: 'Only the voice and the sound effects', file: null, mood: [] as string[], duration: null as number | null },
    ...view.tracks.map((track) => ({ key: track.name as string | null, title: track.title || track.name, about: track.author, file: track.file, mood: track.mood, duration: track.duration }))]
  const selected = picked ? rows.findIndex((row) => row.key === choice.track) : -1

  return (
    <Panel>
      <PanelHeader
        title="Change the music"
        description={SAYS[view.mode]}
        action={view.back ? (
          <Button size="sm" icon={<RotateCcw className="h-3.5 w-3.5" />} loading={busy === 'back'} disabled={locked} onClick={() => void goBack()}>
            <span className="max-w-[220px] truncate">Go back to {view.back.title ?? 'no music'}</span>
          </Button>
        ) : undefined}
      />
      {view.blocked && busy === null ? <Callout tone="info" className="mt-3">{view.blocked}</Callout> : view.reason && <Callout tone="info" className="mt-3">{view.reason}</Callout>}

      <div role="radiogroup" aria-label="Music for this video" className="mt-3 max-h-[340px] space-y-1.5 overflow-y-auto pr-1">
        {rows.map((row, index) => {
          const on = index === selected
          const inUse = row.key === null ? !view.hasMusic : row.key === view.current
          const playKey = `pick:${row.key ?? ''}`
          return (
            <div key={row.key ?? 'none'} className={cn('glass-tile flex items-center gap-3 rounded-xl px-3 py-1.5', on && 'shadow-[inset_0_0_0_1px_rgb(var(--accent)/0.55)]')}>
              {row.key === null ? <span className="w-7 shrink-0" /> : <PlayButton playing={audio.playing === playKey} file={row.file} label={row.title} onClick={() => audio.toggle(playKey, row.file, row.title)} />}
              <button
                type="button"
                role="radio"
                aria-checked={on}
                tabIndex={on || (selected < 0 && index === 0) ? 0 : -1}
                disabled={locked || (row.key !== null && !row.file)}
                onClick={() => pick({ track: row.key })}
                onKeyDown={onRadioKeyDown}
                className="flex min-w-0 flex-1 items-center gap-3 rounded-lg py-1 text-left disabled:cursor-not-allowed disabled:opacity-60"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm text-ink" title={row.title}>{row.title}</span>
                  {row.about && <span className="block truncate text-2xs text-ink-subtle">{row.about}</span>}
                </span>
                <span className="hidden shrink-0 items-center gap-1 sm:flex">{row.mood.slice(0, 3).map((mood) => <Badge key={mood}>{mood}</Badge>)}</span>
                {inUse && <Badge tone="success">In use</Badge>}
                <span className="w-12 shrink-0 text-right font-mono text-xs tabular text-ink-muted">{row.duration !== null ? lengthLabel(row.duration) : ''}</span>
                <span aria-hidden className="flex h-4 w-4 shrink-0 items-center justify-center">{on && <Check className="h-3.5 w-3.5 text-accent" />}</span>
              </button>
            </div>
          )
        })}
      </div>
      <p className="mt-2 text-xs text-ink-subtle">
        {view.tracks.length === 0 ? 'Your music library is empty. ' : ''}Add more tracks in Styles, under Sounds &amp; music. A short track repeats to the end of the video.
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Segmented
          label="How loud the music is"
          value={choice.level}
          options={LEVELS.map((level) => (locked || choice.track === null ? { ...level, disabled: view.blocked ?? (busy ? 'Wait for the mix to finish' : picked ? 'There is no music to turn up or down' : 'Pick a track first') } : level))}
          onChange={(level) => pick({ level })}
        />
        <span className="flex-1" />
        {busy !== null && step && <span role="status" className="text-xs text-ink-subtle">{step}…</span>}
        {busy !== null && <Button icon={<Square className="h-3 w-3" />} onClick={stop}>Stop</Button>}
        {view.mode === 'remix' && (
          <Button icon={<Headphones className="h-3.5 w-3.5" />} loading={busy === 'listen'} disabled={locked || !picked || heard !== null} onClick={() => void listen()}>
            {busy === 'listen' ? 'Mixing…' : 'Listen with the voice'}
          </Button>
        )}
        <Button variant="primary" loading={busy === 'use'} disabled={locked || !picked || same} tooltip={same ? 'This is the music the video has now' : undefined} onClick={() => void use()}>
          {busy === 'use' ? 'Changing…' : 'Use this music'}
        </Button>
      </div>

      {heard && (
        <div className="mt-3">
          <p className="mb-1.5 text-xs text-ink-muted">The whole video&rsquo;s sound with this music. Nothing has changed yet.</p>
          <audio controls autoPlay src={localFileUrl(heard.file)} aria-label="The video’s sound with this music" className="h-10 w-full" />
        </div>
      )}
      <div role="status">
        {done && (
          <Callout tone="success" className="mt-3" title={done.text}>
            {done.paste && (
              <>
                The YouTube description still needs the new credit. Put this line in it:
                <span className="mt-1.5 flex flex-wrap items-center gap-2"><span className="min-w-0 break-all font-mono text-xs" data-selectable>{done.paste}</span><CopyButton text={done.paste} label="the credit" /></span>
              </>
            )}
            {done.stale && <span className={done.paste ? 'mt-2 block' : undefined}>The YouTube description still names the old music. Take that line out before you upload.</span>}
          </Callout>
        )}
      </div>
      {error && <Callout tone="danger" className="mt-3" onDismiss={() => setError(null)}>{error}</Callout>}
    </Panel>
  )
}
