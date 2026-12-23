import { useEffect, useRef, useState } from 'react'
import { FileAudio, RefreshCw, Scissors, Settings, Sparkles, Square, Volume2 } from 'lucide-react'
import type { QwenCheck } from '../../shared/longform'
import { DEFAULT_DESIGN_TEXT, DEFAULT_TEST_SENTENCE, VOICE_LIMITS, type VoiceKind, type VoiceLabDraft } from '../../shared/longform-voices'
import { getApi } from '../lib/ipc'
import { cn, errorMessage, localFileUrl } from '../lib/utils'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { Checkbox } from '../components/ui/Checkbox'
import { Field, TextArea, TextInput } from '../components/ui/Field'
import { Segmented } from '../components/ui/Segmented'
import { lengthLabel } from './look-shared'
import { elapsed } from './format'
import { useNow } from './use-now'
import { useVoicesStore } from './use-voices-store'

const DESCRIPTION_EXAMPLE = 'A warm, clear woman in her thirties with a light British accent. Calm and curious, like a teacher telling a story to a friend. Natural pace, never theatrical.'
const SEED = 7
const PERMISSION = 'This is my voice, or I have permission to use it.'

const round = (value: number): number => Math.round(value * 10) / 10

/** Make a voice: design one from a description, or copy one from a recording, then test and save it. */
export function VoiceLab({ onOpenSettings }: { onOpenSettings: () => void }): React.JSX.Element {
  const lab = useVoicesStore((s) => s.lab)
  const draft = lab?.draft ?? null
  const busy = lab?.busy ?? null
  const [mode, setMode] = useState<VoiceKind>('designed')
  const [qwen, setQwen] = useState<QwenCheck | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [description, setDescription] = useState('')
  const [designText, setDesignText] = useState(DEFAULT_DESIGN_TEXT)
  const now = useNow(busy !== null)

  useEffect(() => {
    getApi().longform.qwenCheck().then(setQwen, () => setQwen(null))
  }, [])
  // The draft decides the mode: a voice being copied shows the copy steps.
  useEffect(() => { if (draft) setMode(draft.kind) }, [draft?.kind])

  /** Every lab call answers with the lab's state; a refusal is shown here. */
  const call = (action: () => Promise<unknown>, fallback: string): void => {
    setError(null)
    action().then(
      (state) => { if (state && typeof state === 'object' && 'busy' in state) useVoicesStore.getState().applyLab(state as NonNullable<typeof lab>) },
      (err) => setError(errorMessage(err, fallback))
    )
  }

  const design = (seed: number, words = designText, describe = description): void => {
    call(() => getApi().longform.designVoice({ description: describe, text: words, seed }), 'Could not start designing the voice.')
  }

  const discard = (): void => call(() => getApi().longform.discardVoiceDraft(), 'Could not discard the voice.')

  const canDesign = description.trim().length >= 10 && designText.trim().length >= 10
  /** Why the other way can't be picked now, or undefined when it can. */
  const switchBlock = (kind: VoiceKind): string | undefined => {
    if (busy) return 'Wait for the voice lab to finish'
    if (draft && draft.kind !== kind) return 'Save or discard the voice you are making first'
    return undefined
  }

  return (
    <Panel>
      <PanelHeader
        title="Make a voice"
        description="Design a narrator from a description, or copy a voice from your own recording. Everything runs on this PC."
        action={
          <Segmented<VoiceKind>
            label="How to make the voice"
            size="sm"
            value={mode}
            onChange={(next) => { if (!draft || next === draft.kind) setMode(next) }}
            options={[
              { value: 'designed', label: 'Design', disabled: switchBlock('designed') },
              { value: 'copied', label: 'Copy from a file', disabled: switchBlock('copied') }
            ]}
          />
        }
      />

      <div className="mt-3 space-y-3">
        {qwen && !qwen.ok && (
          <Callout tone="warning" title="Qwen3-TTS isn’t set up" action={<Button size="sm" icon={<Settings className="h-3.5 w-3.5" />} onClick={onOpenSettings}>Open Settings</Button>}>
            {qwen.detail} Designing and testing a voice need it.
          </Callout>
        )}
        {error && <Callout tone="danger" onDismiss={() => setError(null)}>{error}</Callout>}
        {lab?.error && <Callout tone="danger" title="The last step failed">{lab.error}</Callout>}

        {busy && (
          <div role="status" className="glass-tile flex flex-wrap items-center gap-3 rounded-xl px-3 py-2">
            <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" aria-hidden />
            <span className="min-w-0 flex-1 text-sm text-ink" data-selectable>{busy.label}</span>
            <span className="font-mono text-xs tabular text-ink-subtle">{elapsed(Math.max(0, now - Date.parse(busy.startedAt)))}</span>
            <Button size="sm" icon={<Square className="h-3 w-3" />} onClick={() => call(() => getApi().longform.stopVoiceLab(), 'Could not stop.')}>Stop</Button>
          </div>
        )}

        {mode === 'designed' && (!draft || draft.kind === 'designed') && (
          <div className="space-y-3">
            <Field label="Description" hint="How the narrator sounds: age, accent, tone, pace. VoiceDesign reads this.">
              <TextArea
                aria-label="Voice description"
                rows={3}
                value={description}
                maxLength={VOICE_LIMITS.description}
                placeholder={DESCRIPTION_EXAMPLE}
                disabled={busy !== null}
                onChange={(event) => setDescription(event.target.value)}
              />
            </Field>
            <Field label="Words to say" hint="About 30 to 40 words make a 10 to 15 second clip. They are saved with the voice.">
              <TextArea
                aria-label="Words to say"
                rows={3}
                value={designText}
                maxLength={VOICE_LIMITS.text}
                disabled={busy !== null}
                onChange={(event) => setDesignText(event.target.value)}
              />
            </Field>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="primary"
                icon={<Sparkles className="h-3.5 w-3.5" />}
                disabled={busy !== null || !canDesign || qwen?.ok === false}
                tooltip={!canDesign ? 'Write a description and the words, at least 10 characters each' : undefined}
                onClick={() => design(SEED)}
              >
                {draft?.clip ? 'Design a new voice' : 'Design voice'}
              </Button>
              <span className="text-xs text-ink-subtle">About 5 minutes on the CPU.</span>
            </div>
          </div>
        )}

        {mode === 'copied' && <CopySteps draft={draft} busy={busy !== null} onCall={call} />}

        {draft?.clip && <ClipSteps key={draft.clip.file} draft={draft} busy={busy !== null} qwenReady={qwen?.ok !== false} onCall={call} onRedesign={(seed) => design(seed, draft.said ?? draft.text, draft.description ?? description)} onDiscard={discard} />}
        {draft && !draft.clip && !busy && (
          <div className="flex justify-end">
            <Button size="sm" variant="ghost" onClick={discard}>Start over</Button>
          </div>
        )}
      </div>
    </Panel>
  )
}

