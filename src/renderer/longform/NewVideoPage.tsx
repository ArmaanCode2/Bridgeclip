import { useCallback, useEffect, useId, useMemo, useState } from 'react'
import { ChevronRight, ListChecks, Play, Settings } from 'lucide-react'
import { COSTLY_EFFORTS, LONGFORM_TASK_INFO, type LongformTaskChoice, type LongformTaskId } from '../../shared/longform'
import { lengthLabel, shortsSkillProblemOf, type NewVideoRequest, type RunMode, type VideoFormat } from '../../shared/longform-videos'
import { getApi } from '../lib/ipc'
import { cn, errorMessage } from '../lib/utils'
import { Page } from '../components/ui/Page'
import { PageHeader } from '../components/ui/PageHeader'
import { Panel } from '../components/ui/Panel'
import { Button } from '../components/ui/Button'
import { Callout } from '../components/ui/Callout'
import { Field, TextArea, TextInput } from '../components/ui/Field'
import { Segmented, onRadioKeyDown } from '../components/ui/Segmented'
import { Select, type SelectOption } from '../components/ui/Select'
import { SettingRow } from '../components/ui/SettingRow'
import { Switch } from '../components/ui/Switch'
import { TaskChoiceEditor } from './TaskChoiceEditor'
import { LENGTHS, isEmptyVideo, videoDraft, type NewVideoDraft } from './new-video-draft'
import { NEW_VIDEO_DRAFT, useDraftsStore } from './use-drafts-store'
import { useLongformStore } from './use-longform-store'
import { useVideosStore } from './use-videos-store'
import { useVoicesStore } from './use-voices-store'
import { useStylesStore } from './use-styles-store'

const NEW_STYLE = '__new__'
/** The style's own voice; saved voice names can't hold underscores. */
const STYLE_VOICE = '__style__'
const FORMATS: { value: VideoFormat; label: string }[] = [
  { value: 'landscape', label: '16:9 video' },
  { value: 'vertical', label: 'Vertical short' }
]
const TOPIC_MIN = 3
const TOPIC_MAX = 200

const RUN_MODES: { id: RunMode; title: string; sentence: string; icon: React.ReactNode }[] = [
  {
    id: 'one-go',
    title: 'Run in one go',
    sentence: 'Phases start one after another by themselves and wait through limits. They stop at each approval, unless you turn that off.',
    icon: <Play className="h-4 w-4" />
  },
  {
    id: 'phases',
    title: 'Divide in phases',
    sentence: 'Creating the video makes its folder and phase list and starts nothing. Every phase has its own Start button.',
    icon: <ListChecks className="h-4 w-4" />
  }
]

/** The folder name a new style is saved under: lowercase letters, digits and dashes, up to 40. */
function styleFolderName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '')
}

