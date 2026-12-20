import type { AssistantProviderStatus } from './assistant'

/**
 * AI provider and transcription choices, shared by the main process (gates,
 * settings validation) and the renderer (setup flow, Settings page) so both
 * always agree on what "configured" means.
 *
 * An empty string always means "not configured". Nothing here supplies a
 * hidden default for a URL or a custom model name.
 */

export const AI_PROVIDERS = ['openrouter', 'gemini', 'openai-compatible', 'claude-plan', 'agy-plan'] as const
export type AiProvider = (typeof AI_PROVIDERS)[number]

/**
 * Models offered on the Claude plan. Aliases always mean the latest model. Fable is left out: in a
 * background run Claude Code can charge usage credits for it without asking.
 */
export const CLAUDE_PLAN_MODELS = ['haiku', 'sonnet', 'opus'] as const
export type ClaudePlanModel = (typeof CLAUDE_PLAN_MODELS)[number]
export const DEFAULT_CLAUDE_PLAN_MODEL: ClaudePlanModel = 'sonnet'
export const CLAUDE_PLAN_MODEL_LABELS: Record<ClaudePlanModel, string> = { haiku: 'Haiku', sonnet: 'Sonnet', opus: 'Opus' }
export const CLAUDE_PLAN_MODEL_HINTS: Record<ClaudePlanModel, string> = {
  haiku: 'Fastest, and the lightest on your plan.',
  sonnet: 'Good for most videos.',
  opus: 'The strongest picks. Uses your plan the fastest.'
}
export const CLAUDE_PLAN_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type ClaudePlanEffort = (typeof CLAUDE_PLAN_EFFORTS)[number]
export const DEFAULT_CLAUDE_PLAN_EFFORT: ClaudePlanEffort = 'medium'
export const CLAUDE_PLAN_EFFORT_LABELS: Record<ClaudePlanEffort, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' }

/**
 * Why Claude Code cannot use the plan right now, or null. Only a sign-in that reports a plan passes:
 * anything else, such as an API key or a cloud account, would be billed rather than use the plan
 * the person chose.
 */
export function claudePlanBlock(status: Pick<AssistantProviderStatus, 'state' | 'plan'>): string | null {
  const fix = 'Or pick another AI provider in Settings → AI & transcription.'
  if (status.state === 'not-installed') return `Claude Code is not installed on this computer. Install it and sign in with your Claude plan. ${fix}`
  if (status.state === 'signed-out') return `Claude Code is not signed in. Open a terminal, run claude and sign in with your Claude plan. ${fix}`
  if (status.state === 'unknown') return `Claude Code did not report how it is signed in. Run claude update, then try again. ${fix}`
  if (!status.plan) return `Claude Code is signed in with an API key or another account, so this would not use your Claude plan. Sign in with your plan. ${fix}`
  return null
}

/**
 * The Google plan: clip picking through the Antigravity CLI (`agy`) signed in with the person's Google
 * account. Its models come from `agy models` when Settings opens, so new ones appear without an app
 * update; a saved id only has to look like one.
 *
 * agy's model ids carry their thinking level (gemini-4-hydrogen-xhigh), and agy refuses a separate
 * `--effort` that disagrees ("--model gemini-4-hydrogen-xhigh conflicts with --effort=low", agy 1.5.20).
 * So the one saved value is the listed id, sent as it is, and Settings splits the list into a model
 * and the levels agy offers for it.
 */
export const AGY_PLAN_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/
export const DEFAULT_AGY_PLAN_MODEL = 'gemini-3.8-flash-high'

/** The thinking levels that end agy's model ids, lowest first. */
export const AGY_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type AgyLevel = (typeof AGY_LEVELS)[number]
export const AGY_LEVEL_LABELS: Record<AgyLevel, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' }

/** A listed agy model id split into its model and thinking level; a model without a level has none. */
export function agyModelParts(id: string): { base: string; level: AgyLevel | null } {
  const match = /^(.+)-(low|medium|high|xhigh|max)$/.exec(id)
  return match ? { base: match[1], level: match[2] as AgyLevel } : { base: id, level: null }
}