type Call = (action: () => Promise<unknown>, fallback: string) => void

/** Copy from a file: pick it, play it, and choose the part to cut. */
function CopySteps({ draft, busy, onCall }: { draft: VoiceLabDraft | null; busy: boolean; onCall: Call }): React.JSX.Element {
  const source = draft?.kind === 'copied' ? draft.source : null
  const playerRef = useRef<HTMLAudioElement>(null)
  const [start, setStart] = useState('0')
  const [end, setEnd] = useState('15')

  // A new file starts with its first 15 seconds chosen.
  useEffect(() => {
    if (!source) return
    setStart(String(draft?.cut?.start ?? 0))
    setEnd(String(draft?.cut?.end ?? round(Math.min(15, source.decodedSeconds))))
  }, [source?.file])

  const pick = (): void => onCall(() => getApi().longform.openVoiceFile(), 'Could not open the file.')
  const startValue = Number(start)
  const endValue = Number(end)
  const length = endValue - startValue
  const valid = source !== null && Number.isFinite(startValue) && Number.isFinite(endValue) && startValue >= 0
    && endValue <= source.decodedSeconds + 0.05 && length >= VOICE_LIMITS.minCut && length <= VOICE_LIMITS.maxCut
  const fromPlayer = (set: (value: string) => void): void => {
    const time = playerRef.current?.currentTime
    if (typeof time === 'number' && Number.isFinite(time)) set(String(round(time)))
  }

  if (!source) {
    return (
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" icon={<FileAudio className="h-3.5 w-3.5" />} disabled={busy} onClick={pick}>Choose a recording…</Button>
          <span className="text-xs text-ink-subtle">WAV, MP3, M4A, FLAC, OGG, or a video file.</span>
        </div>
        <p className="text-xs leading-relaxed text-ink-muted">Pick a clean part with one person speaking and no music. Only copy a voice that is yours, or that you have permission to use.</p>
      </div>
    )
  }

  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <p className="flex flex-wrap items-baseline gap-x-3 text-xs text-ink-subtle">
          <span className="truncate text-sm text-ink" title={source.name}>{source.name}</span>
          <span className="font-mono tabular">{lengthLabel(source.seconds)}</span>
        </p>
        <audio ref={playerRef} controls preload="metadata" src={localFileUrl(source.file)} aria-label="The whole recording" className="h-9 w-full" />
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <Field label="Start (seconds)">
          <div className="flex items-center gap-1.5">
            <TextInput aria-label="Start in seconds" type="number" min={0} step={0.1} value={start} disabled={busy} inputSize="sm" className="w-24" onChange={(event) => setStart(event.target.value)} />
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => fromPlayer(setStart)}>From player</Button>
          </div>
        </Field>
        <Field label="End (seconds)">
          <div className="flex items-center gap-1.5">
            <TextInput aria-label="End in seconds" type="number" min={0} step={0.1} value={end} disabled={busy} inputSize="sm" className="w-24" onChange={(event) => setEnd(event.target.value)} />
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => fromPlayer(setEnd)}>From player</Button>
          </div>
        </Field>
        <Button
          variant="primary"
          icon={<Scissors className="h-3.5 w-3.5" />}
          disabled={busy || !valid}
          tooltip={!valid ? `Choose ${VOICE_LIMITS.minCut} to ${VOICE_LIMITS.maxCut} seconds inside the recording` : undefined}
          onClick={() => onCall(() => getApi().longform.cutVoiceClip(startValue, endValue), 'Could not cut the part.')}
        >
          Use this part
        </Button>
      </div>
      <p className="text-xs text-ink-subtle">
        {Number.isFinite(length) && length > 0 ? <><span className="font-mono tabular text-ink-muted">{round(length)} s</span> chosen. </> : null}
        {VOICE_LIMITS.bestLow} to {Math.floor(VOICE_LIMITS.bestHigh)} seconds of clear speech copies best. Whisper then writes down the words.
      </p>
      <Button size="sm" variant="ghost" disabled={busy} onClick={pick}>Choose another recording…</Button>
    </div>
  )
}