/** New video: a topic and a few choices, then one Create. The video opens in Projects. */
export function NewVideoPage({ onOpenVideo, onOpenSettings }: { onOpenVideo: (videoId: string) => void; onOpenSettings: () => void }): React.JSX.Element {
  const settings = useLongformStore((s) => s.settings)
  const claude = useLongformStore((s) => s.claude)
  const agy = useLongformStore((s) => s.agy)
  const loadError = useLongformStore((s) => s.loadError)
  const topicId = useId()
  const modelsId = useId()

  // The whole form is kept as it is filled in (BUG-209): a trip to Settings, or a crash, loses nothing.
  const kept = useDraftsStore((s) => s.drafts[NEW_VIDEO_DRAFT])
  const form = useMemo(() => videoDraft(kept), [kept])
  const change = useCallback((patch: Partial<NewVideoDraft>): void => {
    const { drafts, keep } = useDraftsStore.getState()
    const next = { ...videoDraft(drafts[NEW_VIDEO_DRAFT]), ...patch }
    keep(NEW_VIDEO_DRAFT, isEmptyVideo(next) ? undefined : next)
  }, [])
  const { topic, format, captions, minutes, audience, angle, notes, newStyleName, research, youtube, runMode, autonomous, style: styleChoice, models: edited } = form
  // Said once, when the page opens with something in it.
  const [restored, setRestored] = useState(() => !isEmptyVideo(form))
  const skill = useLongformStore((s) => s.skill)
  // The same rule main applies at Create and before each phase; shown only once the skill info has loaded.
  const shortsSkillProblem = format === 'vertical' && skill ? shortsSkillProblemOf(skill, captions) : null
  const [styles, setStyles] = useState<string[] | null>(null)
  const [stylesError, setStylesError] = useState<string | null>(null)
  const voices = useVoicesStore((s) => s.voices)
  const styleSummaries = useStylesStore((s) => s.styles)
  const [modelsOpen, setModelsOpen] = useState(false)

  const [touched, setTouched] = useState(false)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    // A style picked on the Styles page is chosen once, then forgotten there.
    const picked = useVideosStore.getState().newVideoStyle
    if (picked) change({ style: picked })
    useVideosStore.getState().setNewVideoStyle(null)
    void useLongformStore.getState().load()
    void useVoicesStore.getState().load()
    void useStylesStore.getState().load()
    let live = true
    getApi().longform.styles()
      .then((list) => { if (live) setStyles(list) })
      .catch((err) => { if (live) { setStyles([]); setStylesError(errorMessage(err, 'Could not read your styles.')) } })
    return () => { live = false }
  }, [change])

  // Models come from Settings; anything changed here belongs to this video only.
  const models = useMemo<Record<LongformTaskId, LongformTaskChoice> | null>(
    () => (settings ? { ...settings.tasks, ...edited } : null),
    [settings, edited]
  )
  const costly = models ? LONGFORM_TASK_INFO.filter((info) => COSTLY_EFFORTS.includes(models[info.id].effort)) : []

  /** The video still making a style: its characters and voice aren't there yet (BUG-221). */
  const madeBy = (name: string | null): string | null => styleSummaries?.find((style) => style.name === name)?.madeBy ?? null
  // A kept choice of a style deleted meanwhile counts as none.
  const chosen = styleChoice !== null && (styles === null || styleChoice === NEW_STYLE || styles.includes(styleChoice)) ? styleChoice : null
  const effectiveStyle = chosen ?? (styles === null ? null : styles.find((name) => madeBy(name) === null) ?? NEW_STYLE)
  const isNewStyle = effectiveStyle === NEW_STYLE
  const newFolder = styleFolderName(newStyleName)
  const styleOptions: SelectOption[] = [
    ...(styles ?? []).map((name) => {
      const maker = madeBy(name)
      return { value: name, label: name, ...(maker ? { detail: `being made by “${maker}”`, disabled: true } : {}) }
    }),
    { value: NEW_STYLE, label: 'New style…' }
  ]

  // Only voices with a clip and words can be copied into a video.
  const usableVoices = (voices ?? []).filter((voice) => voice.file && voice.text)
  const voiceOptions: SelectOption[] = [
    { value: STYLE_VOICE, label: 'The style’s voice', detail: isNewStyle ? 'Designed from the new style' : undefined },
    ...usableVoices.map((voice) => ({ value: voice.name, label: voice.title, detail: voice.kind === 'designed' ? 'Designed' : 'Copied from a file' }))
  ]
  const chosenVoice = form.voice !== null && usableVoices.some((voice) => voice.name === form.voice) ? form.voice : STYLE_VOICE
  const voiceAdvice = chosenVoice === STYLE_VOICE
    ? styleSummaries?.find((style) => style.name === effectiveStyle)?.voice.advice ?? null
    : usableVoices.find((voice) => voice.name === chosenVoice)?.advice ?? null

  const topicTrimmed = topic.trim()
  const topicError = touched && (topicTrimmed.length < TOPIC_MIN ? `Enter a topic of at least ${TOPIC_MIN} characters.` : topicTrimmed.length > TOPIC_MAX ? `Keep the topic to ${TOPIC_MAX} characters or fewer.` : null)
  const halfMade = !isNewStyle ? madeBy(effectiveStyle) : null
  const styleError = touched && isNewStyle
    ? (newFolder === '' ? 'Give the new style a name.' : (styles ?? []).includes(newFolder) ? 'A style with that name already exists. Choose it from the list.' : null)
    : null

  const create = async (): Promise<void> => {
    setTouched(true)
    setError(null)
    if (!models || effectiveStyle === null) return
    if (topicTrimmed.length < TOPIC_MIN || topicTrimmed.length > TOPIC_MAX) return
    if (halfMade !== null || (isNewStyle && (newFolder === '' || (styles ?? []).includes(newFolder)))) return
    const request: NewVideoRequest = {
      topic: topicTrimmed,
      targetMinutes: Number(minutes),
      ...(format === 'vertical' ? { format, captions } : {}),
      audience: audience.trim(),
      angle: angle.trim(),
      notes: notes.trim(),
      style: isNewStyle ? newFolder : effectiveStyle,
      newStyle: isNewStyle,
      voice: chosenVoice === STYLE_VOICE ? null : chosenVoice,
      researchMode: research,
      runMode,
      autonomous: runMode === 'one-go' && autonomous,
      youtube,
      models
    }
    setCreating(true)
    try {
      const detail = await getApi().longform.createVideo(request)
      // Used: the next video starts empty.
      useDraftsStore.getState().keep(NEW_VIDEO_DRAFT, undefined)
      const store = useVideosStore.getState()
      store.selectVideo(detail.id)
      store.applyDetail(detail)
      void store.loadVideos()
      onOpenVideo(detail.id)
    } catch (err) {
      setError(errorMessage(err, 'Could not create the video.'))
      setCreating(false)
    }
  }

  const needsSetup = error !== null && /storage folder|skill/i.test(error)

  return (
    <Page width="narrow">
      <PageHeader eyebrow="Long-form" title="New video" description="Start a 5–10 minute explainer, or a vertical short of up to 2 minutes, from a topic." />

      {restored && !isEmptyVideo(form) && (
        <Callout tone="info" className="mt-4" onDismiss={() => setRestored(false)}
          action={<Button size="sm" disabled={creating} onClick={() => { useDraftsStore.getState().keep(NEW_VIDEO_DRAFT, undefined); setRestored(false); setTouched(false) }}>Start empty</Button>}>
          This is what you filled in before. It is kept until you create the video.
        </Callout>
      )}

      <Panel className="mt-5 space-y-4">
        {loadError && !settings && (
          <Callout tone="danger" title="Could not load Long-form settings" action={<Button size="sm" onClick={() => void useLongformStore.getState().load()}>Try again</Button>}>
            {loadError}
          </Callout>
        )}
        <Field label="Topic" htmlFor={topicId} hint={`What the video is about, in a sentence. ${TOPIC_MIN}–${TOPIC_MAX} characters.`}>
          <TextInput
            id={topicId}
            value={topic}
            maxLength={TOPIC_MAX + 50}
            placeholder="For example: Why the Roman concrete in the Pantheon never cracked"
            aria-invalid={topicError ? true : undefined}
            aria-required
            disabled={creating}
            onChange={(event) => change({ topic: event.target.value })}
            className={cn(topicError && 'border-danger/60')}
          />
          {topicError && <p role="alert" className="text-xs text-danger">{topicError}</p>}
        </Field>

        <Field label="Frame" hint={format === 'vertical' ? '9:16, 1080×1920, for YouTube Shorts.' : '16:9, 1920×1080.'}>
          <div>
            <Segmented<VideoFormat>
              label="Frame"
              value={format}
              options={FORMATS}
              onChange={(value) => change({ format: value, minutes: LENGTHS[value].start })}
            />
          </div>
        </Field>
        {format === 'vertical' && (
          <SettingRow
            bare
            title="Captions"
            description="Burned into the short at the final export, word by word, in the style’s caption look. You can change this on the video’s page until the Review phase starts."
            control={<Switch label="Captions" checked={captions} disabled={creating} onChange={(value) => change({ captions: value })} />}
          />
        )}
        {shortsSkillProblem && (
          <Callout tone="warning" title="Shorts need the armaan-longform skill updated">
            {shortsSkillProblem} Update the skill when no video is running, then make the short.
          </Callout>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Length" hint={format === 'vertical' ? '30 seconds to 2 minutes.' : 'Minutes, 5 to 10.'}>
            <div>
              <Segmented
                label={format === 'vertical' ? 'Length' : 'Length in minutes'}
                value={minutes}
                options={LENGTHS[format].values.map((value) => ({ value, label: format === 'vertical' ? lengthLabel(Number(value)) : value }))}
                onChange={(value) => change({ minutes: value })}
              />
            </div>
          </Field>
          <Field label="Style" hint={stylesError ?? (halfMade !== null ? `This style is still being made by “${halfMade}”. Choose another, or wait for that video’s Style phase.` : 'The look of the video. A new style is made in the first phase.')}>
            <Select
              aria-label="Style"
              value={effectiveStyle ?? ''}
              options={styleOptions}
              placeholder={styles === null ? 'Loading styles…' : 'Choose a style'}
              disabled={creating || styles === null}
              onChange={(value) => change({ style: value })}
            />
          </Field>
        </div>

        {isNewStyle && (
          <Field label="New style name" hint={newFolder ? `Saved as ${newFolder}` : 'Letters, digits and dashes.'}>
            <TextInput
              aria-label="New style name"
              value={newStyleName}
              placeholder="For example: Warm paper"
              maxLength={60}
              disabled={creating}
              aria-invalid={styleError ? true : undefined}
              onChange={(event) => change({ newStyleName: event.target.value })}
              className={cn(styleError && 'border-danger/60')}
            />
            {styleError && <p role="alert" className="text-xs text-danger">{styleError}</p>}
          </Field>
        )}

        <Field label="Voice" hint={chosenVoice === STYLE_VOICE ? 'The narrator of the style. Make and save voices on Styles → Voices.' : 'A copy of this saved voice reads this video only. To give a style a voice, use its page.'}>
          <Select
            aria-label="Voice"
            value={chosenVoice}
            options={voiceOptions}
            disabled={creating}
            onChange={(value) => change({ voice: value === STYLE_VOICE ? null : value })}
          />
          {voiceAdvice && <Callout tone="warning" className="mt-2">{voiceAdvice}</Callout>}
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Audience" hint="Optional">
            <TextInput aria-label="Audience" value={audience} placeholder="Who is watching" disabled={creating} onChange={(event) => change({ audience: event.target.value })} />
          </Field>
          <Field label="Angle" hint="Optional">
            <TextInput aria-label="Angle" value={angle} placeholder="The take or the question" disabled={creating} onChange={(event) => change({ angle: event.target.value })} />
          </Field>
        </div>

        <Field label="Notes" hint="Optional. Anything the researcher and writer should know.">
          <TextArea aria-label="Notes" rows={2} value={notes} disabled={creating} onChange={(event) => change({ notes: event.target.value })} />
        </Field>

        <Field label="Research" hint="With My own report or Both, attach the report on the video’s Research row after you create it. Research waits until you press Start.">
          <div>
            <Segmented<NewVideoRequest['researchMode']>
              label="Research"
              value={research}
              onChange={(value) => change({ research: value })}
              options={[{ value: 'auto', label: 'Automatic' }, { value: 'imported', label: 'My own report' }, { value: 'both', label: 'Both' }]}
            />
          </div>
        </Field>

        <SettingRow
          title="YouTube files"
          description="Title, description, tags and a thumbnail brief, made at the end."
          control={<Switch label="YouTube files" checked={youtube} disabled={creating} onChange={(value) => change({ youtube: value })} />}
        />

        <div className="space-y-2">
          <p id="lf-run-mode-label" className="text-sm font-medium text-ink">How should it run?</p>
          <div role="radiogroup" aria-labelledby="lf-run-mode-label" className="grid gap-2 sm:grid-cols-2">
            {RUN_MODES.map((mode) => {
              const selected = runMode === mode.id
              return (
                <button
                  key={mode.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  tabIndex={selected ? 0 : -1}
                  disabled={creating}
                  onKeyDown={onRadioKeyDown}
                  onClick={() => change({ runMode: mode.id })}
                  className={cn('glass-tile glass-tile-hover rounded-2xl p-3 text-left', selected && 'glass-selected')}
                >
                  <span className="flex items-center gap-2 text-sm font-medium text-ink">
                    <span className={cn('shrink-0', selected ? 'text-accent' : 'text-ink-subtle')}>{mode.icon}</span>
                    {mode.title}
                  </span>
                  <span className="mt-1 block text-xs leading-relaxed text-ink-muted">{mode.sentence}</span>
                </button>
              )
            })}
          </div>
          {runMode === 'one-go' && (
            <SettingRow
              title="Don't stop for approvals"
              description="Each phase is approved for you and the next one starts. You can still stop at any time."
              control={<Switch label="Don't stop for approvals" checked={autonomous} disabled={creating} onChange={(value) => change({ autonomous: value })} />}
            />
          )}
        </div>

        <div>
          <button
            type="button"
            aria-expanded={modelsOpen}
            aria-controls={modelsId}
            onClick={() => {
              const next = !modelsOpen
              setModelsOpen(next)
              if (next) { void useLongformStore.getState().loadAgy() }
            }}
            className="-ml-1.5 inline-flex h-7 items-center gap-1.5 rounded-full px-2 text-sm font-medium text-ink transition-colors hover:bg-white/[0.06]"
          >
            <ChevronRight className={cn('h-4 w-4 text-ink-subtle transition-transform duration-200', modelsOpen && 'rotate-90')} />
            Models and effort for this video
          </button>
          <p className="ml-6 mt-0.5 text-xs text-ink-subtle">Filled in from Long-form Settings. Changes here apply to this video only.</p>
          {modelsOpen && (
            <div id={modelsId} className="mt-2 space-y-2">
              {!models && <p className="text-xs text-ink-subtle">Loading Long-form settings…</p>}
              {models && LONGFORM_TASK_INFO.map((info) => (
                <TaskChoiceEditor
                  key={info.id}
                  info={info}
                  choice={models[info.id]}
                  models={agy?.models ?? []}
                  claude={claude}
                  agy={agy}
                  factcheckClash={info.id === 'factcheck' && models.script.provider === models.factcheck.provider && models.script.model === models.factcheck.model}
                  onSave={async (next) => { change({ models: { ...videoDraft(useDraftsStore.getState().drafts[NEW_VIDEO_DRAFT]).models, [info.id]: next } }); return null }}
                />
              ))}
            </div>
          )}
        </div>

        <div className="border-t border-white/[0.06] pt-3">
          <p className="text-xs text-ink-subtle">Effort is medium unless you change it. xhigh is costly.</p>
          {costly.length > 0 && (
            <p className="mt-1 text-xs text-warning">
              {costly.map((info) => info.label).join(', ')} {costly.length === 1 ? 'is' : 'are'} set high enough to use a lot of your Claude usage.
            </p>
          )}
        </div>

        {error && (
          <Callout
            tone="danger"
            title="Could not create the video"
            action={needsSetup ? <Button size="sm" icon={<Settings className="h-3.5 w-3.5" />} onClick={onOpenSettings}>Open Long-form Settings</Button> : undefined}
            onDismiss={() => setError(null)}
          >
            {error}
          </Callout>
        )}

        <div className="flex items-center justify-end gap-3">
          {!models && <span className="text-xs text-ink-subtle">Loading settings…</span>}
          <Button variant="primary" loading={creating} disabled={!models || effectiveStyle === null} onClick={() => void create()}>
            {creating ? 'Creating…' : 'Create video'}
          </Button>
        </div>
      </Panel>
    </Page>
  )
}
