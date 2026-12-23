import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Box, Boxes, Columns2, FileArchive, History, ImagePlus, Link2, RotateCcw, Send, Square, Star, Trash2 } from 'lucide-react'
import {
  CLAUDE_MODEL_ALIASES, CLAUDE_MODEL_LABELS, COSTLY_EFFORTS, LONGFORM_EFFORTS, LONGFORM_EFFORT_LABELS, type LongformEffort
} from '../../shared/longform'
import {
  STYLE_IMAGE_MAX_BYTES, STYLE_MESSAGE_MAX, STYLE_SKILLS_MAX, STYLE_STARRED_MAX, claudeNameAdvice, type ApplyStyleChoice, type StyleBoardView, type StyleChatView, type SkillImportReview, type StyleKitPending, type StyleKitView, type StyleSkillsView, type StyleVersionLook, type StyleVersionsView, STYLE_PICTURES_AT_ONCE, picturesLeftOut
} from '../../shared/longform-style-chat'
import type { StyleSummary } from '../../shared/longform-look'
import { videoLinkKind } from '../../shared/video-source'
import { getApi } from '../lib/ipc'
import { cn, errorMessage, localFileUrl } from '../lib/utils'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { TextArea, TextInput } from '../components/ui/Field'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Select, type SelectOption } from '../components/ui/Select'
import { Dialog, DialogFooter } from '../components/ui/Dialog'
import { answerFor, type AnsweredPreview, type ApplyQuestion } from './apply-preview'
import { Disclosure, useDialogKeys } from './final-shared'
import { clockWithDate, tokenCount } from './format'
import { MediaImage, Swatch } from './look-shared'
import { styleDraftName, useKeptText } from './use-drafts-store'
import { useStylesStore } from './use-styles-store'

/**
 * The Style workspace (docs/LONGFORM_NEXT_PLAN.md Phase 3): a chat with Claude Code inside the style's
 * folder, its reference board and its versions. `onChanged` runs after anything that changes the
 * style's files, so the preview on the left reads them again.
 */

const MODEL_OPTIONS: SelectOption[] = CLAUDE_MODEL_ALIASES.map((alias) => ({ value: alias, label: CLAUDE_MODEL_LABELS[alias] }))
function pieceList(names: string[]): string {
  return `${names.slice(0, 12).map((piece) => `K.${piece}`).join(', ')}${names.length > 12 ? ', …' : ''}`
}
function replacesText(names: string[]): string {
  return `The video has another version of ${names.length === 1 ? 'one piece' : `${names.length} pieces`}, which would take the place of the style’s: ${pieceList(names)}.`
}

/** The usual models, and the names set by hand in Settings that this chat uses (BUG-276). */
export function modelOptions(...used: (string | undefined)[]): SelectOption[] {
  const own = [...new Set(used)].filter((model): model is string => !!model && !MODEL_OPTIONS.some((option) => option.value === model))
  return [...MODEL_OPTIONS, ...own.map((model) => ({ value: model, label: model }))]
}

function hostOf(url: string): string {
  try { return new URL(url).hostname } catch { return url }
}
const EFFORT_OPTIONS: SelectOption[] = LONGFORM_EFFORTS.map((effort) => ({ value: effort, label: LONGFORM_EFFORT_LABELS[effort], detail: COSTLY_EFFORTS.includes(effort) ? 'costly' : undefined }))

// ---- Chat --------------------------------------------------------------------------------------------

/** A starting message another panel put in the chat box (Redo just this); key changes for each one. */
export interface ChatDraft { text: string; key: number }