/** One model in the Google plan's Model picker, with the ids of the levels agy lists for it, lowest first. */
export interface AgyModelGroup {
  key: string
  label: string
  options: { level: AgyLevel | null; id: string }[]
}

/** agy's model list as models and their levels: "Gemini 4 Hydrogen (High)" and "(Low)" become one model with two levels. */
export function agyModelGroups(models: readonly { id: string; label: string }[]): AgyModelGroup[] {
  const groups: AgyModelGroup[] = []
  for (const model of models) {
    const { base, level } = agyModelParts(model.id)
    let group = groups.find((item) => item.key === base)
    if (!group) {
      // The label without its level, when agy names one: "Gemini 4 Hydrogen (High)" -> "Gemini 4 Hydrogen".
      const label = level ? model.label.replace(/\s*\((?:low|medium|high|x-?high|max)\)\s*$/i, '') : model.label
      group = { key: base, label, options: [] }
      groups.push(group)
    }
    if (!group.options.some((option) => option.id === model.id)) group.options.push({ level, id: model.id })
  }
  const rank = (level: AgyLevel | null): number => (level === null ? -1 : AGY_LEVELS.indexOf(level))
  for (const group of groups) group.options.sort((a, b) => rank(a.level) - rank(b.level))
  return groups
}

/** A saved agy model id as the Create page shows it: "gemini-4-hydrogen · Extra high effort". */
export function agyPlanLabel(id: string): string {
  const { base, level } = agyModelParts(id)
  return level ? `${base} · ${AGY_LEVEL_LABELS[level]} effort` : id
}

/** The id to save when the person picks another model: the same level if it has one, else medium, else its first. */
export function agyModelForGroup(group: AgyModelGroup, level: AgyLevel | null): string {
  return (group.options.find((option) => option.level === level) ?? group.options.find((option) => option.level === 'medium') ?? group.options[0]).id
}

/** Why agy cannot pick clips right now, or null. `signedIn` is null when agy could not say (signed out or offline). */
export function agyPlanBlock(status: { installed: boolean; signedIn: boolean | null }): string | null {
  const fix = 'Or pick another AI provider in Settings → AI & transcription.'
  if (!status.installed) return `The Antigravity CLI (agy) is not installed on this computer. Install it, run agy once in a terminal and sign in with your Google account. ${fix}`
  if (status.signedIn !== true) return `agy did not show that it is signed in. Open a terminal, run agy and sign in with your Google account, and check that you are online. ${fix}`
  return null
}

/** OpenRouter's cloud, the person's own OpenAI-compatible endpoint, Gemini, or Whisper on this computer. */
export const TRANSCRIPTION_SOURCES = ['cloud', 'endpoint', 'gemini', 'local'] as const
export type TranscriptionSource = (typeof TRANSCRIPTION_SOURCES)[number]

/**
 * Speech to text → Gemini: Google's transcription model through the Interactions API, with the Gemini
 * key (https://ai.google.dev/gemini-api/docs/transcribe, read 2026-12-11). The engine sends clip jobs
 * there; main sends the Test and the audio for titles and captions.
 */
export const GEMINI_INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions'
export const DEFAULT_GEMINI_TRANSCRIPTION_MODEL = 'gemini-transcribe-1'

/**
 * Google's Gemini Decision models for the clip review, through the Decisions API with the Gemini key
 * (https://aistudio.google.com/docs/decisions-api, read 2026-12-19). Both take the same request and give the same
 * answers; Decision 2 (released 2026-12-15) is more accurate and faster at the same price, and its yes/no answers use
 * the whole 0–1 range, so the same pass marks can keep or drop different clips than Decision 1.
 */
export const GEMINI_DECISION_MODELS = [
  { id: 'gemini-decision-1', label: 'Gemini Decision 1' },
  { id: 'gemini-decision-2', label: 'Gemini Decision 2' }
] as const
export type GeminiDecisionModel = (typeof GEMINI_DECISION_MODELS)[number]['id']
export const GEMINI_DECISION_MODEL_IDS: readonly GeminiDecisionModel[] = GEMINI_DECISION_MODELS.map((model) => model.id)
/**
 * What reviews the clips: one model, or both. Both: Decision 2 reviews each clip; once its requests for the day are used,
 * Decision 1 reviews the rest; once Decision 1's are used too, the rest are made without Gemini's review
 * (engine/clip_engine/services/gemini_decision.py FallbackDecision). With one model, its used day stops the job.
 */