/** The clip that was made: its words, a test sentence, and saving it. */
function ClipSteps({ draft, busy, qwenReady, onCall, onRedesign, onDiscard }: {
  draft: VoiceLabDraft
  busy: boolean
  qwenReady: boolean
  onCall: Call
  onRedesign: (seed: number) => void
  onDiscard: () => void
}): React.JSX.Element {
  const clip = draft.clip!
  // What was typed for this very clip stays while another page is open (BUG-241).
  const [words, setWordsHere] = useState(() => {
    const typed = useVoicesStore.getState().clipWords
    return typed?.file === clip.file ? typed.text : draft.text
  })
  const setWords = (text: string): void => {
    setWordsHere(text)
    useVoicesStore.setState({ clipWords: { file: clip.file, text } })
  }
  const [sentence, setSentence] = useState(DEFAULT_TEST_SENTENCE)
  const [title, setTitle] = useState('')
  const [permission, setPermission] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  // Whisper's words arrive after the clip; take them unless the user already typed.
  useEffect(() => { setWordsHere((current) => (current.trim() ? current : draft.text)) }, [draft.text])

  const copied = draft.kind === 'copied'
  const testStale = draft.test !== null && draft.test.text !== words.replace(/\s+/g, ' ').trim()
  const canSave = !busy && words.trim().length > 0 && title.trim().length > 0 && (!copied || permission)

  const save = (): void => {
    setSaving(true)
    setSaveError(null)
    getApi().longform.saveVoice({ title, text: words, permission }).then(
      ({ state, list }) => {
        const store = useVoicesStore.getState()
        store.applyVoices(list)
        store.applyLab(state)
      },
      (err) => setSaveError(errorMessage(err, 'Could not save the voice.'))
    ).finally(() => setSaving(false))
  }

  return (
    <div className="space-y-3 border-t border-white/[0.06] pt-3">
      <div className="space-y-1">
        <p className="text-xs text-ink-subtle">
          {copied ? 'The part that was cut' : `The designed clip, seed ${draft.seed ?? SEED}`} · <span className="font-mono tabular">{lengthLabel(clip.seconds)}</span>
          {draft.match !== null && <> · Whisper heard <span className="font-mono tabular text-ink-muted">{Math.round(draft.match * 100)}%</span> of the words</>}
        </p>
        <audio controls preload="metadata" src={localFileUrl(clip.file)} aria-label="The new voice clip" className="h-9 w-full" />
      </div>
      {draft.notes.length > 0 && (
        <ul className="space-y-0.5 text-xs text-warning">
          {draft.notes.map((note) => <li key={note} data-selectable>{note}</li>)}
        </ul>
      )}
      {!copied && (
        <Button size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} disabled={busy || !qwenReady} onClick={() => onRedesign((draft.seed ?? SEED) + 1)}>
          Try another take
        </Button>
      )}

      <Field label="Words in the clip" hint="They must match the clip word for word: the Base model copies the voice from the clip and these words together.">
        <TextArea aria-label="Words in the clip" rows={3} value={words} maxLength={VOICE_LIMITS.text} disabled={busy} onChange={(event) => setWords(event.target.value)} />
      </Field>

      <div className="space-y-2">
        <Field label="Test sentence" hint="The Base model, which reads every paragraph of a video, says this in the new voice. About 2 minutes.">
          <div className="flex flex-wrap items-center gap-2">
            <TextInput aria-label="Test sentence" value={sentence} maxLength={VOICE_LIMITS.sentence} disabled={busy} className="min-w-0 flex-1" onChange={(event) => setSentence(event.target.value)} />
            <Button
              icon={<Volume2 className="h-3.5 w-3.5" />}
              disabled={busy || !qwenReady || !words.trim() || sentence.trim().length < 3}
              onClick={() => onCall(() => getApi().longform.testVoice({ text: words, sentence }), 'Could not start the test.')}
            >
              Test
            </Button>
          </div>
        </Field>
        {draft.test && (
          <div className="space-y-1">
            <audio controls preload="metadata" src={localFileUrl(draft.test.file)} aria-label="Test sentence in the new voice" className="h-9 w-full" />
            {testStale && <p className="text-xs text-ink-subtle">The words changed since this test, so it won’t be saved with the voice. Test again to keep one.</p>}
          </div>
        )}
      </div>

      <div className="space-y-2 border-t border-white/[0.06] pt-3">
        <Field label="Name">
          <TextInput aria-label="Voice name" value={title} maxLength={VOICE_LIMITS.title} placeholder="Warm British narrator" disabled={busy || saving} onChange={(event) => setTitle(event.target.value)} />
        </Field>
        {copied && (
          <div className="flex items-start gap-2.5">
            <Checkbox checked={permission} onChange={setPermission} label={PERMISSION} disabled={busy || saving} className="mt-px" />
            {/* The text is a mouse target only, so the control stays one tab stop. */}
            <span
              aria-hidden
              onClick={() => { if (!busy && !saving) setPermission(!permission) }}
              className={cn('select-none text-sm', busy || saving ? 'cursor-not-allowed text-ink-subtle' : 'cursor-pointer text-ink')}
            >
              {PERMISSION}
            </span>
          </div>
        )}
        {saveError && <Callout tone="danger" onDismiss={() => setSaveError(null)}>{saveError}</Callout>}
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" loading={saving} disabled={!canSave} onClick={save}>Save voice</Button>
          <Button variant="ghost" disabled={busy || saving} onClick={onDiscard}>Discard</Button>
        </div>
      </div>
    </div>
  )
}