export function StyleChatPanel({ name, onChanged, onRunning, draft }: { name: string; onChanged: () => void; onRunning: (running: boolean) => void; draft?: ChatDraft | null }): React.JSX.Element {
  const api = getApi().longform
  const [view, setView] = useState<StyleChatView | null>(null)
  // Kept as it is typed, per style (BUG-209).
  const [keptText, setText] = useKeptText(styleDraftName(name))
  const text = keptText ?? ''
  const [model, setModel] = useState('sonnet')
  const [effort, setEffort] = useState<LongformEffort>('medium')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const list = useRef<HTMLOListElement>(null)
  // Follows new text only while the person is at the bottom, so reading back isn't interrupted.
  const atBottom = useRef(true)
  // The saved model and effort fill the pickers once per style; later reloads keep what the person picked.
  const pickedFor = useRef<string | null>(null)
  const inputId = useId()
  // Redo just this: the message goes into the box to be edited, never sent by itself.
  useEffect(() => {
    if (!draft) return
    // Text already typed stays; the starting message goes on a new line after it (once).
    setText((current) => !current.trim() ? draft.text : current.trimEnd().endsWith(draft.text.trim()) ? current : `${current.trimEnd()}\n${draft.text}`)
    const frame = requestAnimationFrame(() => {
      const box = document.getElementById(inputId) as HTMLTextAreaElement | null
      box?.focus()
      box?.setSelectionRange(box.value.length, box.value.length)
    })
    return () => cancelAnimationFrame(frame)
  }, [draft, inputId, setText])

  const load = useCallback((): void => {
    api.styleChat(name).then((next) => {
      setView(next)
      if (pickedFor.current !== name) {
        pickedFor.current = name
        setModel(next.model)
        setEffort(next.effort)
      }
    }, (err) => setError(errorMessage(err, 'Could not read the chat.')))
  }, [api, name])

  useEffect(load, [load])
  useEffect(() => { onRunning(view?.running ?? false) }, [view?.running, onRunning])

  useEffect(() => api.onStyleChat((event) => {
    if (event.style !== name) return
    if (event.type === 'done') {
      load()
      onChanged()
      return
    }
    setView((current) => current && {
      ...current,
      messages: current.messages.map((message) => {
        if (message.id !== event.messageId) return message
        return event.type === 'delta'
          ? { ...message, text: message.text + event.text }
          : { ...message, activity: [...(message.activity ?? []), event.line] }
      })
    })
  }), [api, name, load, onChanged])

  // Follow the newest text.
  useEffect(() => {
    const element = list.current
    if (element && atBottom.current) element.scrollTop = element.scrollHeight
  }, [view?.messages])

  const send = async (): Promise<void> => {
    if (!text.trim() || busy || view?.running) return
    atBottom.current = true
    setBusy(true)
    setError(null)
    try {
      setView(await api.sendStyleMessage(name, { text, model, effort }))
      setText('')
    } catch (err) {
      setError(errorMessage(err, 'Could not send the message.'))
    } finally {
      setBusy(false)
    }
  }

  const running = view?.running ?? false
  const costly = COSTLY_EFFORTS.includes(effort)

  return (
    <Panel className="flex max-h-[calc(100vh-140px)] min-h-[520px] flex-col">
      <PanelHeader title="Chat" description="Claude Code works inside this style’s folder. Every reply that changes files makes a new version." />
      {view?.notice && <p role="status" className="mt-2 text-xs leading-relaxed text-warning" data-selectable>{view.notice}</p>}
      <ol ref={list} aria-label="Chat messages" className="mt-3 min-h-0 flex-1 space-y-3 overflow-y-auto pr-1"
        onScroll={(event) => { const element = event.currentTarget; atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48 }}>
        {view && view.messages.length === 0 && (
          <li className="text-xs leading-relaxed text-ink-subtle">
            Say what this style should look like. Add pictures and websites to the reference board first, and the chat can work from them.
          </li>
        )}
        {view?.messages.map((message) => (
          <li key={message.id} className={cn('rounded-xl px-3 py-2 text-sm', message.role === 'user' ? 'ml-6 bg-accent/15 text-ink' : 'glass-well mr-2 text-ink')}>
            {message.role === 'assistant' && (
              <p className="mb-1 flex flex-wrap items-center gap-x-2 text-2xs text-ink-subtle">
                <span className="font-mono">{message.model}{message.effort ? ` · ${LONGFORM_EFFORT_LABELS[message.effort]}` : ''}</span>
                {typeof message.tokens === 'number' && message.tokens > 0 && <span className="font-mono tabular">{tokenCount(message.tokens)} tokens</span>}
                {typeof message.version === 'number' && <Badge tone="accent">v{message.version}</Badge>}
                {message.running && <span className="text-accent">Writing…</span>}
              </p>
            )}
            {message.activity && message.activity.length > 0 && (
              <ul className="mb-1 space-y-0.5 text-2xs text-ink-subtle">{message.activity.map((line, index) => <li key={index}>· {line}</li>)}</ul>
            )}
            <p className="whitespace-pre-wrap break-words leading-relaxed" data-selectable>{message.text || (message.running ? '' : '…')}</p>
            {message.error && <p className="mt-1 text-xs text-danger" data-selectable>{message.error}</p>}
          </li>
        ))}
      </ol>

      <div className="mt-3 space-y-2 border-t border-white/[0.07] pt-3">
        <div className="grid grid-cols-2 gap-2">
          <Select size="sm" aria-label="Model for the next message" value={model} options={modelOptions(model, view?.model)} onChange={setModel} />
          <Select size="sm" aria-label="Effort for the next message" value={effort} options={EFFORT_OPTIONS} onChange={(value) => setEffort(value as LongformEffort)} />
        </div>
        {costly && <p className="text-2xs text-warning">Extra high and Max use much more of your Claude plan.</p>}
        <label htmlFor={inputId} className="sr-only">Message</label>
        <TextArea
          id={inputId}
          rows={3}
          maxLength={STYLE_MESSAGE_MAX}
          value={text}
          disabled={running}
          placeholder={running ? 'Wait for the reply…' : 'For example: warmer colours, and a rounder mascot. Ctrl+Enter sends.'}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void send() } }}
        />
        <div className="flex items-center justify-end gap-2">
          {running
            ? <Button size="sm" icon={<Square className="h-3 w-3" />} onClick={() => void api.stopStyleMessage(name).catch(() => {})}>Stop</Button>
            : <Button size="sm" variant="primary" icon={<Send className="h-3.5 w-3.5" />} loading={busy} disabled={busy || !text.trim()} onClick={() => void send()}>Send</Button>}
        </div>
        {error && <p role="alert" className="text-xs text-danger" data-selectable>{error}</p>}
        <SkillsPicker name={name} disabled={running} />
      </div>
    </Panel>
  )
}

