import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, ExternalLink, FileText, Paperclip, SearchCheck, Trash2 } from 'lucide-react'
import type { QuoteCheckResult, ResearchAngle, ResearchSource, ResearchView } from '../../shared/longform-content'
import { getApi } from '../lib/ipc'
import { cn, errorMessage } from '../lib/utils'
import { AssistantMarkdown } from '../components/assistant/AssistantMarkdown'
import { BackLink } from '../components/ClipList'
import { Badge, type Tone } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { ConfirmDialog, type ConfirmRequest } from '../components/ui/ConfirmDialog'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Skeleton } from '../components/ui/Skeleton'
import { fileSize, phaseSignature, useVideoPhase } from './content-shared'
import { shortDate } from './format'
import { useVideosStore } from './use-videos-store'

const ANGLE_PREVIEW = 280
const LIVE = ['running', 'queued', 'stopping']

const RELIABILITY: Record<string, { label: string; tone: Tone }> = {
  high: { label: 'High reliability', tone: 'success' },
  medium: { label: 'Medium reliability', tone: 'neutral' },
  low: { label: 'Low reliability', tone: 'warning' }
}

const QUOTE_CHECK: Record<QuoteCheckResult['status'], { label: string; tone: Tone }> = {
  found: { label: 'Found on page', tone: 'success' },
  'not-found': { label: 'Not found on page', tone: 'danger' },
  unreadable: { label: 'Page unreadable', tone: 'neutral' },
  'no-url': { label: 'No URL to check', tone: 'neutral' }
}

