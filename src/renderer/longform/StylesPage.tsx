import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { ImageOff, Palette, Plus, RefreshCw } from 'lucide-react'
import type { StyleSummary } from '../../shared/longform-look'
import { getApi } from '../lib/ipc'
import { cn, errorMessage } from '../lib/utils'
import { Dialog, DialogFooter } from '../components/ui/Dialog'
import { TextInput } from '../components/ui/Field'
import { useDialogKeys } from './final-shared'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { EmptyState } from '../components/ui/EmptyState'
import { Segmented } from '../components/ui/Segmented'
import { Skeleton } from '../components/ui/Skeleton'
import { SoundLibraryTab } from './SoundLibraryTab'
import { StyleDetailView } from './StyleDetailView'
import { VoicesTab } from './VoicesTab'
import { MediaImage, Swatch } from './look-shared'
import { useStylesStore } from './use-styles-store'

type Tab = 'looks' | 'voices' | 'sounds'

interface StylesPageProps {
  /** Opens New video with this style chosen. */
  onNewVideo: (styleName: string) => void
  onOpenSettings: () => void
}

/** Styles: the channel looks made by the Style phase, saved narrator voices, and the shared sound library and music. */
export function StylesPage({ onNewVideo, onOpenSettings }: StylesPageProps): React.JSX.Element {
  const openStyle = useStylesStore((s) => s.openStyle)
  if (openStyle) return <StyleDetailView name={openStyle} onNewVideo={onNewVideo} />
  return <StylesHome onOpenSettings={onOpenSettings} />
}

function StylesHome({ onOpenSettings }: { onOpenSettings: () => void }): React.JSX.Element {
  const [tab, setTab] = useState<Tab>('looks')
  const [creating, setCreating] = useState(false)
  const closeCreate = useCallback(() => setCreating(false), [])
  const styles = useStylesStore((s) => s.styles)
  const error = useStylesStore((s) => s.error)
  const loading = useStylesStore((s) => s.loading)

  useEffect(() => { void useStylesStore.getState().load() }, [])

  return (
    <Page width="wide">
      <PageHeader
        eyebrow="Long-form"
        title="Styles"
        description="The look of your channel, its narrators, and the sounds that go with it."
        className="items-center"
        actions={
          <>
            <Segmented<Tab>
              label="Styles sections"
              value={tab}
              onChange={setTab}
              options={[{ value: 'looks', label: 'Looks' }, { value: 'voices', label: 'Voices' }, { value: 'sounds', label: 'Sounds & music' }]}
            />
            {tab === 'looks' && (
              <>
                <Button variant="ghost" iconOnly aria-label="Refresh styles" tooltip="Refresh styles" disabled={loading} icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />} onClick={() => void useStylesStore.getState().load()} />
                <Button variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setCreating(true)}>New style</Button>
              </>
            )}
          </>
        }
      />

      <div className="mt-4 space-y-3">
        {tab === 'looks' ? (
          <>
            {error && (
              <Callout tone="danger" title="Could not load your styles" action={<Button size="sm" onClick={() => void useStylesStore.getState().load()}>Try again</Button>}>
                {error}
              </Callout>
            )}
            {styles === null ? (
              !error && (
                <div role="status" aria-label="Loading styles" className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))' }}>
                  {Array.from({ length: 3 }).map((_, index) => <Skeleton key={index} className="h-[300px] rounded-2xl" />)}
                </div>
              )
            ) : styles.length === 0 ? (
              <EmptyState
                icon={<Palette />}
                title="No styles yet"
                description="Make one with New style and chat with Claude about the look, or tick New style when you create a video."
              />
            ) : (
              <ul aria-label="Styles" className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(280px, 1fr))' }}>
                {styles.map((style) => <StyleCard key={style.name} style={style} />)}
              </ul>
            )}
          </>
        ) : tab === 'voices' ? (
          <VoicesTab onOpenSettings={onOpenSettings} />
        ) : (
          <SoundLibraryTab onOpenSettings={onOpenSettings} />
        )}
      </div>
      {creating && <NewStyleDialog onClose={closeCreate} />}
    </Page>
  )
}

