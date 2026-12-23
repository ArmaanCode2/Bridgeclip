import { JEV_DEFAULTS, JEV_FEATURE_DEFAULTS } from '../../shared/jev-settings'
import { DEFAULT_AGY_PLAN_MODEL, DEFAULT_CLAUDE_PLAN_EFFORT, DEFAULT_CLAUDE_PLAN_MODEL, DEFAULT_GEMINI_DECISION_MODEL, DEFAULT_GEMINI_MODEL, DEFAULT_GEMINI_TRANSCRIPTION_MODEL, GEMINI_DECISION_CHOICE_IDS, DEFAULT_LOCAL_WHISPER_MODEL, DEFAULT_OPENAI_COMPATIBLE_TIMEOUT, describeGaps, metadataWriterGap, setupGaps, type SetupGap } from '../../shared/providers'
import { DEFAULT_SCREEN_FRAMING, DEFAULT_WEBCAM_LOCATION, DEFAULT_WEBCAM_POSITION } from '../../shared/framing'
import { DEFAULT_VIDEO_ENCODER } from '../../shared/video-encoder'
import { create } from 'zustand'
import { errorMessage } from '../lib/utils'
import { getApi } from '../lib/ipc'
import type { ClipSettings, ModelPresetInput, ToolStatus } from '../../preload/index'

interface SettingsState extends ClipSettings {
  loaded: boolean
  saving: boolean
  toolStatus: ToolStatus | null
  checkingTools: boolean
  toolError: string | null
  load: () => Promise<void>
  /**
   * Saves a change. A function receives the settings as they are once earlier saves have landed, so a
   * change that depends on current values (like moving to a model that fits) is never based on a stale read.
   */
  save: (settings: SettingsPatch) => Promise<void>
  replaceApiKey: (key: 'openrouterApiKey' | 'zernioApiKey' | 'geminiApiKey' | 'openaiCompatibleApiKey' | 'transcriptionEndpointApiKey', value: string) => Promise<void>
  /** Creates or edits a saved model card, in the save queue. Rejects with main's reason. */
  saveModelPreset: (input: ModelPresetInput) => Promise<void>
  /** Counts the keys set or removed on saved model cards: a test result is about the key it used (BUG-250). */
  presetKeySaves: number
  deleteModelPreset: (id: string) => Promise<void>
  checkTools: () => Promise<void>
}

export type SettingsPatch = Partial<ClipSettings> | ((current: ClipSettings) => Partial<ClipSettings>)

// Queue writes so each partial update merges with the last successful save.
let saveQueue: Promise<void> = Promise.resolve()
let pendingSaves = 0
let latestToolCheck = 0
let busyToolChecks = 0
/** How long after a check the PC was too busy for it is done again: each is work for that PC too, so less and less often. */
export const toolsAgainAfter = (busyInARow: number): number => [60_000, 5 * 60_000][busyInARow - 1] ?? 15 * 60_000

const REQUIRED_TOOLS = ['python', 'pythonDeps', 'ffmpeg', 'ffprobe', 'ytdlp', 'engine', 'bridgeRunner'] as const
export type RequiredTool = typeof REQUIRED_TOOLS[number]

