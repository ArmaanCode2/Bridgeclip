import { useId, useRef, useState } from 'react'
import { Pause, Play, Plus, Search, Sparkles } from 'lucide-react'
import { MUSIC_MOODS, type FreesoundMusicPage, type FreesoundResult, type MusicMood, type MusicTrack, type SoundLibraryView } from '../../shared/longform-look'
import { getApi } from '../lib/ipc'
import { cn, errorMessage } from '../lib/utils'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { Field, TextInput } from '../components/ui/Field'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { lengthLabel, SourceLink, type SharedAudio } from './look-shared'

type Search = { mood?: MusicMood; query?: string }

const moodLabel = (mood: MusicMood): string => mood[0].toUpperCase() + mood.slice(1)

/** Free background music on Freesound: pick a mood, listen, keep. */
export function MusicFinder({ audio, music, onLibrary }: { audio: SharedAudio; music: MusicTrack[]; onLibrary: (view: SoundLibraryView) => void }): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState<Search | null>(null)
  const [found, setFound] = useState<FreesoundMusicPage | null>(null)
  const [searching, setSearching] = useState(false)
  const [fetching, setFetching] = useState<number | null>(null)
  const [adding, setAdding] = useState<number | null>(null)
  const [filling, setFilling] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const seq = useRef(0)
  const wanted = useRef<number | null>(null)
  const queryId = useId()

  const look = async (next: Search, page = 1): Promise<void> => {
    const mine = ++seq.current
    setSearch(next)
    setSearching(true)
    setError(null)
    setNote(null)
    if (page === 1) setFound(null)
    try {
      const answer = await getApi().longform.searchFreesoundMusic({ ...next, page, broad: page > 1 && found?.broad })
      if (mine !== seq.current) return
      setFound((current) => (page > 1 && current ? { ...answer, results: [...current.results, ...answer.results.filter((item) => !current.results.some((old) => old.id === item.id))] } : answer))
    } catch (err) {
      if (mine === seq.current) setError(errorMessage(err, 'The Freesound search failed.'))
    } finally {
      if (mine === seq.current) setSearching(false)
    }
  }

  const listen = async (result: FreesoundResult): Promise<void> => {
    const key = `freesound:${result.id}`
    wanted.current = result.id
    // Pausing needs no file.
    if (audio.playing === key) { audio.toggle(key, key, result.name); return }
    setFetching(result.id)
    setError(null)
    try {
      const file = await getApi().longform.listenFreesound(result.id)
      // Another track may have been picked while this one was on its way.
      if (wanted.current === result.id) audio.toggle(key, file, result.name)
    } catch (err) {
      setError(errorMessage(err, `Could not play ${result.name}.`))
    } finally {
      setFetching((current) => (current === result.id ? null : current))
    }
  }

  const add = async (result: FreesoundResult): Promise<void> => {
    setAdding(result.id)
    setError(null)
    try {
      onLibrary(await getApi().longform.addFreesound(result.id, 'music', search?.mood))
    } catch (err) {
      setError(errorMessage(err, `Could not add ${result.name}.`))
    } finally {
      setAdding(null)
    }
  }

  const fill = async (): Promise<void> => {
    setFilling(true)
    setError(null)
    setNote(null)
    try {
      const { library, added, problem } = await getApi().longform.addStarterMusic()
      onLibrary(library)
      setNote(added === 0 ? 'Nothing new to add: you already have these.' : `Added ${added} ${added === 1 ? 'track' : 'tracks'} to your music.${problem ? ` It stopped early: ${problem}` : ''} Listen to them below and remove any you don’t like.`)
    } catch (err) {
      setError(errorMessage(err, 'Could not add the starter set.'))
    } finally {
      setFilling(false)
    }
  }

  const more = found !== null && found.page < 100 && found.page * 15 < found.count

  return (
    <Panel>
      <PanelHeader
        title="Find background music"
        description="Free to use in any video (CC0), from Freesound. Pick a mood, listen, and keep what you like."
        action={<Button icon={<Sparkles className="h-3.5 w-3.5" />} loading={filling} tooltip="Two popular tracks for each mood" onClick={() => void fill()}>{filling ? 'Adding…' : 'Add a starter set'}</Button>}
      />
      <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="Moods">
        {MUSIC_MOODS.map((mood) => (
          <Button key={mood} size="sm" aria-pressed={search?.mood === mood} className={cn(search?.mood === mood && 'shadow-[inset_0_0_0_1px_rgb(var(--accent)/0.6)]')} onClick={() => void look({ mood })}>{moodLabel(mood)}</Button>
        ))}
      </div>
      <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); if (query.trim()) void look({ query: query.trim() }) }}>
        <Field label="Or use your own words" htmlFor={queryId} className="min-w-[200px] flex-1">
          <TextInput id={queryId} value={query} placeholder="For example: slow piano" onChange={(event) => setQuery(event.target.value)} />
        </Field>
        <Button type="submit" icon={<Search className="h-3.5 w-3.5" />} disabled={!query.trim()}>Search</Button>
      </form>

      <div role="status">{note && <Callout tone="success" className="mt-3" onDismiss={() => setNote(null)}>{note}</Callout>}</div>
      {error && <Callout tone="danger" className="mt-3" onDismiss={() => setError(null)}>{error}</Callout>}
      {searching && !found && <p role="status" className="mt-3 text-xs text-ink-subtle">Searching…</p>}

      {found && (found.results.length === 0 ? (
        <p className="mt-3 text-xs text-ink-subtle">Nothing found. Try another mood or other words.</p>
      ) : (
        <>
          <ul className="mt-3 space-y-1.5" aria-label="Music on Freesound">
            {found.results.map((result) => {
              const playing = audio.playing === `freesound:${result.id}`
              return (
                <li key={result.id} className="glass-tile flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl px-3 py-1.5">
                  <Button size="sm" iconOnly aria-label={`${playing ? 'Pause' : 'Play'} ${result.name}`} aria-pressed={playing} loading={fetching === result.id} icon={playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />} onClick={() => void listen(result)} />
                  <span className="min-w-[160px] flex-1">
                    <span className="block truncate text-sm text-ink" title={result.name}>{result.name}</span>
                    <span className="block truncate text-2xs text-ink-subtle" title={result.tags.join(', ')}>{result.author}{result.tags.length > 0 && `: ${result.tags.slice(0, 5).join(', ')}`}</span>
                  </span>
                  <span className="w-12 shrink-0 text-right font-mono text-xs tabular text-ink-muted">{result.duration !== null ? lengthLabel(result.duration) : '-'}</span>
                  <SourceLink url={result.url} link={{ kind: 'freesound', url: result.url }} label={result.name} />
                  <span className="flex w-[84px] shrink-0 justify-end">
                    {music.some((track) => track.name === `fs-${result.id}.mp3`)
                      ? <Badge tone="success">In the library</Badge>
                      : <Button size="sm" icon={<Plus className="h-3 w-3" />} loading={adding === result.id} disabled={adding !== null} aria-label={`Add ${result.name} to your music`} onClick={() => void add(result)}>Add</Button>}
                  </span>
                </li>
              )
            })}
          </ul>
          {more && search && <Button className="mt-3" loading={searching} onClick={() => void look(search, found.page + 1)}>Show more</Button>}
        </>
      ))}
    </Panel>
  )
}
