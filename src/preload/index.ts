import type { JevThresholdSettings } from '../shared/jev-settings'
import type { LibraryClipTarget } from '../shared/library-posting'
import type { AutomationReviewResult } from '../shared/automations'
import type { CandidateEdit, EditorProgressSummary, EditorSession } from '../shared/clip-editor'
import type { JobOutput } from '../shared/job-output'
import type { EditAudit } from '../shared/editorial'
import { contextBridge, ipcRenderer } from 'electron'
import type {
  ZernioConnectOptions,
  ZernioConnectResult,
  ZernioConnectStart,
  ZernioOverview,
  ZernioPendingConnect,
  ZernioPlatform,
  ZernioProfile,
  ZernioSyncResult,
  ZernioStatusCheck
} from '../shared/zernio'
import type { ClipMediaInfo, PostClipRequest, PostClipResult, PostProgress, PostRecord, PostsRefreshResult, TikTokCreatorInfo, TikTokLegalLink } from '../shared/zernio-posts'
import type { ClipJobRequest, JobSnapshot } from '../shared/jobs'
import type { MetadataEnhancement, AutomationSourceGroup, AutomationBatchResult, AutomationSourceContext, Automation, AutomationUpdate, AutomationTikTokReview, AutomationTikTokReviewUpdate } from '../shared/automations'
import type { LibraryClipPostingStatus, LibraryEnhancementOptions, LibraryRunPostingCounts } from '../shared/library-posting'
import type { OpenRouterCatalog } from '../shared/openrouter-models'
import type { UpdateInstallAnswer, UpdateInstallRequest, UpdateState } from '../shared/updates'
import type { OutputStorageUsage } from '../shared/output-storage'
import type { YouTubePreview } from '../shared/youtube-preview'
import type {
  AppDataScope,
  AssistantConversation,
  AssistantApprovalRequest,
  AssistantConversationSummary,
  AssistantEvent,
  AssistantNavigationPage,
  AssistantPreferences,
  AssistantCliProviderId,
  AssistantProviderId,
  AssistantProviderStatus,
  AssistantSignInState
} from '../shared/assistant'

import type {
  AgyAccountAction, AgyStatus, LongformSettingsUpdate, LongformSettingsView, LongformSkillCheck, LongformSkillInfo, LongformTaskChoice, LongformTaskId, QwenCheck
} from '../shared/longform'
import type {
  ActivityEntry, ApprovalId, DeletePreview, DeleteResult, NewVideoRequest, RunMode, RunnerSnapshot, SkillTask, VideoDetail, VideoSummary
} from '../shared/longform-videos'
import type { NarrationView, ResearchView, ScriptEdit, ScriptView } from '../shared/longform-content'
import type {
  FreesoundMusicPage, FreesoundResult, ImagesView, LongformLink, MusicChanged, MusicChoice, MusicEdit, MusicMood, MusicPreview, SoundLibraryView, StarterMusic, StoryboardView, StyleSummary, VideoMusicView, VideoSoundView
} from '../shared/longform-look'
import type { ChapterRenderView, LibraryEntry, ReviewView, YouTubeView } from '../shared/longform-final'
import type {
  ChapterDraft, NewReviewNote, ReviewEvent, ReviewNoteChange, ReviewNotesView, ReviewPlayerState, ReviewPointing, ReviewSession, ReviewShape
} from '../shared/longform-review'
import type {
  ApplyStyleChoice, ApplyStylePreview, SkillImportReview, StyleBoardView, StyleChatEvent, StyleChatSend, StyleChatView, StyleKitView, StyleSkill, StyleSkillsView, StyleVersionLook, StyleVersionsView
} from '../shared/longform-style-chat'
import type { DesignVoiceRequest, SaveVoiceRequest, SavedVoice, TestVoiceRequest, VoiceLabState } from '../shared/longform-voices'
import type { AiProvider, LocalWhisperMode, ModelPresetInput, ClaudePlanEffort, ClaudePlanModel, OpenaiCompatibleTimeout, ProviderTestResult, PublicModelPreset, TranscriptionTestResult, TranscriptionSource } from '../shared/providers'
import type { LocalWhisperDevice, LocalWhisperLanguage, LocalWhisperStatus, WhisperDeleteRequest, WhisperDeleteResult, WhisperListing, WhisperSetupProgress, WhisperSetupResult } from '../shared/whisper-models'
import type { ScreenFraming, WebcamLocation, WebcamPosition } from '../shared/framing'
import type { VideoEncoder } from '../shared/video-encoder'
export type { ScreenFraming, VideoEncoder, WebcamLocation, WebcamPosition }
export type { AiProvider, ClaudePlanEffort, ClaudePlanModel, LocalWhisperDevice, LocalWhisperLanguage, LocalWhisperMode, LocalWhisperStatus, TranscriptionSource, WhisperDeleteRequest, WhisperDeleteResult, WhisperListing, WhisperSetupProgress, WhisperSetupResult }

export type { ModelPresetInput, ProviderCheck, ProviderTestResult, PublicModelPreset, TranscriptionTestResult } from '../shared/providers'

export interface ClipSettings extends JevThresholdSettings {
  openrouterConfigured: boolean
  zernioConfigured: boolean
  geminiConfigured: boolean
  openaiCompatibleConfigured: boolean
  aiProvider: AiProvider
  geminiModel: string
  /** Saved OpenAI-compatible models (cards), without their keys. */
  modelPresets: PublicModelPreset[]
  /** The card that plans clips when the provider is OpenAI-compatible; '' when none is chosen. */
  activeModelPreset: string
  /** The chosen card's endpoint, read-only here: main fills these from `activeModelPreset`. */
  openaiCompatibleUrl: string
  openaiCompatibleModel: string
  openaiCompatibleVision: string
  openaiCompatibleTimeout: OpenaiCompatibleTimeout
  claudePlanModel: ClaudePlanModel
  claudePlanEffort: ClaudePlanEffort
  /** 'on' when the Claude plan is sent video frames. */
  claudePlanVision: string
  /** The Google plan's agy model id, its thinking level included (gemini-4-hydrogen-xhigh). */
  agyPlanModel: string
  transcriptionSource: TranscriptionSource
  /** Your endpoint under Speech to text; the key never leaves main (transcriptionEndpointConfigured says one is saved). */
  transcriptionEndpointUrl: string
  transcriptionEndpointModel: string
  transcriptionEndpointConfigured: boolean
  /** Gemini under Speech to text: the transcription model. It uses the Gemini key (geminiConfigured). */
  geminiTranscriptionModel: string
  /** The person's Gemini limits as typed (whole numbers, empty for none), the Gemini Decision review ('on'/'off') and its model. */
  geminiTranscriptionRpm: string
  geminiTranscriptionTpm: string
  geminiTranscriptionRpd: string
  geminiDecisionReview: string
  geminiDecisionModel: string
  geminiDecisionRpm: string
  geminiDecisionTpm: string
  geminiDecisionRpd: string
  /** Saved keys this computer could not decrypt, by name; they need entering again. */
  unreadableKeys: string[]
  localWhisperMode: LocalWhisperMode
  localWhisperUrl: string
  localWhisperModel: string
  localWhisperDevice: LocalWhisperDevice
  localWhisperLanguage: LocalWhisperLanguage
  webcamPosition: WebcamPosition
  webcamLocation: WebcamLocation
  screenFraming: ScreenFraming
  videoEncoder: VideoEncoder
  clipJudge: string
  chatMomentChecks: string
  listenForReactions: string
  jevEnabled: string
  jevVisualContext: string
  sourceContextWebResearch: string
  outputDirectory: string
  pythonPath: string
  customVocabulary: string
}

export type { ClipJobRequest, JobSnapshot } from '../shared/jobs'

export interface HistoryEntry {
  editorProject?: boolean
  candidateCount?: number
  favorite?: boolean
  jobId: string
  date: string
  videoTitle: string
  clipCount: number
  status: 'completed' | 'failed' | 'cancelled' | 'running' | 'interrupted' | 'incomplete'
  outputDir: string
  totalCostUsd: number | null
  finishedAt: string | null
  durationMs: number | null
  errorMessage: string | null
  /** A stopped run from an earlier session that saved its options: it can run again. */
  canRunAgain?: boolean
  /** ...and it saved a transcript to continue from. */
  canContinue?: boolean
}