export const GEMINI_DECISION_CHOICES = [...GEMINI_DECISION_MODELS, { id: 'both', label: 'Both' }] as const
export type GeminiDecisionChoice = (typeof GEMINI_DECISION_CHOICES)[number]['id']
export const GEMINI_DECISION_CHOICE_IDS: readonly GeminiDecisionChoice[] = GEMINI_DECISION_CHOICES.map((choice) => choice.id)
/** Decision 1 stays the default, so a review that is already on keeps the model it had. */
export const DEFAULT_GEMINI_DECISION_MODEL: GeminiDecisionChoice = 'gemini-decision-1'

export const LOCAL_WHISPER_MODES = ['builtin', 'server'] as const
export type LocalWhisperMode = (typeof LOCAL_WHISPER_MODES)[number]

/** Google's OpenAI-compatible endpoint for the Gemini API. */
export const GEMINI_OPENAI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai'
export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash'
/** Offered while typing a Gemini model, before Test connection has listed the models a key can use. */
export const GEMINI_MODEL_SUGGESTIONS: readonly string[] = ['gemini-3.8-flash', 'gemini-3.1-pro-preview', 'gemini-3.5-flash-lite']
export const DEFAULT_LOCAL_WHISPER_MODEL = 'small'

/** One line of a Test connection result. `words` and `heard` belong to the transcription endpoint's test. */
export type ProviderCheckId = 'server' | 'key' | 'model' | 'json' | 'images' | 'words' | 'heard'
export type ProviderCheckState = 'ok' | 'failed' | 'warning' | 'skipped'
export interface ProviderCheck {
  id: ProviderCheckId
  state: ProviderCheckState
  /** A fixed sentence, plus at most the model name the person typed. Never provider text. */
  message: string
}

export const PROVIDER_CHECK_LABELS: Record<ProviderCheckId, string> = {
  server: 'Server',
  key: 'Key',
  model: 'Model',
  json: 'JSON answers',
  images: 'Images',
  words: 'Word timings',
  heard: 'Words heard'
}

/**
 * What testing the transcription endpoint tells the Settings page. Never contains a key. Messages are fixed
 * sentences; words is the endpoint's own transcript of the test clip, cut down to letters, digits and simple punctuation.
 */
export interface TranscriptionTestResult {
  ok: boolean
  message: string
  checks: ProviderCheck[]
  /** The words the endpoint sent back for the test clip, with their times in seconds. At most 40. */
  words: { word: string; start: number; end: number }[]
  /** What was tested (transcriptionTestSubject), so a result is not shown for settings changed since. */
  subject: string
}

/** Which endpoint and model, or which Gemini model, a transcription test result is about. */
export function transcriptionTestSubject(settings: {
  transcriptionSource?: TranscriptionSource; geminiTranscriptionModel?: string; transcriptionEndpointUrl: string; transcriptionEndpointModel: string
}): string {
  if (settings.transcriptionSource === 'gemini') return `gemini|${(settings.geminiTranscriptionModel ?? '').trim()}`
  const checked = checkEndpointUrl(settings.transcriptionEndpointUrl)
  return `endpoint|${checked.ok ? checked.url : ''}|${settings.transcriptionEndpointModel.trim()}`
}

/** The OpenAI-style transcription URL for an endpoint base such as https://api.openai.com/v1, as the engine builds it. */
export function transcriptionEndpointUrl(base: string): string {
  const raw = base.trim().replace(/\/+$/, '')
  if (!raw) return ''
  if (raw.endsWith('/audio/transcriptions')) return raw
  return raw.endsWith('/v1') ? `${raw}/audio/transcriptions` : `${raw}/v1/audio/transcriptions`
}