/** The tools that are missing, and whether others could not be checked because the PC is too busy (BUG-253). */
export function toolProblems(status: ToolStatus | null): { missing: RequiredTool[]; busy: boolean } {
  const failed = status ? REQUIRED_TOOLS.filter((tool) => !status[tool]) : []
  const missing = failed.filter((tool) => !status?.tooBusy?.includes(tool))
  return { missing, busy: failed.length > missing.length }
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  openrouterConfigured: false,
  zernioConfigured: false,
  geminiConfigured: false,
  openaiCompatibleConfigured: false,
  aiProvider: 'openrouter',
  geminiModel: DEFAULT_GEMINI_MODEL,
  modelPresets: [],
  activeModelPreset: '',
  openaiCompatibleUrl: '',
  openaiCompatibleModel: '',
  openaiCompatibleVision: 'off',
  openaiCompatibleTimeout: DEFAULT_OPENAI_COMPATIBLE_TIMEOUT,
  claudePlanModel: DEFAULT_CLAUDE_PLAN_MODEL,
  claudePlanEffort: DEFAULT_CLAUDE_PLAN_EFFORT,
  claudePlanVision: 'off',
  agyPlanModel: DEFAULT_AGY_PLAN_MODEL,
  transcriptionSource: 'cloud',
  transcriptionEndpointUrl: '',
  transcriptionEndpointModel: '',
  transcriptionEndpointConfigured: false,
  geminiTranscriptionModel: DEFAULT_GEMINI_TRANSCRIPTION_MODEL,
  geminiTranscriptionRpm: '',
  geminiTranscriptionTpm: '',
  geminiTranscriptionRpd: '',
  geminiDecisionReview: 'off',
  geminiDecisionModel: DEFAULT_GEMINI_DECISION_MODEL,
  geminiDecisionRpm: '',
  geminiDecisionTpm: '',
  geminiDecisionRpd: '',
  unreadableKeys: [],
  localWhisperMode: 'builtin',
  localWhisperUrl: '',
  localWhisperModel: DEFAULT_LOCAL_WHISPER_MODEL,
  localWhisperDevice: 'auto',
  localWhisperLanguage: 'auto',
  webcamPosition: DEFAULT_WEBCAM_POSITION,
  webcamLocation: DEFAULT_WEBCAM_LOCATION,
  screenFraming: DEFAULT_SCREEN_FRAMING,
  videoEncoder: DEFAULT_VIDEO_ENCODER,
  clipJudge: 'on',
  chatMomentChecks: 'on',
  listenForReactions: 'on',
  ...JEV_DEFAULTS,
  ...JEV_FEATURE_DEFAULTS,
  outputDirectory: '',
  pythonPath: 'python3',
  customVocabulary: '',
  loaded: false,
  saving: false,
  toolStatus: null,
  checkingTools: false,
  toolError: null,

  load: async () => {
    const settings = await getApi().settings.load()
    set({ ...pickSettings(settings), loaded: true })
  },

  save: (updates) => {
    // An object is copied now; a function is called when its turn in the queue comes.
    const snapshot = typeof updates === 'function' ? null : { ...updates }
    pendingSaves += 1
    set({ saving: true })
    const task = saveQueue.then(async () => {
      const current = pickSettings(get())
      const patch = typeof updates === 'function' ? updates(current) : snapshot
      const merged: ClipSettings = { ...current, ...patch }
      const saved = await getApi().settings.save(merged)
      set({ ...pickSettings(saved), loaded: true })
    })
    saveQueue = task.catch(() => {})
    return task.finally(() => {
      pendingSaves -= 1
      set({ saving: pendingSaves > 0 })
    })
  },

  replaceApiKey: (key, value) => queued(set, () => getApi().settings.replaceApiKey(key, value)),
  presetKeySaves: 0,
  saveModelPreset: async (input) => {
    await queued(set, () => getApi().settings.saveModelPreset(input))
    if (input.apiKey !== null) set((state) => ({ presetKeySaves: state.presetKeySaves + 1 }))
  },
  deleteModelPreset: (id) => queued(set, () => getApi().settings.deleteModelPreset(id)),

  checkTools: async () => {
    const request = ++latestToolCheck
    set({ checkingTools: true, toolError: null })
    try {
      const status = await getApi().system.checkTools()
      if (request === latestToolCheck) {
        set({ toolStatus: status })
        // Nothing is known about the tools whose check ran out of time, so it is done again by itself.
        busyToolChecks = toolProblems(status).busy ? busyToolChecks + 1 : 0
        if (busyToolChecks) {
          const again = setTimeout(() => { if (request === latestToolCheck) void useSettingsStore.getState().checkTools() }, toolsAgainAfter(busyToolChecks)) as unknown as { unref?: () => void }
          again.unref?.()
        }
      }
    } catch (err) {
      if (request === latestToolCheck) {
        set({ toolStatus: null, toolError: errorMessage(err, 'Could not check required tools. Try again in Settings.') })
      }
    } finally {
      if (request === latestToolCheck) set({ checkingTools: false })
    }
  }
}))

/**
 * Runs a settings change that main applies on its own (a key or a saved model) in the same queue as
 * other saves, so a save waiting in the queue cannot write over it, and takes main's settings back.
 */
function queued(set: (state: Partial<SettingsState>) => void, change: () => Promise<ClipSettings>): Promise<void> {
  pendingSaves += 1
  set({ saving: true })
  const task = saveQueue.then(async () => {
    const saved = await change()
    set({ ...pickSettings(saved), loaded: true })
  })
  saveQueue = task.catch(() => {})
  return task.finally(() => {
    pendingSaves -= 1
    set({ saving: pendingSaves > 0 })
  })
}