/** New style: a name for its folder and a title; the Style workspace opens on it. */
function NewStyleDialog({ onClose }: { onClose: () => void }): React.JSX.Element {
  const panelRef = useRef<HTMLDivElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const titleId = useId()
  const [title, setTitle] = useState('')
  const [name, setName] = useState('')
  const [nameTouched, setNameTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useDialogKeys(panelRef, nameRef, onClose)

  // The folder name follows the title until it is typed by hand.
  const folderName = nameTouched ? name : title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)

  const create = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const created = await getApi().longform.createStyle(folderName, title)
      const store = useStylesStore.getState()
      await store.load()
      store.selectStyle(created)
      onClose()
    } catch (err) {
      setError(errorMessage(err, 'Could not make the style.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog ref={panelRef} aria-labelledby={titleId} onBackdropMouseDown={onClose} panelClassName="max-w-[460px]">
      <form onSubmit={(event) => { event.preventDefault(); if (folderName) void create() }}>
        <div className="space-y-3 px-5 pb-5 pt-5">
          <h2 id={titleId} className="text-base font-semibold text-ink">New style</h2>
          <p className="text-sm text-ink-muted">A style of its own, made by chatting. No video needed.</p>
          <TextInput ref={nameRef} aria-label="Style title" placeholder="Title, for example Warm paper" value={title} maxLength={80} disabled={busy} onChange={(event) => setTitle(event.target.value)} />
          <TextInput aria-label="Folder name" mono placeholder="folder-name" value={folderName} maxLength={40} disabled={busy}
            onChange={(event) => { setNameTouched(true); setName(event.target.value.toLowerCase()) }} />
          <p className="text-2xs text-ink-subtle">The folder name uses lowercase letters, digits and dashes.</p>
          {error && <p role="alert" className="text-xs text-danger" data-selectable>{error}</p>}
        </div>
        <DialogFooter>
          <Button disabled={busy} onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!folderName}>Make the style</Button>
        </DialogFooter>
      </form>
    </Dialog>
  )
}

function StyleCard({ style }: { style: StyleSummary }): React.JSX.Element {
  const fonts = Array.from(new Set(style.fonts.map((font) => font.family)))
  return (
    <li className="glass relative rounded-2xl p-1.5 transition-transform duration-200 ease-out hover:-translate-y-0.5 has-[button:focus-visible]:shadow-accent-ring">
      <div className="aspect-video overflow-hidden rounded-xl bg-black/30">
        {style.sample ? (
          <MediaImage file={style.sample} alt={`Sample image for ${style.title}`} className="object-cover" />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-1 text-ink-subtle">
            <ImageOff className="h-4 w-4" aria-hidden />
            <span className="text-2xs">No sample image</span>
          </div>
        )}
      </div>

      <div className="space-y-2 px-2 pb-2 pt-2.5">
        <div className="flex items-start justify-between gap-2">
          <button
            type="button"
            onClick={() => useStylesStore.getState().selectStyle(style.name)}
            className="line-clamp-2 min-w-0 rounded-md text-left text-sm font-semibold text-ink after:absolute after:inset-0 after:rounded-2xl after:content-['']"
          >
            {style.title}
          </button>
          {!style.complete && <Badge tone="warning" className="relative">Not complete</Badge>}
        </div>

        {style.palette.length > 0 && (
          <div className="relative z-10 flex flex-wrap items-center gap-1.5" role="group" aria-label={`Palette of ${style.title}`}>
            {style.palette.map((colour) => <Swatch key={colour.key} hex={colour.hex} label={colour.key} />)}
          </div>
        )}

        {fonts.length > 0 && <p className="truncate text-xs text-ink-muted" title={fonts.join(', ')}>{fonts.join(' · ')}</p>}

        <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-ink-subtle">
          <span><span className="font-mono tabular text-ink-muted">{style.characters.length}</span> {style.characters.length === 1 ? 'character' : 'characters'}</span>
          <span>Used by <span className="font-mono tabular text-ink-muted">{style.usedBy}</span> {style.usedBy === 1 ? 'video' : 'videos'}</span>
        </p>

        {!style.complete && style.problems.length > 0 && (
          <p className="text-2xs leading-relaxed text-warning" data-selectable>
            {style.problems[0]}{style.problems.length > 1 ? ` and ${style.problems.length - 1} more` : ''}
          </p>
        )}
      </div>
    </li>
  )
}