/** What "Test connection" tells the Settings page. Never contains a key or a provider reply. */
export interface ProviderTestResult {
  ok: boolean
  message: string
  /** Model ids the provider lists, for the model field's suggestions. At most 200. */
  models: string[]
  checks: ProviderCheck[]
  /** Whether the model read the test image, or null when that was not tested. */
  readsImages: boolean | null
  /** What was tested (testSubject), so a result is not shown for settings changed since. */
  subject: string
}

/** Which provider, endpoint and model a Test connection result is about. */
export function testSubject(provider: AiProvider, settings: {
  openaiCompatibleUrl: string; openaiCompatibleModel: string; geminiModel: string
  claudePlanModel?: string; claudePlanEffort?: string; claudePlanVision?: string
  agyPlanModel?: string
}): string {
  if (provider === 'gemini') return `gemini|${(settings.geminiModel || DEFAULT_GEMINI_MODEL).trim()}`
  if (provider === 'claude-plan') return `claude-plan|${settings.claudePlanModel}|${settings.claudePlanEffort}|${settings.claudePlanVision}`
  if (provider === 'agy-plan') return `agy-plan|${settings.agyPlanModel}`
  if (provider === 'openai-compatible') {
    const checked = checkEndpointUrl(settings.openaiCompatibleUrl)
    return `openai-compatible|${checked.ok ? checked.url : ''}|${settings.openaiCompatibleModel.trim()}`
  }
  return 'openrouter'
}

/**
 * Whether the chosen provider is sent video frames: always OpenRouter and Gemini, and a custom
 * endpoint or the Claude plan only when the person said so.
 */
export function providerReadsImages(settings: { aiProvider: AiProvider; openaiCompatibleVision: string; claudePlanVision: string }): boolean {
  if (settings.aiProvider === 'openai-compatible') return settings.openaiCompatibleVision === 'on'
  if (settings.aiProvider === 'claude-plan') return settings.claudePlanVision === 'on'
  // agy's print mode takes text only, so the Google plan never gets frames.
  if (settings.aiProvider === 'agy-plan') return false
  return true
}

/**
 * What the Test connection result suggests for "This model can read images" on a custom endpoint:
 * turn it on when the model read the test image, off when it could not. Gemini always reads images.
 */
export function visionAdvice(provider: AiProvider, readsImages: boolean | null, visionOn: boolean): 'turn-on' | 'turn-off' | null {
  if (provider !== 'openai-compatible' || readsImages === null) return null
  if (readsImages && !visionOn) return 'turn-on'
  if (!readsImages && visionOn) return 'turn-off'
  return null
}

/** How long BridgeClip waits for an OpenAI-compatible endpoint to answer one request, in minutes. */
export const OPENAI_COMPATIBLE_TIMEOUTS = ['5', '10', '30', '60', '120'] as const
export type OpenaiCompatibleTimeout = (typeof OPENAI_COMPATIBLE_TIMEOUTS)[number]
export const DEFAULT_OPENAI_COMPATIBLE_TIMEOUT: OpenaiCompatibleTimeout = '30'

/**
 * A saved OpenAI-compatible model: a card in Settings → AI & transcription. Clicking a card makes
 * it the model that plans clips. Its key stays in main (encrypted); the renderer sees `keySaved`.
 */
export interface ModelPreset {
  id: string
  /** What the card says; empty shows "model · host". */
  name: string
  url: string
  model: string
  /** 'on' when the model can read images, for smart framing. */
  vision: 'on' | 'off'
  timeout: OpenaiCompatibleTimeout
}
export interface PublicModelPreset extends ModelPreset {
  keySaved: boolean
}
/** A saved model being created (no id) or edited. `apiKey`: a string sets it, '' removes it, null keeps it. */
export interface ModelPresetInput {
  id?: string
  name: string
  url: string
  model: string
  apiKey: string | null
  vision: 'on' | 'off'
  timeout: OpenaiCompatibleTimeout
}
export const MAX_MODEL_PRESETS = 20
export const MAX_MODEL_PRESET_NAME = 60

/** A card name as saved: single spaces, no control characters, at most MAX_MODEL_PRESET_NAME characters. */
export function modelPresetName(value: string): string {
  return Array.from(value, (c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? ' ' : c)).join('')
    .replace(/\s+/g, ' ').trim().slice(0, MAX_MODEL_PRESET_NAME)
}