function pickSettings(s: ClipSettings): ClipSettings {
  return {
    jevThreshold: s.jevThreshold ?? JEV_DEFAULTS.jevThreshold,
    jevSelfContainedThreshold: s.jevSelfContainedThreshold ?? JEV_DEFAULTS.jevSelfContainedThreshold,
    jevFaithfulToSourceThreshold: s.jevFaithfulToSourceThreshold ?? JEV_DEFAULTS.jevFaithfulToSourceThreshold,
    jevTitleSupportedThreshold: s.jevTitleSupportedThreshold ?? JEV_DEFAULTS.jevTitleSupportedThreshold,
    jevSponsorThreshold: s.jevSponsorThreshold ?? JEV_DEFAULTS.jevSponsorThreshold,
    jevEvidenceThreshold: s.jevEvidenceThreshold ?? JEV_DEFAULTS.jevEvidenceThreshold,
    jevCutThreshold: s.jevCutThreshold ?? JEV_DEFAULTS.jevCutThreshold,
    openrouterConfigured: s.openrouterConfigured,
    zernioConfigured: s.zernioConfigured,
    geminiConfigured: s.geminiConfigured,
    openaiCompatibleConfigured: s.openaiCompatibleConfigured,
    aiProvider: s.aiProvider ?? 'openrouter',
    geminiModel: s.geminiModel ?? DEFAULT_GEMINI_MODEL,
    modelPresets: s.modelPresets ?? [],
    activeModelPreset: s.activeModelPreset ?? '',
    openaiCompatibleUrl: s.openaiCompatibleUrl ?? '',
    openaiCompatibleModel: s.openaiCompatibleModel ?? '',
    openaiCompatibleVision: s.openaiCompatibleVision ?? 'off',
    openaiCompatibleTimeout: s.openaiCompatibleTimeout ?? DEFAULT_OPENAI_COMPATIBLE_TIMEOUT,
    claudePlanModel: s.claudePlanModel ?? DEFAULT_CLAUDE_PLAN_MODEL,
    claudePlanEffort: s.claudePlanEffort ?? DEFAULT_CLAUDE_PLAN_EFFORT,
    claudePlanVision: s.claudePlanVision ?? 'off',
    agyPlanModel: s.agyPlanModel ?? DEFAULT_AGY_PLAN_MODEL,
    transcriptionSource: s.transcriptionSource ?? 'cloud',
    transcriptionEndpointUrl: s.transcriptionEndpointUrl ?? '',
    transcriptionEndpointModel: s.transcriptionEndpointModel ?? '',
    transcriptionEndpointConfigured: s.transcriptionEndpointConfigured ?? false,
    geminiTranscriptionModel: s.geminiTranscriptionModel || DEFAULT_GEMINI_TRANSCRIPTION_MODEL,
    geminiTranscriptionRpm: s.geminiTranscriptionRpm ?? '',
    geminiTranscriptionTpm: s.geminiTranscriptionTpm ?? '',
    geminiTranscriptionRpd: s.geminiTranscriptionRpd ?? '',
    geminiDecisionReview: s.geminiDecisionReview === 'on' ? 'on' : 'off',
    geminiDecisionModel: (GEMINI_DECISION_CHOICE_IDS as readonly string[]).includes(s.geminiDecisionModel) ? s.geminiDecisionModel : DEFAULT_GEMINI_DECISION_MODEL,
    geminiDecisionRpm: s.geminiDecisionRpm ?? '',
    geminiDecisionTpm: s.geminiDecisionTpm ?? '',
    geminiDecisionRpd: s.geminiDecisionRpd ?? '',
    unreadableKeys: Array.isArray(s.unreadableKeys) ? s.unreadableKeys.filter((name): name is string => typeof name === 'string') : [],
    localWhisperMode: s.localWhisperMode ?? 'builtin',
    localWhisperUrl: s.localWhisperUrl ?? '',
    localWhisperModel: s.localWhisperModel ?? DEFAULT_LOCAL_WHISPER_MODEL,
    localWhisperDevice: s.localWhisperDevice ?? 'auto',
    localWhisperLanguage: s.localWhisperLanguage ?? 'auto',
    webcamPosition: s.webcamPosition ?? DEFAULT_WEBCAM_POSITION,
    webcamLocation: s.webcamLocation ?? DEFAULT_WEBCAM_LOCATION,
    screenFraming: s.screenFraming ?? DEFAULT_SCREEN_FRAMING,
    videoEncoder: s.videoEncoder ?? DEFAULT_VIDEO_ENCODER,
    clipJudge: s.clipJudge ?? 'on',
    chatMomentChecks: s.chatMomentChecks ?? 'on',
    listenForReactions: s.listenForReactions ?? 'on',
    jevEnabled: s.jevEnabled ?? JEV_FEATURE_DEFAULTS.jevEnabled,
    jevVisualContext: s.jevVisualContext ?? JEV_FEATURE_DEFAULTS.jevVisualContext,
    sourceContextWebResearch: s.sourceContextWebResearch ?? JEV_FEATURE_DEFAULTS.sourceContextWebResearch,
    outputDirectory: s.outputDirectory,
    pythonPath: s.pythonPath,
    customVocabulary: s.customVocabulary
  }
}

