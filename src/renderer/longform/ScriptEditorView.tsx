import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type TextareaHTMLAttributes } from 'react'
import { Check, RefreshCw, RotateCcw, Save, ShieldCheck } from 'lucide-react'
import { SOURCE_MARK, type ScriptClaim, type ScriptParagraph, type ScriptView } from '../../shared/longform-content'
import { lengthLabel } from '../../shared/longform-videos'
import { getApi } from '../lib/ipc'
import { registerUnsavedWork, reportUnsavedWork } from '../lib/unsaved-work'
import { cn, errorMessage } from '../lib/utils'
import { BackLink } from '../components/ClipList'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { TextArea } from '../components/ui/Field'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Skeleton } from '../components/ui/Skeleton'
import { ClaimPanel } from './ClaimPanel'
import { VERDICT_LABEL, VERDICT_ORDER, VERDICT_TONE, phaseSignature, useLeaveGuard, useVideoPhase } from './content-shared'
import { elapsed } from './format'
import { useVideosStore } from './use-videos-store'

const LIVE = ['running', 'queued', 'stopping']

interface Draft { text: string; visuals: string }

const visualList = (value: string): string[] => value.split('\n').map((line) => line.trim()).filter(Boolean)
const sameList = (a: string[], b: string[]): boolean => a.length === b.length && a.every((item, index) => item === b[index])

/** Spoken words only: the [C#] claim tags are not spoken. */
function spokenWords(text: string): number {
  return text.replace(/\[\s*C\d+[^\]]*\]/gi, ' ').replace(SOURCE_MARK, ' ').split(/\s+/).filter(Boolean).length
}

function isChanged(paragraph: ScriptParagraph, draft: Draft | undefined): boolean {
  return draft !== undefined && (draft.text !== paragraph.text || !sameList(visualList(draft.visuals), paragraph.visuals))
}

/** The paragraphs whose text or visual ideas differ from the saved script. */
function changedParagraphs(script: ScriptView | null, drafts: Record<string, Draft>): string[] {
  return (script?.chapters ?? []).flatMap((chapter) => chapter.paragraphs).filter((paragraph) => isChanged(paragraph, drafts[paragraph.id])).map((paragraph) => paragraph.id)
}

/**
 * The drafts to keep when a newer script is loaded (BUG-242). One that says what the old script said is an edit
 * undone by hand: kept, it would differ from the new text and be saved over it. Exported for tests.
 */
export function draftsAfterLoad(before: ScriptView | null, next: ScriptView, drafts: Record<string, Draft>): Record<string, Draft> {
  if (!before || before.revision === next.revision) return drafts
  const changed = new Set(changedParagraphs(before, drafts))
  return Object.fromEntries(Object.entries(drafts).filter(([id]) => changed.has(id)))
}