/** What a card is called: its name, or "model · host" when it has none. */
export function modelPresetLabel(preset: Pick<ModelPreset, 'name' | 'url' | 'model'>): string {
  if (preset.name) return preset.name
  try {
    return `${preset.model} · ${new URL(preset.url).host}`
  } catch {
    return preset.model
  }
}

/** An Ollama server: its default port 11434, or "ollama" in the host name. */
export function looksLikeOllama(url: string): boolean {
  try {
    const parsed = new URL(url.trim())
    return parsed.port === '11434' || parsed.hostname.toLowerCase().includes('ollama')
  } catch {
    return false
  }
}

/**
 * The settings change for choosing an AI provider. Cloud transcription runs on OpenRouter, so
 * choosing Gemini or a custom endpoint without an OpenRouter key also moves transcription to
 * Local Whisper; otherwise the next job would be blocked for a key the person never meant to add.
 * `movedEarlier` says that move was made by an earlier choice; going back to OpenRouter undoes it,
 * so looking at the other options (arrow keys select each one) leaves transcription as it was.
 */
export function aiProviderChange(
  provider: AiProvider, current: { openrouterConfigured: boolean; transcriptionSource: TranscriptionSource }, movedEarlier = false
): { aiProvider: AiProvider; transcriptionSource?: TranscriptionSource } {
  if (provider === 'openrouter') {
    return { aiProvider: provider, ...(movedEarlier && current.transcriptionSource === 'local' ? { transcriptionSource: 'cloud' as const } : {}) }
  }
  const moveToLocal = !current.openrouterConfigured && current.transcriptionSource === 'cloud'
  return { aiProvider: provider, ...(moveToLocal ? { transcriptionSource: 'local' as const } : {}) }
}

export const AI_PROVIDER_LABELS: Record<AiProvider, string> = {
  openrouter: 'OpenRouter',
  gemini: 'Google Gemini',
  'openai-compatible': 'OpenAI-compatible',
  'claude-plan': 'Claude plan',
  'agy-plan': 'Google plan'
}

export interface LocalWhisperModelInfo {
  id: string
  label: string
  /** Plain-words speed and quality note for the model picker. */
  hint: string
  /** Approximate one-time download the first time the model is used. */
  downloadMb: number
}

/** Models the built-in Whisper engines understand, smallest first. */
export const LOCAL_WHISPER_MODELS: readonly LocalWhisperModelInfo[] = [
  { id: 'tiny', label: 'Tiny', hint: 'Fastest, roughest captions. Good for a quick test.', downloadMb: 75 },
  { id: 'tiny.en', label: 'Tiny (English)', hint: 'Fastest, roughest captions. English audio only.', downloadMb: 75 },
  { id: 'base', label: 'Base', hint: 'Fast. Fine for clear, single-speaker audio.', downloadMb: 145 },
  { id: 'base.en', label: 'Base (English)', hint: 'Fast. Fine for clear English, single-speaker audio.', downloadMb: 145 },
  { id: 'small', label: 'Small', hint: 'Recommended on most computers. Good accuracy at a reasonable speed.', downloadMb: 480 },
  { id: 'small.en', label: 'Small (English)', hint: 'Good accuracy at a reasonable speed. English audio only.', downloadMb: 480 },
  { id: 'medium', label: 'Medium', hint: 'Better with accents and noise. Several times slower than Small without a GPU.', downloadMb: 1500 },
  { id: 'medium.en', label: 'Medium (English)', hint: 'Better with accents and noise, English audio only. Slow without a GPU.', downloadMb: 1500 },
  { id: 'turbo', label: 'Turbo', hint: 'Near the best accuracy and much faster than Large. Needs a GPU or a lot of patience.', downloadMb: 1600 },
  { id: 'large-v3', label: 'Large v3', hint: 'Best accuracy. Slow without a GPU.', downloadMb: 3000 }
]

const LOCAL_WHISPER_MODEL_IDS: readonly string[] = [
  ...LOCAL_WHISPER_MODELS.map((model) => model.id),
  'large', 'large-v1', 'large-v2', 'large-v3-turbo'
]