export type SetupState = {
  ready: boolean
  /** Short names of what is still missing ("OpenRouter key"), for labels. */
  missingKeys: string[]
  /** The same gaps with a plain sentence each, for the setup card and the blocked message. */
  gaps: SetupGap[]
  /** "Add OpenRouter key", or "Finish setup" when several things are missing. */
  summary: string
  toolsOk: boolean | null
}

/** Whether a clip job can start: the chosen AI provider and transcription are set up and, once the
 *  system check has run, every required tool found. */
export function useSetupState(): SetupState {
  const aiProvider = useSettingsStore((s) => s.aiProvider)
  const openrouterConfigured = useSettingsStore((s) => s.openrouterConfigured)
  const geminiConfigured = useSettingsStore((s) => s.geminiConfigured)
  const openaiCompatibleUrl = useSettingsStore((s) => s.openaiCompatibleUrl)
  const openaiCompatibleModel = useSettingsStore((s) => s.openaiCompatibleModel)
  const transcriptionSource = useSettingsStore((s) => s.transcriptionSource)
  const localWhisperMode = useSettingsStore((s) => s.localWhisperMode)
  const localWhisperUrl = useSettingsStore((s) => s.localWhisperUrl)
  const transcriptionEndpointUrl = useSettingsStore((s) => s.transcriptionEndpointUrl)
  const transcriptionEndpointModel = useSettingsStore((s) => s.transcriptionEndpointModel)
  const geminiDecisionReview = useSettingsStore((s) => s.geminiDecisionReview)
  const tools = useSettingsStore((s) => s.toolStatus)
  const toolError = useSettingsStore((s) => s.toolError)
  const checkingTools = useSettingsStore((s) => s.checkingTools)

  const gaps = setupGaps({
    aiProvider, openrouterConfigured, geminiConfigured, openaiCompatibleUrl, openaiCompatibleModel,
    transcriptionSource, localWhisperMode, localWhisperUrl, transcriptionEndpointUrl, transcriptionEndpointModel,
    geminiDecisionReview
  })
  const { missing, busy } = toolProblems(tools)
  const toolsOk = toolError || missing.length > 0 ? false : tools && !busy ? true : null
  return {
    // A PC too busy for the check doesn't hold up Create: starting a job checks the engine again (BUG-253).
    ready: gaps.length === 0 && ((toolsOk === true && !checkingTools) || (toolsOk === null && busy)),
    missingKeys: gaps.map((gap) => gap.label),
    gaps,
    summary: describeGaps(gaps),
    toolsOk
  }
}

/** Why titles and captions cannot be written right now, or null. Main checks the same rule. */
export function useMetadataWriterGap(): string | null {
  return useSettingsStore((s) => metadataWriterGap({
    aiProvider: s.aiProvider, openrouterConfigured: s.openrouterConfigured, geminiConfigured: s.geminiConfigured,
    openaiCompatibleUrl: s.openaiCompatibleUrl, openaiCompatibleModel: s.openaiCompatibleModel,
    transcriptionSource: s.transcriptionSource, localWhisperMode: s.localWhisperMode, localWhisperUrl: s.localWhisperUrl,
    transcriptionEndpointUrl: s.transcriptionEndpointUrl, transcriptionEndpointModel: s.transcriptionEndpointModel
  }))
}

/** Resolves once every settings write queued so far has finished, so a check that reads
 *  saved settings (Test connection) sees what the person just typed. */
export function whenSettingsSaved(): Promise<void> {
  return saveQueue
}