function SkillsPicker({ name, disabled }: { name: string; disabled: boolean }): React.JSX.Element {
  const api = getApi().longform
  const [view, setView] = useState<StyleSkillsView | null>(null)
  const [chosen, setChosen] = useState<string[]>([])
  const [filter, setFilter] = useState('')
  const [error, setError] = useState<string | null>(null)
  // One scan of the installed skills, the first time the picker is reached; after a failure, only Try again scans.
  const started = useRef(false)

  const open = (): void => {
    if (started.current) return
    started.current = true
    setError(null)
    api.styleSkills(name).then((next) => { setView(next); setChosen(next.ticked.filter((skill) => !next.missing.includes(skill))) }, (err) => setError(errorMessage(err, 'Could not list the skills.')))
  }
  const retry = (): void => {
    started.current = false
    open()
  }
  const save = (): void => {
    setError(null)
    api.setStyleSkills(name, chosen).then((next) => { setView(next); setChosen(next.ticked) }, (err) => setError(errorMessage(err, 'Could not save the skills.')))
  }
  const shown = (view?.available ?? []).filter((skill) => !filter || `${skill.name} ${skill.description}`.toLowerCase().includes(filter.toLowerCase())).slice(0, 80)
  const changed = view !== null && (chosen.length !== view.ticked.length || chosen.some((skill) => !view.ticked.includes(skill)))

  // Add a skill from a zip (Next plan, Phase 8): checked in main, reviewed here, installed for every style.
  const [review, setReview] = useState<SkillImportReview | null>(null)
  const [skillBusy, setSkillBusy] = useState<string | null>(null)
  const [removing, setRemoving] = useState<string | null>(null)
  const reload = (): void => { api.styleSkills(name).then((next) => { setView(next); setChosen((list) => list.filter((skill) => next.available.some((entry) => entry.name === skill))) }, () => {}) }
  const skillAction = async (label: string, call: () => Promise<unknown>): Promise<void> => {
    setSkillBusy(label)
    setError(null)
    try {
      await call()
      reload()
    } catch (err) {
      setError(errorMessage(err, 'That did not work.'))
    } finally {
      setSkillBusy(null)
      setRemoving(null)
    }
  }
  const addZip = (): void => {
    setSkillBusy('zip')
    setError(null)
    api.pickSkillZip().then((next) => { if (next) setReview(next) }, (err) => setError(errorMessage(err, 'Could not read that zip.'))).finally(() => setSkillBusy(null))
  }

  return (
    <div onFocusCapture={open} onPointerEnter={open}>
      <Disclosure title="Skills for this style" meta={view ? `${view.ticked.length} ticked` : undefined}>
        {view === null ? (error ? <Button size="sm" onClick={retry}>Try again</Button> : <p className="text-xs text-ink-subtle">Loading…</p>) : (
          <div className="space-y-2">
            <p className="text-2xs text-ink-subtle">The chat loads ticked skills when a message calls for them, below the style rules. Each one adds tokens. At most {STYLE_SKILLS_MAX}.</p>
            {view.importedProblem && <p className="text-2xs text-warning">{view.importedProblem}</p>}
            {view.missing.length > 0 && <p className="text-2xs text-warning">Not installed any more: {view.missing.join(', ')}</p>}
            {(view.shadowed ?? []).map((name) => (
              <div key={`shadowed-${name}`} className="flex flex-wrap items-center gap-2 text-2xs text-warning">
                <span>Your imported skill <span className="font-mono">{name}</span> is hidden: Claude Code has a skill with the same name, and the chat uses that one.</span>
                <Button size="sm" variant={removing === name ? 'danger' : 'ghost'} disabled={skillBusy !== null || disabled} onBlur={() => setRemoving(null)}
                  onClick={() => { if (removing !== name) { setRemoving(name); return } void skillAction(`remove:${name}`, () => api.removeImportedSkill(name)) }}>
                  {removing === name ? 'Remove for every style?' : 'Remove imported copy'}
                </Button>
              </div>
            ))}
            <TextInput inputSize="sm" aria-label="Find a skill" placeholder="Find a skill" value={filter} onChange={(event) => setFilter(event.target.value)} />
            <ul className="max-h-56 space-y-1 overflow-y-auto pr-1">
              {shown.map((skill) => (
                <li key={skill.name}>
                  <label className="flex cursor-pointer items-start gap-2 text-xs">
                    <input type="checkbox" className="mt-0.5" disabled={disabled} checked={chosen.includes(skill.name)}
                      onChange={(event) => setChosen((list) => event.target.checked ? [...list, skill.name].slice(0, STYLE_SKILLS_MAX) : list.filter((entry) => entry !== skill.name))} />
                    <span className="min-w-0">
                      <span className="font-mono text-ink">{skill.name}</span>
                      <span className="text-ink-subtle"> · {Math.max(1, Math.round(skill.bytes / 1024))} KB</span>
                      {skill.source === 'imported' && <Badge tone="accent" className="ml-1.5">Imported</Badge>}
                      {skill.description
                        ? <span className="block truncate text-2xs text-ink-subtle" title={skill.description}>{skill.description}</span>
                        : skill.source === 'imported' && <span className="block text-2xs italic text-ink-subtle">No description</span>}
                    </span>
                  </label>
                  {skill.source === 'imported' && (
                    <div className="ml-5 mt-0.5 flex flex-wrap items-center gap-2 text-2xs">
                      <label className="flex cursor-pointer items-center gap-1 text-ink-muted">
                        <input type="checkbox" checked={skill.allowScripts === true} disabled={skillBusy !== null || disabled}
                          onChange={(event) => void skillAction(`scripts:${skill.name}`, () => api.setImportedSkillScripts(skill.name, event.target.checked))} />
                        Allow scripts
                      </label>
                      <Button size="sm" variant={removing === skill.name ? 'danger' : 'ghost'} disabled={skillBusy !== null || disabled} onBlur={() => setRemoving(null)}
                        onClick={() => { if (removing !== skill.name) { setRemoving(skill.name); return } void skillAction(`remove:${skill.name}`, () => api.removeImportedSkill(skill.name)) }}>
                        {removing === skill.name ? 'Remove for every style?' : 'Remove skill'}
                      </Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button size="sm" variant="ghost" icon={<FileArchive className="h-3.5 w-3.5" />} loading={skillBusy === 'zip'} disabled={skillBusy !== null || disabled} onClick={addZip}>Add skill from zip…</Button>
              <Button size="sm" variant="primary" disabled={!changed || disabled} onClick={save}>Save skills</Button>
            </div>
            <p className="text-2xs text-ink-subtle">Imported skills live in the storage folder’s skills/ and show in every style. Import only zips you trust: “Allow scripts” is a rule the chat follows, not a lock.</p>
          </div>
        )}
        {error && <p role="alert" className="mt-1 text-xs text-danger">{error}</p>}
      </Disclosure>
      {review && <SkillImportDialog key={review.stagingId ?? review.zipName} review={review} onClose={() => setReview(null)} onInstalled={reload} />}
    </div>
  )
}

/** The review before Install: SKILL.md as plain text, every file, a licence, and a warning on scripts. Nothing runs. */
function SkillImportDialog({ review, onClose, onInstalled }: { review: SkillImportReview; onClose: () => void; onInstalled: () => void }): React.JSX.Element {
  const api = getApi().longform
  const panelRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmReplace, setConfirmReplace] = useState(false)
  const busyRef = useRef(false)
  const mountedRef = useRef(true)
  // However the dialog goes (Cancel, Escape, the backdrop, leaving the page), an import not installed is
  // cleared. One tick later, so StrictMode's trial unmount and remount doesn't clear it while it's open.
  const installedId = useRef<string | null>(null)
  const pendingCancel = useRef<number | null>(null)
  useEffect(() => {
    mountedRef.current = true
    if (pendingCancel.current !== null) window.clearTimeout(pendingCancel.current)
    pendingCancel.current = null
    const stagingId = review.stagingId
    return () => {
      mountedRef.current = false
      if (stagingId && installedId.current !== stagingId && !busyRef.current) {
        pendingCancel.current = window.setTimeout(() => void api.cancelSkillImport(stagingId).catch(() => {}), 0)
      }
    }
  }, [api, review.stagingId])
  const cancel = useCallback(() => { if (!busyRef.current) onClose() }, [onClose])
  useDialogKeys(panelRef, closeRef, cancel)

  const install = async (): Promise<void> => {
    const stagingId = review.stagingId
    if (busyRef.current || !stagingId) return
    if (review.conflict === 'imported' && !confirmReplace) { setConfirmReplace(true); return }
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      await api.installSkillImport(stagingId, review.conflict === 'imported')
      installedId.current = stagingId
      if (mountedRef.current) {
        onInstalled()
        onClose()
      }
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err, 'Could not install the skill.'))
      else if (installedId.current !== stagingId) void api.cancelSkillImport(stagingId).catch(() => {})
    } finally {
      busyRef.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  return (
    <Dialog ref={panelRef} aria-labelledby={titleId} onBackdropMouseDown={cancel} panelClassName="max-w-[720px]">
      <div className="max-h-[78vh] space-y-3 overflow-y-auto px-5 pb-5 pt-5">
        <h2 id={titleId} className="text-base font-semibold text-ink">{review.stagingId ? `Add the skill ${review.name}?` : 'This zip can’t be added'}</h2>
        <p className="font-mono text-2xs text-ink-subtle">{review.zipName}</p>
        {review.problems.length > 0 ? (
          <ul className="list-disc space-y-1 pl-4 text-sm text-danger" aria-label="Problems">{review.problems.map((problem) => <li key={problem} data-selectable>{problem}</li>)}</ul>
        ) : (
          <>
            {review.description && <p className="text-sm text-ink-muted" data-selectable>{review.description}</p>}
            {review.fixes.length > 0 && (
              <Callout tone="info" title="BridgeClip fixed this zip">
                <ul className="list-disc space-y-0.5 pl-4" aria-label="What BridgeClip did">{review.fixes.map((fix) => <li key={fix} data-selectable>{fix}</li>)}</ul>
              </Callout>
            )}
            {review.conflict === 'claude' && review.name && <Callout tone="danger">{claudeNameAdvice(review.name, review.nameSource)}</Callout>}
            {review.conflict === 'imported' && <Callout tone="warning">A skill named {review.name} is already imported. Installing replaces it in every style.</Callout>}
            {review.scripts.length > 0 && (
              <Callout tone="warning" title="Claude can run these">
                <span className="font-mono text-xs" data-selectable>{review.scripts.slice(0, 20).join(', ')}{review.scripts.length > 20 ? ', …' : ''}</span>
                <span className="mt-1 block">Scripts stay off until you tick Allow scripts for this skill.</span>
              </Callout>
            )}
            <p className="text-xs text-ink-muted">{review.licence ? <>Licence file: <span className="font-mono">{review.licence}</span></> : 'No licence file.'}</p>
            <Disclosure title={review.generatedSkillMd ? 'SKILL.md (written by BridgeClip)' : 'SKILL.md'} defaultOpen>
              <pre className="glass-well max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-xl p-3 font-mono text-xs leading-relaxed text-ink-muted" data-selectable>{review.skillMd}</pre>
            </Disclosure>
            {review.leftOut.length > 0 && (
              <Disclosure title={`${review.leftOut.length} ${review.leftOut.length === 1 ? 'file' : 'files'} left out`}>
                <ul className="max-h-56 space-y-0.5 overflow-y-auto font-mono text-2xs text-ink-muted" aria-label="Files left out">
                  {review.leftOut.map((file) => <li key={file} className="truncate" data-selectable>{file}</li>)}
                </ul>
              </Disclosure>
            )}
            <Disclosure title={`${review.files.length} ${review.files.length === 1 ? 'file' : 'files'}`}>
              <ul className="max-h-56 space-y-0.5 overflow-y-auto font-mono text-2xs text-ink-muted" aria-label="Files">
                {review.files.map((file) => <li key={file.path} className="flex justify-between gap-3"><span className="truncate" data-selectable>{file.path}</span><span className="tabular">{file.size.toLocaleString('en-US')} B</span></li>)}
              </ul>
            </Disclosure>
          </>
        )}
        {error && <p role="alert" className="text-xs text-danger" data-selectable>{error}</p>}
      </div>
      <DialogFooter>
        <Button ref={closeRef} disabled={busy} onClick={cancel}>{review.stagingId ? 'Cancel' : 'Close'}</Button>
        {review.stagingId && (
          <Button variant={confirmReplace ? 'danger' : 'primary'} loading={busy} disabled={review.conflict === 'claude'} onClick={() => void install()}>
            {review.conflict === 'imported' ? (confirmReplace ? 'Replace it?' : 'Replace the imported skill') : 'Install'}
          </Button>
        )}
      </DialogFooter>
    </Dialog>
  )
}

// ---- Reference board ---------------------------------------------------------------------------------------

export function StyleBoardPanel({ name, locked, refresh, onChanged }: { name: string; locked: boolean; refresh: number; onChanged: () => void }): React.JSX.Element {
  const api = getApi().longform
  const [view, setView] = useState<StyleBoardView | null>(null)
  const [link, setLink] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  // A video link being read for this style, also one started before the page was opened again.
  const [videoRun, setVideoRun] = useState<{ running: boolean; stoppable: boolean } | null>(null)

  useEffect(() => { api.styleBoard(name).then(setView, (err) => setError(errorMessage(err, 'Could not read the board.'))) }, [api, name, refresh])

  const readingLink = busy === 'link' && videoLinkKind(link.trim()) !== null
  useEffect(() => {
    let live = true
    let wasRunning = false
    const check = (): void => {
      api.boardVideoState(name).then((state) => {
        if (!live) return
        setVideoRun(state.running ? state : null)
        // One started before the page opened again has finished: show what it added.
        if (wasRunning && !state.running && !readingLink) api.styleBoard(name).then((next) => { if (live) setView(next) }, () => {})
        wasRunning = state.running
      }, () => {})
    }
    check()
    const timer = setInterval(check, 1500)
    return () => { live = false; clearInterval(timer) }
  }, [api, name, readingLink])

  const act = async (label: string, call: () => Promise<StyleBoardView | null>): Promise<void> => {
    setBusy(label)
    setError(null)
    setNotice(null)
    try {
      const next = await call()
      if (next) { setView(next); onChanged() }
      if (next?.leftOut) setNotice(next.leftOut)
    } catch (err) {
      const message = errorMessage(err, 'That did not work.')
      // Stopping is the person's own choice, not a failure.
      if (message === 'Stopped.') setNotice('Stopped. Nothing was added.')
      else {
        setError(message)
        // Some pictures may have been added before the one that failed (BUG-274).
        api.styleBoard(name).then((now) => { setView(now); onChanged() }, () => {})
      }
    } finally {
      setBusy(null)
    }
  }

  const addingRef = useRef(false)
  const addFiles = (files: FileList | null): void => {
    const dropped = Array.from(files ?? [])
    const pictures = dropped.filter((file) => /^image\/(png|jpeg|webp)$/.test(file.type)).slice(0, STYLE_PICTURES_AT_ONCE)
    if (!pictures.length || locked || busy !== null || addingRef.current) return
    const tooLarge = pictures.find((file) => file.size > STYLE_IMAGE_MAX_BYTES)
    if (tooLarge) {
      setNotice(null)
      setError(`${tooLarge.name} is over 15 MB, so nothing was added. Pictures can be up to 15 MB.`)
      return
    }
    addingRef.current = true
    void act('drop', async () => {
      let last: StyleBoardView | null = null
      for (const file of pictures) last = await api.addBoardPictureBytes(name, new Uint8Array(await file.arrayBuffer()))
      const leftOut = picturesLeftOut(dropped.length - pictures.length)
      return last && leftOut ? { ...last, leftOut } : last
    }).finally(() => { addingRef.current = false })
  }

  const starred = view?.refs.filter((ref) => ref.starred).length ?? 0

  return (
    <Panel tabIndex={-1} className="outline-none" onPaste={(event) => addFiles(event.clipboardData.files)} onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); addFiles(event.dataTransfer.files) }}>
      <PanelHeader
        title="Reference board"
        description={`Pictures and websites the chat works from. Click the board and paste, or drop pictures here. Star up to ${STYLE_STARRED_MAX} for the image maker.`}
        action={<Button size="sm" icon={<ImagePlus className="h-3.5 w-3.5" />} loading={busy === 'browse'} disabled={busy !== null || locked} onClick={() => void act('browse', () => api.addBoardPictures(name))}>Add pictures</Button>}
      />
      <form className="mt-3 flex gap-2" onSubmit={(event) => { event.preventDefault(); if (link.trim()) void act('link', async () => { const next = await api.addBoardLink(name, link); setLink(''); return next }) }}>
        <TextInput inputSize="sm" className="flex-1" aria-label="Website, picture or video address" placeholder="https://… a website, a picture, or a YouTube or video link" value={link} maxLength={2000} disabled={locked || busy === 'link'} onChange={(event) => setLink(event.target.value)} />
        <Button type="submit" size="sm" icon={<Link2 className="h-3.5 w-3.5" />} loading={busy === 'link'} disabled={busy !== null || locked || !link.trim()}>Add</Button>
      </form>
      {(readingLink || videoRun) ? (
        <p className="mt-1.5 flex flex-wrap items-center gap-2 text-2xs text-ink-subtle">
          {videoRun && !videoRun.stoppable ? 'Adding the 6 frames to the board…' : readingLink ? 'Downloading the video (up to 60 minutes long, 300 MB) and taking 6 frames…' : 'A video link is being read for this board (up to 60 minutes long, 300 MB)…'}
          {(videoRun?.stoppable ?? readingLink) && <Button size="sm" variant="ghost" icon={<Square className="h-3 w-3" />} onClick={() => void api.stopBoardVideo(name)}>Stop</Button>}
        </p>
      ) : busy === 'link' && <p className="mt-1.5 text-2xs text-ink-subtle">Capturing the page (up to 30 seconds)…</p>}
      {notice && <p role="status" className="mt-2 text-xs text-ink-subtle">{notice}</p>}
      {locked && <p className="mt-1.5 text-2xs text-ink-subtle">The chat is changing this style; the board can change once its reply has finished.</p>}
      {view?.problem && <Callout className="mt-3" tone="danger">{view.problem}</Callout>}
      {error && <p role="alert" className="mt-2 text-xs text-danger" data-selectable>{error}</p>}
      {view && view.refs.length === 0 && !view.problem && <p className="mt-3 text-xs text-ink-subtle">No references yet.</p>}
      {view && view.refs.length > 0 && (
        <ul className="mt-3 grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))' }} aria-label="References">
          {view.refs.map((ref) => (
            <li key={ref.id} className={cn('glass-tile rounded-xl p-1.5', ref.starred && 'ring-1 ring-accent/60')}>
              <div className="aspect-video overflow-hidden rounded-lg bg-black/30">
                {ref.file && <img src={localFileUrl(ref.file)} alt={ref.title ?? ref.source ?? 'Reference picture'} className="h-full w-full object-cover" />}
              </div>
              <p className="mt-1 truncate px-1 text-2xs text-ink-muted" title={[ref.title, ref.source].filter(Boolean).join('\n') || ref.name}>{ref.title ?? (ref.source ? hostOf(ref.source) : 'Picture')}</p>
              {ref.colours.length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1 px-1">{ref.colours.slice(0, 8).map((colour) => <Swatch key={colour.hex} hex={colour.hex} label={colour.role ?? colour.hex} />)}</div>
              )}
              {ref.fonts.length > 0 && <p className="mt-1 truncate px-1 text-2xs text-ink-subtle" title={ref.fonts.join(', ')}>{ref.fonts.join(' · ')}</p>}
              <div className="mt-1 flex justify-between gap-1">
                <Button size="sm" variant="ghost" iconOnly aria-pressed={ref.starred} aria-label={ref.starred ? 'Unstar' : 'Star for the image maker'}
                  icon={<Star className={cn('h-3.5 w-3.5', ref.starred && 'fill-current text-accent')} />} disabled={busy !== null || locked || (!ref.starred && starred >= STYLE_STARRED_MAX)}
                  onClick={() => void act(`star:${ref.id}`, () => api.starBoardRef(name, ref.id, !ref.starred))} />
                <Button size="sm" variant="ghost" iconOnly aria-label="Remove from the board" icon={<Trash2 className="h-3.5 w-3.5" />} disabled={busy !== null || locked}
                  onClick={() => void act(`remove:${ref.id}`, () => api.removeBoardRef(name, ref.id))} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  )
}

// ---- Motion kit -------------------------------------------------------------------------------------------

const PENDING_REASON: Record<StyleKitPending['reason'], string> = {
  changed: 'the style’s kit changed after this video started, so BridgeClip didn’t overwrite it',
  unknown: 'BridgeClip doesn’t know which kit this video started from, so it didn’t overwrite the style’s',
  busy: 'the Style workspace was changing the style at that moment',
  missing: 'its kit doesn’t have every piece the style has, so BridgeClip didn’t overwrite it'
}

export function StyleKitPanel({ name, locked, refresh, onChanged }: { name: string; locked: boolean; refresh: number; onChanged: () => void }): React.JSX.Element {
  const api = getApi().longform
  const [view, setView] = useState<StyleKitView | null>(null)
  const [video, setVideo] = useState('')
  const [confirm, setConfirm] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState('')

  useEffect(() => {
    api.styleKit(name).then((next) => {
      setView(next)
      setVideo((current) => (next.candidates.some((entry) => entry.videoId === current) ? current : next.candidates[0]?.videoId ?? ''))
    }, (err) => setError(errorMessage(err, 'Could not read the motion kit.')))
  }, [api, name, refresh])

  const act = async (label: string, call: () => Promise<StyleKitView>): Promise<void> => {
    setBusy(label)
    setError(null)
    try {
      setView(await call())
      setConfirm(null)
      onChanged()
    } catch (err) {
      setError(errorMessage(err, 'That did not work.'))
    } finally {
      setBusy(null)
    }
  }

  // Replacing a kit the style already has takes a second click, like going back to a version.
  const fill = (): void => {
    if (!view || !video) return
    if (view.hasKit && confirm !== 'fill') { setConfirm('fill'); return }
    void act('fill', () => api.fillStyleKit(name, video, view.hasKit))
  }
  const addVideo = (entry: StyleKitPending): void => {
    if (confirm !== `add:${entry.videoId}`) { setConfirm(`add:${entry.videoId}`); return }
    // The second click agrees to lose the pieces the callout names.
    void act(`add:${entry.videoId}`, () => api.addVideoKit(name, entry.videoId, entry.drops.length > 0))
  }

  const query = filter.trim().toLowerCase()
  const shown = (view?.pieces ?? []).filter((piece) => !query || `${piece.name} ${piece.use}`.toLowerCase().includes(query))
  const source = view?.hasKit ? view.candidates.find((entry) => entry.videoId === video) : undefined
  const options: SelectOption[] = (view?.candidates ?? []).map((entry) => ({ value: entry.videoId, label: entry.title, detail: `${entry.chapters} ${entry.chapters === 1 ? 'chapter' : 'chapters'}` }))

  return (
    <Panel>
      <PanelHeader title="Motion kit" description="Animated pieces the chapters share (kit/kit.js). A new chapter starts from it, and pieces it adds come back here." />
      {error && <p role="alert" className="mt-2 text-xs text-danger" data-selectable>{error}</p>}
      {view?.problem && <Callout className="mt-3" tone="danger">{view.problem}</Callout>}
      {view?.pending.map((entry) => (
        <Callout key={entry.videoId} className="mt-3" tone="warning"
          action={<Button size="sm" variant={confirm === `add:${entry.videoId}` ? (entry.drops.length ? 'danger' : 'primary') : 'secondary'} loading={busy === `add:${entry.videoId}`} disabled={busy !== null || locked} onBlur={() => setConfirm(null)} onClick={() => addVideo(entry)}>
            {confirm !== `add:${entry.videoId}` ? 'Use this video’s kit' : entry.drops.length ? `Replace and drop ${entry.drops.length} ${entry.drops.length === 1 ? 'piece' : 'pieces'}?` : 'Replace the style’s kit?'}
          </Button>}>
          {entry.title}{entry.chapter ? ` (${entry.chapter})` : ''} added kit pieces, but {PENDING_REASON[entry.reason]}.
          {entry.drops.length > 0 && (
            <span className="mt-1 block" data-selectable>
              Using it would drop {entry.drops.length} of the style’s pieces: <span className="font-mono">{entry.drops.slice(0, 12).map((piece) => `K.${piece}`).join(', ')}{entry.drops.length > 12 ? ', …' : ''}</span>. You can go back to the earlier version afterwards.
            </span>
          )}
          {entry.replaces.length > 0 && (
            <span className="mt-1 block" data-selectable>{replacesText(entry.replaces)} You can go back to the earlier version afterwards.</span>
          )}
          {entry.keeps.length > 0 && (
            <span className="mt-1 block" data-selectable>
              The style and this video both changed {entry.keeps.length === 1 ? 'a drawing file' : `${entry.keeps.length} drawing files`}: <span className="font-mono">{entry.keeps.slice(0, 6).join(', ')}{entry.keeps.length > 6 ? ', …' : ''}</span>. The style keeps its own, so check the new pieces before you use them.
            </span>
          )}
        </Callout>
      ))}

      {view && (
        options.length > 0 ? (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <div className="min-w-[220px] flex-1">
              <Select size="sm" aria-label="Video to fill the kit from" value={video} options={options} onChange={(value) => { setVideo(value); setConfirm(null) }} />
            </div>
            <Button size="sm" variant={confirm === 'fill' ? 'primary' : 'secondary'} icon={<Boxes className="h-3.5 w-3.5" />} loading={busy === 'fill'} disabled={busy !== null || locked || !video} onBlur={() => setConfirm(null)} onClick={fill}>
              {confirm === 'fill' ? 'Replace the style’s kit?' : view.hasKit ? 'Fill again from this video' : 'Fill kit from this video'}
            </Button>
          </div>
        ) : !view.hasKit && <p className="mt-3 text-xs text-ink-subtle">No video using this style has a chapter kit yet. The first chapters of a video with this style make one.</p>
      )}
      {source && (source.drops.length > 0 || source.replaces.length > 0) && (
        <p className="mt-2 text-xs text-warning" data-selectable>
          {source.drops.length > 0 && <>Filling again would drop {source.drops.length} of the style’s pieces: <span className="font-mono">{pieceList(source.drops)}</span>. </>}
          {source.replaces.length > 0 && replacesText(source.replaces)}
        </p>
      )}
      {locked && <p className="mt-1.5 text-2xs text-ink-subtle">The chat is changing this style; the kit can change once its reply has finished.</p>}

      {view?.hasKit && !view.problem && (
        <>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-ink-muted"><span className="font-mono tabular">{view.pieces.length}</span> {view.pieces.length === 1 ? 'piece' : 'pieces'}</p>
            {view.pieces.length > 8 && <TextInput inputSize="sm" className="w-48" aria-label="Find a kit piece" placeholder="Find a piece" value={filter} onChange={(event) => setFilter(event.target.value)} />}
          </div>
          <ul className="mt-2 grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))' }} aria-label="Kit pieces">
            {shown.map((piece) => (
              <li key={piece.name} className="glass-tile flex gap-2 rounded-xl p-2">
                {piece.preview && <img src={localFileUrl(piece.preview)} alt={`Preview of ${piece.name}`} className="h-12 w-16 shrink-0 rounded-md bg-black/30 object-contain" />}
                <span className="min-w-0">
                  <span className="block truncate font-mono text-xs text-ink">K.{piece.name}</span>
                  <span className="line-clamp-3 text-2xs leading-snug text-ink-muted" title={piece.use || undefined} data-selectable>{piece.use || 'Not described yet'}</span>
                  {piece.settings && <span className="mt-0.5 block truncate font-mono text-2xs text-ink-subtle" title={piece.settings}>({piece.settings})</span>}
                  {piece.addedIn && <span className="block truncate text-2xs text-ink-faint" title={piece.addedIn}>{piece.addedIn}</span>}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Panel>
  )
}

// ---- Apply to a video ---------------------------------------------------------------------------------------

/**
 * Apply this style to a video (Next plan, Phase 9): pick a video, read what goes out of date, confirm.
 * Nothing runs by itself; the person redoes the phases in the video when they want to.
 */
export function StyleApplyPanel({ name, locked }: { name: string; locked: boolean }): React.JSX.Element {
  const api = getApi().longform
  const [choices, setChoices] = useState<ApplyStyleChoice[] | null>(null)
  const [video, setVideo] = useState('')
  const [answered, setAnswered] = useState<AnsweredPreview | null>(null)
  const preview = answered?.style === name ? answered.preview : null
  const picked = useRef<ApplyQuestion>({ style: name, videoId: video })
  picked.current = { style: name, videoId: video }
  const [busy, setBusy] = useState<'check' | 'apply' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)

  useEffect(() => {
    api.applyStyleChoices(name).then((list) => {
      setChoices(list)
      setVideo((current) => (list.some((entry) => entry.videoId === current) ? current : ''))
    }, (err) => setError(errorMessage(err, 'Could not list the videos.')))
  }, [api, name])

  const options: SelectOption[] = (choices ?? []).map((entry) => ({ value: entry.videoId, label: entry.title, detail: entry.style === name ? 'uses this style' : `uses ${entry.style}` }))
  const run = async (step: 'check' | 'apply'): Promise<void> => {
    setBusy(step)
    setError(null)
    setDone(null)
    try {
      if (step === 'check') {
        const asked = { ...picked.current }
        const answer = await api.applyStylePreview(asked.style, asked.videoId)
        setAnswered(answerFor(asked, picked.current, answer))
      } else if (answered) {
        const { style, videoId } = answered
        const result = await api.applyStyleToVideo(style, videoId)
        setAnswered(null)
        setDone(`Applied to “${result.title}”. Open the video to redo what’s out of date when you’re ready.`)
        setChoices((list) => list?.map((entry) => (entry.videoId === result.videoId ? { ...entry, style } : entry)) ?? list)
      }
    } catch (err) {
      setError(errorMessage(err, step === 'check' ? 'Could not check that video.' : 'Could not apply the style.'))
    } finally {
      setBusy(null)
    }
  }
  // In table order: the phases before the chapters, the chapters, then Review and Ending.
  const after: string[] = preview?.phases.filter((label) => label === 'Review' || label === 'Ending') ?? []
  const lost = preview ? [...preview.phases.filter((label) => !after.includes(label)), ...(preview.chapters ? [`${preview.chapters} ${preview.chapters === 1 ? 'chapter' : 'chapters'}`] : []), ...after] : []

  return (
    <Panel>
      <PanelHeader title="Use in a video" description="Replace a started video’s copy of its style with this one. Its finished storyboard, images and chapters go out of date; nothing runs until you redo them." />
      {choices === null ? (error ? null : <p className="mt-3 text-xs text-ink-subtle">Loading…</p>) : options.length === 0 ? (
        <p className="mt-3 text-xs text-ink-subtle">No videos yet.</p>
      ) : (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <div className="min-w-[220px] flex-1">
            <Select size="sm" aria-label="Video to apply this style to" value={video} options={options} placeholder="Pick a video" disabled={busy !== null} onChange={(value) => { setVideo(value); setAnswered(null); setDone(null) }} />
          </div>
          <Button size="sm" variant="secondary" loading={busy === 'check'} disabled={busy !== null || locked || !video} onClick={() => void run('check')}>Check what changes</Button>
        </div>
      )}
      {preview && preview.refused && <Callout className="mt-3" tone="danger">{preview.refused}</Callout>}
      {preview && !preview.refused && (
        <Callout className="mt-3" tone="warning" title={`Apply ${name} to “${preview.title}”?`}
          action={<Button size="sm" variant="danger" loading={busy === 'apply'} disabled={busy !== null || locked} onClick={() => void run('apply')}>Apply to this video</Button>}>
          <span className="block" data-selectable>
            {lost.length ? <>Out of date afterwards: {lost.join(', ')}. Redoing them makes them again for this style: a new storyboard and images (image runs) and new chapters (Claude Code time).</> : 'Nothing finished in this video uses the style yet, so nothing goes out of date.'}
          </span>
          {preview.restarted.length > 0 && <span className="mt-1 block" data-selectable>Starts over, because its partial work is in the old style: {preview.restarted.join(', ')}.</span>}
          <span className="mt-1 block">{preview.keepsVoice ? 'Its own saved voice stays.' : preview.voiceSame ? 'The style’s voice is the same as this video’s, so the voice stays.' : 'The style’s voice comes too, so the voice is spoken again.'} The video’s old style copy is kept in .work/previous.</span>
          {preview.kitWaiting && <span className="mt-1 block">Motion-kit pieces this video’s chapters made aren’t in the style yet. They stay only with the old copy: add them to the style first (Motion kit) to keep them.</span>}
          {preview.currentStyle && preview.currentStyle !== name && <span className="mt-1 block">It uses {preview.currentStyle} now.</span>}
        </Callout>
      )}
      {done && <p role="status" className="mt-2 text-xs text-success" data-selectable>{done}</p>}
      {locked && <p className="mt-1.5 text-2xs text-ink-subtle">The chat is changing this style; it can be applied once its reply has finished.</p>}
      {error && <p role="alert" className="mt-2 text-xs text-danger" data-selectable>{error}</p>}
    </Panel>
  )
}

// ---- 3D look ------------------------------------------------------------------------------------------------

/** A palette role ("primary", or "deep.shadow" for its shadow colour) as its colour, when the palette has it. */
function roleHex(style: StyleSummary, ref: string): string | null {
  const [key, part] = ref.split('.')
  const colour = style.palette.find((entry) => entry.key === key)
  return colour ? (part === 'shadow' ? colour.shadow : colour.hex) : null
}

export function Style3dPanel({ style, version, locked, onChanged }: { style: StyleSummary; version: number; locked: boolean; onChanged: () => void }): React.JSX.Element {
  const api = getApi().longform
  const [busy, setBusy] = useState<'add' | 'test' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const look = style.look3d

  const act = async (label: 'add' | 'test', call: () => Promise<StyleSummary[]>): Promise<void> => {
    setBusy(label)
    setError(null)
    try {
      useStylesStore.getState().applyStyles(await call())
      // Adding a look is a version: the Versions panel reads them again.
      onChanged()
    } catch (err) {
      setError(errorMessage(err, 'That did not work.'))
    } finally {
      setBusy(null)
    }
  }

  return (
    <Panel>
      <PanelHeader
        title="3D look"
        description="Whether videos with this style may use a few flat cartoon 3D shots, and how they look."
        action={look
          ? <Button size="sm" icon={<Box className="h-3.5 w-3.5" />} loading={busy === 'test'} disabled={busy !== null || locked} onClick={() => void act('test', () => api.makeStyleTest3d(style.name))}>Make a 3D test</Button>
          : <Button size="sm" variant="primary" icon={<Box className="h-3.5 w-3.5" />} loading={busy === 'add'} disabled={busy !== null || locked || !style.palette.length} onClick={() => void act('add', () => api.addStyleLook3d(style.name))}>Add a 3D look</Button>}
      />
      {error && <p role="alert" className="mt-2 whitespace-pre-wrap text-xs text-danger" data-selectable>{error}</p>}
      {busy === 'test' && <p className="mt-2 text-2xs text-ink-subtle">Rendering a test scene with HyperFrames (usually under a minute; it needs the internet for Three.js)…</p>}
      {!look ? (
        <p className="mt-3 text-xs text-ink-subtle">No 3D look: videos made with this style have no 3D shots. Adding one uses the style’s own palette; change it later by asking the chat.</p>
      ) : (
        <div className="mt-3 grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
          <dl className="space-y-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <dt className="w-20 shrink-0 text-ink-subtle">Shading</dt>
              <dd className="flex gap-1" aria-label={`${look.shadeSteps.length} flat light steps`}>
                {look.shadeSteps.map((step, index) => <span key={index} className="h-4 w-6 rounded" style={{ background: `rgb(${step},${step},${step})` }} title={String(step)} />)}
              </dd>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <dt className="w-20 shrink-0 text-ink-subtle">Outline</dt>
              <dd className="flex items-center gap-2">
                {roleHex(style, look.outline.color) && <Swatch hex={roleHex(style, look.outline.color)!} label={look.outline.color} />}
                <span className="font-mono text-ink-muted">{look.outline.color} · {look.outline.width}</span>
              </dd>
            </div>
            {Object.entries(look.roles).filter(([, ref]) => ref).map(([part, ref]) => (
              <div key={part} className="flex flex-wrap items-center gap-2">
                <dt className="w-20 shrink-0 capitalize text-ink-subtle">{part}</dt>
                <dd className="flex items-center gap-2">
                  {roleHex(style, ref) && <Swatch hex={roleHex(style, ref)!} label={ref} />}
                  <span className="font-mono text-ink-muted">{ref}</span>
                </dd>
              </div>
            ))}
            <div className="flex flex-wrap gap-2">
              <dt className="w-20 shrink-0 text-ink-subtle">Limits</dt>
              <dd className="text-ink-muted">Up to {look.limits.shotsPerChapter} {look.limits.shotsPerChapter === 1 ? 'shot' : 'shots'} per chapter, {look.limits.maxSeconds} s each, {look.limits.maxBodies} bodies and {look.limits.maxPieces} small pieces</dd>
            </div>
          </dl>
          <div>
            <div className="aspect-video overflow-hidden rounded-xl bg-black/30">
              {style.test3d
                ? <MediaImage file={style.test3d} version={version} alt={`3D test of ${style.title}`} />
                : <div className="flex h-full items-center justify-center p-3 text-center text-xs text-ink-subtle">No 3D test yet. Make one to see the look.</div>}
            </div>
          </div>
        </div>
      )}
      {style.look3dProblems.length > 0 && (
        <Callout className="mt-3" tone="warning" title="The 3D look has problems">
          <ul className="list-disc space-y-0.5 pl-4">{style.look3dProblems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
        </Callout>
      )}
    </Panel>
  )
}

// ---- Versions -----------------------------------------------------------------------------------------------

export function StyleVersionsPanel({ name, locked, refresh, onChanged }: { name: string; locked: boolean; refresh: number; onChanged: () => void }): React.JSX.Element {
  const api = getApi().longform
  const [view, setView] = useState<StyleVersionsView | null>(null)
  const [confirm, setConfirm] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => { api.styleVersions(name).then(setView, (err) => setError(errorMessage(err, 'Could not read the versions.'))) }, [api, name, refresh])

  // Compare versions (Next plan, Phase 8): two versions' look side by side.
  const [pair, setPair] = useState<[number, number] | null>(null)
  const [looks, setLooks] = useState<StyleVersionLook[] | null>(null)
  useEffect(() => {
    let current = true
    setLooks(null)
    if (!pair) return
    Promise.all(pair.map((n) => api.styleVersionLook(name, n))).then((next) => { if (current) setLooks(next) }, (err) => { if (current) setError(errorMessage(err, 'Could not read those versions.')) })
    return () => { current = false }
  }, [api, name, pair, refresh])
  const versionOptions: SelectOption[] = (view?.versions ?? []).slice().reverse().map((version) => ({ value: String(version.n), label: version.n === 0 ? 'Start' : `v${version.n}`, detail: version.message.slice(0, 60) }))
  const startCompare = (): void => {
    if (!view || view.versions.length < 2) return
    const newest = view.versions[view.versions.length - 1].n
    setPair([view.versions[view.versions.length - 2].n, newest])
  }

  const restore = async (n: number): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      setView(await api.restoreStyleVersion(name, n))
      setConfirm(null)
      onChanged()
    } catch (err) {
      setError(errorMessage(err, 'Could not go back to that version.'))
      // A go-back that stopped partway changed files and versions: show them as they are now.
      onChanged()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Panel>
      <PanelHeader title="Versions" description="Each chat reply that changed files, newest first. Going back makes a new version, so it can be undone too."
        action={view && view.versions.length > 1 ? <Button size="sm" variant="ghost" icon={<Columns2 className="h-3.5 w-3.5" />} onClick={() => (pair ? setPair(null) : startCompare())}>{pair ? 'Close compare' : 'Compare two'}</Button> : undefined} />
      {error && <p role="alert" className="mt-2 text-xs text-danger" data-selectable>{error}</p>}
      {pair && (
        <div className="mt-3 space-y-3" role="group" aria-label="Compare versions">
          <div className="grid grid-cols-2 gap-2">
            <Select size="sm" aria-label="First version" value={String(pair[0])} options={versionOptions} onChange={(value) => setPair([Number(value), pair[1]])} />
            <Select size="sm" aria-label="Second version" value={String(pair[1])} options={versionOptions} onChange={(value) => setPair([pair[0], Number(value)])} />
          </div>
          {!looks ? <p className="text-xs text-ink-subtle">Reading both versions…</p> : (
            <div className="grid grid-cols-2 gap-3">
              {looks.map((look, index) => (
                <section key={index} aria-label={look.n === 0 ? 'Start' : `Version ${look.n}`} className="glass-tile min-w-0 space-y-2 rounded-xl p-2">
                  <p className="truncate text-xs"><span className="font-mono text-ink">{look.n === 0 ? 'Start' : `v${look.n}`}</span> <span className="text-ink-subtle">{look.message}</span></p>
                  <div className="aspect-video overflow-hidden rounded-lg bg-black/30">
                    {look.sample ? <MediaImage file={look.sample} alt={`Sample at ${look.n === 0 ? 'the start' : `v${look.n}`}`} /> : <div className="flex h-full items-center justify-center text-2xs text-ink-subtle">No sample</div>}
                  </div>
                  {!look.hasStyleJson && <p className="text-2xs text-warning">No style.json at this version.</p>}
                  <div className="flex flex-wrap gap-1" aria-label="Palette">{look.palette.map((colour) => <Swatch key={colour.key} hex={colour.hex} label={` ${colour.hex}`} />)}</div>
                  <ul className="space-y-0.5 text-2xs text-ink-muted" aria-label="Fonts">{look.fonts.map((font, index) => <li key={`${index}-${font.role}-${font.family}`} className="truncate"><span className="text-ink">{font.family}</span> · {font.role}</li>)}</ul>
                </section>
              ))}
            </div>
          )}
        </div>
      )}
      {view && view.versions.length <= 1 && <p className="mt-3 text-xs text-ink-subtle">No changes yet.</p>}
      {view && view.versions.length > 1 && (
        <ol className="mt-3 space-y-1.5" aria-label="Versions">
          {[...view.versions].reverse().map((version) => (
            <li key={version.n} className="glass-tile flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2">
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-mono text-ink">{version.n === 0 ? 'Start' : `v${version.n}`}</span>
                  {version.n === view.current && <Badge tone="success">Now</Badge>}
                  <span className="text-ink-subtle">{clockWithDate(version.at)}</span>
                </span>
                <span className="mt-0.5 block truncate text-xs text-ink-muted" title={version.message} data-selectable>{version.message}</span>
                {version.files.length > 0 && (
                  <span className="block truncate font-mono text-2xs text-ink-subtle" title={version.files.join('\n')}>{version.files.length} {version.files.length === 1 ? 'file' : 'files'}: {version.files.slice(0, 3).join(', ')}{version.files.length > 3 ? '…' : ''}</span>
                )}
              </span>
              {version.n !== view.current && (
                <Button size="sm" variant={confirm === version.n ? 'primary' : 'ghost'} icon={confirm === version.n ? <RotateCcw className="h-3.5 w-3.5" /> : <History className="h-3.5 w-3.5" />}
                  loading={busy && confirm === version.n} disabled={busy || locked} onBlur={() => setConfirm(null)}
                  onClick={() => { if (confirm !== version.n) { setConfirm(version.n); return } void restore(version.n) }}>
                  {confirm === version.n ? 'Go back to this?' : 'Go back to this version'}
                </Button>
              )}
            </li>
          ))}
        </ol>
      )}
    </Panel>
  )
}
