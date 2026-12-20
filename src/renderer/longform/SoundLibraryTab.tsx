import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { ExternalLink, FolderOpen, Music2, Pause, Play, Plus, Search, Settings, Trash2 } from 'lucide-react'
import type { FreesoundResult, LibrarySound, LongformLink, MusicEdit, MusicTrack, SoundLibraryView } from '../../shared/longform-look'
import { getApi } from '../lib/ipc'
import { cn, errorMessage } from '../lib/utils'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { ConfirmDialog, type ConfirmRequest } from '../components/ui/ConfirmDialog'
import { Field, TextInput } from '../components/ui/Field'
import { Skeleton } from '../components/ui/Skeleton'
import { lengthLabel, openInBrowser, useSharedAudio } from './look-shared'

const SFX_PAGE = 100

/** Styles → Sounds & music: the sound effects, Freesound search and the music tracks the Sound task picks from. */
export function SoundLibraryTab({ onOpenSettings }: { onOpenSettings: () => void }): React.JSX.Element {
  const [view, setView] = useState<SoundLibraryView | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const audio = useSharedAudio()
  const seq = useRef(0)
  const closeConfirm = useCallback(() => setConfirm(null), [])

  const load = useCallback(async (): Promise<void> => {
    const mine = ++seq.current
    try {
      const next = await getApi().longform.soundLibrary()
      if (mine === seq.current) { setView(next); setLoadError(null) }
    } catch (err) {
      if (mine === seq.current) setLoadError(errorMessage(err, 'Could not read the sound library.'))
    }
  }, [])

  useEffect(() => { void load() }, [load])

  /** Every call that changes the library answers with the new library. */
  const apply = useCallback((next: SoundLibraryView): void => { seq.current++; setView(next); setLoadError(null) }, [])

  const askRemove = (kind: 'sfx' | 'music', id: string, label: string): void => {
    setConfirm({
      title: `Remove ${label}?`,
      body: kind === 'sfx'
        ? 'It leaves the sound library. Videos that already used it keep their own copy.'
        : 'It leaves the music folder, so the Sound task can no longer pick it. Videos that already used it keep their own copy.',
      confirmLabel: 'Remove',
      onConfirm: () => {
        setError(null)
        getApi().longform.removeLibrarySound(kind, id).then(apply, (err) => setError(errorMessage(err, `Could not remove ${label}.`)))
      }
    })
  }

  const openFolder = (): void => {
    if (!view) return
    setError(null)
    getApi().longform.openSoundLibraryFolder().then(
      (ok) => { if (!ok) setError('Could not open the library folder.') },
      (err) => setError(errorMessage(err, 'Could not open the library folder.'))
    )
  }

  if (!view) {
    return loadError ? (
      <Callout tone="danger" title="Could not open the sound library" action={<Button size="sm" onClick={() => void load()}>Try again</Button>}>{loadError}</Callout>
    ) : (
      <div role="status" aria-label="Loading the sound library" className="space-y-2">
        <Skeleton className="h-40 rounded-3xl" />
        <Skeleton className="h-32 rounded-3xl" />
      </div>
    )
  }

  const visibleProblems = view.freesoundKeyUnreadable
    ? view.problems.filter((problem) => !/couldn’t be unlocked|unlock your keychain/i.test(problem))
    : view.problems

  return (
    <div className="space-y-3">
      {loadError && <Callout tone="warning" title="Could not refresh the sound library" action={<Button size="sm" onClick={() => void load()}>Try again</Button>}>{loadError}</Callout>}
      {error && <Callout tone="danger" onDismiss={() => setError(null)}>{error}</Callout>}
      {audio.error && <Callout tone="danger" onDismiss={audio.clearError}>{audio.error}</Callout>}
      {visibleProblems.length > 0 && (
        <Callout tone="warning" title={visibleProblems.length === 1 ? 'One thing needs a look' : `${visibleProblems.length} things need a look`}>
          <ul className="list-disc space-y-0.5 pl-4">{visibleProblems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
        </Callout>
      )}

      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-subtle">
        <span>Library folder</span>
        <span className="min-w-0 break-all font-mono text-ink-muted" data-selectable>{view.folder}</span>
        <Button size="sm" variant="ghost" icon={<FolderOpen className="h-3 w-3" />} onClick={openFolder}>Open</Button>
      </p>

      <SfxPanel sfx={view.sfx} playing={audio.playing} onToggle={audio.toggle} onRemove={(sound) => askRemove('sfx', sound.id, sound.name)} />
      <FreesoundPanel keySaved={view.freesoundKeySaved} keyUnreadable={view.freesoundKeyUnreadable} onOpenSettings={onOpenSettings} onLibrary={apply} />
      <MusicPanel
        music={view.music}
        playing={audio.playing}
        onToggle={audio.toggle}
        onLibrary={apply}
        onRemove={(track) => askRemove('music', track.name, track.title || track.name)}
      />

      {audio.element}
      {confirm && <ConfirmDialog request={confirm} onClose={closeConfirm} />}
    </div>
  )
}

function PlayButton({ playing, file, label, onClick }: { playing: boolean; file: string | null; label: string; onClick: () => void }): React.JSX.Element {
  return (
    <Button
      size="sm"
      variant="secondary"
      iconOnly
      aria-label={`${playing ? 'Pause' : 'Play'} ${label}`}
      aria-pressed={playing}
      disabled={!file}
      tooltip={file ? undefined : 'The file is missing'}
      icon={playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
      onClick={onClick}
    />
  )
}

/** `url` decides whether there is a page to open; `link` is what main is asked to open (BUG-020). */
function SourceLink({ url, link, label }: { url: string; link: LongformLink; label: string }): React.JSX.Element | null {
  const [failed, setFailed] = useState(false)
  if (!/^https?:\/\//i.test(url)) return url ? <span className="min-w-0 truncate text-2xs text-ink-subtle" title={url}>{url}</span> : null
  return (
    <Button
      size="sm"
      variant="ghost"
      iconOnly
      aria-label={`Open the source page of ${label} in the browser`}
      tooltip={failed ? 'Could not open the link' : 'Open the source page'}
      icon={<ExternalLink className={cn('h-3.5 w-3.5', failed && 'text-danger')} />}
      onClick={() => { setFailed(false); openInBrowser(link).then((ok) => setFailed(!ok), () => setFailed(true)) }}
    />
  )
}

// ---- Sound effects --------------------------------------------------------------------------------------

function SfxPanel({ sfx, playing, onToggle, onRemove }: {
  sfx: LibrarySound[]
  playing: string | null
  onToggle: (key: string, file: string | null, label: string) => void
  onRemove: (sound: LibrarySound) => void
}): React.JSX.Element {
  const [filter, setFilter] = useState('')
  const [shown, setShown] = useState(SFX_PAGE)
  const needle = filter.trim().toLowerCase()
  const matches = needle
    ? sfx.filter((sound) => [sound.name, sound.author, sound.license, sound.query, ...sound.tags].some((text) => text.toLowerCase().includes(needle)))
    : sfx
  const visible = matches.slice(0, shown)

  return (
    <Panel>
      <PanelHeader
        title="Sound effects"
        description={<>The library grows as videos pick effects. <span className="font-mono tabular">{sfx.length}</span> {sfx.length === 1 ? 'sound' : 'sounds'}.</>}
        action={
          sfx.length > 0 ? (
            <TextInput
              inputSize="sm"
              aria-label="Filter sound effects"
              placeholder="Filter by name, tag or author"
              leading={<Search className="h-3.5 w-3.5" />}
              value={filter}
              className="w-56"
              onChange={(event) => { setFilter(event.target.value); setShown(SFX_PAGE) }}
            />
          ) : undefined
        }
      />
      {sfx.length === 0 ? (
        <p className="mt-3 text-xs text-ink-subtle">No sound effects yet. Find some on Freesound below, or let a video's Sound task add them.</p>
      ) : matches.length === 0 ? (
        <p className="mt-3 text-xs text-ink-subtle">No sound matches &ldquo;{filter.trim()}&rdquo;.</p>
      ) : (
        <>
          <ul className="mt-3 space-y-1.5" aria-label="Sound effects">
            {visible.map((sound) => {
              const key = `sfx:${sound.id}`
              return (
                <li key={sound.id} className="glass-tile flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl px-3 py-1.5">
                  <PlayButton playing={playing === key} file={sound.file} label={sound.name} onClick={() => onToggle(key, sound.file, sound.name)} />
                  <span className="min-w-[140px] flex-1 truncate text-sm text-ink" title={sound.name}>{sound.name}</span>
                  <span className="flex min-w-0 flex-wrap items-center gap-1">
                    {sound.tags.slice(0, 3).map((tag) => <Badge key={tag}>{tag}</Badge>)}
                    {sound.tags.length > 3 && <span className="text-2xs text-ink-subtle">+{sound.tags.length - 3}</span>}
                  </span>
                  <span className="w-12 shrink-0 text-right font-mono text-xs tabular text-ink-muted">{sound.duration !== null ? lengthLabel(sound.duration) : '-'}</span>
                  <span className="w-28 shrink-0 truncate text-xs text-ink-subtle" title={sound.author}>{sound.author}</span>
                  <Badge>{sound.license}</Badge>
                  <span className="flex shrink-0 items-center gap-0.5">
                    <SourceLink url={sound.source} link={{ kind: 'library-sound', soundId: sound.id, file: sound.file ?? '' }} label={sound.name} />
                    <Button size="sm" variant="ghost" iconOnly aria-label={`Remove ${sound.name} from the library`} tooltip="Remove from the library" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => onRemove(sound)} />
                  </span>
                </li>
              )
            })}
          </ul>
          {matches.length > visible.length && (
            <div className="mt-2 flex items-center justify-center gap-3">
              <span className="text-xs text-ink-subtle">Showing <span className="font-mono tabular">{visible.length}</span> of <span className="font-mono tabular">{matches.length}</span></span>
              <Button size="sm" onClick={() => setShown((count) => count + SFX_PAGE)}>Show more</Button>
            </div>
          )}
        </>
      )}
    </Panel>
  )
}

// ---- Freesound ------------------------------------------------------------------------------------------

/** Parses a seconds box: empty is no bound, a bad value is NaN. */
function secondsOrNull(text: string): number | null {
  const value = text.trim()
  if (!value) return null
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : NaN
}

function FreesoundPanel({ keySaved, keyUnreadable = false, onOpenSettings, onLibrary }: {
  keySaved: boolean
  keyUnreadable?: boolean
  onOpenSettings: () => void
  onLibrary: (view: SoundLibraryView) => void
}): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [min, setMin] = useState('')
  const [max, setMax] = useState('')
  const [results, setResults] = useState<FreesoundResult[] | null>(null)
  const [searched, setSearched] = useState('')
  const [searching, setSearching] = useState(false)
  const [adding, setAdding] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const queryId = useId()
  const minId = useId()
  const maxId = useId()

  const search = async (): Promise<void> => {
    const text = query.trim()
    const low = secondsOrNull(min)
    const high = secondsOrNull(max)
    setError(null)
    if (!text) { setFormError('Type what you are looking for, for example "door slam".'); return }
    if (Number.isNaN(low) || Number.isNaN(high)) { setFormError('Seconds must be numbers, 0 or more.'); return }
    if (low !== null && high !== null && low > high) { setFormError('The shortest length is longer than the longest.'); return }
    setFormError(null)
    setSearching(true)
    try {
      const found = await getApi().longform.searchFreesound(text, low ?? undefined, high ?? undefined)
      setResults(found)
      setSearched(text)
    } catch (err) {
      setError(errorMessage(err, 'The Freesound search failed.'))
    } finally {
      setSearching(false)
    }
  }

  const add = async (result: FreesoundResult, kind: 'sfx' | 'music'): Promise<void> => {
    const key = `${result.id}:${kind}`
    setAdding(key)
    setError(null)
    try {
      onLibrary(await getApi().longform.addFreesound(result.id, kind))
      setResults((current) => current && current.map((entry) => (entry.id === result.id ? { ...entry, inLibrary: true } : entry)))
    } catch (err) {
      setError(errorMessage(err, `Could not add ${result.name}.`))
    } finally {
      setAdding(null)
    }
  }

  return (
    <Panel>
      <PanelHeader title="Find on Freesound" description="Searches Freesound for sounds you may use freely. Pick sound effects or music to keep in the library." />
      {!keySaved ? (
        <Callout
          tone="warning"
          className="mt-3"
          title={keyUnreadable ? 'Freesound key couldn’t be unlocked' : 'Add your Freesound key first'}
          action={<Button size="sm" icon={<Settings className="h-3.5 w-3.5" />} onClick={onOpenSettings}>Open Long-form Settings</Button>}
        >
          {keyUnreadable
            ? 'Your saved Freesound key couldn’t be unlocked on this computer. Unlock your keychain, or replace or remove it in Long-form Settings, under Freesound.'
            : 'Searching needs a Freesound API key. Save one in Long-form Settings, under Freesound.'}
        </Callout>
      ) : (
        <>
          <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void search() }}>
            <Field label="Search" htmlFor={queryId} className="min-w-[200px] flex-1">
              <TextInput id={queryId} value={query} placeholder="For example: door slam" disabled={searching} onChange={(event) => setQuery(event.target.value)} />
            </Field>
            <Field label="Shortest (s)" htmlFor={minId} className="w-24">
              <TextInput id={minId} mono inputMode="decimal" value={min} placeholder="Any" disabled={searching} onChange={(event) => setMin(event.target.value)} />
            </Field>
            <Field label="Longest (s)" htmlFor={maxId} className="w-24">
              <TextInput id={maxId} mono inputMode="decimal" value={max} placeholder="Any" disabled={searching} onChange={(event) => setMax(event.target.value)} />
            </Field>
            <Button type="submit" variant="primary" icon={<Search className="h-3.5 w-3.5" />} loading={searching}>Search</Button>
          </form>
          {formError && <p role="alert" className="mt-2 text-xs text-danger">{formError}</p>}
          {error && <Callout tone="danger" className="mt-3" onDismiss={() => setError(null)}>{error}</Callout>}

          {results !== null && (
            results.length === 0 ? (
              <p className="mt-3 text-xs text-ink-subtle">Nothing found for &ldquo;{searched}&rdquo;. Try other words, or a wider length.</p>
            ) : (
              <ul className="mt-3 space-y-1.5" aria-label={`Freesound results for ${searched}`}>
                {results.map((result) => (
                  <li key={result.id} className="glass-tile flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl px-3 py-1.5">
                    <span className="min-w-[160px] flex-1">
                      <span className="block truncate text-sm text-ink" title={result.name}>{result.name}</span>
                      <span className="block truncate text-2xs text-ink-subtle" title={result.tags.join(', ')}>{result.tags.slice(0, 6).join(', ')}</span>
                    </span>
                    <span className="w-12 shrink-0 text-right font-mono text-xs tabular text-ink-muted">{result.duration !== null ? lengthLabel(result.duration) : '-'}</span>
                    <span className="w-28 shrink-0 truncate text-xs text-ink-subtle" title={result.author}>{result.author}</span>
                    <Badge>{result.license}</Badge>
                    <SourceLink url={result.url} link={{ kind: 'freesound', url: result.url }} label={result.name} />
                    {result.inLibrary ? (
                      <Badge tone="success">In the library</Badge>
                    ) : (
                      <span className="flex shrink-0 items-center gap-1.5">
                        <Button size="sm" icon={<Plus className="h-3 w-3" />} loading={adding === `${result.id}:sfx`} disabled={adding !== null} aria-label={`Add ${result.name} as a sound effect`} onClick={() => void add(result, 'sfx')}>Sound effect</Button>
                        <Button size="sm" icon={<Music2 className="h-3 w-3" />} loading={adding === `${result.id}:music`} disabled={adding !== null} aria-label={`Add ${result.name} as music`} onClick={() => void add(result, 'music')}>Music</Button>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )
          )}
        </>
      )}
    </Panel>
  )
}

// ---- Music ----------------------------------------------------------------------------------------------

function MusicPanel({ music, playing, onToggle, onLibrary, onRemove }: {
  music: MusicTrack[]
  playing: string | null
  onToggle: (key: string, file: string | null, label: string) => void
  onLibrary: (view: SoundLibraryView) => void
  onRemove: (track: MusicTrack) => void
}): React.JSX.Element {
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const add = async (): Promise<void> => {
    setAdding(true)
    setError(null)
    try {
      // Null means the file picker was cancelled.
      const next = await getApi().longform.addMusic()
      if (next) onLibrary(next)
    } catch (err) {
      setError(errorMessage(err, 'Could not add the music.'))
    } finally {
      setAdding(false)
    }
  }

  return (
    <Panel>
      <PanelHeader
        title="Music"
        description="Tracks you add here are what the Sound task picks the music bed from. Fill in the licence so the YouTube credits are right."
        action={<Button icon={<Plus className="h-3.5 w-3.5" />} loading={adding} onClick={() => void add()}>Add music</Button>}
      />
      {error && <Callout tone="danger" className="mt-3" onDismiss={() => setError(null)}>{error}</Callout>}
      {music.length === 0 ? (
        <p className="mt-3 text-xs text-ink-subtle">No music yet. Add tracks you have the right to use, or keep one from Freesound.</p>
      ) : (
        <ul className="mt-3 space-y-2" aria-label="Music">
          {music.map((track) => (
            <MusicRow key={track.name} track={track} playing={playing === `music:${track.name}`} onToggle={onToggle} onLibrary={onLibrary} onRemove={onRemove} />
          ))}
        </ul>
      )}
    </Panel>
  )
}

function MusicRow({ track, playing, onToggle, onLibrary, onRemove }: {
  track: MusicTrack
  playing: boolean
  onToggle: (key: string, file: string | null, label: string) => void
  onLibrary: (view: SoundLibraryView) => void
  onRemove: (track: MusicTrack) => void
}): React.JSX.Element {
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const label = track.title || track.name

  const save = async (edit: MusicEdit): Promise<boolean> => {
    setSaving(true)
    setError(null)
    try {
      onLibrary(await getApi().longform.updateMusic(track.name, edit))
      return true
    } catch (err) {
      setError(errorMessage(err, 'Could not save that change.'))
      return false
    } finally {
      setSaving(false)
    }
  }

  return (
    <li className="glass-tile rounded-2xl p-3" aria-label={label}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <PlayButton playing={playing} file={track.file} label={label} onClick={() => onToggle(`music:${track.name}`, track.file, label)} />
        <span className="min-w-[140px] flex-1">
          <span className="block truncate text-sm font-medium text-ink" title={label}>{label}</span>
          <span className="block truncate font-mono text-2xs text-ink-subtle" title={track.name}>{track.name}</span>
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-1">
          {track.mood.map((mood) => <Badge key={mood}>{mood}</Badge>)}
        </span>
        <span className="w-12 shrink-0 text-right font-mono text-xs tabular text-ink-muted">{track.duration !== null ? lengthLabel(track.duration) : '-'}</span>
        <span className="flex shrink-0 items-center gap-0.5">
          <SourceLink url={track.source} link={{ kind: 'music', name: track.name }} label={label} />
          <Button size="sm" variant="ghost" iconOnly aria-label={`Remove ${label} from the music folder`} tooltip="Remove from the music folder" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => onRemove(track)} />
        </span>
      </div>

      <div className="mt-2.5 grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
        <InlineField label="Title" value={track.title} onCommit={(value) => save({ title: value })} />
        <InlineField label="Author" value={track.author} onCommit={(value) => save({ author: value })} />
        <InlineField label="Licence" value={track.license} onCommit={(value) => save({ license: value })} />
        <InlineField label="Source" value={track.source} mono placeholder="Where the track came from" onCommit={(value) => save({ source: value })} />
        <InlineField label="Mood" hint="Separate with commas" value={track.mood.join(', ')} placeholder="calm, curious" onCommit={(value) => save({ mood: value.split(',').map((part) => part.trim()).filter(Boolean) })} />
        <InlineField
          label="BPM"
          value={track.bpm === null ? '' : String(track.bpm)}
          mono
          inputMode="decimal"
          placeholder="Unknown"
          validate={(value) => (value === '' || (Number.isFinite(Number(value)) && Number(value) > 0 && Number(value) <= 400) ? null : 'BPM is a number from 1 to 400.')}
          onCommit={(value) => save({ bpm: value === '' ? null : Number(value) })}
        />
      </div>
      {saving && <p role="status" className="mt-1.5 text-2xs text-ink-subtle">Saving…</p>}
      {error && <p role="alert" className="mt-1.5 text-xs text-danger" data-selectable>{error}</p>}
    </li>
  )
}

/** A text box that saves when you leave it (or press Enter) and only if the text changed. */
function InlineField({ label, hint, value, mono, inputMode, placeholder, disabled, validate, onCommit }: {
  label: string
  hint?: string
  value: string
  mono?: boolean
  inputMode?: 'decimal'
  placeholder?: string
  disabled?: boolean
  validate?: (value: string) => string | null
  onCommit: (value: string) => Promise<boolean>
}): React.JSX.Element {
  const id = useId()
  const [draft, setDraft] = useState(value)
  const [problem, setProblem] = useState<string | null>(null)
  useEffect(() => setDraft(value), [value])

  const commit = async (): Promise<void> => {
    const next = draft.trim()
    if (next === value.trim()) { setDraft(value); setProblem(null); return }
    const invalid = validate?.(next) ?? null
    setProblem(invalid)
    if (invalid) return
    if (!(await onCommit(next))) setDraft(value)
  }

  return (
    <Field label={<span className="text-xs">{label}</span>} htmlFor={id} hint={problem ? undefined : hint}>
      <TextInput
        id={id}
        inputSize="sm"
        mono={mono}
        inputMode={inputMode}
        value={draft}
        placeholder={placeholder}
        disabled={disabled}
        aria-invalid={problem ? true : undefined}
        className={cn(problem && 'border-danger/60')}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => void commit()}
        onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }}
      />
      {problem && <p role="alert" className="text-xs text-danger">{problem}</p>}
    </Field>
  )
}
