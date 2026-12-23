import { JEV_DEFAULTS, JEV_FEATURE_DEFAULTS, type JevThresholdSettings } from '../shared/jev-settings'
import { GEMINI_USAGE_LOG_FILE, limitNumber } from '../shared/gemini-day'
import {
  AGY_PLAN_MODEL_ID, AI_PROVIDERS, CLAUDE_PLAN_EFFORTS, CLAUDE_PLAN_MODELS, DEFAULT_AGY_PLAN_MODEL, DEFAULT_CLAUDE_PLAN_EFFORT, DEFAULT_CLAUDE_PLAN_MODEL, DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_DECISION_MODEL, DEFAULT_GEMINI_TRANSCRIPTION_MODEL, DEFAULT_LOCAL_WHISPER_MODEL, GEMINI_DECISION_CHOICE_IDS, DEFAULT_OPENAI_COMPATIBLE_TIMEOUT, LOCAL_WHISPER_MODES,
  MAX_MODEL_PRESETS, OPENAI_COMPATIBLE_TIMEOUTS, TRANSCRIPTION_SOURCES,
  aiProviderChange, aiReady, checkEndpointUrl, checkLocalWhisperUrl, isBuiltinWhisperModel, isSafeModelName, modelPresetName, providerReadsImages,
  type AiProvider, type ClaudePlanEffort, type ClaudePlanModel, type LocalWhisperMode, type ModelPreset, type OpenaiCompatibleTimeout, type PublicModelPreset, type TranscriptionSource
} from '../shared/providers'
import { LOCAL_WHISPER_DEVICES, LOCAL_WHISPER_LANGUAGE_CODES, type LocalWhisperDevice, type LocalWhisperLanguage } from '../shared/whisper-models'
import { DEFAULT_SCREEN_FRAMING, DEFAULT_WEBCAM_LOCATION, DEFAULT_WEBCAM_POSITION, SCREEN_FRAMINGS, WEBCAM_LOCATIONS, WEBCAM_POSITIONS, type ScreenFraming, type WebcamLocation, type WebcamPosition } from '../shared/framing'
import { DEFAULT_VIDEO_ENCODER, VIDEO_ENCODERS, type VideoEncoder } from '../shared/video-encoder'
import { app, safeStorage } from 'electron'
import { closeSync, constants, copyFileSync, existsSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { basename, dirname, isAbsolute, join } from 'path'
import { randomUUID } from 'crypto'
import { logger } from './logger'

/**
 * BridgeClip is bring-your-own-key: every provider call is made from this
 * machine with the user's own keys. Keys are encrypted with the OS keychain
 * (safeStorage) when it is available.
 */
export type { AiProvider, LocalWhisperDevice, LocalWhisperLanguage, LocalWhisperMode, ScreenFraming, TranscriptionSource, VideoEncoder, WebcamLocation, WebcamPosition }

export interface AppSettings extends JevThresholdSettings {
  openrouterApiKey: string
  /** Optional: connects social accounts for posting. Used only by the main process, never sent to the engine. */
  zernioApiKey: string
  /** AI provider selection: OpenRouter, Gemini, or custom OpenAI-compatible endpoint. */
  aiProvider: AiProvider
  geminiApiKey: string
  geminiModel: string
  /** Saved OpenAI-compatible models, shown as cards in Settings; at most MAX_MODEL_PRESETS. */
  modelPresets: StoredModelPreset[]
  /** The saved model that plans clips when the provider is OpenAI-compatible; '' when none is chosen. */
  activeModelPreset: string
  /**
   * The chosen saved model's endpoint, URL, key, model, image reading and wait. Filled from
   * `activeModelPreset` whenever settings are normalized (empty when none is chosen), so every
   * reader (the engine, job checks, Test connection, titles and captions) keeps using these.
   * Saving them directly changes nothing; edit the saved model instead.
   */
  openaiCompatibleUrl: string
  openaiCompatibleApiKey: string
  openaiCompatibleModel: string
  /** 'on' sends video frames to the OpenAI-compatible model for smart framing. Off unless the model can read images. */
  openaiCompatibleVision: string
  /** Minutes to wait for the OpenAI-compatible endpoint to answer one request. */
  openaiCompatibleTimeout: OpenaiCompatibleTimeout
  /** The model and effort that plan clips on the person's Claude plan. */
  claudePlanModel: ClaudePlanModel
  claudePlanEffort: ClaudePlanEffort
  /** 'on' sends video frames to the Claude plan. */
  claudePlanVision: string
  /** The agy model that plans clips on the person's Google plan: an id `agy models` lists, its thinking level included. */
  agyPlanModel: string
  /** Speech-to-text source: Cloud (OpenRouter), the person's own endpoint, Gemini, or Local Whisper. */
  transcriptionSource: TranscriptionSource
  /** Your endpoint: an OpenAI-compatible /audio/transcriptions service. The key may be empty (a self-hosted one may need none). */
  transcriptionEndpointUrl: string
  transcriptionEndpointApiKey: string
  transcriptionEndpointModel: string
  /** Gemini under Speech to text: the transcription model. It uses geminiApiKey, the same key as the Gemini AI provider. */
  geminiTranscriptionModel: string
  /** The person's Gemini transcription limits: requests and tokens per minute, requests per day. Whole numbers as text; empty is no limit. */
  geminiTranscriptionRpm: string
  geminiTranscriptionTpm: string
  geminiTranscriptionRpd: string
  /** 'on': Gemini Decision reviews every run's clips, with the Gemini key: after Jev where Jev runs, alone otherwise. */
  geminiDecisionReview: string
  /** Which Gemini Decision model reviews: 'gemini-decision-1', 'gemini-decision-2', or 'both' (Decision 2, then Decision 1 when
   *  its day is used, then no review). */
  geminiDecisionModel: string
  /** The person's Gemini Decision limits, as for transcription (each model's requests are counted on their own against them). */
  geminiDecisionRpm: string
  geminiDecisionTpm: string
  geminiDecisionRpd: string
  /** Built-in runs Whisper inside the engine's Python; server calls an OpenAI-compatible /audio/transcriptions URL. */
  localWhisperMode: LocalWhisperMode
  /** Only used in server mode. Empty means not configured. */
  localWhisperUrl: string
  localWhisperModel: string
  /** Built-in Whisper only. Auto tries the GPU and falls back to the CPU; CPU never touches CUDA; GPU fails loudly. */
  localWhisperDevice: LocalWhisperDevice
  /** Spoken language for local Whisper: a Whisper language code, or "auto" to detect it. */
  localWhisperLanguage: LocalWhisperLanguage
  /** Smart framing: the webcam panel above or below a shared screen. */
  webcamPosition: WebcamPosition
  /** Smart framing: where the webcam sits in the source videos. Auto finds it; a place means only a face there is the webcam. */
  webcamLocation: WebcamLocation
  /** Smart framing: a screen with no webcam fills the frame (cropped) or shows whole over a blur. */
  screenFraming: ScreenFraming
  /** Exports on Windows and Linux: x264 on the CPU, or NVENC on an NVIDIA GPU (falls back to the CPU). */
  videoEncoder: VideoEncoder
  /** 'on': automatic picks offer more candidates and a second AI request scores each one blind before ranking. */
  clipJudge: string
  chatMomentChecks: string
  listenForReactions: string
  /** Opt-in beta: Jev review of automatic clips via the existing OpenRouter key. Review & edit always uses Jev. */
  jevEnabled: string
  /** Additional OpenRouter frame observations, explicitly opt-in. */
  jevVisualContext: string
  /** Opt-in beta: web research of public sources before transcription. */
  sourceContextWebResearch: string
  outputDirectory: string
  pythonPath: string
  /** Names and jargon the speech-to-text should spell correctly, one per line. */
  customVocabulary: string
}

/** A saved model with its key, as main holds it. The key never leaves main. */
export interface StoredModelPreset extends ModelPreset {
  apiKey: string
}

export type ApiKeyName = 'openrouterApiKey' | 'zernioApiKey' | 'geminiApiKey' | 'openaiCompatibleApiKey' | 'transcriptionEndpointApiKey'
/** The Gemini limit and review settings, saved and shown alike. */
export const GEMINI_LIMIT_KEYS = ['geminiTranscriptionRpm', 'geminiTranscriptionTpm', 'geminiTranscriptionRpd', 'geminiDecisionReview', 'geminiDecisionModel', 'geminiDecisionRpm', 'geminiDecisionTpm', 'geminiDecisionRpd'] as const
export type GeminiLimitKey = (typeof GEMINI_LIMIT_KEYS)[number]
export type PublicSettings = Pick<AppSettings, 'outputDirectory' | 'pythonPath' | 'customVocabulary' | 'jevEnabled' | 'jevVisualContext' | 'sourceContextWebResearch' | 'aiProvider' | 'claudePlanModel' | 'claudePlanEffort' | 'claudePlanVision' | 'agyPlanModel' | 'geminiModel' | 'openaiCompatibleUrl' | 'openaiCompatibleModel' | 'openaiCompatibleVision' | 'openaiCompatibleTimeout' | 'transcriptionSource' | 'transcriptionEndpointUrl' | 'transcriptionEndpointModel' | 'geminiTranscriptionModel' | GeminiLimitKey | 'localWhisperMode' | 'localWhisperUrl' | 'localWhisperModel' | 'localWhisperDevice' | 'localWhisperLanguage' | 'webcamPosition' | 'webcamLocation' | 'screenFraming' | 'videoEncoder' | 'clipJudge' | 'chatMomentChecks' | 'listenForReactions' | keyof JevThresholdSettings> & {
  openrouterConfigured: boolean
  zernioConfigured: boolean
  geminiConfigured: boolean
  openaiCompatibleConfigured: boolean
  transcriptionEndpointConfigured: boolean
  /** Saved models without their keys. */
  modelPresets: PublicModelPreset[]
  activeModelPreset: string
  /** Saved keys this computer could not decrypt, by name. They load as empty until entered again (BUG-009). */
  unreadableKeys: string[]
}

const SECRET_KEYS = ['openrouterApiKey', 'zernioApiKey', 'geminiApiKey', 'openaiCompatibleApiKey', 'transcriptionEndpointApiKey'] as const
type SecretKey = (typeof SECRET_KEYS)[number]
const SECRET_LABELS: Record<SecretKey, string> = {
  openrouterApiKey: 'OpenRouter', zernioApiKey: 'Zernio', geminiApiKey: 'Gemini',
  openaiCompatibleApiKey: 'Your endpoint', transcriptionEndpointApiKey: 'Transcription endpoint'
}

/**
 * Saved keys the last load could not decrypt, with the value the file holds, by key name (a saved
 * model's key is `preset:<id>`). The Windows profile or keychain they were encrypted under may be
 * gone (another PC, a restored backup, a password reset) or only locked. They load as empty so the
 * rest of BridgeClip works, and their saved value is written back unchanged until the person enters
 * or removes that key (BUG-009).
 */
const unreadable = new Map<string, PersistedSecret>()

/** decodeSecret, except that a key this computer cannot decrypt loads as empty and is remembered. */
function readSecret(name: string, value: unknown): { value: string; legacy: boolean } {
  try {
    return decodeSecret(value)
  } catch {
    unreadable.set(name, value as PersistedSecret)
    return { value: '', legacy: false }
  }
}

/** encodeSecret, except that an unreadable key nobody replaced keeps its saved value. */
function keptSecret(name: string, value: string): PersistedSecret {
  const saved = unreadable.get(name)
  return !value && saved !== undefined ? saved : encodeSecret(value)
}

const DEFAULT_SETTINGS: AppSettings = {
  ...JEV_DEFAULTS,
  ...JEV_FEATURE_DEFAULTS,
  openrouterApiKey: '',
  zernioApiKey: '',
  aiProvider: 'openrouter',
  geminiApiKey: '',
  geminiModel: DEFAULT_GEMINI_MODEL,
  modelPresets: [],
  activeModelPreset: '',
  openaiCompatibleUrl: '',
  openaiCompatibleApiKey: '',
  openaiCompatibleModel: '',
  openaiCompatibleVision: 'off',
  openaiCompatibleTimeout: DEFAULT_OPENAI_COMPATIBLE_TIMEOUT,
  claudePlanModel: DEFAULT_CLAUDE_PLAN_MODEL,
  claudePlanEffort: DEFAULT_CLAUDE_PLAN_EFFORT,
  claudePlanVision: 'off',
  agyPlanModel: DEFAULT_AGY_PLAN_MODEL,
  transcriptionSource: 'cloud',
  transcriptionEndpointUrl: '',
  transcriptionEndpointApiKey: '',
  transcriptionEndpointModel: '',
  geminiTranscriptionModel: DEFAULT_GEMINI_TRANSCRIPTION_MODEL,
  geminiTranscriptionRpm: '',
  geminiTranscriptionTpm: '',
  geminiTranscriptionRpd: '',
  geminiDecisionReview: 'off',
  geminiDecisionModel: DEFAULT_GEMINI_DECISION_MODEL,
  geminiDecisionRpm: '',
  geminiDecisionTpm: '',
  geminiDecisionRpd: '',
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
  outputDirectory: join(app.getPath('home'), 'BridgeClip'),
  pythonPath: process.platform === 'win32' ? 'python' : 'python3',
  customVocabulary: ''
}

/** Where clips go until another folder is chosen; made by the first job. */
export const DEFAULT_OUTPUT_DIRECTORY = DEFAULT_SETTINGS.outputDirectory

/** 15: the Google plan's model and effort. 14: the Claude plan's model, effort and image switch. 13: saved models (modelPresets); the endpoint fields are filled from the chosen one. */
const SETTINGS_VERSION = 15
/**
 * Versions 9-11 (pre-release builds of this feature) saved Jev review and web
 * research as on by default, and older versions drop the fields entirely, so a
 * saved "on" before this version is not an opt-in. Those files load both as off.
 */
const OPT_IN_BETA_VERSION = 12
const SWITCHES = ['off', 'on']

export type PersistedSecret = { scheme: 'safeStorage' | 'base64'; value: string } | ''

interface PersistedModelPreset extends ModelPreset {
  apiKey: PersistedSecret
}

interface PersistedSettings extends JevThresholdSettings {
  version: number
  openrouterApiKey: PersistedSecret
  zernioApiKey: PersistedSecret
  aiProvider?: string
  geminiApiKey?: PersistedSecret
  geminiModel?: string
  modelPresets?: PersistedModelPreset[]
  activeModelPreset?: string
  /** Still written (the chosen saved model), so an older BridgeClip keeps that one model. */
  openaiCompatibleUrl?: string
  openaiCompatibleApiKey?: PersistedSecret
  openaiCompatibleModel?: string
  openaiCompatibleVision?: string
  claudePlanModel?: string
  claudePlanEffort?: string
  claudePlanVision?: string
  agyPlanModel?: string
  openaiCompatibleTimeout?: string
  transcriptionSource?: string
  transcriptionEndpointUrl?: string
  transcriptionEndpointApiKey?: PersistedSecret
  transcriptionEndpointModel?: string
  geminiTranscriptionModel?: string
  geminiTranscriptionRpm?: string
  geminiTranscriptionTpm?: string
  geminiTranscriptionRpd?: string
  geminiDecisionReview?: string
  geminiDecisionModel?: string
  geminiDecisionRpm?: string
  geminiDecisionTpm?: string
  geminiDecisionRpd?: string
  localWhisperMode?: string
  localWhisperUrl?: string
  localWhisperModel?: string
  localWhisperDevice?: string
  localWhisperLanguage?: string
  webcamPosition?: string
  webcamLocation?: string
  screenFraming?: string
  videoEncoder?: string
  clipJudge?: string
  chatMomentChecks?: string
  listenForReactions?: string
  jevEnabled: string
  jevVisualContext: string
  sourceContextWebResearch: string
  outputDirectory: string
  pythonPath: string
  customVocabulary?: string
}

function ensureDir(dir: string): string {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  return dir
}

export function getSettingsPath(): string {
  return join(ensureDir(app.getPath('userData')), 'settings.json')
}

/** Why the settings file can't be loaded, for the start screen; null when it loads (BUG-009). */
export function settingsFileProblem(): { path: string; problem: string } | null {
  try {
    loadSettings()
    return null
  } catch (error) {
    const cause = error instanceof Error ? error.cause : null
    const code = (cause as NodeJS.ErrnoException | null)?.code
    const problem = cause instanceof SyntaxError ? 'BridgeClip’s settings file is damaged: it is not valid JSON.'
      : code === 'EACCES' || code === 'EPERM' ? 'BridgeClip isn’t allowed to read its settings file. Check the file’s permissions.'
        : code === 'EBUSY' ? 'Another program has BridgeClip’s settings file open. Close it, then choose Retry.'
          : `BridgeClip couldn’t read its settings file${cause instanceof Error && cause.message ? ` (${cause.message.slice(0, 200)})` : ''}.`
    return { path: getSettingsPath(), problem }
  }
}

/**
 * Renames a settings file that can't be loaded, next to where it was, so BridgeClip starts with
 * default settings. Nothing is deleted. Refused while the file loads (BUG-009).
 */
export function setAsideSettingsFile(): string {
  if (!settingsFileProblem()) throw new Error('The settings file loads, so there is nothing to reset.')
  const path = getSettingsPath()
  const aside = join(dirname(path), `settings.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  renameSync(path, aside)
  return aside
}

/** A provider choice or switch that must be one of `allowed`. A missing value takes the default. */
function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T, label: string): T {
  if (value === undefined) return fallback
  if (!allowed.includes(value as T)) throw new Error(`Invalid ${label}`)
  return value as T
}

/** The URL of a Whisper server, which must be on this computer or a private network. */
function whisperServerUrl(value: string | undefined): string {
  const checked = checkLocalWhisperUrl(value ?? '')
  if (!checked.ok) throw new Error(`Whisper server URL: ${checked.error}`)
  return checked.url
}

/** A provider URL (https outside this computer and your own network); empty means not configured. */
function endpointUrl(value: string | undefined, label: string): string {
  const checked = checkEndpointUrl(value ?? '')
  if (!checked.ok) throw new Error(`${label}: ${checked.error}`)
  return checked.url
}

/** A rate limit as typed: empty (no limit) or a whole number from 1. */
function rateLimit(value: string | undefined, label: string): string {
  const trimmed = (value ?? '').trim()
  if (!trimmed) return ''
  if (!/^\d{1,9}$/.test(trimmed) || Number(trimmed) < 1) throw new Error(`${label} must be a whole number from 1, or empty for no limit.`)
  return String(Number(trimmed))
}

/** A model name. `fallback` applies only to a missing or blank value. */
function modelName(value: string | undefined, fallback: string, label: string): string {
  const trimmed = (value ?? '').trim()
  if (!trimmed) return fallback
  if (!isSafeModelName(trimmed)) throw new Error(`${label} can only contain letters, numbers and . _ : / @ + -`)
  return trimmed
}

/** An agy model id, as `agy models` prints them. A missing value takes the default. */
function agyPlanModel(value: string | undefined): string {
  if (value === undefined) return DEFAULT_SETTINGS.agyPlanModel
  if (!AGY_PLAN_MODEL_ID.test(value)) throw new Error('Invalid Google plan model')
  return value
}

function whisperModel(value: string | undefined, mode: LocalWhisperMode): string {
  const trimmed = (value ?? '').trim()
  if (!trimmed) return DEFAULT_LOCAL_WHISPER_MODEL
  if (mode === 'builtin') {
    if (!isBuiltinWhisperModel(trimmed)) throw new Error('Choose one of the built-in Whisper models.')
    return trimmed
  }
  if (!isSafeModelName(trimmed)) throw new Error('Whisper model can only contain letters, numbers and . _ : / @ + -')
  return trimmed
}

const MODEL_PRESET_ID = /^[A-Za-z0-9-]{1,64}$/
/** The id a file's single pre-version-13 endpoint gets as its card; fixed, so it is stable if the file cannot be rewritten. */
const MIGRATED_PRESET_ID = 'saved-endpoint'

/** A valid saved model, or null. `apiKey` must already be decrypted. */
function checkedModelPreset(raw: unknown): StoredModelPreset | null {
  if (!raw || typeof raw !== 'object') return null
  const p = raw as Record<string, unknown>
  const text = (value: unknown, max = 8192): string | null =>
    typeof value === 'string' && value.length <= max && !value.includes('\0') ? value : null
  const id = text(p.id, 64)
  const url = checkEndpointUrl(text(p.url) ?? '')
  const model = (text(p.model, 400) ?? '').trim()
  const vision = p.vision === 'on' || p.vision === 'off' ? p.vision : null
  const timeout = OPENAI_COMPATIBLE_TIMEOUTS.find((minutes) => minutes === p.timeout)
  if (!id || !MODEL_PRESET_ID.test(id) || !url.ok || !url.url || !model || !isSafeModelName(model) || !vision || !timeout) return null
  return { id, name: modelPresetName(text(p.name, 400) ?? ''), url: url.url, model, apiKey: (text(p.apiKey) ?? '').trim(), vision, timeout }
}

function normalizeModelPresets(value: unknown): StoredModelPreset[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_MODEL_PRESETS) throw new Error('Invalid saved models')
  const presets: StoredModelPreset[] = []
  for (const raw of value) {
    const preset = checkedModelPreset(raw)
    if (!preset || presets.some((p) => p.id === preset.id)) throw new Error('Invalid saved model')
    presets.push(preset)
  }
  return presets
}

/** The endpoint fields every reader uses, from the chosen saved model; empty when none is chosen. */
function endpointFields(preset: StoredModelPreset | undefined): Pick<AppSettings,
  'openaiCompatibleUrl' | 'openaiCompatibleApiKey' | 'openaiCompatibleModel' | 'openaiCompatibleVision' | 'openaiCompatibleTimeout'> {
  return {
    openaiCompatibleUrl: preset?.url ?? '',
    openaiCompatibleApiKey: preset?.apiKey ?? '',
    openaiCompatibleModel: preset?.model ?? '',
    openaiCompatibleVision: preset?.vision ?? 'off',
    openaiCompatibleTimeout: preset?.timeout ?? DEFAULT_OPENAI_COMPATIBLE_TIMEOUT
  }
}

function normalizeSettings(settings: Partial<AppSettings>): AppSettings {
  if (!settings || typeof settings !== 'object') throw new Error('Invalid settings')
  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof AppSettings)[]) {
    if (key === 'modelPresets') continue
    const value = settings[key] as unknown
    if (value !== undefined && (typeof value !== 'string' || value.length > 8192 || value.includes('\0'))) throw new Error(`Invalid ${key}`)
  }
  const modelPresets = normalizeModelPresets(settings.modelPresets)
  const activePreset = modelPresets.find((preset) => preset.id === settings.activeModelPreset)
  const localWhisperMode = oneOf(settings.localWhisperMode, LOCAL_WHISPER_MODES, DEFAULT_SETTINGS.localWhisperMode, 'Whisper mode')
  const normalized: AppSettings = {
    jevThreshold: settings.jevThreshold ?? JEV_DEFAULTS.jevThreshold,
    jevSelfContainedThreshold: settings.jevSelfContainedThreshold ?? JEV_DEFAULTS.jevSelfContainedThreshold,
    jevFaithfulToSourceThreshold: settings.jevFaithfulToSourceThreshold ?? JEV_DEFAULTS.jevFaithfulToSourceThreshold,
    jevTitleSupportedThreshold: settings.jevTitleSupportedThreshold ?? JEV_DEFAULTS.jevTitleSupportedThreshold,
    jevSponsorThreshold: settings.jevSponsorThreshold ?? JEV_DEFAULTS.jevSponsorThreshold,
    jevEvidenceThreshold: settings.jevEvidenceThreshold ?? JEV_DEFAULTS.jevEvidenceThreshold,
    jevCutThreshold: settings.jevCutThreshold ?? JEV_DEFAULTS.jevCutThreshold,

    openrouterApiKey: (settings.openrouterApiKey ?? DEFAULT_SETTINGS.openrouterApiKey).trim(),
    zernioApiKey: (settings.zernioApiKey ?? DEFAULT_SETTINGS.zernioApiKey).trim(),
    aiProvider: oneOf(settings.aiProvider, AI_PROVIDERS, DEFAULT_SETTINGS.aiProvider, 'AI provider'),
    geminiApiKey: (settings.geminiApiKey ?? DEFAULT_SETTINGS.geminiApiKey).trim(),
    geminiModel: modelName(settings.geminiModel, DEFAULT_GEMINI_MODEL, 'Gemini model'),
    modelPresets,
    activeModelPreset: activePreset?.id ?? '',
    ...endpointFields(activePreset),
    claudePlanModel: oneOf(settings.claudePlanModel, CLAUDE_PLAN_MODELS, DEFAULT_SETTINGS.claudePlanModel, 'Claude plan model'),
    claudePlanEffort: oneOf(settings.claudePlanEffort, CLAUDE_PLAN_EFFORTS, DEFAULT_SETTINGS.claudePlanEffort, 'Claude plan effort'),
    claudePlanVision: settings.claudePlanVision ?? DEFAULT_SETTINGS.claudePlanVision,
    agyPlanModel: agyPlanModel(settings.agyPlanModel),
    transcriptionSource: oneOf(settings.transcriptionSource, TRANSCRIPTION_SOURCES, DEFAULT_SETTINGS.transcriptionSource, 'transcription source'),
    transcriptionEndpointUrl: endpointUrl(settings.transcriptionEndpointUrl, 'Transcription endpoint URL'),
    transcriptionEndpointApiKey: (settings.transcriptionEndpointApiKey ?? DEFAULT_SETTINGS.transcriptionEndpointApiKey).trim(),
    transcriptionEndpointModel: modelName(settings.transcriptionEndpointModel, '', 'Transcription model'),
    geminiTranscriptionModel: modelName(settings.geminiTranscriptionModel, DEFAULT_GEMINI_TRANSCRIPTION_MODEL, 'Gemini transcription model'),
    geminiTranscriptionRpm: rateLimit(settings.geminiTranscriptionRpm, 'Requests per minute'),
    geminiTranscriptionTpm: rateLimit(settings.geminiTranscriptionTpm, 'Tokens per minute'),
    geminiTranscriptionRpd: rateLimit(settings.geminiTranscriptionRpd, 'Requests per day'),
    geminiDecisionReview: settings.geminiDecisionReview === 'on' ? 'on' : 'off',
    geminiDecisionModel: oneOf(settings.geminiDecisionModel, GEMINI_DECISION_CHOICE_IDS, DEFAULT_GEMINI_DECISION_MODEL, 'Gemini Decision model'),
    geminiDecisionRpm: rateLimit(settings.geminiDecisionRpm, 'Requests per minute'),
    geminiDecisionTpm: rateLimit(settings.geminiDecisionTpm, 'Tokens per minute'),
    geminiDecisionRpd: rateLimit(settings.geminiDecisionRpd, 'Requests per day'),
    localWhisperMode,
    localWhisperUrl: whisperServerUrl(settings.localWhisperUrl),
    localWhisperModel: whisperModel(settings.localWhisperModel, localWhisperMode),
    localWhisperDevice: oneOf(settings.localWhisperDevice, LOCAL_WHISPER_DEVICES, DEFAULT_SETTINGS.localWhisperDevice, 'Whisper device'),
    localWhisperLanguage: oneOf(settings.localWhisperLanguage, LOCAL_WHISPER_LANGUAGE_CODES, DEFAULT_SETTINGS.localWhisperLanguage, 'Whisper language'),
    webcamPosition: oneOf(settings.webcamPosition, WEBCAM_POSITIONS, DEFAULT_SETTINGS.webcamPosition, 'webcam position'),
    webcamLocation: oneOf(settings.webcamLocation, WEBCAM_LOCATIONS, DEFAULT_SETTINGS.webcamLocation, 'webcam location'),
    screenFraming: oneOf(settings.screenFraming, SCREEN_FRAMINGS, DEFAULT_SETTINGS.screenFraming, 'screen framing'),
    videoEncoder: oneOf(settings.videoEncoder, VIDEO_ENCODERS, DEFAULT_SETTINGS.videoEncoder, 'video encoder'),
    clipJudge: settings.clipJudge ?? DEFAULT_SETTINGS.clipJudge,
    chatMomentChecks: settings.chatMomentChecks ?? DEFAULT_SETTINGS.chatMomentChecks,
    listenForReactions: settings.listenForReactions ?? DEFAULT_SETTINGS.listenForReactions,
    jevEnabled: settings.jevEnabled ?? DEFAULT_SETTINGS.jevEnabled,
    jevVisualContext: settings.jevVisualContext ?? DEFAULT_SETTINGS.jevVisualContext,
    sourceContextWebResearch: settings.sourceContextWebResearch ?? DEFAULT_SETTINGS.sourceContextWebResearch,
    outputDirectory: (settings.outputDirectory || DEFAULT_SETTINGS.outputDirectory).trim(),
    pythonPath: (settings.pythonPath || DEFAULT_SETTINGS.pythonPath).trim(),
    customVocabulary: vocabularyTerms(settings.customVocabulary ?? DEFAULT_SETTINGS.customVocabulary).join('\n')
  }
  for (const key of Object.keys(JEV_DEFAULTS) as (keyof JevThresholdSettings)[]) {
    const value = probability(normalized[key])
    if (value === null) throw new Error(`Invalid Jev threshold: ${key}. Use a probability from 0 to 1.`)
    normalized[key] = value
  }
  normalized.outputDirectory ||= DEFAULT_SETTINGS.outputDirectory
  normalized.pythonPath ||= DEFAULT_SETTINGS.pythonPath
  if (!SWITCHES.includes(normalized.jevEnabled)) throw new Error('Invalid Jev review setting')
  if (!SWITCHES.includes(normalized.jevVisualContext)) throw new Error('Invalid visual context setting')
  if (!SWITCHES.includes(normalized.sourceContextWebResearch)) throw new Error('Invalid source research setting')
  if (!SWITCHES.includes(normalized.openaiCompatibleVision)) throw new Error('Invalid image analysis setting')
  if (!SWITCHES.includes(normalized.claudePlanVision)) throw new Error('Invalid Claude plan image reading setting')
  if (!SWITCHES.includes(normalized.clipJudge)) throw new Error('Invalid second opinion setting')
  if (!SWITCHES.includes(normalized.chatMomentChecks)) throw new Error('Invalid chat moments setting')
  if (!SWITCHES.includes(normalized.listenForReactions)) throw new Error('Invalid listen for reactions setting')
  if (!isAbsolute(normalized.outputDirectory)) throw new Error('Settings folders must be absolute paths')
  return normalized
}

/** A canonical probability string from 0 to 1, or null. */
function probability(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(trimmed) || !Number.isFinite(Number(trimmed)) || Number(trimmed) > 1) return null
  return String(Number(trimmed))
}

/**
 * Saved Jev fields are optional preferences. One unreadable value falls back to
 * its own default instead of making the whole file (and the saved keys) unreadable.
 */
function savedJevSettings(raw: Record<string, unknown>): Pick<AppSettings, keyof JevThresholdSettings | 'jevEnabled' | 'jevVisualContext' | 'sourceContextWebResearch'> {
  const thresholds = Object.fromEntries((Object.keys(JEV_DEFAULTS) as (keyof JevThresholdSettings)[])
    .map((key) => [key, probability(raw[key]) ?? JEV_DEFAULTS[key]])) as JevThresholdSettings
  const switchValue = (value: unknown, fallback: string): string => typeof value === 'string' && SWITCHES.includes(value) ? value : fallback
  const optedIn = typeof raw.version === 'number' && raw.version >= OPT_IN_BETA_VERSION
  return {
    ...thresholds,
    jevEnabled: optedIn ? switchValue(raw.jevEnabled, DEFAULT_SETTINGS.jevEnabled) : 'off',
    jevVisualContext: switchValue(raw.jevVisualContext ?? raw.typesafeVisualContext, DEFAULT_SETTINGS.jevVisualContext),
    sourceContextWebResearch: optedIn ? switchValue(raw.sourceContextWebResearch, DEFAULT_SETTINGS.sourceContextWebResearch) : 'off'
  }
}

/**
 * Saved provider choices, read leniently: a value that is missing, malformed or no
 * longer allowed falls back to its default instead of making the whole file (and the
 * saved keys) unreadable.
 *
 * Files written while this feature was in development filled in placeholder values
 * (an Ollama URL, a Whisper server URL, the model names llama3 and whisper-1) that
 * the person never chose. Those files have no `localWhisperMode`, which every file
 * written since then does, so the placeholders are cleared only from such files.
 */
function savedProviderSettings(raw: Record<string, unknown>): Pick<AppSettings,
  'aiProvider' | 'geminiModel' | 'openaiCompatibleUrl' | 'openaiCompatibleModel' | 'openaiCompatibleVision' | 'openaiCompatibleTimeout' |
  'claudePlanModel' | 'claudePlanEffort' | 'claudePlanVision' | 'agyPlanModel' |
  'transcriptionSource' | 'transcriptionEndpointUrl' | 'transcriptionEndpointModel' | 'geminiTranscriptionModel' | GeminiLimitKey |
  'localWhisperMode' | 'localWhisperUrl' | 'localWhisperModel' | 'localWhisperDevice' | 'localWhisperLanguage'> {
  const legacy = !Object.hasOwn(raw, 'localWhisperMode')
  const text = (value: unknown): string => typeof value === 'string' ? value.trim() : ''
  const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
    typeof value === 'string' && allowed.includes(value as T) ? value as T : fallback

  const aiProvider = pick(raw.aiProvider, AI_PROVIDERS, DEFAULT_SETTINGS.aiProvider)
  const transcriptionSource = pick(raw.transcriptionSource, TRANSCRIPTION_SOURCES, DEFAULT_SETTINGS.transcriptionSource)
  const localWhisperMode = pick(raw.localWhisperMode, LOCAL_WHISPER_MODES, DEFAULT_SETTINGS.localWhisperMode)

  let openaiCompatibleUrl = text(raw.openaiCompatibleUrl)
  let openaiCompatibleModel = text(raw.openaiCompatibleModel)
  let localWhisperUrl = text(raw.localWhisperUrl)
  let localWhisperModelValue = text(raw.localWhisperModel)
  let geminiModelValue = text(raw.geminiModel)
  if (legacy) {
    // The model that development builds filled in is no longer open to new Gemini keys.
    if (/^gemini-(?:1\.5|2\.0|2\.5)-/.test(geminiModelValue)) geminiModelValue = ''
    if (openaiCompatibleUrl === 'http://localhost:11434/v1' && aiProvider !== 'openai-compatible') openaiCompatibleUrl = ''
    if (openaiCompatibleModel === 'llama3' && aiProvider !== 'openai-compatible') openaiCompatibleModel = ''
    if (localWhisperUrl === 'http://127.0.0.1:8000/v1') localWhisperUrl = ''
    if (localWhisperModelValue === 'whisper-1') localWhisperModelValue = ''
  }
  const urlOrEmpty = (value: string): string => {
    const checked = checkEndpointUrl(value)
    return checked.ok ? checked.url : ''
  }
  // A saved public Whisper URL breaks the "audio stays local" promise: it loads as not configured.
  const whisperUrlOrEmpty = (value: string): string => {
    const checked = checkLocalWhisperUrl(value)
    return checked.ok ? checked.url : ''
  }
  const modelOrEmpty = (value: string): string => isSafeModelName(value) ? value : ''
  const localModel = localWhisperMode === 'builtin'
    ? (isBuiltinWhisperModel(localWhisperModelValue) ? localWhisperModelValue : DEFAULT_LOCAL_WHISPER_MODEL)
    : (modelOrEmpty(localWhisperModelValue) || DEFAULT_LOCAL_WHISPER_MODEL)

  return {
    aiProvider,
    geminiModel: modelOrEmpty(geminiModelValue) || DEFAULT_GEMINI_MODEL,
    openaiCompatibleUrl: urlOrEmpty(openaiCompatibleUrl),
    openaiCompatibleModel: modelOrEmpty(openaiCompatibleModel),
    openaiCompatibleVision: typeof raw.openaiCompatibleVision === 'string' && SWITCHES.includes(raw.openaiCompatibleVision) ? raw.openaiCompatibleVision : DEFAULT_SETTINGS.openaiCompatibleVision,
    openaiCompatibleTimeout: pick(raw.openaiCompatibleTimeout, OPENAI_COMPATIBLE_TIMEOUTS, DEFAULT_SETTINGS.openaiCompatibleTimeout),
    claudePlanModel: pick(raw.claudePlanModel, CLAUDE_PLAN_MODELS, DEFAULT_SETTINGS.claudePlanModel),
    claudePlanEffort: pick(raw.claudePlanEffort, CLAUDE_PLAN_EFFORTS, DEFAULT_SETTINGS.claudePlanEffort),
    claudePlanVision: pick(raw.claudePlanVision, SWITCHES, DEFAULT_SETTINGS.claudePlanVision),
    agyPlanModel: typeof raw.agyPlanModel === 'string' && AGY_PLAN_MODEL_ID.test(raw.agyPlanModel) ? raw.agyPlanModel : DEFAULT_SETTINGS.agyPlanModel,
    transcriptionSource,
    transcriptionEndpointUrl: urlOrEmpty(text(raw.transcriptionEndpointUrl)),
    transcriptionEndpointModel: modelOrEmpty(text(raw.transcriptionEndpointModel)),
    geminiTranscriptionModel: modelOrEmpty(text(raw.geminiTranscriptionModel)) || DEFAULT_GEMINI_TRANSCRIPTION_MODEL,
    // A limit that can't be read loads as no limit; review loads as off; a model that isn't one of Google's two loads as Decision 1.
    ...Object.fromEntries(GEMINI_LIMIT_KEYS.map((key) => [key, key === 'geminiDecisionReview'
      ? (raw[key] === 'on' ? 'on' : 'off')
      : key === 'geminiDecisionModel' ? pick(raw[key], GEMINI_DECISION_CHOICE_IDS, DEFAULT_GEMINI_DECISION_MODEL)
      : (/^\d{1,9}$/.test(text(raw[key])) && Number(text(raw[key])) >= 1 ? String(Number(text(raw[key]))) : '')])) as Pick<AppSettings, GeminiLimitKey>,
    localWhisperMode,
    localWhisperUrl: whisperUrlOrEmpty(localWhisperUrl),
    localWhisperModel: localModel,
    // Files saved before this setting existed have none, and so load as Auto.
    localWhisperDevice: pick(raw.localWhisperDevice, LOCAL_WHISPER_DEVICES, DEFAULT_SETTINGS.localWhisperDevice),
    localWhisperLanguage: pick(raw.localWhisperLanguage, LOCAL_WHISPER_LANGUAGE_CODES, DEFAULT_SETTINGS.localWhisperLanguage)
  }
}

/**
 * Saved models, read leniently: one damaged entry is dropped instead of making the file (and
 * every key in it) unreadable. A key that cannot be decrypted loads as empty, as for other keys.
 * A file from before saved models existed turns its one endpoint into the first card, chosen.
 */
function savedModelPresets(raw: Record<string, unknown>, endpoint: Pick<AppSettings,
  'openaiCompatibleUrl' | 'openaiCompatibleModel' | 'openaiCompatibleVision' | 'openaiCompatibleTimeout'>, endpointKey: string
): { modelPresets: StoredModelPreset[]; activeModelPreset: string; rewrite: boolean } {
  if (Array.isArray(raw.modelPresets)) {
    const modelPresets: StoredModelPreset[] = []
    let rewrite = false
    for (const entry of raw.modelPresets.slice(0, MAX_MODEL_PRESETS)) {
      const fields = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {}
      const key = readSecret(`preset:${String(fields.id)}`, fields.apiKey)
      if (key.legacy) rewrite = true
      const preset = checkedModelPreset({
        ...fields,
        apiKey: key.value,
        vision: fields.vision === 'on' ? 'on' : 'off',
        timeout: OPENAI_COMPATIBLE_TIMEOUTS.find((minutes) => minutes === fields.timeout) ?? DEFAULT_OPENAI_COMPATIBLE_TIMEOUT
      })
      if (preset && !modelPresets.some((p) => p.id === preset.id)) modelPresets.push(preset)
      else rewrite = true
    }
    const active = typeof raw.activeModelPreset === 'string' && modelPresets.some((p) => p.id === raw.activeModelPreset)
      ? raw.activeModelPreset : ''
    return { modelPresets, activeModelPreset: active, rewrite: rewrite || raw.modelPresets.length > MAX_MODEL_PRESETS }
  }
  const preset = checkedModelPreset({
    id: MIGRATED_PRESET_ID, name: '', url: endpoint.openaiCompatibleUrl, model: endpoint.openaiCompatibleModel,
    apiKey: endpointKey, vision: endpoint.openaiCompatibleVision, timeout: endpoint.openaiCompatibleTimeout
  })
  // The endpoint key this computer could not decrypt moves into the card with its saved value, so it
  // works again if the keychain comes back (BUG-009).
  const unread = unreadable.get('openaiCompatibleApiKey')
  if (preset && unread !== undefined) unreadable.set(`preset:${preset.id}`, unread)
  return preset
    ? { modelPresets: [preset], activeModelPreset: preset.id, rewrite: true }
    : { modelPresets: [], activeModelPreset: '', rewrite: false }
}

/** Saved framing and encoder choices. Files from before these settings existed load the defaults. */
function savedFramingSettings(raw: Record<string, unknown>): Pick<AppSettings, 'webcamPosition' | 'webcamLocation' | 'screenFraming' | 'videoEncoder'> {
  const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
    typeof value === 'string' && allowed.includes(value as T) ? value as T : fallback
  return {
    webcamPosition: pick(raw.webcamPosition, WEBCAM_POSITIONS, DEFAULT_SETTINGS.webcamPosition),
    webcamLocation: pick(raw.webcamLocation, WEBCAM_LOCATIONS, DEFAULT_SETTINGS.webcamLocation),
    screenFraming: pick(raw.screenFraming, SCREEN_FRAMINGS, DEFAULT_SETTINGS.screenFraming),
    videoEncoder: pick(raw.videoEncoder, VIDEO_ENCODERS, DEFAULT_SETTINGS.videoEncoder)
  }
}

function canEncrypt(): boolean {
  return app.isReady() && safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
}

export function encodeSecret(value: string): PersistedSecret {
  if (!value) return ''
  if (canEncrypt()) {
    return { scheme: 'safeStorage', value: safeStorage.encryptString(value).toString('base64') }
  }
  throw new Error('Secure key storage is unavailable. Unlock or configure your operating system keychain before saving API keys.')
}

/** Decrypted keys by their saved ciphertext; main holds every loaded key in memory anyway. */
const decrypted = new Map<string, string>()

/**
 * Decodes a stored secret. Accepts the current `{scheme, value}` shape and the
 * plain base64 strings written by versions <= 0.1.16. `legacy` reports whether
 * the value should be re-encrypted.
 */
export function decodeSecret(value: unknown): { value: string; legacy: boolean } {
  if (!value) return { value: '', legacy: false }
  if (typeof value === 'string') {
    if (!canEncrypt()) throw new Error('Secure key storage is unavailable')
    try {
      return { value: Buffer.from(value, 'base64').toString('utf-8'), legacy: true }
    } catch {
      return { value: '', legacy: false }
    }
  }
  if (typeof value === 'object') {
    const obj = value as { scheme?: string; value?: string }
    if (!obj.value) return { value: '', legacy: false }
    try {
      if (obj.scheme === 'safeStorage') {
        if (!canEncrypt()) throw new Error('Secure key storage is unavailable')
        // Settings load on every IPC call and media request; decrypt each saved key once.
        const known = decrypted.get(obj.value)
        if (known !== undefined) return { value: known, legacy: false }
        const value = safeStorage.decryptString(Buffer.from(obj.value, 'base64'))
        if (decrypted.size >= 64) decrypted.clear()
        decrypted.set(obj.value, value)
        return { value, legacy: false }
      }
      if (obj.scheme === 'base64') {
        if (!canEncrypt()) throw new Error('Secure key storage is unavailable')
        return { value: Buffer.from(obj.value, 'base64').toString('utf-8'), legacy: true }
      }
    } catch {
      throw new Error('Could not decrypt saved API keys. Unlock the system keychain and retry.')
    }
  }
  return { value: '', legacy: false }
}

/**
 * Rewriting an older file in the current format failed this session (BUG-052). The settings were read
 * correctly, so loads go on without trying again on every call; the next save writes the current format.
 */
let migrationWriteFailed = false

export function loadSettings(): AppSettings {
  const path = getSettingsPath()
  unreadable.clear()
  if (!existsSync(path)) return { ...DEFAULT_SETTINGS }

  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8'))
    let needsMigration = raw.version !== SETTINGS_VERSION || Object.hasOwn(raw, 'elevenLabsApiKey') || Object.hasOwn(raw, 'typesafeApiKey')
    // A newer BridgeClip wrote this file: it holds settings this one doesn't know, so loading never rewrites it (BUG-246).
    const newer = newerVersion(raw)
    const secrets = {} as Record<SecretKey, string>
    for (const key of SECRET_KEYS) {
      const decoded = readSecret(key, raw[key])
      secrets[key] = decoded.value
      if (decoded.legacy) needsMigration = true
    }

    const provider = savedProviderSettings(raw)
    const presets = savedModelPresets(raw, provider, secrets.openaiCompatibleApiKey)
    if (presets.rewrite) needsMigration = true
    const settings = normalizeSettings({
      ...secrets,
      ...savedJevSettings(raw),
      ...provider,
      modelPresets: presets.modelPresets,
      activeModelPreset: presets.activeModelPreset,
      ...savedFramingSettings(raw),
      // Files saved before this setting existed have none, and so load as on.
      clipJudge: typeof raw.clipJudge === 'string' && SWITCHES.includes(raw.clipJudge) ? raw.clipJudge : DEFAULT_SETTINGS.clipJudge,
      chatMomentChecks: typeof raw.chatMomentChecks === 'string' && SWITCHES.includes(raw.chatMomentChecks) ? raw.chatMomentChecks : DEFAULT_SETTINGS.chatMomentChecks,
      listenForReactions: typeof raw.listenForReactions === 'string' && SWITCHES.includes(raw.listenForReactions) ? raw.listenForReactions : DEFAULT_SETTINGS.listenForReactions,
      outputDirectory: typeof raw.outputDirectory === 'string' ? raw.outputDirectory : DEFAULT_SETTINGS.outputDirectory,
      pythonPath: typeof raw.pythonPath === 'string' ? raw.pythonPath : DEFAULT_SETTINGS.pythonPath,
      customVocabulary: typeof raw.customVocabulary === 'string' ? raw.customVocabulary : DEFAULT_SETTINGS.customVocabulary
    })

    if (needsMigration && newer === null && canEncrypt() && !migrationWriteFailed) {
      try {
        writeSettings(settings)
      } catch (error) {
        // A full disk, or a settings.json another program holds: the file still has what was just read.
        migrationWriteFailed = true
        const code = error && typeof error === 'object' && 'code' in error ? String((error as { code: unknown }).code) : ''
        logger.warn('settings.migration_write_failed', { code: /^[A-Z][A-Z0-9_]{1,31}$/.test(code) ? code : 'unknown' })
      }
    }
    return settings
  } catch (error) {
    throw new Error('Could not read saved settings. The settings file was kept for recovery.', { cause: error })
  }
}

/** The version of a settings file a newer BridgeClip wrote; null for this one's and older files. */
function newerVersion(raw: { version?: unknown } | null): number | null {
  return typeof raw?.version === 'number' && Number.isSafeInteger(raw.version) && raw.version > SETTINGS_VERSION ? raw.version : null
}

/**
 * Before the first save over a newer BridgeClip's settings, a copy stays next to them: this version writes only
 * what it knows (BUG-246). Its keys are encrypted in it as in the file itself. Without the copy nothing is saved.
 */
function keepNewerSettings(path: string): void {
  let raw: { version?: unknown } | null
  try { raw = JSON.parse(readFileSync(path, 'utf-8')) as { version?: unknown } | null } catch { return }
  const version = newerVersion(raw)
  if (version === null) return
  const copy = join(dirname(path), `settings.version-${version}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  copyFileSync(path, copy, constants.COPYFILE_EXCL)
  logger.warn('settings.newer_file_kept', { version, keptAs: basename(copy) })
}

function writeSettings(settings: AppSettings): void {
  const path = getSettingsPath()
  const tempPath = `${path}.${randomUUID()}.tmp`

  const persisted: PersistedSettings = {
    version: SETTINGS_VERSION,
    jevThreshold: settings.jevThreshold,
    jevSelfContainedThreshold: settings.jevSelfContainedThreshold,
    jevFaithfulToSourceThreshold: settings.jevFaithfulToSourceThreshold,
    jevTitleSupportedThreshold: settings.jevTitleSupportedThreshold,
    jevSponsorThreshold: settings.jevSponsorThreshold,
    jevEvidenceThreshold: settings.jevEvidenceThreshold,
    jevCutThreshold: settings.jevCutThreshold,

    openrouterApiKey: keptSecret('openrouterApiKey', settings.openrouterApiKey),
    zernioApiKey: keptSecret('zernioApiKey', settings.zernioApiKey),
    aiProvider: settings.aiProvider,
    geminiApiKey: keptSecret('geminiApiKey', settings.geminiApiKey),
    geminiModel: settings.geminiModel,
    modelPresets: settings.modelPresets.map((preset) => ({
      id: preset.id, name: preset.name, url: preset.url, model: preset.model,
      apiKey: keptSecret(`preset:${preset.id}`, preset.apiKey), vision: preset.vision, timeout: preset.timeout
    })),
    activeModelPreset: settings.activeModelPreset,
    openaiCompatibleUrl: settings.openaiCompatibleUrl,
    openaiCompatibleApiKey: keptSecret('openaiCompatibleApiKey', settings.openaiCompatibleApiKey),
    openaiCompatibleModel: settings.openaiCompatibleModel,
    openaiCompatibleVision: settings.openaiCompatibleVision,
    openaiCompatibleTimeout: settings.openaiCompatibleTimeout,
    claudePlanModel: settings.claudePlanModel,
    claudePlanEffort: settings.claudePlanEffort,
    claudePlanVision: settings.claudePlanVision,
    agyPlanModel: settings.agyPlanModel,
    transcriptionSource: settings.transcriptionSource,
    transcriptionEndpointUrl: settings.transcriptionEndpointUrl,
    transcriptionEndpointApiKey: keptSecret('transcriptionEndpointApiKey', settings.transcriptionEndpointApiKey),
    transcriptionEndpointModel: settings.transcriptionEndpointModel,
    geminiTranscriptionModel: settings.geminiTranscriptionModel,
    ...Object.fromEntries(GEMINI_LIMIT_KEYS.map((key) => [key, settings[key]])),
    localWhisperMode: settings.localWhisperMode,
    localWhisperUrl: settings.localWhisperUrl,
    localWhisperModel: settings.localWhisperModel,
    localWhisperDevice: settings.localWhisperDevice,
    localWhisperLanguage: settings.localWhisperLanguage,
    webcamPosition: settings.webcamPosition,
    webcamLocation: settings.webcamLocation,
    screenFraming: settings.screenFraming,
    videoEncoder: settings.videoEncoder,
    clipJudge: settings.clipJudge,
    chatMomentChecks: settings.chatMomentChecks,
    listenForReactions: settings.listenForReactions,
    jevEnabled: settings.jevEnabled,
    jevVisualContext: settings.jevVisualContext,
    sourceContextWebResearch: settings.sourceContextWebResearch,
    outputDirectory: settings.outputDirectory,
    pythonPath: settings.pythonPath,
    customVocabulary: settings.customVocabulary
  }

  keepNewerSettings(path)
  let fd: number | undefined
  try {
    fd = openSync(tempPath, 'wx', 0o600)
    writeFileSync(fd, JSON.stringify(persisted, null, 2), { encoding: 'utf-8' })
    fchmodSync(fd, 0o600)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tempPath, path)
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (existsSync(tempPath)) unlinkSync(tempPath)
  }
}

export function saveSettings(settings: AppSettings): AppSettings {
  writeSettings(normalizeSettings(settings))
  return loadSettings()
}

export function publicSettings(settings: AppSettings): PublicSettings {
  return {
    jevThreshold: settings.jevThreshold,
    jevSelfContainedThreshold: settings.jevSelfContainedThreshold,
    jevFaithfulToSourceThreshold: settings.jevFaithfulToSourceThreshold,
    jevTitleSupportedThreshold: settings.jevTitleSupportedThreshold,
    jevSponsorThreshold: settings.jevSponsorThreshold,
    jevEvidenceThreshold: settings.jevEvidenceThreshold,
    jevCutThreshold: settings.jevCutThreshold,

    outputDirectory: settings.outputDirectory,
    pythonPath: settings.pythonPath,
    customVocabulary: settings.customVocabulary,
    openrouterConfigured: Boolean(settings.openrouterApiKey),
    zernioConfigured: Boolean(settings.zernioApiKey),
    geminiConfigured: Boolean(settings.geminiApiKey),
    openaiCompatibleConfigured: Boolean(settings.openaiCompatibleApiKey),
    transcriptionEndpointConfigured: Boolean(settings.transcriptionEndpointApiKey),
    modelPresets: settings.modelPresets.map(({ apiKey, ...preset }) => ({ ...preset, keySaved: Boolean(apiKey) })),
    activeModelPreset: settings.activeModelPreset,
    // The top-level endpoint key is from before saved models; only its card's copy is used.
    unreadableKeys: [...unreadable.keys()].filter((name) => name !== 'openaiCompatibleApiKey').map((name) => name.startsWith('preset:')
      ? `Saved model “${settings.modelPresets.find((preset) => preset.id === name.slice('preset:'.length))?.name || 'endpoint'}”`
      : SECRET_LABELS[name as SecretKey] ?? name),
    aiProvider: settings.aiProvider,
    geminiModel: settings.geminiModel,
    openaiCompatibleUrl: settings.openaiCompatibleUrl,
    openaiCompatibleModel: settings.openaiCompatibleModel,
    openaiCompatibleVision: settings.openaiCompatibleVision,
    openaiCompatibleTimeout: settings.openaiCompatibleTimeout,
    claudePlanModel: settings.claudePlanModel,
    claudePlanEffort: settings.claudePlanEffort,
    claudePlanVision: settings.claudePlanVision,
    agyPlanModel: settings.agyPlanModel,
    transcriptionSource: settings.transcriptionSource,
    transcriptionEndpointUrl: settings.transcriptionEndpointUrl,
    transcriptionEndpointModel: settings.transcriptionEndpointModel,
    geminiTranscriptionModel: settings.geminiTranscriptionModel,
    ...Object.fromEntries(GEMINI_LIMIT_KEYS.map((key) => [key, settings[key]])) as Pick<AppSettings, GeminiLimitKey>,
    localWhisperMode: settings.localWhisperMode,
    localWhisperUrl: settings.localWhisperUrl,
    localWhisperModel: settings.localWhisperModel,
    localWhisperDevice: settings.localWhisperDevice,
    localWhisperLanguage: settings.localWhisperLanguage,
    webcamPosition: settings.webcamPosition,
    webcamLocation: settings.webcamLocation,
    screenFraming: settings.screenFraming,
    videoEncoder: settings.videoEncoder,
    clipJudge: settings.clipJudge,
    chatMomentChecks: settings.chatMomentChecks,
    listenForReactions: settings.listenForReactions,
    jevEnabled: settings.jevEnabled,
    jevVisualContext: settings.jevVisualContext,
    sourceContextWebResearch: settings.sourceContextWebResearch
  }
}

/**
 * Saves what the renderer sends. The endpoint fields and the saved-model list in `update` are
 * ignored: every save carries the renderer's copy of them, which can be older than a card
 * edited a moment ago. Cards change through saveModelPreset and deleteModelPreset; choosing one
 * is `activeModelPreset`.
 */
export function savePublicSettings(update: Partial<PublicSettings>): PublicSettings {
  const current = loadSettings()
  // Anything but a string leaves the choice as it is; an id that is gone is refused, since it was clicked.
  const choice = typeof update.activeModelPreset === 'string' ? update.activeModelPreset : undefined
  if (choice !== undefined && choice !== current.activeModelPreset && choice !== '' &&
      !current.modelPresets.some((preset) => preset.id === choice)) {
    throw new Error('That saved model no longer exists. Reopen Settings and choose another.')
  }
  return publicSettings(saveSettings({
    ...current,
    jevThreshold: update.jevThreshold ?? current.jevThreshold,
    jevSelfContainedThreshold: update.jevSelfContainedThreshold ?? current.jevSelfContainedThreshold,
    jevFaithfulToSourceThreshold: update.jevFaithfulToSourceThreshold ?? current.jevFaithfulToSourceThreshold,
    jevTitleSupportedThreshold: update.jevTitleSupportedThreshold ?? current.jevTitleSupportedThreshold,
    jevSponsorThreshold: update.jevSponsorThreshold ?? current.jevSponsorThreshold,
    jevEvidenceThreshold: update.jevEvidenceThreshold ?? current.jevEvidenceThreshold,
    jevCutThreshold: update.jevCutThreshold ?? current.jevCutThreshold,
    outputDirectory: update.outputDirectory ?? current.outputDirectory,
    pythonPath: update.pythonPath ?? current.pythonPath,
    customVocabulary: update.customVocabulary ?? current.customVocabulary,
    aiProvider: update.aiProvider ?? current.aiProvider,
    geminiModel: update.geminiModel ?? current.geminiModel,
    activeModelPreset: choice ?? current.activeModelPreset,
    claudePlanModel: update.claudePlanModel ?? current.claudePlanModel,
    claudePlanEffort: update.claudePlanEffort ?? current.claudePlanEffort,
    claudePlanVision: update.claudePlanVision ?? current.claudePlanVision,
    agyPlanModel: update.agyPlanModel ?? current.agyPlanModel,
    transcriptionSource: update.transcriptionSource ?? current.transcriptionSource,
    ...endpointUpdate(current, update.transcriptionEndpointUrl),
    transcriptionEndpointModel: update.transcriptionEndpointModel ?? current.transcriptionEndpointModel,
    // An emptied box means the default, which its hint shows (BUG-249).
    geminiTranscriptionModel: update.geminiTranscriptionModel ?? current.geminiTranscriptionModel,
    ...Object.fromEntries(GEMINI_LIMIT_KEYS.map((key) => [key, update[key] ?? current[key]])) as Pick<AppSettings, GeminiLimitKey>,
    localWhisperMode: update.localWhisperMode ?? current.localWhisperMode,
    localWhisperUrl: update.localWhisperUrl ?? current.localWhisperUrl,
    localWhisperModel: update.localWhisperModel ?? current.localWhisperModel,
    localWhisperDevice: update.localWhisperDevice ?? current.localWhisperDevice,
    localWhisperLanguage: update.localWhisperLanguage ?? current.localWhisperLanguage,
    webcamPosition: update.webcamPosition ?? current.webcamPosition,
    webcamLocation: update.webcamLocation ?? current.webcamLocation,
    screenFraming: update.screenFraming ?? current.screenFraming,
    videoEncoder: update.videoEncoder ?? current.videoEncoder,
    clipJudge: update.clipJudge ?? current.clipJudge,
    chatMomentChecks: update.chatMomentChecks ?? current.chatMomentChecks,
    listenForReactions: update.listenForReactions ?? current.listenForReactions,
    jevEnabled: update.jevEnabled ?? current.jevEnabled,
    jevVisualContext: update.jevVisualContext ?? current.jevVisualContext,
    sourceContextWebResearch: update.sourceContextWebResearch ?? current.sourceContextWebResearch
  }))
}

/**
 * A new transcription endpoint URL. A key belongs to a server: moving the URL to another one drops the
 * saved key, so it is never sent somewhere the person did not give it to.
 */
function endpointUpdate(current: AppSettings, url: string | undefined): Pick<AppSettings, 'transcriptionEndpointUrl' | 'transcriptionEndpointApiKey'> {
  const unchanged = { transcriptionEndpointUrl: current.transcriptionEndpointUrl, transcriptionEndpointApiKey: current.transcriptionEndpointApiKey }
  if (url === undefined) return unchanged
  const next = endpointUrl(url, 'Transcription endpoint URL')
  // Every save carries the URL: the same one changes nothing, and a key entered before the first URL stays.
  if (next === current.transcriptionEndpointUrl) return unchanged
  if (!current.transcriptionEndpointUrl) return { ...unchanged, transcriptionEndpointUrl: next }
  const origin = (value: string): string => { try { return new URL(value).origin } catch { return '' } }
  const sameServer = Boolean(next) && origin(next) === origin(current.transcriptionEndpointUrl)
  // A saved key this computer can't read belongs to that server as well (BUG-311).
  if (!sameServer) unreadable.delete('transcriptionEndpointApiKey')
  return { transcriptionEndpointUrl: next, transcriptionEndpointApiKey: sameServer ? current.transcriptionEndpointApiKey : '' }
}

/**
 * Conservative vocabulary hints for MAI Transcribe 2: one term per line or comma,
 * at most five words and 49 characters each, none of <>{}[]\, deduplicated
 * case-insensitively. These application limits keep phrase hints short and bounded.
 */
export function vocabularyTerms(value: string): string[] {
  const terms: string[] = []
  const seen = new Set<string>()
  for (const line of value.split(/[\n,]/)) {
    const term = line.replace(/\s+/g, ' ').trim()
    if (!term || term.length > 49 || term.split(' ').length > 5 || /[<>{}[\]\\]/.test(term)) continue
    const key = term.toLocaleLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    terms.push(term)
    if (terms.length >= 200) break
  }
  return terms
}

export function replaceApiKey(key: ApiKeyName, value: string): PublicSettings {
  if (!SECRET_KEYS.includes(key) || typeof value !== 'string' || value.length > 8192 || value.includes('\0')) throw new Error('Invalid API key update')
  const current = loadSettings()
  // A key entered, or removed, replaces one this computer could not read (BUG-009).
  unreadable.delete(key === 'openaiCompatibleApiKey' ? `preset:${current.activeModelPreset}` : key)
  if (key === 'openaiCompatibleApiKey') {
    // The endpoint key belongs to the chosen saved model.
    if (!current.activeModelPreset) throw new Error('Choose one of your saved models first.')
    return publicSettings(saveSettings({
      ...current,
      modelPresets: current.modelPresets.map((preset) => preset.id === current.activeModelPreset ? { ...preset, apiKey: value.trim() } : preset)
    }))
  }
  return publicSettings(saveSettings({ ...current, [key]: value.trim() }))
}

/**
 * Drops every saved key this computer could not decrypt, for keys the person won't enter again
 * here. Their saved values are removed from the file, so the notice about them goes away (BUG-009).
 */
export function forgetUnreadableKeys(): PublicSettings {
  const current = loadSettings()
  unreadable.clear()
  return publicSettings(saveSettings(current))
}

/**
 * Creates a saved model (no `id`) or edits one. A key string replaces the saved key, '' removes
 * it and null keeps it. A new model is chosen right away when nothing usable is chosen yet (a
 * first run), switching speech to text to Local Whisper as choosing it by hand would.
 */
export function saveModelPreset(input: unknown): PublicSettings {
  if (!input || typeof input !== 'object') throw new Error('Invalid saved model')
  const v = input as Record<string, unknown>
  const current = loadSettings()
  const existing = v.id === undefined ? undefined : current.modelPresets.find((preset) => preset.id === v.id)
  if (v.id !== undefined && !existing) throw new Error('That saved model no longer exists. Reopen Settings and try again.')
  if (!existing && current.modelPresets.length >= MAX_MODEL_PRESETS) {
    throw new Error(`You can save up to ${MAX_MODEL_PRESETS} models. Delete one you no longer use first.`)
  }
  const url = checkEndpointUrl(typeof v.url === 'string' ? v.url : '')
  if (!url.ok) throw new Error(`Endpoint URL: ${url.error}`)
  if (!url.url) throw new Error('Enter the endpoint URL.')
  const model = typeof v.model === 'string' ? v.model.trim() : ''
  if (!model) throw new Error('Enter the model name.')
  if (!isSafeModelName(model)) throw new Error('Model name can only contain letters, numbers and . _ : / @ + -')
  if (v.vision !== 'on' && v.vision !== 'off') throw new Error('Invalid image reading setting')
  const timeout = OPENAI_COMPATIBLE_TIMEOUTS.find((minutes) => minutes === v.timeout)
  if (!timeout) throw new Error('Invalid wait time')
  if (v.name !== undefined && (typeof v.name !== 'string' || v.name.length > 400)) throw new Error('Invalid name')
  // A key belongs to a server: moving the card to another one does not take the old key along.
  const sameServer = existing !== undefined && new URL(existing.url).origin === new URL(url.url).origin
  let apiKey = sameServer ? existing.apiKey : ''
  if (v.apiKey !== null && v.apiKey !== undefined) {
    if (typeof v.apiKey !== 'string' || v.apiKey.length > 8192 || v.apiKey.includes('\0')) throw new Error('Invalid API key')
    apiKey = v.apiKey.trim()
  }
  // A new key, a removed one, or another server: an unreadable saved key is not kept (BUG-009).
  if (existing && (!sameServer || (v.apiKey !== null && v.apiKey !== undefined))) unreadable.delete(`preset:${existing.id}`)
  const preset: StoredModelPreset = {
    id: existing?.id ?? randomUUID(), name: modelPresetName(typeof v.name === 'string' ? v.name : ''),
    url: url.url, model, apiKey, vision: v.vision, timeout
  }
  const modelPresets = existing
    ? current.modelPresets.map((p) => p.id === preset.id ? preset : p)
    : [...current.modelPresets, preset]
  const usable = aiReady({
    aiProvider: current.aiProvider, openrouterConfigured: Boolean(current.openrouterApiKey), geminiConfigured: Boolean(current.geminiApiKey),
    openaiCompatibleUrl: current.openaiCompatibleUrl, openaiCompatibleModel: current.openaiCompatibleModel,
    transcriptionSource: current.transcriptionSource, localWhisperMode: current.localWhisperMode, localWhisperUrl: current.localWhisperUrl,
    transcriptionEndpointUrl: current.transcriptionEndpointUrl, transcriptionEndpointModel: current.transcriptionEndpointModel
  })
  const choose = !existing && !usable
    ? { activeModelPreset: preset.id, ...aiProviderChange('openai-compatible', { openrouterConfigured: Boolean(current.openrouterApiKey), transcriptionSource: current.transcriptionSource }) }
    : {}
  return publicSettings(saveSettings({ ...current, modelPresets, ...choose }))
}

/** Deletes a saved model. Deleting the chosen one leaves none chosen, so jobs ask for a choice. */
export function deleteModelPreset(id: unknown): PublicSettings {
  const current = loadSettings()
  if (typeof id !== 'string' || !current.modelPresets.some((preset) => preset.id === id)) {
    throw new Error('That saved model no longer exists.')
  }
  return publicSettings(saveSettings({
    ...current,
    modelPresets: current.modelPresets.filter((preset) => preset.id !== id),
    activeModelPreset: current.activeModelPreset === id ? '' : current.activeModelPreset
  }))
}

/** Settings as they would be with one saved model chosen, for testing that model's connection. */
export function settingsWithModelPreset(settings: AppSettings, id: unknown): AppSettings {
  const preset = settings.modelPresets.find((p) => p.id === id)
  if (!preset) throw new Error('That saved model no longer exists.')
  return { ...settings, ...endpointFields(preset) }
}

/**
 * Environment for the Python engine, the only channel provider settings take to it.
 *
 * Jev review, Jev frame context and web research of the source are OpenRouter
 * services. They are forced off for any other provider so a run never spends
 * OpenRouter credit the person did not choose to spend. The OpenRouter key itself
 * is sent only when the run uses OpenRouter, for planning or for cloud transcription.
 */
export function getSettingsForBridge(settings: AppSettings): Record<string, string> {
  const openrouterPlanning = settings.aiProvider === 'openrouter'
  const needsOpenRouterKey = openrouterPlanning || settings.transcriptionSource === 'cloud'
  // Gemini Decision reviews every run's clips when it is on: after Jev where Jev runs (Jev on, Review & edit, the clip
  // editor), and as the only review where it doesn't.
  const finalReview = settings.geminiDecisionReview === 'on'
  return {
    AI_PROVIDER: settings.aiProvider,
    OPENROUTER_API_KEY: needsOpenRouterKey ? settings.openrouterApiKey : '',
    // The Gemini key goes when Gemini picks the clips, transcribes them, or reviews them (Gemini Decision).
    GEMINI_API_KEY: settings.aiProvider === 'gemini' || settings.transcriptionSource === 'gemini' || finalReview ? settings.geminiApiKey : '',
    GEMINI_MODEL: settings.geminiModel,
    GEMINI_TRANSCRIPTION_MODEL: settings.geminiTranscriptionModel,
    // The person's own limits: whole numbers, 0 for none. Every process counts in one file (gemini-limits.ts).
    GEMINI_TRANSCRIPTION_RPM: String(limitNumber(settings.geminiTranscriptionRpm)),
    GEMINI_TRANSCRIPTION_TPM: String(limitNumber(settings.geminiTranscriptionTpm)),
    GEMINI_TRANSCRIPTION_RPD: String(limitNumber(settings.geminiTranscriptionRpd)),
    GEMINI_DECISION_ENABLED: finalReview ? 'true' : 'false',
    GEMINI_DECISION_MODEL: settings.geminiDecisionModel,
    GEMINI_DECISION_RPM: String(limitNumber(settings.geminiDecisionRpm)),
    GEMINI_DECISION_TPM: String(limitNumber(settings.geminiDecisionTpm)),
    GEMINI_DECISION_RPD: String(limitNumber(settings.geminiDecisionRpd)),
    GEMINI_USAGE_LOG: join(app.getPath('userData'), GEMINI_USAGE_LOG_FILE),
    OPENAI_COMPATIBLE_URL: settings.aiProvider === 'openai-compatible' ? settings.openaiCompatibleUrl : '',
    OPENAI_COMPATIBLE_API_KEY: settings.aiProvider === 'openai-compatible' ? settings.openaiCompatibleApiKey : '',
    OPENAI_COMPATIBLE_MODEL: settings.openaiCompatibleModel,
    OPENAI_COMPATIBLE_VISION: settings.openaiCompatibleVision === 'on' ? 'true' : 'false',
    OPENAI_COMPATIBLE_TIMEOUT_SECONDS: String(Number(settings.openaiCompatibleTimeout) * 60),
    CLAUDE_PLAN_MODEL: settings.claudePlanModel,
    CLAUDE_PLAN_EFFORT: settings.claudePlanEffort,
    CLAUDE_PLAN_VISION: settings.claudePlanVision === 'on' ? 'true' : 'false',
    AGY_PLAN_MODEL: settings.agyPlanModel,
    TRANSCRIPTION_SOURCE: settings.transcriptionSource,
    // Your endpoint: sent only when it does the transcribing.
    TRANSCRIPTION_ENDPOINT_URL: settings.transcriptionSource === 'endpoint' ? settings.transcriptionEndpointUrl : '',
    TRANSCRIPTION_ENDPOINT_API_KEY: settings.transcriptionSource === 'endpoint' ? settings.transcriptionEndpointApiKey : '',
    TRANSCRIPTION_ENDPOINT_MODEL: settings.transcriptionSource === 'endpoint' ? settings.transcriptionEndpointModel : '',
    LOCAL_WHISPER_MODE: settings.localWhisperMode,
    LOCAL_WHISPER_URL: settings.transcriptionSource === 'local' && settings.localWhisperMode === 'server' ? settings.localWhisperUrl : '',
    LOCAL_WHISPER_MODEL: settings.localWhisperModel,
    // Only the built-in engine reads this; it is sent always so a switch back to built-in needs no restart.
    LOCAL_WHISPER_DEVICE: settings.localWhisperDevice,
    LOCAL_WHISPER_LANGUAGE: settings.localWhisperLanguage,
    WEBCAM_POSITION: settings.webcamPosition,
    WEBCAM_LOCATION: settings.webcamLocation,
    SCREEN_FILL: settings.screenFraming === 'fill' ? 'true' : 'false',
    VIDEO_ENCODER: settings.videoEncoder,
    CLIP_JUDGE: settings.clipJudge === 'off' ? 'false' : 'true',
    CHAT_MOMENT_CHECKS: settings.chatMomentChecks === 'off' ? 'false' : 'true',
    LISTEN_FOR_REACTIONS: settings.listenForReactions === 'off' ? 'false' : 'true',
    SOURCE_CONTEXT_WEB_RESEARCH: openrouterPlanning && settings.sourceContextWebResearch !== 'off' ? 'true' : 'false',
    JEV_THRESHOLD: settings.jevThreshold,
    JEV_SELF_CONTAINED_THRESHOLD: settings.jevSelfContainedThreshold,
    JEV_FAITHFUL_TO_SOURCE_THRESHOLD: settings.jevFaithfulToSourceThreshold,
    JEV_TITLE_SUPPORTED_THRESHOLD: settings.jevTitleSupportedThreshold,
    JEV_SPONSOR_THRESHOLD: settings.jevSponsorThreshold,
    JEV_EVIDENCE_THRESHOLD: settings.jevEvidenceThreshold,
    JEV_CUT_THRESHOLD: settings.jevCutThreshold,
    // The review runs on every provider: Jev on OpenRouter, the chosen model otherwise.
    JEV_ENABLED: settings.jevEnabled === 'on' ? 'true' : 'false',
    // Frames go only to a model that can read them. On the Claude plan, Read images is the one switch for them.
    JEV_VISUAL_CONTEXT: (settings.aiProvider === 'claude-plan' || settings.jevVisualContext === 'on') && providerReadsImages(settings) ? 'true' : 'false',
    LOCAL_MODE: 'true',
    LOCAL_OUTPUT_DIR: settings.outputDirectory
  }
}