/** angles.md's Markdown as plain lines, for the preview inside the angle's radio button. */
function plainText(markdown: string): string {
  return markdown
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, '').replace(/\*\*|__|`/g, '').replace(/^#+\s*/, '').trimEnd())
    .filter((line, index, lines) => line.trim() !== '' || (index > 0 && lines[index - 1].trim() !== ''))
    .join('\n')
    .trim()
}

function onAngleKeyDown(event: React.KeyboardEvent<HTMLButtonElement>): void {
  const group = event.currentTarget.closest('[role="radiogroup"]')
  const radios = Array.from(group?.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)') ?? [])
  const current = radios.indexOf(event.currentTarget)
  if (current < 0) return
  let next = current
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (current + 1) % radios.length
  else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (current - 1 + radios.length) % radios.length
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = radios.length - 1
  else return
  event.preventDefault()
  radios[next].focus()
  radios[next].click()
}

/** Phase 3: what the research found. Read the sources, pick an angle, check the quotes, approve. */
export function SourcesView({ videoId }: { videoId: string }): React.JSX.Element {
  const { detail, phase } = useVideoPhase(videoId, 'research')
  const [research, setResearch] = useState<ResearchView | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notesOpen, setNotesOpen] = useState(false)
  const [approvedNow, setApprovedNow] = useState(false)
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null)
  const seq = useRef(0)
  const closeConfirm = useCallback(() => setConfirm(null), [])
  const api = getApi().longform

  const load = useCallback(async (): Promise<void> => {
    const mine = ++seq.current
    try {
      const view = await getApi().longform.research(videoId)
      if (mine === seq.current) { setResearch(view); setLoadError(null) }
    } catch (err) {
      if (mine === seq.current) setLoadError(errorMessage(err, 'Could not read the research files.'))
    }
  }, [videoId])

  const signature = phaseSignature(phase)
  useEffect(() => { void load() }, [load, signature])

  // Every call that changes the research answers with the new view.
  const act = async (name: string, call: () => Promise<ResearchView | null>, failure: string): Promise<void> => {
    setBusy(name)
    setError(null)
    seq.current++
    try {
      const view = await call()
      if (view) setResearch(view)
    } catch (err) {
      setError(errorMessage(err, failure))
    } finally {
      setBusy(null)
    }
  }

  const openFile = (relativePath: string): void => {
    api.openVideoFile(videoId, relativePath).then(
      (ok) => { if (!ok) setError(`Could not open ${relativePath}. The file may have been moved.`) },
      (err) => setError(errorMessage(err, `Could not open ${relativePath}.`))
    )
  }

  // Main opens the source's address from sources.json itself (BUG-020).
  const openSource = (sourceId: string): void => {
    getApi().longform.openLink({ kind: 'source', videoId, sourceId }).then(
      (ok) => { if (!ok) setError('Could not open that link in the browser.') },
      (err) => setError(errorMessage(err, 'Could not open that link in the browser.'))
    )
  }

  const approve = async (): Promise<void> => {
    setBusy('approve')
    setError(null)
    try {
      useVideosStore.getState().applyDetail(await api.approve(videoId, 'sources'))
      setApprovedNow(true)
    } catch (err) {
      setError(errorMessage(err, 'Could not approve the sources.'))
    } finally {
      setBusy(null)
    }
  }

  const back = <BackLink label="Back to video" onClick={() => useVideosStore.getState().selectView(null)} />
  const header = <PageHeader leading={back} eyebrow={detail?.title ?? 'Long-form'} title="Sources" description="What the research found. Check the quotes and approve before the script is written." />
  const researchLive = phase ? LIVE.includes(phase.status) : false

  if (!research) {
    return (
      <Page width="default">
        {header}
        <div className="mt-4 space-y-3">
          {loadError ? (
            <Callout tone="danger" title="Could not open the sources" action={<Button size="sm" onClick={() => void load()}>Try again</Button>}>{loadError}</Callout>
          ) : (
            <div role="status" aria-label="Loading sources" className="space-y-2">
              <Skeleton className="h-24 rounded-3xl" />
              <Skeleton className="h-32 rounded-2xl" />
              <Skeleton className="h-32 rounded-2xl" />
            </div>
          )}
        </div>
      </Page>
    )
  }

  const checks = new Map<string, QuoteCheckResult>()
  for (const result of research.quoteCheck?.results ?? []) checks.set(`${result.source}#${result.quote}`, result)
  const notFound = (research.quoteCheck?.results ?? []).filter((result) => result.status === 'not-found').length
  const angles = research.angles && research.angles.length > 0 ? research.angles : null
  const chosen = angles && research.chosenAngleIndex !== null ? angles[research.chosenAngleIndex] ?? null : null
  const quoteCount = research.sources.reduce((total, source) => total + source.quotes.length, 0)
  const waiting = phase?.status === 'waiting-approval' && phase.approval === 'sources'
  const approveBlock = angles && !chosen ? 'Choose an angle first.' : null

  return (
    <Page width="default">
      {header}

      <div className="mt-4 space-y-3">
        {error && <Callout tone="danger" onDismiss={() => setError(null)}>{error}</Callout>}
        {loadError && <Callout tone="warning" title="Could not refresh the sources" action={<Button size="sm" onClick={() => void load()}>Try again</Button>}>{loadError}</Callout>}
        {research.problems.length > 0 && (
          <Callout tone="warning" title={research.problems.length === 1 ? 'A problem with the research files' : `${research.problems.length} problems with the research files`}>
            <ul className="list-disc space-y-0.5 pl-4">{research.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
          </Callout>
        )}

        <Panel>
          <PanelHeader
            icon={<Paperclip className="mt-0.5 h-4 w-4 text-ink-muted" aria-hidden />}
            title="Attached reports"
            description="Your own research, such as a Gemini Deep Research report. The research reads these first."
            action={
              <Button size="sm" icon={<Paperclip className="h-3.5 w-3.5" />} loading={busy === 'attach'} disabled={busy !== null || researchLive}
                tooltip={researchLive ? 'Wait for the research to stop first' : undefined}
                onClick={() => void act('attach', () => api.attachReport(videoId), 'Could not attach the report.')}>
                Attach report
              </Button>
            }
          />
          {research.imported.length === 0 ? (
            <p className="mt-3 text-xs text-ink-subtle">No reports attached.</p>
          ) : (
            <ul className="mt-3 space-y-1.5" aria-label="Attached reports">
              {research.imported.map((report) => (
                <li key={report.name} className="glass-tile flex items-center justify-between gap-3 rounded-xl px-3 py-1.5">
                  <span className="flex min-w-0 items-center gap-2">
                    <FileText className="h-3.5 w-3.5 shrink-0 text-ink-subtle" aria-hidden />
                    <span className="truncate font-mono text-xs text-ink" title={report.name}>{report.name}</span>
                    <span className="shrink-0 font-mono text-2xs tabular text-ink-subtle">{fileSize(report.bytes)}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    <Button size="sm" variant="ghost" icon={<ExternalLink className="h-3 w-3" />} aria-label={`Open ${report.name}`} onClick={() => openFile(`research/imported/${report.name}`)}>Open</Button>
                    <Button size="sm" variant="ghost" icon={<Trash2 className="h-3 w-3" />} disabled={busy !== null || researchLive} aria-label={`Remove ${report.name}`}
                      onClick={() => setConfirm({
                        title: 'Remove this report?',
                        body: `${report.name} is deleted from this video's research folder. The file you attached from is not touched.`,
                        confirmLabel: 'Remove',
                        onConfirm: () => void act(`remove-${report.name}`, () => api.removeReport(videoId, report.name), 'Could not remove the report.')
                      })}>
                      Remove
                    </Button>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        {angles && (
          <Panel>
            <PanelHeader title="Angle" description="The research suggests more than one way to tell this. Choose the one the script follows." />
            <div role="radiogroup" aria-label="Angle for the script" className="mt-3 grid gap-2 md:grid-cols-2">
              {angles.map((angle, position) => (
                <AngleCard
                  key={angle.index}
                  angle={angle}
                  selected={chosen?.index === angle.index}
                  tabStop={chosen ? chosen.index === angle.index : position === 0}
                  busy={busy === `angle-${angle.index}`}
                  disabled={busy !== null}
                  onChoose={() => void act(`angle-${angle.index}`, () => api.chooseAngle(videoId, angle.index), 'Could not save the angle.')}
                />
              ))}
            </div>
          </Panel>
        )}

        <Panel>
          <PanelHeader
            title={<span className="flex items-center gap-2">Sources <span className="font-mono text-2xs font-normal tabular text-ink-subtle">{research.sources.length} sources · {quoteCount} quotes</span></span>}
            description={research.quoteCheck
              ? <>
                BridgeClip opened each page and looked for each quote. Last check <span className="font-mono tabular">{shortDate(research.quoteCheck.checkedAt)}</span>.
                {/* Results for quotes that changed since are not shown (BUG-025). */}
                {research.quoteCheck.outdated > 0 && <> <span className="text-warning">{research.quoteCheck.outdated === 1 ? '1 result' : `${research.quoteCheck.outdated} results`} from that check can&apos;t be matched to the quotes in sources.json now, so {research.quoteCheck.outdated === 1 ? 'it isn’t' : 'they aren’t'} shown. Check quotes again.</span></>}
              </>
              : 'BridgeClip has not checked the quotes against their pages yet.'}
            action={
              <Button size="sm" icon={<SearchCheck className="h-3.5 w-3.5" />} loading={busy === 'check'} disabled={busy !== null || research.sources.length === 0 || researchLive}
                tooltip="Opens every page and looks for each quote. This can take a minute."
                onClick={() => void act('check', () => api.checkQuotes(videoId), 'Could not check the quotes.')}>
                {busy === 'check' ? 'Checking quotes' : 'Check quotes'}
              </Button>
            }
          />
          {research.sources.length === 0 ? (
            <p className="mt-3 text-xs text-ink-subtle">The research has not listed any sources yet.</p>
          ) : (
            <ul className="mt-3 space-y-2" aria-label="Sources">
              {research.sources.map((source) => <SourceItem key={source.id} source={source} checks={checks} onOpenSource={openSource} />)}
            </ul>
          )}
        </Panel>

        {research.notesMarkdown && (
          <Panel>
            <button type="button" aria-expanded={notesOpen} aria-controls="research-notes" onClick={() => setNotesOpen((open) => !open)}
              className="flex w-full items-center gap-2 rounded-lg text-left text-sm font-semibold text-ink">
              {notesOpen ? <ChevronDown className="h-4 w-4 text-ink-muted" aria-hidden /> : <ChevronRight className="h-4 w-4 text-ink-muted" aria-hidden />}
              Research notes
              <span className="font-mono text-2xs font-normal text-ink-subtle">notes.md</span>
            </button>
            {notesOpen && (
              <div id="research-notes" className="glass-well mt-3 max-h-[420px] overflow-y-auto rounded-xl p-3.5" data-selectable>
                <AssistantMarkdown text={research.notesMarkdown} />
              </div>
            )}
          </Panel>
        )}

        {(waiting || approvedNow) && (
          <Panel>
            {approvedNow && !waiting ? (
              <Callout tone="success" title="Sources approved">The script can start.</Callout>
            ) : (
              <div className="space-y-3">
                <PanelHeader title="Approve the sources" description="The script is written from these sources and this angle." />
                {notFound > 0 && (
                  <Callout tone="warning" title={notFound === 1 ? '1 quote was not found on its page' : `${notFound} quotes were not found on their pages`}>
                    The text may be paraphrased, or the page changed. You can still approve.
                  </Callout>
                )}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="text-xs text-ink-subtle" data-selectable>{approveBlock ?? (chosen ? `Angle: ${chosen.title}` : 'Ready to approve.')}</p>
                  <Button variant="primary" icon={<Check className="h-3.5 w-3.5" />} loading={busy === 'approve'} disabled={busy !== null || approveBlock !== null}
                    tooltip={approveBlock ?? undefined} onClick={() => void approve()}>
                    Approve sources
                  </Button>
                </div>
              </div>
            )}
          </Panel>
        )}
      </div>
      {confirm && <ConfirmDialog request={confirm} onClose={closeConfirm} />}
    </Page>
  )
}

function AngleCard({ angle, selected, tabStop, busy, disabled, onChoose }: {
  angle: ResearchAngle
  selected: boolean
  tabStop: boolean
  busy: boolean
  disabled: boolean
  onChoose: () => void
}): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const body = plainText(angle.body)
  const long = body.length > ANGLE_PREVIEW
  const shown = !long || expanded ? body : `${body.slice(0, ANGLE_PREVIEW).trimEnd()}…`
  return (
    <div className={cn('glass-tile glass-tile-hover flex flex-col rounded-2xl', selected && 'glass-selected')}>
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        tabIndex={tabStop ? 0 : -1}
        disabled={disabled}
        onKeyDown={onAngleKeyDown}
        onClick={() => { if (!selected) onChoose() }}
        className="w-full rounded-2xl p-3 text-left"
      >
        <span className="flex items-start justify-between gap-2">
          <span className="text-sm font-medium text-ink">{angle.title}</span>
          {selected ? <Badge tone="accent" icon={<Check className="h-3 w-3" aria-hidden />}>Chosen</Badge> : busy ? <Badge>Saving</Badge> : null}
        </span>
        {body && <span className="mt-1.5 block whitespace-pre-line text-xs leading-relaxed text-ink-muted [overflow-wrap:anywhere]">{shown}</span>}
      </button>
      {long && (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded((open) => !open)}
          className="-mt-1.5 mb-2 ml-3 self-start rounded-full px-1.5 py-0.5 text-xs font-medium text-ink-muted hover:text-ink">
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
    </div>
  )
}

function SourceItem({ source, checks, onOpenSource }: { source: ResearchSource; checks: Map<string, QuoteCheckResult>; onOpenSource: (sourceId: string) => void }): React.JSX.Element {
  const reliability = RELIABILITY[source.reliability] ?? { label: source.reliability || 'Unrated', tone: 'neutral' as Tone }
  return (
    <li className="glass-tile rounded-2xl p-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 font-mono text-xs text-ink-subtle">{source.id}</span>
          {source.url ? (
            <button type="button" onClick={() => onOpenSource(source.id)} title={source.url}
              className="inline-flex min-w-0 items-center gap-1 rounded text-left text-sm font-medium text-ink hover:underline">
              <span className="truncate">{source.title}</span>
              <ExternalLink className="h-3 w-3 shrink-0 text-ink-subtle" aria-hidden />
              <span className="sr-only">Open in the browser</span>
            </button>
          ) : (
            <span className="min-w-0 truncate text-sm font-medium text-ink">{source.title}</span>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {source.type && <Badge>{source.type}</Badge>}
          <Badge tone={reliability.tone}>{reliability.label}</Badge>
        </div>
      </div>
      <p className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-ink-subtle">
        {source.publisher && <span>{source.publisher}</span>}
        {source.published && <span className="font-mono tabular">{source.published}</span>}
        {!source.url && <span>No link</span>}
      </p>
      {source.quotes.length > 0 && (
        <ul className="mt-2 space-y-1.5" aria-label={`Quotes from ${source.title}`}>
          {source.quotes.map((quote, index) => {
            const result = checks.get(`${source.id}#${index}`)
            const status = result ? QUOTE_CHECK[result.status] : null
            return (
              <li key={index} className="glass-well rounded-xl px-3 py-2">
                <p className="text-sm leading-relaxed text-ink [overflow-wrap:anywhere]" data-selectable>&ldquo;{quote.text}&rdquo;</p>
                <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-subtle">
                  {quote.where && <span className="font-mono">{quote.where}</span>}
                  <span className="font-mono tabular">{quote.checked ? `Checked ${quote.checked}` : 'Not checked'}</span>
                  {status ? <Badge tone={status.tone}>{status.label}</Badge> : <Badge>BridgeClip: not checked</Badge>}
                  {result?.detail && <span className="text-ink-muted" data-selectable>{result.detail}</span>}
                </p>
              </li>
            )
          })}
        </ul>
      )}
    </li>
  )
}