/** A model or deployment name sent to a provider: no spaces, no control characters. */
const SAFE_MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/

export function isSafeModelName(value: string): boolean {
  return SAFE_MODEL_NAME.test(value)
}

export function isBuiltinWhisperModel(value: string): boolean {
  return LOCAL_WHISPER_MODEL_IDS.includes(value)
}

export type HostClass = 'loopback' | 'private' | 'public' | 'blocked'

const MAX_ENDPOINT_URL_LENGTH = 512

function ipv4Octets(host: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return null
  const octets = match.slice(1).map(Number)
  return octets.every((part) => part <= 255) ? octets : null
}

function classifyIpv4(octets: number[]): HostClass {
  const [a, b] = octets
  if (a === 0 || a >= 224) return 'blocked'
  if (a === 169 && b === 254) return 'blocked'
  // 100.64.0.0/10 (carrier-grade NAT and Tailscale, which also covers the 100.100.100.200 metadata
  // address). The engine's network guard refuses it, so a URL there could never work: fail closed here too.
  if (a === 100 && b >= 64 && b <= 127) return 'blocked'
  if (a === 127) return 'loopback'
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private'
  return 'public'
}

/** The IPv4 address inside an IPv4-mapped IPv6 literal such as ::ffff:7f00:1, or null. */
function mappedIpv4(host: string): number[] | null {
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host)
  if (hex) {
    const high = parseInt(hex[1], 16)
    const low = parseInt(hex[2], 16)
    return [high >> 8, high & 255, low >> 8, low & 255]
  }
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host)
  return dotted ? ipv4Octets(dotted[1]) : null
}

/**
 * Where a host sits: this computer, a private network, the public internet, or
 * somewhere a provider URL must never point (link-local, cloud metadata,
 * unspecified and multicast addresses).
 */
export function classifyHost(rawHost: string): HostClass {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (!host || host === '::') return 'blocked'
  if (host === 'metadata' || host === 'metadata.google.internal' || host === 'instance-data') return 'blocked'
  const v4 = ipv4Octets(host)
  if (v4) return classifyIpv4(v4)
  if (host.includes(':')) {
    const mapped = mappedIpv4(host)
    if (mapped) return classifyIpv4(mapped)
    if (host === '::1') return 'loopback'
    if (host === 'fd00:ec2::254' || /^fe[89ab]/.test(host) || host.startsWith('ff')) return 'blocked'
    if (/^f[cd]/.test(host)) return 'private'
    return 'public'
  }
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback'
  // Local names resolve inside the network: .local, .lan, .internal and bare hostnames
  // such as host.docker.internal or a NAS called "mini".
  if (host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.internal') || !host.includes('.')) return 'private'
  return 'public'
}

export type EndpointCheck = { ok: true; url: string } | { ok: false; error: string }

/**
 * Validates a provider or Whisper server URL. Only http(s) with no embedded
 * credentials, query or fragment (a key in the URL would be stored unencrypted),
 * plain http only for this computer or a private network, and never an address
 * reserved for link-local or cloud-metadata use. An empty value is valid and means
 * "not configured".
 */
export function checkEndpointUrl(value: string): EndpointCheck {
  const trimmed = value.trim()
  if (!trimmed) return { ok: true, url: '' }
  if (trimmed.length > MAX_ENDPOINT_URL_LENGTH) return { ok: false, error: 'The URL is too long.' }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: 'Enter a full URL such as http://localhost:11434/v1.' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, error: 'Use an http:// or https:// URL.' }
  if (parsed.username || parsed.password) return { ok: false, error: 'Remove the username and password from the URL. Put the key in the API key field.' }
  if (parsed.search || parsed.hash) return { ok: false, error: 'Remove everything after the path (no ? or #).' }
  const hostClass = classifyHost(parsed.hostname)
  if (hostClass === 'blocked') return { ok: false, error: 'That address is not allowed for a provider.' }
  if (parsed.protocol === 'http:' && hostClass === 'public') return { ok: false, error: 'Use https:// for servers outside your own network.' }
  return { ok: true, url: trimmed.replace(/\/+$/, '') }
}

export const LOCAL_WHISPER_URL_MESSAGE =
  'Local Whisper must run on this computer or your private network. For a cloud service, choose Your endpoint under Speech to text.'