export interface ToolStatus {
  python: boolean
  pythonDeps: boolean
  pythonPath: string
  pythonError: string | null
  pythonHint?: string | null
  pythonRepairCommand?: string | null
  ffmpeg: boolean
  ffmpegCaptions: boolean
  /** The caption check didn't finish in time: the PC is busy, nothing is known to be missing. */
  ffmpegCaptionsBusy?: boolean
  ffprobe: boolean
  ytdlp: boolean
  engine: boolean
  enginePath: string
  bridgeRunner: boolean
  bridgePath: string
  /** The checks among these that ran out of time: the PC is busy, and nothing is known about those tools (BUG-253). */
  tooBusy?: string[]
}

export interface BridgeClipAPI {
  source: { youtubePreview: (url: string, details?: boolean) => Promise<YouTubePreview> }
  /** Chat with the user's own Claude Code or Codex, signed in with their subscription. */
  assistant: {
    status: (fresh?: boolean) => Promise<AssistantProviderStatus[]>
    onStatus: (cb: (status: AssistantProviderStatus) => void) => () => void
    preferences: () => Promise<AssistantPreferences>
    savePreferences: (preferences: Partial<AssistantPreferences>) => Promise<AssistantPreferences>
    conversations: () => Promise<AssistantConversationSummary[]>
    conversation: (id: string) => Promise<AssistantConversation | null>
    deleteConversation: (id: string) => Promise<AssistantConversationSummary[]>
    running: () => Promise<string[]>
    send: (message: { conversationId: string | null; provider: AssistantProviderId; model: string; text: string }) => Promise<{ conversationId: string; messageId: string }>
    stop: (conversationId: string) => Promise<void>
    approve: (requestId: string, allowed: boolean) => Promise<void>
    /** Approval cards still waiting in main, for a window that reloaded (BUG-078). */
    approvals: () => Promise<AssistantApprovalRequest[]>
    /** Copy the provider's install or sign-in command. */
    copyCommand: (provider: AssistantCliProviderId, which: 'install' | 'signIn') => Promise<boolean>
    onEvent: (cb: (event: AssistantEvent) => void) => () => void
    signIn: {
      start: (provider: AssistantCliProviderId) => Promise<AssistantSignInState>
      state: (provider: AssistantCliProviderId) => Promise<AssistantSignInState>
      submitCode: (provider: AssistantCliProviderId, code: string) => Promise<void>
      cancel: (provider: AssistantCliProviderId) => Promise<void>
      openPage: (provider: AssistantCliProviderId) => Promise<boolean>
      onState: (cb: (state: AssistantSignInState) => void) => () => void
    }
  }
  app: {
    /** Main-side data changed (e.g. the assistant edited it); reload what's shown. */
    onDataChanged: (cb: (scope: AppDataScope) => void) => () => void
    /** The assistant asked the window to show a page. */
    onNavigate: (cb: (target: { page: AssistantNavigationPage; runDir: string | null }) => void) => () => void
    /** Which kinds of work are unsaved, so a blocked close can name them. */
    setUnsavedWork: (kinds: ('editor' | 'script' | 'settings')[]) => Promise<void>
    /** Loads the window again, after a page failed. */
    reloadWindow: () => Promise<void>
  }
  editor: {
    open: (path: string) => Promise<EditorSession>
    save: (path: string, revision: number, edits: CandidateEdit[]) => Promise<EditorSession>
    run: (path: string, revision: number, id: string, action: 'review' | 'export' | 'export-all' | 'scan-cameras') => Promise<EditorSession>
    cancel: (path: string) => Promise<void>
    replaceSource: (path: string, revision: number, replacement: string) => Promise<EditorSession>
    /** Status counts only; cheap enough for list rows and polling. */
    progress: (path: string) => Promise<EditorProgressSummary>
    freeMedia: (path: string, revision: number) => Promise<EditorSession>
    /** Main asks the renderer to save its unsaved work (clip edits, Settings text) before a close or quit continues. */
    onSaveBeforeClose: (callback: () => void) => () => void
    closeReady: (saved: boolean) => Promise<void>
  }
  edits: { inspect: (outputDir: string) => Promise<EditAudit> }
  models: { list: (refresh?: boolean) => Promise<OpenRouterCatalog> }
  automations: {
    reviewContent: (id: string, contentId: string, returnToQueue: boolean) => Promise<AutomationReviewResult>
    acknowledgeWarnings: (id: string | null, contentId?: string) => Promise<Automation[]>
    dismissMetadataError: (id: string, contentId: string) => Promise<Automation[]>
    libraryClip: (id: string, contentId: string) => Promise<LibraryClipTarget | null>
    showInFolder: (id: string, contentId: string) => Promise<boolean>
    reorder: (id: string, contentId: string, beforeId: string | null) => Promise<Automation[]>
    enhancementGroups: (id: string) => Promise<AutomationSourceGroup[]>
    enhanceBatch: (id: string, contentIds: string[], key: string, guidance?: string) => Promise<AutomationBatchResult>
    source: (id: string, contentId: string) => Promise<AutomationSourceContext | null>
    enhance: (id: string, contentId: string, options: { source?: AutomationSourceContext | null; research: boolean }) => Promise<Automation[]>
    resolveDraft: (id: string, contentId: string, draftId: string, apply: boolean) => Promise<Automation[]>
    list: () => Promise<Automation[]>
    create: (name: string) => Promise<Automation[]>
    update: (id: string, update: AutomationUpdate) => Promise<Automation[]>
    delete: (id: string) => Promise<Automation[]>
    retryContent: (id: string, contentId: string) => Promise<Automation[]>
    run: (id: string) => Promise<Automation[]>
    addContent: (id: string) => Promise<Automation[]>
    addLibraryClips: (id: string, outputDir: string, clipIndices: number[]) => Promise<Automation[]>
    updateContent: (id: string, contentId: string, update: { title: string; caption: string; returnToQueue?: boolean }) => Promise<Automation[]>
    prepareTikTokReview: (id: string, contentId: string) => Promise<AutomationTikTokReview>
    approveTikTokReview: (id: string, contentId: string, update: AutomationTikTokReviewUpdate) => Promise<Automation[]>
    removeContent: (id: string, contentId: string) => Promise<Automation[]>
  }
  settings: {
    load: () => Promise<ClipSettings>
    /** Pass true to count again instead of reusing a result from the last few seconds. */
    storageUsage: (fresh?: boolean) => Promise<OutputStorageUsage>
    save: (settings: ClipSettings) => Promise<ClipSettings>
    replaceApiKey: (key: 'openrouterApiKey' | 'zernioApiKey' | 'geminiApiKey' | 'openaiCompatibleApiKey' | 'transcriptionEndpointApiKey', value: string) => Promise<ClipSettings>
    /** Creates (no id) or edits a saved model card. Its key goes to main and never comes back. */
    saveModelPreset: (input: ModelPresetInput) => Promise<ClipSettings>
    deleteModelPreset: (id: string) => Promise<ClipSettings>
    selectOutputDir: () => Promise<string | null>
    /**
     * Asks the provider chosen in saved settings for its models, or, with `presetId`, that saved
     * model whether or not it is chosen. Uses the saved key, never one from the page.
     */
    testAiProvider: (provider: AiProvider, presetId?: string) => Promise<ProviderTestResult>
    /** Whether the saved Whisper choice can run: built-in Whisper importable, or a server that answers. */
    checkLocalWhisper: () => Promise<LocalWhisperStatus>
    /** Sends the 6-second speech clip to the saved transcription endpoint and checks every word comes back timed. */
    testTranscriptionEndpoint: () => Promise<TranscriptionTestResult>
    /** Requests sent to Gemini today (Pacific), by model, and when the day's limits reset ("1:30 PM"). */
    geminiUsage: () => Promise<{ transcribe: number; decision: number; decision2: number; resetTime: string }>
    /** Why the settings file can't be loaded, with where it is; null when it loads. */
    fileProblem: () => Promise<{ path: string; problem: string } | null>
    showFile: () => Promise<void>
    /** Renames an unreadable settings file aside (nothing is deleted) so BridgeClip starts with default settings. */
    setAside: () => Promise<void>
    /** Drops the saved keys this computer could not decrypt. */
    forgetUnreadableKeys: () => Promise<ClipSettings>
  }
  whisper: {
    /** Which Whisper models are on disk, plus the detected engine, RAM and GPU. Reads caches only when called. */
    listModels: () => Promise<WhisperListing>
    /** Deletes one downloaded model. The page names the model; main alone decides the path. */
    deleteModel: (request: WhisperDeleteRequest) => Promise<WhisperDeleteResult>
    /** Downloads one model for the engine's Whisper. Progress arrives through onSetupProgress. */
    downloadModel: (name: string) => Promise<WhisperSetupResult>
    /** Installs NVIDIA's GPU libraries for Whisper, then tests the GPU with this installed model. */
    enableGpu: (model: string) => Promise<WhisperSetupResult>
    /** Stops the running download or GPU setup. */
    cancelSetup: () => Promise<boolean>
    onSetupProgress: (callback: (progress: WhisperSetupProgress) => void) => () => void
    /** The download or GPU setup running now, if any, for a panel opened mid-task. */
    setupState: () => Promise<WhisperSetupProgress | null>
  }
  zernio: {
    checkStatus: () => Promise<ZernioStatusCheck>
    overview: () => Promise<ZernioOverview>
    createProfile: (name: string) => Promise<ZernioProfile>
    /** Live accounts from Zernio, or the cached copy with the reason Zernio couldn't be read. Never rejects for Zernio failures. */
    sync: () => Promise<ZernioSyncResult>
    /** The last synced accounts, from disk (no network). */
    cachedOverview: () => Promise<ZernioOverview | null>
    /** A sign-in still waiting for the browser, e.g. after the window reloaded. */
    pendingConnect: () => Promise<ZernioPendingConnect | null>
    /**
     * Opens the platform's sign-in in the browser; the outcome arrives via onConnectResult when the
     * result is `pending`. `profileId` null uses the default profile (creating one if needed).
     */
    connect: (platform: ZernioPlatform, profileId: string | null, options?: ZernioConnectOptions) => Promise<ZernioConnectStart>
    cancelConnect: () => Promise<void>
    disconnect: (accountId: string) => Promise<void>
    onConnectResult: (callback: (result: ZernioConnectResult) => void) => () => void
    /** The Zernio key was added, replaced or removed; drop anything from the previous workspace. */
    onReset: (callback: (state: { configured: boolean }) => void) => () => void
    /** Posting clips. Uploads, post creation and links run in the main process. */
    posts: {
      probe: (clipPath: string, durationMs: number | null) => Promise<ClipMediaInfo>
      tiktokCreatorInfo: (accountId: string) => Promise<TikTokCreatorInfo>
      /** Uploads the clip and creates the post; progress arrives via onProgress. */
      publish: (request: PostClipRequest) => Promise<PostClipResult>
      cancelUpload: (attemptId: string) => Promise<void>
      onProgress: (callback: (progress: PostProgress) => void) => () => void
      list: () => Promise<PostRecord[]>
      /** Re-reads posts whose status can still change, a few per call. `force` includes ones refreshed recently. */
      refresh: (force: boolean) => Promise<PostsRefreshResult>
      cancel: (postId: string) => Promise<PostRecord[]>
      reschedule: (postId: string, scheduledFor: string, timezone: string) => Promise<PostRecord[]>
      retry: (postId: string) => Promise<PostRecord[]>
      dismiss: (postId: string) => Promise<PostRecord[]>
      open: (postId: string, targetIndex: number) => Promise<void>
      openTikTokLegal: (key: TikTokLegalLink) => Promise<void>
    }
  }
  job: {
    /** Queues a clipping run; it starts right away when a slot is free (`queued: false`). */
    start: (config: ClipJobRequest) => Promise<{ jobId?: string; queued?: boolean; job?: JobSnapshot; error?: string }>
    /** Whether today's Gemini transcription requests cover this local video: null when they do or it can't be told. */
    geminiPreflight: (config: ClipJobRequest) => Promise<{ model: 'transcribe' | 'decision' | 'decision-both'; needed: number; remaining: number; limit: number; resetsAt: number; resetTime: string } | null>
    /** Queues a failed or cancelled job again from its saved transcript, with the current Settings. */
    resume: (jobId: string) => Promise<{ jobId?: string; queued?: boolean; job?: JobSnapshot; error?: string }>
    /** Starts a run from an earlier session again with the options its folder saved. */
    rerun: (jobId: string) => Promise<{ jobId?: string; queued?: boolean; job?: JobSnapshot; error?: string }>
    cancel: (jobId: string) => Promise<boolean>
    /** Every job the main process knows about this session, newest first. */
    list: () => Promise<JobSnapshot[]>
    /** Forget a finished job for this session; its run folder stays in the library. */
    dismiss: (jobId: string) => Promise<boolean>
    /** A fresh snapshot each time any job changes. */
    onUpdate: (callback: (job: JobSnapshot) => void) => () => void
  }
  history: {
    setFavorite: (outputDir: string, favorite: boolean) => Promise<boolean>
    delete: (outputDir: string) => Promise<void>
    deleteClips: (outputDir: string, indices: number[]) => Promise<JobOutput>
    postingStatus: (outputDir: string) => Promise<LibraryClipPostingStatus[]>
    /** Posted counts for many runs at once, for the Library list. */
    postingSummary: (outputDirs: string[]) => Promise<LibraryRunPostingCounts[]>
    setPosted: (outputDir: string, clipIndex: number, posted: boolean) => Promise<boolean>
    metadataSource: (outputDir: string, clipIndex: number) => Promise<AutomationSourceContext | null>
    enhanceMetadata: (outputDir: string, clipIndex: number, options: LibraryEnhancementOptions) => Promise<MetadataEnhancement>
    list: () => Promise<HistoryEntry[]>
    getJob: (outputDir: string) => Promise<Record<string, unknown> | null>
  }
  thumbnails: {
    generate: (videoPath: string, seekSeconds?: number) => Promise<string | null>
  }
  shell: {
    /** Opens a local path with its default app, or an http(s) URL in the browser. */
    openPath: (path: string) => Promise<boolean>
    showItemInFolder: (path: string) => Promise<boolean>
  }
  clipboard: {
    /** Copies text (up to 100,000 characters). The window's permission policy refuses the browser's clipboard API. */
    writeText: (text: string) => Promise<boolean>
  }
  dialog: {
    selectVideo: () => Promise<string | null>
    selectChat: () => Promise<string | null>
  }
  clips: {
    bulkExport: (clips: { path: string; name: string }[]) => Promise<{ success: boolean; count: number; failedCount: number; destDir?: string }>
  }
  system: {
    isPackaged: () => Promise<boolean>
    checkTools: () => Promise<ToolStatus>
  }
  diagnostics: {
    getLogPath: () => Promise<string>
    openLogFolder: () => Promise<boolean>
  }
  update: {
    getState: () => Promise<UpdateState>
    /** Every change to the update state, from background checks too. */
    onState: (cb: (state: UpdateState) => void) => () => void
    /** Help → Check for Updates… asks the window to show the Updates row. */
    onShow: (cb: () => void) => () => void
    /** Check now; resolves with the state once the check finishes. */
    check: () => Promise<UpdateState>
    /** Quit and install the downloaded update, then reopen BridgeClip, unless work would be cut short (BUG-050). */
    install: (request?: UpdateInstallRequest) => Promise<UpdateInstallAnswer>
    /** macOS: move the app out of the disk image or Downloads so it can update. */
    moveToApplications: () => Promise<boolean>
    /** The GitHub release page for the new version (or this one). */
    openReleaseNotes: () => Promise<boolean>
  }
  changelog: {
    /** Help → Changelog asks the window to show the changelog. */
    onShow: (cb: () => void) => () => void
  }
  /** Long-form mode: its own settings, the armaan-longform skill, and the agy and Claude Code sign-ins. */
  longform: {
    settings: () => Promise<LongformSettingsView>
    updateSettings: (update: LongformSettingsUpdate) => Promise<LongformSettingsView>
    /** Opens the folder picker in main; null when cancelled. */
    chooseFolder: (which: 'storage' | 'qwen') => Promise<LongformSettingsView | null>
    setFreesoundKey: (key: string) => Promise<LongformSettingsView>
    clearFreesoundKey: () => Promise<LongformSettingsView>
    saveAccountLabel: (email: string, label: string) => Promise<LongformSettingsView>
    skillInfo: () => Promise<LongformSkillInfo>
    checkSkills: () => Promise<LongformSkillCheck>
    openSkillFolder: () => Promise<boolean>
    openTaskFile: (task: LongformTaskId) => Promise<boolean>
    claudeStatus: () => Promise<AssistantProviderStatus>
    qwenCheck: () => Promise<QwenCheck>
    /** Pass true for a fresh check; otherwise this session's last one. */
    agyStatus: (refresh?: boolean) => Promise<AgyStatus>
    agyAccountAction: () => Promise<AgyAccountAction>
    agyLogOut: () => Promise<AgyAccountAction>
    agySignIn: () => Promise<AgyAccountAction>
    agyCancelSignIn: () => Promise<void>
    agyOpenSignInPage: () => Promise<boolean>
    onAgyAccountAction: (cb: (state: AgyAccountAction) => void) => () => void
    /** Videos: every video BridgeClip knows, newest first. */
    videos: () => Promise<VideoSummary[]>
    video: (id: string) => Promise<VideoDetail>
    /** Existing channel styles in the storage folder. */
    styles: () => Promise<string[]>
    createVideo: (request: NewVideoRequest) => Promise<VideoDetail>
    startPhase: (id: string, phaseId: string) => Promise<VideoDetail>
    /** A Claude or voice task stops now; an agy run is always allowed to finish first. */
    stopPhase: (id: string, phaseId: string) => Promise<VideoDetail>
    continuePhase: (id: string, phaseId: string) => Promise<VideoDetail>
    /** Keep as it is: what comes after may use these out-of-date phases although something they were made from changed. */
    keepSteps: (id: string, phaseIds: string[]) => Promise<VideoDetail>
    /** A phase waiting for the Claude plan's limit starts now, to see whether the plan works again. */
    tryPlanNow: (id: string, phaseId: string) => Promise<VideoDetail>
    approve: (id: string, approval: ApprovalId, note?: string) => Promise<VideoDetail>
    setRunMode: (id: string, mode: RunMode) => Promise<VideoDetail>
    setPhaseChoice: (id: string, phaseId: string, task: SkillTask, choice: LongformTaskChoice) => Promise<VideoDetail>
    deletePreview: (id: string) => Promise<DeletePreview>
    deleteVideo: (id: string) => Promise<DeleteResult>
    openVideoFolder: (id: string) => Promise<boolean>
    runner: () => Promise<RunnerSnapshot>
    activity: () => Promise<ActivityEntry[]>
    onVideoChanged: (cb: (change: { videoId: string }) => void) => () => void
    onRunner: (cb: (snapshot: RunnerSnapshot) => void) => () => void
    onActivity: (cb: (entry: ActivityEntry) => void) => () => void
    /** Research: sources, notes, angles, attached reports and BridgeClip's quote check. */
    research: (id: string) => Promise<ResearchView>
    /** Opens a source, credit, library sound or Freesound page in the browser; main looks the address up. */
    openLink: (link: LongformLink) => Promise<boolean>
    /** Opens the file picker in main and copies the report into research/imported/. Null when cancelled. */
    attachReport: (id: string) => Promise<ResearchView | null>
    removeReport: (id: string, name: string) => Promise<ResearchView>
    chooseAngle: (id: string, index: number) => Promise<ResearchView>
    /** Fetches each source page and looks for each quote, word for word. Can take a minute. */
    checkQuotes: (id: string) => Promise<ResearchView>
    script: (id: string) => Promise<ScriptView>
    saveScript: (id: string, edit: ScriptEdit) => Promise<ScriptView>
    /** Runs the fact-check again on the saved script (the Script phase continues at its fact-check). */
    recheckScript: (id: string) => Promise<VideoDetail>
    narration: (id: string) => Promise<NarrationView>
    /** Opens a file inside the video folder (research, script, logs, audio) in its default app. */
    openVideoFile: (id: string, relativePath: string) => Promise<boolean>
    /** Styles: every channel style in the storage folder, with its images and voice authorized for viewing. */
    styleLibrary: () => Promise<StyleSummary[]>
    deleteStyle: (name: string) => Promise<StyleSummary[]>
    openStyleFolder: (name: string) => Promise<boolean>
    storyboard: (id: string) => Promise<StoryboardView>
    images: (id: string) => Promise<ImagesView>
    /** The shared sound library and music folder. */
    soundLibrary: () => Promise<SoundLibraryView>
    /** Opens the sound library folder (`<storage>/library`) in the file manager. */
    openSoundLibraryFolder: () => Promise<boolean>
    /** Freesound text search, CC0 only. Needs the key from Settings. */
    searchFreesound: (query: string, minDuration?: number, maxDuration?: number) => Promise<FreesoundResult[]>
    addFreesound: (id: number, kind: 'sfx' | 'music', mood?: MusicMood) => Promise<SoundLibraryView>
    searchFreesoundMusic: (search: { mood?: MusicMood; query?: string; page?: number; broad?: boolean }) => Promise<FreesoundMusicPage>
    listenFreesound: (id: number) => Promise<string>
    addStarterMusic: () => Promise<StarterMusic>
    /** Opens the file picker in main and copies the tracks into library/music. Null when cancelled. */
    addMusic: () => Promise<SoundLibraryView | null>
    updateMusic: (name: string, edit: MusicEdit) => Promise<SoundLibraryView>
    removeLibrarySound: (kind: 'sfx' | 'music', id: string) => Promise<SoundLibraryView>
    videoSound: (id: string) => Promise<VideoSoundView>
    videoMusic: (id: string) => Promise<VideoMusicView>
    previewMusic: (id: string, choice: MusicChoice) => Promise<MusicPreview>
    changeMusic: (id: string, choice: MusicChoice, previewId: string | null) => Promise<MusicChanged>
    musicBack: (id: string) => Promise<MusicChanged>
    stopMusic: (id: string) => Promise<void>
    leaveMusic: (id: string) => Promise<void>
    onMusicStep: (cb: (step: { videoId: string; step: string }) => void) => () => void
    /** A chapter's render, the animate task's report, the app's glitch scan and its contact sheets. */
    chapterRender: (id: string, chapter: string) => Promise<ChapterRenderView>
    /** Runs BridgeClip's all-frames scan on the chapter's render again. */
    rescanChapter: (id: string, chapter: string) => Promise<ChapterRenderView>
    /** Keeps a chapter's render that the frame scan blocked, after scanning it once more. */
    keepChapterRender: (id: string, chapter: string) => Promise<VideoDetail>
    /** Saves a chapter's note for its animate task; empty clears it. Refused while the chapter runs. */
    setChapterNote: (id: string, chapter: string, text: string) => Promise<VideoDetail>
    /** Director review: starts HyperFrames' player for the chapter and the view that shows it (one at a time). */
    reviewOpen: (id: string, chapter: string) => Promise<ReviewSession>
    reviewClose: () => Promise<void>
    /** Where the player view goes, in CSS pixels; null hides it. */
    reviewBounds: (bounds: { x: number; y: number; width: number; height: number } | null) => Promise<void>
    reviewState: () => Promise<ReviewPlayerState | null>
    reviewSeek: (time: number) => Promise<void>
    reviewReload: () => Promise<void>
    /** Turns pointing on (box, circle or click) or off. */
    reviewPoint: (shape: ReviewShape | null) => Promise<void>
    reviewClearMark: () => Promise<void>
    onReviewPointed: (callback: (pointing: ReviewPointing) => void) => () => void
    onReviewEvent: (callback: (event: ReviewEvent) => void) => () => void
    reviewNotes: (id: string, chapter: string) => Promise<ReviewNotesView>
    saveReviewNote: (id: string, chapter: string, note: NewReviewNote) => Promise<ReviewNotesView>
    updateReviewNote: (id: string, chapter: string, noteId: string, change: ReviewNoteChange) => Promise<ReviewNotesView>
    deleteReviewNote: (id: string, chapter: string, noteId: string) => Promise<ReviewNotesView>
    /** A picture from this computer, through main's file picker; null when cancelled. */
    addReviewImage: (id: string, chapter: string, noteId: string) => Promise<ReviewNotesView | null>
    addReviewLink: (id: string, chapter: string, noteId: string, url: string) => Promise<ReviewNotesView>
    /** Apply changes: one Claude fix run for the chapter's open review notes. */
    applyReview: (id: string, chapter: string) => Promise<VideoDetail>
    /** Render chapter: BridgeClip renders and scans the chapter itself, without a Claude run. */
    renderChapter: (id: string, chapter: string) => Promise<VideoDetail>
    /** Quick render: a fast draft to watch, kept in .work/review. */
    quickRender: (id: string, chapter: string) => Promise<ChapterDraft>
    stopQuickRender: (id: string, chapter: string) => Promise<void>
    chapterDraft: (id: string, chapter: string) => Promise<ChapterDraft>
    /** Style workspace: a new style folder with a starting style.json and an empty chat; returns its name. */
    createStyle: (name: string, title: string) => Promise<string>
    styleChat: (name: string) => Promise<StyleChatView>
    /** Sends a message; the reply streams in through onStyleChat. */
    sendStyleMessage: (name: string, message: StyleChatSend) => Promise<StyleChatView>
    stopStyleMessage: (name: string) => Promise<void>
    onStyleChat: (callback: (event: StyleChatEvent) => void) => () => void
    styleSkills: (name: string) => Promise<StyleSkillsView>
    setStyleSkills: (name: string, skills: string[]) => Promise<StyleSkillsView>
    styleVersions: (name: string) => Promise<StyleVersionsView>
    restoreStyleVersion: (name: string, version: number) => Promise<StyleVersionsView>
    styleBoard: (name: string) => Promise<StyleBoardView>
    /** Pictures through main's file picker; null when cancelled. */
    addBoardPictures: (name: string) => Promise<StyleBoardView | null>
    /** A pasted or dropped picture's bytes, checked in main. */
    addBoardPictureBytes: (name: string, bytes: Uint8Array) => Promise<StyleBoardView>
    addBoardLink: (name: string, url: string) => Promise<StyleBoardView>
    /** A YouTube or video-file link being read for the board stops. */
    stopBoardVideo: (name: string) => Promise<void>
    /** Whether a video link is being read for this style's board, and whether Stop can still stop it. */
    boardVideoState: (name: string) => Promise<{ running: boolean; stoppable: boolean }>
    /** Apply this style to a video (Next plan, Phase 9): the videos, what it would do, and doing it. */
    applyStyleChoices: (name: string) => Promise<ApplyStyleChoice[]>
    applyStylePreview: (name: string, videoId: string) => Promise<ApplyStylePreview>
    applyStyleToVideo: (name: string, videoId: string) => Promise<ApplyStylePreview>
    starBoardRef: (name: string, id: string, starred: boolean) => Promise<StyleBoardView>
    removeBoardRef: (name: string, id: string) => Promise<StyleBoardView>
    /** The style's motion kit, the videos it can be filled from, and videos whose kit waits to be added. */
    styleKit: (name: string) => Promise<StyleKitView>
    fillStyleKit: (name: string, videoId: string, replace: boolean) => Promise<StyleKitView>
    /** Replaces the style's kit with the video's; llowDrop once the person agreed to lose the pieces it lacks. */
    addVideoKit: (name: string, videoId: string, allowDrop: boolean) => Promise<StyleKitView>
    /** A starting 3D look from the style's palette (style.json look3d). */
    addStyleLook3d: (name: string) => Promise<StyleSummary[]>
    /** A picture of a 3D test scene in the style's 3D look, saved as refs/3d-test.png. */
    makeStyleTest3d: (name: string) => Promise<StyleSummary[]>
    /** A 16:9 picture picked in main's file picker becomes refs/style-sample.png; null when cancelled. */
    setSamplePicture: (name: string) => Promise<StyleSummary[] | null>
    /** One version's title, palette, fonts and sample (Compare versions). */
    styleVersionLook: (name: string, version: number) => Promise<StyleVersionLook>
    /** Add skill from zip: main's file picker, then the check; null when cancelled. Nothing in the zip runs. */
    pickSkillZip: () => Promise<SkillImportReview | null>
    installSkillImport: (stagingId: string, replace: boolean) => Promise<StyleSkill[]>
    cancelSkillImport: (stagingId: string) => Promise<void>
    removeImportedSkill: (name: string) => Promise<StyleSkill[]>
    setImportedSkillScripts: (name: string, allow: boolean) => Promise<StyleSkill[]>
    review: (id: string) => Promise<ReviewView>
    /** Every video with a final render, newest first. */
    library: () => Promise<LibraryEntry[]>
    youtube: (id: string) => Promise<YouTubeView>
    setYoutube: (id: string, enabled: boolean) => Promise<VideoDetail>
    /** A vertical short's captions, burned in or not; refused once Review has run or while a phase is busy. */
    setCaptions: (id: string, burn: boolean) => Promise<VideoDetail>
    /** Saved narrator voices (docs/LONGFORM_PLAN.md § 12). */
    voices: () => Promise<SavedVoice[]>
    renameVoice: (name: string, title: string) => Promise<SavedVoice[]>
    deleteVoice: (name: string) => Promise<SavedVoice[]>
    openVoicesFolder: () => Promise<boolean>
    /** Gives a style a saved voice; videos already made keep theirs. */
    setStyleVoice: (style: string, voice: string) => Promise<StyleSummary[]>
    /** Copies a style's own voice into the list. */
    saveStyleVoice: (style: string, title: string) => Promise<SavedVoice[]>
    /** A saved voice for one video, or null for the style's voice. */
    setVideoVoice: (id: string, voice: string | null) => Promise<VideoDetail>
    /** The voice lab. Its jobs run in the background and report through onVoiceLab. */
    voiceLab: () => Promise<VoiceLabState>
    onVoiceLab: (cb: (state: VoiceLabState) => void) => () => void
    designVoice: (request: DesignVoiceRequest) => Promise<VoiceLabState>
    /** Opens the file picker in main. The state is unchanged when cancelled. */
    openVoiceFile: () => Promise<VoiceLabState>
    cutVoiceClip: (start: number, end: number) => Promise<VoiceLabState>
    testVoice: (request: TestVoiceRequest) => Promise<VoiceLabState>
    saveVoice: (request: SaveVoiceRequest) => Promise<{ state: VoiceLabState; list: SavedVoice[] }>
    discardVoiceDraft: () => Promise<VoiceLabState>
    stopVoiceLab: () => Promise<VoiceLabState>
  }
}

