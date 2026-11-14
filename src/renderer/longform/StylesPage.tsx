import { useEffect, useState } from 'react'
import { ImageOff, Palette, RefreshCw } from 'lucide-react'
import type { StyleSummary } from '../../shared/longform-look'
import { cn } from '../lib/utils'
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
              <Button variant="ghost" iconOnly aria-label="Refresh styles" tooltip="Refresh styles" disabled={loading} icon={<RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />} onClick={() => void useStylesStore.getState().load()} />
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
                description="Styles are made by a video's Style phase. Tick New style when you create a video."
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
    </Page>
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