/**
 * Validates the URL of a Whisper server chosen under "Local Whisper". The privacy promise of that
 * option is that audio stays on this computer or the user's own network, so a public host is
 * refused rather than quietly accepted. An empty value is valid and means "not configured".
 */
export function checkLocalWhisperUrl(value: string): EndpointCheck {
  const checked = checkEndpointUrl(value)
  if (!checked.ok || !checked.url) return checked
  return isLocalEndpoint(checked.url) ? checked : { ok: false, error: LOCAL_WHISPER_URL_MESSAGE }
}

/** True when a configured URL points at this computer or a private network. */
export function isLocalEndpoint(url: string): boolean {
  try {
    const hostClass = classifyHost(new URL(url).hostname)
    return hostClass === 'loopback' || hostClass === 'private'
  } catch {
    return false
  }
}

/**
 * The settings change for switching between built-in Whisper and a Whisper server. A model name
 * that only suits the other mode would be rejected, so the model moves to one that fits. It takes
 * the model as it is when the change is applied, not as it was when the button was pressed.
 */
export function localWhisperModeChange(mode: LocalWhisperMode, currentModel: string): { localWhisperMode: LocalWhisperMode; localWhisperModel?: string } {
  const fits = mode === 'builtin' ? isBuiltinWhisperModel(currentModel) : isSafeModelName(currentModel)
  return { localWhisperMode: mode, ...(fits ? {} : { localWhisperModel: DEFAULT_LOCAL_WHISPER_MODEL }) }
}

/** What the setup gate needs to know. Every field is available to the renderer. */
export interface ProviderSetupInput {
  aiProvider: AiProvider
  openrouterConfigured: boolean
  geminiConfigured: boolean
  openaiCompatibleUrl: string
  openaiCompatibleModel: string
  transcriptionSource: TranscriptionSource
  localWhisperMode: LocalWhisperMode
  localWhisperUrl: string
  transcriptionEndpointUrl: string
  transcriptionEndpointModel: string
  /** Optional so callers/fixtures that omit it behave as 'off'. */
  geminiDecisionReview?: string
}

export type SetupGapId = 'openrouter-key' | 'gemini-key' | 'openai-model' | 'whisper-url' | 'transcription-endpoint'

export interface SetupGap {
  id: SetupGapId
  /** Short noun phrase for a button or sidebar label: "OpenRouter key". */
  label: string
  /** One sentence for the person, plain words. */
  message: string
  /** What the Create page's disabled button says, where that differs from `message`. */
  blocked?: string
}

/** Whether the chosen AI provider has what it needs to pick clips. */
export function aiReady(input: ProviderSetupInput): boolean {
  if (input.aiProvider === 'openrouter') return input.openrouterConfigured
  if (input.aiProvider === 'gemini') return input.geminiConfigured
  // Claude Code and agy sign in on their own. Whether they are installed and signed in is checked when a job starts.
  if (input.aiProvider === 'claude-plan' || input.aiProvider === 'agy-plan') return true
  return Boolean(input.openaiCompatibleUrl.trim() && input.openaiCompatibleModel.trim())
}

/** Whether the chosen way of turning speech into text has what it needs. */
export function transcriptionReady(input: ProviderSetupInput): boolean {
  if (input.transcriptionSource === 'cloud') return input.openrouterConfigured
  // The key is optional: a self-hosted service may need none.
  if (input.transcriptionSource === 'endpoint') return Boolean(input.transcriptionEndpointUrl.trim() && input.transcriptionEndpointModel.trim())
  // The model always has a value: an empty one saves as the default.
  if (input.transcriptionSource === 'gemini') return input.geminiConfigured
  return input.localWhisperMode === 'builtin' || Boolean(input.localWhisperUrl.trim())
}