function subscribe<T>(channel: string, callback: (data: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, data: T): void => callback(data)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const api: BridgeClipAPI = {
  source: { youtubePreview: (url, details = false) => ipcRenderer.invoke('source:youtubePreview', url, details) },
  assistant: {
    status: (fresh = false) => ipcRenderer.invoke('assistant:status', fresh),
    onStatus: (callback) => subscribe('assistant:status', callback),
    preferences: () => ipcRenderer.invoke('assistant:preferences'),
    savePreferences: (preferences) => ipcRenderer.invoke('assistant:savePreferences', preferences),
    conversations: () => ipcRenderer.invoke('assistant:conversations'),
    conversation: (id) => ipcRenderer.invoke('assistant:conversation', id),
    deleteConversation: (id) => ipcRenderer.invoke('assistant:deleteConversation', id),
    running: () => ipcRenderer.invoke('assistant:running'),
    send: (message) => ipcRenderer.invoke('assistant:send', message),
    stop: (conversationId) => ipcRenderer.invoke('assistant:stop', conversationId),
    approve: (requestId, allowed) => ipcRenderer.invoke('assistant:approve', requestId, allowed),
    approvals: () => ipcRenderer.invoke('assistant:approvals'),
    copyCommand: (provider, which) => ipcRenderer.invoke('assistant:copyCommand', provider, which),
    onEvent: (callback) => subscribe('assistant:event', callback),
    signIn: {
      start: (provider) => ipcRenderer.invoke('assistant:signIn:start', provider),
      state: (provider) => ipcRenderer.invoke('assistant:signIn:state', provider),
      submitCode: (provider, code) => ipcRenderer.invoke('assistant:signIn:code', provider, code),
      cancel: (provider) => ipcRenderer.invoke('assistant:signIn:cancel', provider),
      openPage: (provider) => ipcRenderer.invoke('assistant:signIn:open', provider),
      onState: (callback) => subscribe('assistant:signIn', callback)
    }
  },
  app: {
    onDataChanged: (callback) => subscribe('app:dataChanged', callback),
    onNavigate: (callback) => subscribe('app:navigate', callback),
    setUnsavedWork: (kinds) => ipcRenderer.invoke('app:unsavedWork', kinds),
    reloadWindow: () => ipcRenderer.invoke('app:reloadWindow')
  },
  editor: {
    open: (path) => ipcRenderer.invoke('editor:open', path),
    save: (path, revision, edits) => ipcRenderer.invoke('editor:save', path, revision, edits),
    run: (path, revision, id, action) => ipcRenderer.invoke('editor:run', path, revision, id, action),
    cancel: (path) => ipcRenderer.invoke('editor:cancel', path),
    replaceSource: (path, revision, replacement) => ipcRenderer.invoke('editor:replaceSource', path, revision, replacement),
    progress: (path) => ipcRenderer.invoke('editor:progress', path),
    freeMedia: (path, revision) => ipcRenderer.invoke('editor:freeMedia', path, revision),
    onSaveBeforeClose: (callback) => subscribe<void>('editor:saveBeforeClose', () => callback()),
    closeReady: (saved) => ipcRenderer.invoke('editor:closeReady', saved)
  },
  edits: { inspect: (outputDir) => ipcRenderer.invoke('edits:inspect', outputDir) },
  models: { list: (refresh = false) => ipcRenderer.invoke('models:list', refresh) },
  automations: {
    reviewContent: (id, contentId, returnToQueue) => ipcRenderer.invoke('automations:reviewContent', id, contentId, returnToQueue),
    acknowledgeWarnings: (id, contentId) => ipcRenderer.invoke('automations:acknowledgeWarnings', id, contentId),
    dismissMetadataError: (id, contentId) => ipcRenderer.invoke('automations:dismissMetadataError', id, contentId),
    libraryClip: (id, contentId) => ipcRenderer.invoke('automations:libraryClip', id, contentId),
    showInFolder: (id, contentId) => ipcRenderer.invoke('automations:showInFolder', id, contentId),
    reorder: (id, contentId, beforeId) => ipcRenderer.invoke('automations:reorder', id, contentId, beforeId),
    enhancementGroups: (id) => ipcRenderer.invoke('automations:enhancementGroups', id),
    enhanceBatch: (id, contentIds, key, guidance) => ipcRenderer.invoke('automations:enhanceBatch', id, contentIds, key, guidance),
    source: (id, contentId) => ipcRenderer.invoke('automations:source', id, contentId),
    enhance: (id, contentId, options) => ipcRenderer.invoke('automations:enhance', id, contentId, options),
    resolveDraft: (id, contentId, draftId, apply) => ipcRenderer.invoke('automations:resolveDraft', id, contentId, draftId, apply),
    list: () => ipcRenderer.invoke('automations:list'),
    create: (name) => ipcRenderer.invoke('automations:create', name),
    update: (id, update) => ipcRenderer.invoke('automations:update', id, update),
    delete: (id) => ipcRenderer.invoke('automations:delete', id),
    retryContent: (id, contentId) => ipcRenderer.invoke('automations:retryContent', id, contentId),
    run: (id) => ipcRenderer.invoke('automations:run', id),
    addContent: (id) => ipcRenderer.invoke('automations:addContent', id),
    addLibraryClips: (id, outputDir, clipIndices) => ipcRenderer.invoke('automations:addLibraryClips', id, outputDir, clipIndices),
    updateContent: (id, contentId, update) => ipcRenderer.invoke('automations:updateContent', id, contentId, update),
    prepareTikTokReview: (id, contentId) => ipcRenderer.invoke('automations:prepareTikTokReview', id, contentId),
    approveTikTokReview: (id, contentId, update) => ipcRenderer.invoke('automations:approveTikTokReview', id, contentId, update),
    removeContent: (id, contentId) => ipcRenderer.invoke('automations:removeContent', id, contentId)
  },
  settings: {
    load: () => ipcRenderer.invoke('settings:load'),
    storageUsage: (fresh) => ipcRenderer.invoke('settings:storageUsage', fresh === true),
    save: (settings) => ipcRenderer.invoke('settings:save', settings),
    replaceApiKey: (key, value) => ipcRenderer.invoke('settings:replaceApiKey', key, value),
    saveModelPreset: (input) => ipcRenderer.invoke('settings:saveModelPreset', input),
    deleteModelPreset: (id) => ipcRenderer.invoke('settings:deleteModelPreset', id),
    selectOutputDir: () => ipcRenderer.invoke('settings:selectOutputDir'),
    testAiProvider: (provider, presetId) => ipcRenderer.invoke('settings:testAiProvider', provider, presetId),
    checkLocalWhisper: () => ipcRenderer.invoke('settings:checkLocalWhisper'),
    testTranscriptionEndpoint: () => ipcRenderer.invoke('settings:testTranscriptionEndpoint'),
    geminiUsage: () => ipcRenderer.invoke('settings:geminiUsage'),
    fileProblem: () => ipcRenderer.invoke('settings:fileProblem'),
    showFile: () => ipcRenderer.invoke('settings:showFile'),
    setAside: () => ipcRenderer.invoke('settings:setAside'),
    forgetUnreadableKeys: () => ipcRenderer.invoke('settings:forgetUnreadableKeys')
  },
  whisper: {
    listModels: () => ipcRenderer.invoke('whisper:listModels'),
    deleteModel: (request) => ipcRenderer.invoke('whisper:deleteModel', request),
    downloadModel: (name) => ipcRenderer.invoke('whisper:downloadModel', name),
    enableGpu: (model) => ipcRenderer.invoke('whisper:enableGpu', model),
    cancelSetup: () => ipcRenderer.invoke('whisper:cancelSetup'),
    onSetupProgress: (callback) => subscribe('whisper:setupProgress', callback),
    setupState: () => ipcRenderer.invoke('whisper:setupState')
  },
  zernio: {
    checkStatus: () => ipcRenderer.invoke('zernio:checkStatus'),
    overview: () => ipcRenderer.invoke('zernio:overview'),
    createProfile: (name) => ipcRenderer.invoke('zernio:profiles:create', name),
    sync: () => ipcRenderer.invoke('zernio:sync'),
    cachedOverview: () => ipcRenderer.invoke('zernio:cachedOverview'),
    pendingConnect: () => ipcRenderer.invoke('zernio:pendingConnect'),
    connect: (platform, profileId, options) => ipcRenderer.invoke('zernio:connect', platform, profileId, options),
    cancelConnect: () => ipcRenderer.invoke('zernio:cancelConnect'),
    disconnect: (accountId) => ipcRenderer.invoke('zernio:disconnect', accountId),
    onConnectResult: (callback) => subscribe('zernio:connectResult', callback),
    onReset: (callback) => subscribe('zernio:reset', callback),
    posts: {
      probe: (clipPath, durationMs) => ipcRenderer.invoke('zernio:posts:probe', clipPath, durationMs),
      tiktokCreatorInfo: (accountId) => ipcRenderer.invoke('zernio:posts:tiktokCreatorInfo', accountId),
      publish: (request) => ipcRenderer.invoke('zernio:posts:publish', request),
      cancelUpload: (attemptId) => ipcRenderer.invoke('zernio:posts:cancelUpload', attemptId),
      onProgress: (callback) => subscribe('zernio:postProgress', callback),
      list: () => ipcRenderer.invoke('zernio:posts:list'),
      refresh: (force) => ipcRenderer.invoke('zernio:posts:refresh', force),
      cancel: (postId) => ipcRenderer.invoke('zernio:posts:cancel', postId),
      reschedule: (postId, scheduledFor, timezone) => ipcRenderer.invoke('zernio:posts:reschedule', postId, scheduledFor, timezone),
      retry: (postId) => ipcRenderer.invoke('zernio:posts:retry', postId),
      dismiss: (postId) => ipcRenderer.invoke('zernio:posts:dismiss', postId),
      open: (postId, targetIndex) => ipcRenderer.invoke('zernio:posts:open', postId, targetIndex),
      openTikTokLegal: (key) => ipcRenderer.invoke('zernio:posts:openTikTokLegal', key)
    }
  },
  job: {
    start: (config) => ipcRenderer.invoke('job:start', config),
    geminiPreflight: (config) => ipcRenderer.invoke('job:geminiPreflight', config),
    resume: (jobId) => ipcRenderer.invoke('job:resume', jobId),
    rerun: (jobId) => ipcRenderer.invoke('job:rerun', jobId),
    cancel: (jobId) => ipcRenderer.invoke('job:cancel', jobId),
    list: () => ipcRenderer.invoke('jobs:list'),
    dismiss: (jobId) => ipcRenderer.invoke('jobs:dismiss', jobId),
    onUpdate: (callback) => subscribe('jobs:update', callback)
  },
  history: {
    setFavorite: (outputDir, favorite) => ipcRenderer.invoke('history:setFavorite', outputDir, favorite),
    delete: (outputDir) => ipcRenderer.invoke('history:delete', outputDir),
    deleteClips: (outputDir, indices) => ipcRenderer.invoke('history:deleteClips', outputDir, indices),
    postingStatus: (outputDir) => ipcRenderer.invoke('history:postingStatus', outputDir),
    postingSummary: (outputDirs) => ipcRenderer.invoke('history:postingSummary', outputDirs),
    setPosted: (outputDir, clipIndex, posted) => ipcRenderer.invoke('history:setPosted', outputDir, clipIndex, posted),
    metadataSource: (outputDir, clipIndex) => ipcRenderer.invoke('history:metadataSource', outputDir, clipIndex),
    enhanceMetadata: (outputDir, clipIndex, options) => ipcRenderer.invoke('history:enhanceMetadata', outputDir, clipIndex, options),
    list: () => ipcRenderer.invoke('history:list'),
    getJob: (outputDir) => ipcRenderer.invoke('history:getJob', outputDir)
  },
  thumbnails: {
    generate: (videoPath, seekSeconds) => ipcRenderer.invoke('thumbnails:generate', videoPath, seekSeconds)
  },
  shell: {
    openPath: (path) => ipcRenderer.invoke('shell:openPath', path),
    showItemInFolder: (path) => ipcRenderer.invoke('shell:showItemInFolder', path)
  },
  clipboard: {
    writeText: (text) => ipcRenderer.invoke('clipboard:writeText', text)
  },
  dialog: {
    selectVideo: () => ipcRenderer.invoke('dialog:selectVideo'),
    selectChat: () => ipcRenderer.invoke('dialog:selectChat')
  },
  clips: {
    bulkExport: (clips) => ipcRenderer.invoke('clips:bulkExport', clips)
  },
  system: {
    isPackaged: () => ipcRenderer.invoke('system:isPackaged'),
    checkTools: () => ipcRenderer.invoke('system:checkTools')
  },
  diagnostics: {
    getLogPath: () => ipcRenderer.invoke('diagnostics:getLogPath'),
    openLogFolder: () => ipcRenderer.invoke('diagnostics:openLogFolder')
  },
  update: {
    getState: () => ipcRenderer.invoke('update:getState'),
    onState: (callback) => subscribe('update:state', callback),
    onShow: (callback) => subscribe('update:show', () => callback()),
    check: () => ipcRenderer.invoke('update:check'),
    install: (request) => ipcRenderer.invoke('update:install', request),
    moveToApplications: () => ipcRenderer.invoke('update:moveToApplications'),
    openReleaseNotes: () => ipcRenderer.invoke('update:openReleaseNotes')
  },
  changelog: {
    onShow: (callback) => subscribe('changelog:show', () => callback())
  },
  longform: {
    settings: () => ipcRenderer.invoke('longform:settings'),
    updateSettings: (update) => ipcRenderer.invoke('longform:updateSettings', update),
    chooseFolder: (which) => ipcRenderer.invoke('longform:chooseFolder', which),
    setFreesoundKey: (key) => ipcRenderer.invoke('longform:setFreesoundKey', key),
    clearFreesoundKey: () => ipcRenderer.invoke('longform:clearFreesoundKey'),
    saveAccountLabel: (email, label) => ipcRenderer.invoke('longform:saveAccountLabel', email, label),
    skillInfo: () => ipcRenderer.invoke('longform:skillInfo'),
    checkSkills: () => ipcRenderer.invoke('longform:checkSkills'),
    openSkillFolder: () => ipcRenderer.invoke('longform:openSkillFolder'),
    openTaskFile: (task) => ipcRenderer.invoke('longform:openTaskFile', task),
    claudeStatus: () => ipcRenderer.invoke('longform:claudeStatus'),
    qwenCheck: () => ipcRenderer.invoke('longform:qwenCheck'),
    agyStatus: (refresh = false) => ipcRenderer.invoke('longform:agyStatus', refresh),
    agyAccountAction: () => ipcRenderer.invoke('longform:agyAccountAction'),
    agyLogOut: () => ipcRenderer.invoke('longform:agyLogOut'),
    agySignIn: () => ipcRenderer.invoke('longform:agySignIn'),
    agyCancelSignIn: () => ipcRenderer.invoke('longform:agyCancelSignIn'),
    agyOpenSignInPage: () => ipcRenderer.invoke('longform:agyOpenSignInPage'),
    onAgyAccountAction: (callback) => subscribe('longform:agyAccountAction', callback),
    videos: () => ipcRenderer.invoke('longform:videos'),
    video: (id) => ipcRenderer.invoke('longform:video', id),
    styles: () => ipcRenderer.invoke('longform:styles'),
    createVideo: (request) => ipcRenderer.invoke('longform:createVideo', request),
    startPhase: (id, phaseId) => ipcRenderer.invoke('longform:startPhase', id, phaseId),
    stopPhase: (id, phaseId) => ipcRenderer.invoke('longform:stopPhase', id, phaseId),
    continuePhase: (id, phaseId) => ipcRenderer.invoke('longform:continuePhase', id, phaseId),
    keepSteps: (id, phaseIds) => ipcRenderer.invoke('longform:keepSteps', id, phaseIds),
    tryPlanNow: (id, phaseId) => ipcRenderer.invoke('longform:tryPlanNow', id, phaseId),
    approve: (id, approval, note) => ipcRenderer.invoke('longform:approve', id, approval, note),
    setRunMode: (id, mode) => ipcRenderer.invoke('longform:setRunMode', id, mode),
    setPhaseChoice: (id, phaseId, task, choice) => ipcRenderer.invoke('longform:setPhaseChoice', id, phaseId, task, choice),
    deletePreview: (id) => ipcRenderer.invoke('longform:deletePreview', id),
    deleteVideo: (id) => ipcRenderer.invoke('longform:deleteVideo', id),
    openVideoFolder: (id) => ipcRenderer.invoke('longform:openVideoFolder', id),
    runner: () => ipcRenderer.invoke('longform:runner'),
    activity: () => ipcRenderer.invoke('longform:activity'),
    onVideoChanged: (callback) => subscribe('longform:videoChanged', callback),
    onRunner: (callback) => subscribe('longform:runner', callback),
    onActivity: (callback) => subscribe('longform:activity', callback),
    research: (id) => ipcRenderer.invoke('longform:research', id),
    openLink: (link) => ipcRenderer.invoke('longform:openLink', link),
    attachReport: (id) => ipcRenderer.invoke('longform:attachReport', id),
    removeReport: (id, name) => ipcRenderer.invoke('longform:removeReport', id, name),
    chooseAngle: (id, index) => ipcRenderer.invoke('longform:chooseAngle', id, index),
    checkQuotes: (id) => ipcRenderer.invoke('longform:checkQuotes', id),
    script: (id) => ipcRenderer.invoke('longform:script', id),
    saveScript: (id, edit) => ipcRenderer.invoke('longform:saveScript', id, edit),
    recheckScript: (id) => ipcRenderer.invoke('longform:recheckScript', id),
    narration: (id) => ipcRenderer.invoke('longform:narration', id),
    openVideoFile: (id, relativePath) => ipcRenderer.invoke('longform:openVideoFile', id, relativePath),
    styleLibrary: () => ipcRenderer.invoke('longform:styleLibrary'),
    deleteStyle: (name) => ipcRenderer.invoke('longform:deleteStyle', name),
    openStyleFolder: (name) => ipcRenderer.invoke('longform:openStyleFolder', name),
    storyboard: (id) => ipcRenderer.invoke('longform:storyboard', id),
    images: (id) => ipcRenderer.invoke('longform:images', id),
    soundLibrary: () => ipcRenderer.invoke('longform:soundLibrary'),
    openSoundLibraryFolder: () => ipcRenderer.invoke('longform:openSoundLibraryFolder'),
    searchFreesound: (query, minDuration, maxDuration) => ipcRenderer.invoke('longform:searchFreesound', query, minDuration, maxDuration),
    addFreesound: (id, kind, mood) => ipcRenderer.invoke('longform:addFreesound', id, kind, mood),
    searchFreesoundMusic: (search) => ipcRenderer.invoke('longform:searchFreesoundMusic', search),
    listenFreesound: (id) => ipcRenderer.invoke('longform:listenFreesound', id),
    addStarterMusic: () => ipcRenderer.invoke('longform:addStarterMusic'),
    addMusic: () => ipcRenderer.invoke('longform:addMusic'),
    updateMusic: (name, edit) => ipcRenderer.invoke('longform:updateMusic', name, edit),
    removeLibrarySound: (kind, id) => ipcRenderer.invoke('longform:removeLibrarySound', kind, id),
    videoSound: (id) => ipcRenderer.invoke('longform:videoSound', id),
    videoMusic: (id) => ipcRenderer.invoke('longform:videoMusic', id),
    previewMusic: (id, choice) => ipcRenderer.invoke('longform:previewMusic', id, choice),
    changeMusic: (id, choice, previewId) => ipcRenderer.invoke('longform:changeMusic', id, choice, previewId),
    musicBack: (id) => ipcRenderer.invoke('longform:musicBack', id),
    stopMusic: (id) => ipcRenderer.invoke('longform:stopMusic', id),
    leaveMusic: (id) => ipcRenderer.invoke('longform:leaveMusic', id),
    onMusicStep: (callback) => subscribe('longform:musicStep', callback),
    chapterRender: (id, chapter) => ipcRenderer.invoke('longform:chapterRender', id, chapter),
    rescanChapter: (id, chapter) => ipcRenderer.invoke('longform:rescanChapter', id, chapter),
    keepChapterRender: (id, chapter) => ipcRenderer.invoke('longform:keepChapterRender', id, chapter),
    setChapterNote: (id, chapter, text) => ipcRenderer.invoke('longform:setChapterNote', id, chapter, text),
    reviewOpen: (id, chapter) => ipcRenderer.invoke('longform:reviewOpen', id, chapter),
    reviewClose: () => ipcRenderer.invoke('longform:reviewClose'),
    reviewBounds: (bounds) => ipcRenderer.invoke('longform:reviewBounds', bounds),
    reviewState: () => ipcRenderer.invoke('longform:reviewState'),
    reviewSeek: (time) => ipcRenderer.invoke('longform:reviewSeek', time),
    reviewReload: () => ipcRenderer.invoke('longform:reviewReload'),
    reviewPoint: (shape) => ipcRenderer.invoke('longform:reviewPoint', shape),
    reviewClearMark: () => ipcRenderer.invoke('longform:reviewClearMark'),
    onReviewPointed: (callback) => subscribe('longform:reviewPointed', callback),
    onReviewEvent: (callback) => subscribe('longform:reviewEvent', callback),
    reviewNotes: (id, chapter) => ipcRenderer.invoke('longform:reviewNotes', id, chapter),
    saveReviewNote: (id, chapter, note) => ipcRenderer.invoke('longform:saveReviewNote', id, chapter, note),
    updateReviewNote: (id, chapter, noteId, change) => ipcRenderer.invoke('longform:updateReviewNote', id, chapter, noteId, change),
    deleteReviewNote: (id, chapter, noteId) => ipcRenderer.invoke('longform:deleteReviewNote', id, chapter, noteId),
    addReviewImage: (id, chapter, noteId) => ipcRenderer.invoke('longform:addReviewImage', id, chapter, noteId),
    addReviewLink: (id, chapter, noteId, url) => ipcRenderer.invoke('longform:addReviewLink', id, chapter, noteId, url),
    applyReview: (id, chapter) => ipcRenderer.invoke('longform:applyReview', id, chapter),
    renderChapter: (id, chapter) => ipcRenderer.invoke('longform:renderChapter', id, chapter),
    quickRender: (id, chapter) => ipcRenderer.invoke('longform:quickRender', id, chapter),
    stopQuickRender: (id, chapter) => ipcRenderer.invoke('longform:stopQuickRender', id, chapter),
    chapterDraft: (id, chapter) => ipcRenderer.invoke('longform:chapterDraft', id, chapter),
    createStyle: (name, title) => ipcRenderer.invoke('longform:createStyle', name, title),
    styleChat: (name) => ipcRenderer.invoke('longform:styleChat', name),
    sendStyleMessage: (name, message) => ipcRenderer.invoke('longform:sendStyleMessage', name, message),
    stopStyleMessage: (name) => ipcRenderer.invoke('longform:stopStyleMessage', name),
    onStyleChat: (callback) => subscribe('longform:styleChat', callback),
    styleSkills: (name) => ipcRenderer.invoke('longform:styleSkills', name),
    setStyleSkills: (name, skills) => ipcRenderer.invoke('longform:setStyleSkills', name, skills),
    styleVersions: (name) => ipcRenderer.invoke('longform:styleVersions', name),
    restoreStyleVersion: (name, version) => ipcRenderer.invoke('longform:restoreStyleVersion', name, version),
    styleBoard: (name) => ipcRenderer.invoke('longform:styleBoard', name),
    addBoardPictures: (name) => ipcRenderer.invoke('longform:addBoardPictures', name),
    addBoardPictureBytes: (name, bytes) => ipcRenderer.invoke('longform:addBoardPictureBytes', name, bytes),
    addBoardLink: (name, url) => ipcRenderer.invoke('longform:addBoardLink', name, url),
    stopBoardVideo: (name) => ipcRenderer.invoke('longform:stopBoardVideo', name),
    boardVideoState: (name) => ipcRenderer.invoke('longform:boardVideoState', name),
    applyStyleChoices: (name) => ipcRenderer.invoke('longform:applyStyleChoices', name),
    applyStylePreview: (name, videoId) => ipcRenderer.invoke('longform:applyStylePreview', name, videoId),
    applyStyleToVideo: (name, videoId) => ipcRenderer.invoke('longform:applyStyleToVideo', name, videoId),
    starBoardRef: (name, id, starred) => ipcRenderer.invoke('longform:starBoardRef', name, id, starred),
    removeBoardRef: (name, id) => ipcRenderer.invoke('longform:removeBoardRef', name, id),
    styleKit: (name) => ipcRenderer.invoke('longform:styleKit', name),
    fillStyleKit: (name, videoId, replace) => ipcRenderer.invoke('longform:fillStyleKit', name, videoId, replace),
    addVideoKit: (name, videoId, allowDrop) => ipcRenderer.invoke('longform:addVideoKit', name, videoId, allowDrop),
    addStyleLook3d: (name) => ipcRenderer.invoke('longform:addStyleLook3d', name),
    makeStyleTest3d: (name) => ipcRenderer.invoke('longform:makeStyleTest3d', name),
    setSamplePicture: (name) => ipcRenderer.invoke('longform:setSamplePicture', name),
    styleVersionLook: (name, version) => ipcRenderer.invoke('longform:styleVersionLook', name, version),
    pickSkillZip: () => ipcRenderer.invoke('longform:pickSkillZip'),
    installSkillImport: (stagingId, replace) => ipcRenderer.invoke('longform:installSkillImport', stagingId, replace),
    cancelSkillImport: (stagingId) => ipcRenderer.invoke('longform:cancelSkillImport', stagingId),
    removeImportedSkill: (name) => ipcRenderer.invoke('longform:removeImportedSkill', name),
    setImportedSkillScripts: (name, allow) => ipcRenderer.invoke('longform:setImportedSkillScripts', name, allow),
    review: (id) => ipcRenderer.invoke('longform:review', id),
    library: () => ipcRenderer.invoke('longform:library'),
    youtube: (id) => ipcRenderer.invoke('longform:youtube', id),
    setYoutube: (id, enabled) => ipcRenderer.invoke('longform:setYoutube', id, enabled),
    setCaptions: (id, burn) => ipcRenderer.invoke('longform:setCaptions', id, burn),
    voices: () => ipcRenderer.invoke('longform:voices'),
    renameVoice: (name, title) => ipcRenderer.invoke('longform:renameVoice', name, title),
    deleteVoice: (name) => ipcRenderer.invoke('longform:deleteVoice', name),
    openVoicesFolder: () => ipcRenderer.invoke('longform:openVoicesFolder'),
    setStyleVoice: (style, voice) => ipcRenderer.invoke('longform:setStyleVoice', style, voice),
    saveStyleVoice: (style, title) => ipcRenderer.invoke('longform:saveStyleVoice', style, title),
    setVideoVoice: (id, voice) => ipcRenderer.invoke('longform:setVideoVoice', id, voice),
    voiceLab: () => ipcRenderer.invoke('longform:voiceLab'),
    onVoiceLab: (callback) => subscribe('longform:voiceLab', callback),
    designVoice: (request) => ipcRenderer.invoke('longform:designVoice', request),
    openVoiceFile: () => ipcRenderer.invoke('longform:openVoiceFile'),
    cutVoiceClip: (start, end) => ipcRenderer.invoke('longform:cutVoiceClip', { start, end }),
    testVoice: (request) => ipcRenderer.invoke('longform:testVoice', request),
    saveVoice: (request) => ipcRenderer.invoke('longform:saveVoice', request),
    discardVoiceDraft: () => ipcRenderer.invoke('longform:discardVoiceDraft'),
    stopVoiceLab: () => ipcRenderer.invoke('longform:stopVoiceLab')
  }
}

contextBridge.exposeInMainWorld('bridgeclip', api)