/** A text area that grows with what is typed in it. */
function AutoTextArea({ value, className, ...props }: TextareaHTMLAttributes<HTMLTextAreaElement>): React.JSX.Element {
  const ref = useRef<HTMLTextAreaElement>(null)
  const fit = useCallback((): void => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight + 2}px`
  }, [])
  useLayoutEffect(fit, [fit, value])
  useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let width = el.clientWidth
    const observer = new ResizeObserver(() => { if (el.clientWidth !== width) { width = el.clientWidth; fit() } })
    observer.observe(el)
    return () => observer.disconnect()
  }, [fit])
  return <TextArea ref={ref} rows={1} value={value} className={cn('resize-none overflow-hidden', className)} {...props} />
}

interface ParagraphCardProps {
  paragraph: ScriptParagraph
  text: string
  visuals: string
  changed: boolean
  claims: ScriptClaim[]
  notes: ScriptView['context']
  selectedClaim: string | null
  onText: (id: string, value: string) => void
  onVisuals: (id: string, value: string) => void
  onOpenClaim: (claim: ScriptClaim, trigger: HTMLElement) => void
}

const ParagraphCard = memo(function ParagraphCard({ paragraph, text, visuals, changed, claims, notes, selectedClaim, onText, onVisuals, onOpenClaim }: ParagraphCardProps): React.JSX.Element {
  return (
    <li className={cn('glass-tile rounded-2xl p-3', changed && 'shadow-accent-ring')} aria-label={`Paragraph ${paragraph.id}`}>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="font-mono text-xs text-ink-subtle">{paragraph.id}</span>
        <span className="flex items-center gap-2">
          {changed && <Badge>Edited</Badge>}
          <span className="font-mono text-2xs tabular text-ink-subtle">{spokenWords(text)} words</span>
        </span>
      </div>
      <AutoTextArea aria-label={`Spoken text for paragraph ${paragraph.id}`} value={text} spellCheck onChange={(event) => onText(paragraph.id, event.target.value)} />
      {text.search(SOURCE_MARK) >= 0 && <p className="mt-1.5 text-xs text-warning">A fact here has no source yet. Give it one, or take the sentence and its [NEEDS SOURCE] mark out: Voice waits until the mark is gone.</p>}

      {claims.length > 0 && (
        <ul className="mt-2 flex flex-wrap gap-1.5" aria-label={`Claims in paragraph ${paragraph.id}`}>
          {claims.map((claim) => (
            <li key={claim.id}>
              <button
                type="button"
                aria-pressed={selectedClaim === claim.id}
                aria-label={`Claim ${claim.id}, ${claim.verdict ? VERDICT_LABEL[claim.verdict] : 'not checked'}. Show details`}
                onClick={(event) => onOpenClaim(claim, event.currentTarget)}
                className={cn('rounded-full transition-shadow', selectedClaim === claim.id && 'shadow-accent-ring')}
              >
                <Badge tone={claim.verdict ? VERDICT_TONE[claim.verdict] : 'neutral'} className="cursor-pointer">
                  <span className="font-mono">{claim.id}</span>
                  {claim.verdict ? VERDICT_LABEL[claim.verdict] : 'Not checked'}
                </Badge>
              </button>
            </li>
          ))}
        </ul>
      )}

      {notes.map((note, index) => (
        <Callout key={index} tone="info" className="mt-2 py-2" title="Fact-check note">
          <span className="block">{note.problem}</span>
          {note.rewrite && <span className="mt-1 block text-ink-subtle">Suggested: {note.rewrite}</span>}
        </Callout>
      ))}

      <label className="mt-2.5 block">
        <span className="text-2xs font-medium uppercase tracking-wide text-ink-subtle">Visual ideas <span className="normal-case tracking-normal">(one per line)</span></span>
        <AutoTextArea className="mt-1 text-xs" value={visuals} placeholder="No visual ideas yet" onChange={(event) => onVisuals(paragraph.id, event.target.value)} />
      </label>
    </li>
  )
})

/** Phase 3: the script as paragraphs you can edit, with each claim's fact-check beside the text. */
export function ScriptEditorView({ videoId }: { videoId: string }): React.JSX.Element {
  const { detail, phase } = useVideoPhase(videoId, 'script')
  const [script, setScript] = useState<ScriptView | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [stale, setStale] = useState(false)
  const [rechecking, setRechecking] = useState(false)
  const [recheckError, setRecheckError] = useState<string | null>(null)
  const [approving, setApproving] = useState(false)
  const [approveError, setApproveError] = useState<string | null>(null)
  const [openClaimId, setOpenClaimId] = useState<string | null>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const seq = useRef(0)
  const scriptRef = useRef<ScriptView | null>(null)
  const dirtyRef = useRef(false)
  const draftsRef = useRef(drafts)
  draftsRef.current = drafts
  /** The save going on now, so a close waits for it instead of starting another. */
  const inFlight = useRef<Promise<string | null> | null>(null)
  const savingRef = useRef(false)
  const videoIdRef = useRef(videoId)
  videoIdRef.current = videoId
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  useEffect(() => {
    seq.current += 1
    setScript(null)
    setLoadError(null)
    setDrafts({})
    setSaveError(null)
    setStale(false)
    setRecheckError(null)
    setApproveError(null)
    setOpenClaimId(null)
    setSaving(false)
    setRechecking(false)
    setApproving(false)
    savingRef.current = false
  }, [videoId])

  const paragraphs = useMemo(() => (script ? script.chapters.flatMap((chapter) => chapter.paragraphs) : []), [script])
  const changedIds = useMemo(() => changedParagraphs(script, drafts), [script, drafts])
  const dirty = changedIds.length > 0
  dirtyRef.current = dirty
  scriptRef.current = script
  const { leave, dialog } = useLeaveGuard(dirty, 'script')

  const claimsByParagraph = useMemo(() => {
    const map = new Map<string, ScriptClaim[]>()
    for (const claim of script?.claims ?? []) map.set(claim.paragraph, [...(map.get(claim.paragraph) ?? []), claim])
    return map
  }, [script])
  const notesByParagraph = useMemo(() => {
    const map = new Map<string, ScriptView['context']>()
    for (const note of script?.context ?? []) map.set(note.paragraph, [...(map.get(note.paragraph) ?? []), note])
    return map
  }, [script])

  /** Reads the script again. With unsaved edits it keeps them, unless the file itself changed. */
  const load = useCallback(async (discard = false): Promise<void> => {
    if (savingRef.current) return
    const targetVideoId = videoId
    const mine = ++seq.current
    try {
      const next = await getApi().longform.script(targetVideoId)
      if (!mountedRef.current || videoIdRef.current !== targetVideoId || savingRef.current || mine !== seq.current) return
      setLoadError(null)
      if (discard) {
        setDrafts({})
        setSaveError(null)
        setStale(false)
        setScript(next)
      } else if (!dirtyRef.current || scriptRef.current?.revision === next.revision) {
        const before = scriptRef.current
        setDrafts((current) => draftsAfterLoad(before, next, current))
        setScript(next)
        if (!dirtyRef.current) setStale(false)
      } else {
        setStale(true)
      }
    } catch (err) {
      if (mountedRef.current && videoIdRef.current === targetVideoId && mine === seq.current) setLoadError(errorMessage(err, 'Could not read the script.'))
    }
  }, [videoId])

  const signature = phaseSignature(phase)
  useEffect(() => { void load() }, [load, signature])

  const setText = useCallback((id: string, value: string): void => {
    setDrafts((current) => {
      const original = scriptRef.current?.chapters.flatMap((chapter) => chapter.paragraphs).find((paragraph) => paragraph.id === id)
      return { ...current, [id]: { text: value, visuals: current[id]?.visuals ?? original?.visuals.join('\n') ?? '' } }
    })
  }, [])
  const setVisuals = useCallback((id: string, value: string): void => {
    setDrafts((current) => {
      const original = scriptRef.current?.chapters.flatMap((chapter) => chapter.paragraphs).find((paragraph) => paragraph.id === id)
      return { ...current, [id]: { text: current[id]?.text ?? original?.text ?? '', visuals: value } }
    })
  }, [])

  const openClaim = useCallback((claim: ScriptClaim, element: HTMLElement): void => {
    trigger.current = element
    setOpenClaimId(claim.id)
  }, [])
  const closeClaim = useCallback((): void => {
    setOpenClaimId(null)
    trigger.current?.focus()
  }, [])

  /** Null once saved, else why it wasn't. Reads the refs: a close can ask again before this page has drawn the last save. */
  const saveNow = async (): Promise<string | null> => {
    const script = scriptRef.current
    const drafts = draftsRef.current
    const changedIds = changedParagraphs(script, drafts)
    if (!script || changedIds.length === 0 || savingRef.current) return null
    const targetVideoId = videoId
    savingRef.current = true
    setSaving(true)
    setSaveError(null)
    try {
      const submitted = new Map(changedIds.map((id) => [id, drafts[id]]))
      const edit = {
        revision: script.revision,
        paragraphs: changedIds.map((id) => {
          const draft = submitted.get(id)!
          return { id, text: draft.text, visuals: visualList(draft.visuals) }
        })
      }
      const next = await getApi().longform.saveScript(targetVideoId, edit)
      if (!mountedRef.current || videoIdRef.current !== targetVideoId) return null
      seq.current++
      setScript(next)
      const unsent = (current: Record<string, Draft>): Record<string, Draft> => {
        const remaining: Record<string, Draft> = {}
        for (const [id, draft] of Object.entries(current)) {
          const sent = submitted.get(id)
          if (!sent || draft.text !== sent.text || draft.visuals !== sent.visuals) remaining[id] = draft
        }
        return remaining
      }
      // Known at once, not after the next render: a close that waits for this save asks right after it.
      scriptRef.current = next
      draftsRef.current = unsent(draftsRef.current)
      dirtyRef.current = changedParagraphs(next, draftsRef.current).length > 0
      setDrafts(unsent)
      setStale(false)
      void useVideosStore.getState().loadDetail(targetVideoId)
      return null
    } catch (err) {
      const problem = errorMessage(err, 'Could not save the script.')
      if (mountedRef.current && videoIdRef.current === targetVideoId) setSaveError(problem)
      return problem
    } finally {
      if (videoIdRef.current === targetVideoId) {
        savingRef.current = false
        if (mountedRef.current) setSaving(false)
      }
    }
  }

  const save = (): Promise<string | null> => {
    if (inFlight.current) return inFlight.current
    const saving = saveNow().finally(() => { if (inFlight.current === saving) inFlight.current = null })
    inFlight.current = saving
    return saving
  }
  const saveRef = useRef(save)
  saveRef.current = save

  // Closing BridgeClip asks about a changed script, like the clip editor (BUG-209), and Save saves it here.
  useEffect(() => registerUnsavedWork({
    kind: 'script',
    dirty: () => dirtyRef.current,
    save: async () => {
      await inFlight.current
      const problem = dirtyRef.current ? await saveRef.current() : null
      if (problem) throw new Error(problem)
      if (dirtyRef.current) throw new Error('The script changed while it was being saved. Save it again.')
    }
  }), [])
  useEffect(() => { reportUnsavedWork() }, [dirty])

  const recheck = async (): Promise<void> => {
    const targetVideoId = videoId
    setRechecking(true)
    setRecheckError(null)
    try {
      const detail = await getApi().longform.recheckScript(targetVideoId)
      if (!mountedRef.current || videoIdRef.current !== targetVideoId) return
      useVideosStore.getState().applyDetail(detail)
    } catch (err) {
      if (mountedRef.current && videoIdRef.current === targetVideoId) setRecheckError(errorMessage(err, 'Could not start the fact-check.'))
    } finally {
      if (mountedRef.current && videoIdRef.current === targetVideoId) setRechecking(false)
    }
  }

  const approve = async (): Promise<void> => {
    const targetVideoId = videoId
    setApproving(true)
    setApproveError(null)
    try {
      const detail = await getApi().longform.approve(targetVideoId, 'script')
      if (!mountedRef.current || videoIdRef.current !== targetVideoId) return
      useVideosStore.getState().applyDetail(detail)
    } catch (err) {
      if (mountedRef.current && videoIdRef.current === targetVideoId) setApproveError(errorMessage(err, 'Could not approve the script.'))
    } finally {
      if (mountedRef.current && videoIdRef.current === targetVideoId) setApproving(false)
    }
  }

  const back = <BackLink label="Back to video" onClick={() => leave(() => useVideosStore.getState().selectView(null))} />

  if (!script) {
    return (
      <Page width="default">
        <PageHeader leading={back} eyebrow={detail?.title ?? 'Long-form'} title="Script" />
        <div className="mt-4 space-y-3">
          {loadError ? (
            <Callout tone="danger" title="Could not open the script" action={<Button size="sm" onClick={() => void load(true)}>Try again</Button>}>{loadError}</Callout>
          ) : (
            <div role="status" aria-label="Loading script" className="space-y-2">
              <Skeleton className="h-24 rounded-3xl" />
              <Skeleton className="h-32 rounded-2xl" />
              <Skeleton className="h-32 rounded-2xl" />
            </div>
          )}
        </div>
        {dialog}
      </Page>
    )
  }

  // Words and length follow the edits: the saved figures plus what each edited paragraph gained or lost.
  const savedWords = new Map(paragraphs.map((paragraph) => [paragraph.id, spokenWords(paragraph.text)]))
  const wordDelta = changedIds.reduce((total, id) => total + spokenWords(drafts[id].text) - (savedWords.get(id) ?? 0), 0)
  const words = Math.max(0, script.words + wordDelta)
  // The pace the skill writes at: 150 words a minute for a 16:9 video, 165 for a short.
  const seconds = Math.max(0, script.estimatedSeconds + wordDelta / (script.wordsPerMinute / 60))
  const targetSeconds = script.targetMinutes * 60
  const offBy = targetSeconds > 0 ? (seconds - targetSeconds) / targetSeconds : 0
  const offTarget = Math.abs(offBy) > 0.1
  const claim = openClaimId ? script.claims.find((entry) => entry.id === openClaimId) ?? null : null
  const scriptLive = phase ? LIVE.includes(phase.status) : false
  const waiting = phase?.status === 'waiting-approval' && phase.approval === 'script'
  const summary = script.factcheck?.summary ?? {}
  const checkedCount = VERDICT_ORDER.reduce((total, verdict) => total + (summary[verdict] ?? 0), 0)

  return (
    <Page width="default" className={claim ? 'xl:pr-[408px]' : undefined}>
      <PageHeader
        leading={back}
        eyebrow={detail?.title ?? 'Long-form'}
        title={script.title || 'Script'}
        description={script.header || undefined}
      />

      <div className="mt-4 space-y-3">
        {loadError && <Callout tone="warning" title="Could not refresh the script" action={<Button size="sm" onClick={() => void load()}>Try again</Button>}>{loadError}</Callout>}
        {stale && (
          <Callout tone="warning" title="The script changed on disk" action={<Button size="sm" icon={<RefreshCw className="h-3 w-3" />} disabled={saving} onClick={() => void load(true)}>Reload</Button>}>
            Saving is refused until you reload. Reloading throws away your unsaved edits.
          </Callout>
        )}

        <Panel>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-muted">
              <span><span className="font-mono tabular text-ink">{lengthLabel(script.targetMinutes)}</span> target</span>
              <span><span className="font-mono tabular text-ink">{words.toLocaleString('en-US')}</span> words</span>
              <span className="flex items-center gap-1.5">
                About <span className="font-mono tabular text-ink">{elapsed(seconds * 1000)}</span> spoken
                <Badge tone={offTarget ? 'warning' : 'neutral'}>
                  <span className="font-mono tabular">{offBy >= 0 ? '+' : '-'}{Math.round(Math.abs(offBy) * 100)}%</span> vs target
                </Badge>
              </span>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-white/[0.06] pt-3" aria-label="Fact-check summary">
            <span className="mr-1 flex items-center gap-1.5 text-xs font-medium text-ink"><ShieldCheck className="h-3.5 w-3.5 text-ink-muted" aria-hidden />Fact-check</span>
            {script.factcheck && checkedCount > 0 ? (
              VERDICT_ORDER.filter((verdict) => (summary[verdict] ?? 0) > 0).map((verdict) => (
                <Badge key={verdict} tone={VERDICT_TONE[verdict]}><span className="font-mono tabular">{summary[verdict]}</span> {VERDICT_LABEL[verdict].toLowerCase()}</Badge>
              ))
            ) : (
              <Badge>{script.factcheck ? 'No claims checked' : 'Not fact-checked yet'}</Badge>
            )}
            {script.factcheck && (
              <span className="ml-1 text-xs text-ink-subtle">
                {script.factcheck.checkedBy ? `Checked by ${script.factcheck.checkedBy}` : 'Checked'}
                {script.factcheck.round !== null && <> · round <span className="font-mono tabular">{script.factcheck.round}</span></>}
              </span>
            )}
          </div>
        </Panel>

        {script.editedAfterCheck && (
          <Callout
            tone="warning"
            title="Edited since the fact-check"
            action={
              <Button size="sm" icon={<ShieldCheck className="h-3 w-3" />} loading={rechecking} disabled={rechecking || scriptLive || dirty}
                tooltip={dirty ? 'Save or discard your edits first. The fact-check reads the saved script.' : scriptLive ? 'The script phase is running.' : undefined}
                onClick={() => void recheck()}>
                Run fact-check again
              </Button>
            }
          >
            The verdicts below were made on an older version of the script.
            {recheckError && <span role="alert" className="mt-1 block text-danger">{recheckError}</span>}
          </Callout>
        )}

        {script.chapters.map((chapter, chapterIndex) => (
          <section key={`${chapterIndex}-${chapter.heading}`} aria-labelledby={`chapter-${chapterIndex}`} className="space-y-2 pt-1">
            <h2 id={`chapter-${chapterIndex}`} className="px-1 text-sm font-semibold text-ink">{chapter.heading}</h2>
            <ul className="space-y-2">
              {chapter.paragraphs.map((paragraph) => {
                const draft = drafts[paragraph.id]
                const claims = claimsByParagraph.get(paragraph.id) ?? NO_CLAIMS
                return (
                  <ParagraphCard
                    key={paragraph.id}
                    paragraph={paragraph}
                    text={draft?.text ?? paragraph.text}
                    visuals={draft?.visuals ?? paragraph.visuals.join('\n')}
                    changed={isChanged(paragraph, draft)}
                    claims={claims}
                    notes={notesByParagraph.get(paragraph.id) ?? NO_NOTES}
                    selectedClaim={claims.some((entry) => entry.id === openClaimId) ? openClaimId : null}
                    onText={setText}
                    onVisuals={setVisuals}
                    onOpenClaim={openClaim}
                  />
                )
              })}
            </ul>
          </section>
        ))}
        {script.chapters.length === 0 && <p className="px-1 text-sm text-ink-subtle">The script has no chapters yet.</p>}

        {waiting && (
          <Panel>
            <PanelHeader title="Approve the script" description="The storyboard and the voice are made from this script." />
            {approveError && <Callout tone="danger" className="mt-3" onDismiss={() => setApproveError(null)}>{approveError}</Callout>}
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-ink-subtle">
                {dirty ? 'Save or discard your edits first.' : script.editedAfterCheck ? 'The fact-check is older than the script. You can still approve.' : 'Ready to approve.'}
              </p>
              <Button variant="primary" icon={<Check className="h-3.5 w-3.5" />} loading={approving} disabled={approving || dirty} onClick={() => void approve()}>Approve script</Button>
            </div>
          </Panel>
        )}

        {dirty && (
          <div role="region" aria-label="Unsaved changes" className="glass-thick sticky bottom-0 z-20 mt-4 rounded-2xl py-2 pl-3.5 pr-2">
            {(script.approved || script.usedByLater) && (
              <p className="mb-1.5 text-xs text-warning">
                Saving {[script.approved && 'unapproves the script', script.usedByLater && 'marks later phases out of date'].filter(Boolean).join(' and ')}.
              </p>
            )}
            {saveError && (
              <div role="alert" className="mb-1.5 flex flex-wrap items-center gap-2 text-xs text-danger">
                <span data-selectable>{saveError}</span>
                <Button size="sm" icon={<RefreshCw className="h-3 w-3" />} disabled={saving} tooltip="Reading the script again throws away your unsaved edits" onClick={() => void load(true)}>Reload</Button>
              </div>
            )}
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm text-ink" aria-live="polite">
                <span className="font-mono tabular">{changedIds.length}</span> {changedIds.length === 1 ? 'paragraph' : 'paragraphs'} changed
              </span>
              <span className="flex items-center gap-2">
                <Button variant="ghost" icon={<RotateCcw className="h-3.5 w-3.5" />} disabled={saving} onClick={() => { setDrafts({}); setSaveError(null) }}>Discard</Button>
                <Button variant="primary" icon={<Save className="h-3.5 w-3.5" />} loading={saving} disabled={saving || stale} onClick={() => void save()}>Save</Button>
              </span>
            </div>
          </div>
        )}
      </div>

      {claim && <ClaimPanel key={claim.id} claim={claim} onClose={closeClaim} />}
      {dialog}
    </Page>
  )
}

const NO_CLAIMS: ScriptClaim[] = []
const NO_NOTES: ScriptView['context'] = []