/** Everything still missing before a clip job can start. Empty means the choices are complete. */
export function setupGaps(input: ProviderSetupInput): SetupGap[] {
  const gaps: SetupGap[] = []
  if (input.aiProvider === 'openrouter' && !input.openrouterConfigured) {
    gaps.push({
      id: 'openrouter-key',
      label: 'OpenRouter key',
      message: 'Add your OpenRouter API key.',
      // Unchanged for people who only use OpenRouter.
      blocked: 'Add your OpenRouter key above to start.'
    })
  } else if (input.aiProvider === 'gemini' && !input.geminiConfigured) {
    gaps.push({ id: 'gemini-key', label: 'Gemini key', message: 'Add your Google Gemini API key.' })
  } else if (input.aiProvider === 'openai-compatible') {
    // The endpoint fields come from the saved model that is chosen; both are empty when none is.
    if (!input.openaiCompatibleUrl.trim() || !input.openaiCompatibleModel.trim()) {
      gaps.push({ id: 'openai-model', label: 'a model', message: 'Choose one of your saved models, or add one.' })
    }
  }
  if (input.transcriptionSource === 'cloud') {
    // OpenRouter is already reported when it is also the AI provider.
    if (input.aiProvider !== 'openrouter' && !input.openrouterConfigured) {
      gaps.push({
        id: 'openrouter-key',
        label: 'OpenRouter key',
        message: 'Cloud transcription uses OpenRouter. Add an OpenRouter key, or switch transcription to Local Whisper.'
      })
    }
  } else if (input.transcriptionSource === 'endpoint') {
    if (!transcriptionReady(input)) {
      gaps.push({ id: 'transcription-endpoint', label: 'a transcription endpoint', message: 'Enter your transcription endpoint’s URL and model name, or pick another Speech to text.' })
    }
  } else if (input.transcriptionSource === 'gemini') {
    // The key is already reported when Gemini also picks the clips.
    if (!input.geminiConfigured && input.aiProvider !== 'gemini') {
      gaps.push({ id: 'gemini-key', label: 'Gemini key', message: 'Gemini transcription uses your Google Gemini API key. Add it, or pick another Speech to text.' })
    }
  } else if (input.localWhisperMode === 'server' && !input.localWhisperUrl.trim()) {
    gaps.push({ id: 'whisper-url', label: 'Whisper server URL', message: 'Enter your Whisper server URL, or use the built-in Whisper.' })
  }
  if (input.geminiDecisionReview === 'on' && !input.geminiConfigured && !gaps.some((gap) => gap.id === 'gemini-key')) {
    gaps.push({
      id: 'gemini-key',
      label: 'Gemini key',
      message: 'Review by Gemini Decision uses your Google Gemini API key. Add it, or turn the review off.'
    })
  }
  return gaps
}

/**
 * Why titles and captions cannot be written with the saved choices, or null. Writing needs the
 * chosen AI provider, and a way to transcribe the clip: OpenRouter's cloud, the person's endpoint, or Local Whisper.
 */
export function metadataWriterGap(input: ProviderSetupInput): string | null {
  if (!aiReady(input)) {
    return `Titles and captions are written by your AI provider, ${AI_PROVIDER_LABELS[input.aiProvider]}. Finish setting it up in Settings → AI & transcription.`
  }
  if (input.transcriptionSource === 'cloud' && !input.openrouterConfigured) {
    return 'Clips are transcribed with OpenRouter’s cloud for titles and captions. Add an OpenRouter key, or switch Speech to text to Local Whisper in Settings.'
  }
  if (input.transcriptionSource === 'endpoint' && !transcriptionReady(input)) {
    return 'Enter your transcription endpoint’s URL and model name in Settings to transcribe clips for titles and captions.'
  }
  if (input.transcriptionSource === 'gemini' && !transcriptionReady(input)) {
    return 'Clips are transcribed with Gemini for titles and captions. Add your Gemini API key in Settings → AI & transcription.'
  }
  if (input.transcriptionSource === 'local' && input.localWhisperMode === 'server' && !input.localWhisperUrl.trim()) {
    return 'Enter your Whisper server URL in Settings, or use the built-in Whisper, to transcribe clips for titles and captions.'
  }
  return null
}

/** Short label for the sidebar and the Create page prompt. */
export function describeGaps(gaps: readonly SetupGap[]): string {
  if (gaps.length === 0) return ''
  if (gaps.length > 1) return 'Finish setup'
  return `Add ${gaps[0].label}`
}
