import { create } from 'zustand'
import type { AssistantProviderStatus } from '../../shared/assistant'
import type {
  AgyAccountAction, AgyStatus, LongformSettingsView, LongformSkillCheck, LongformSkillInfo, QwenCheck
} from '../../shared/longform'
import { getApi } from '../lib/ipc'
import { errorMessage } from '../lib/utils'

const IDLE_ACTION: AgyAccountAction = { status: 'idle', message: null }

/** Which account action the person just started, while its request is still open. */
export type AgyBusy = 'logout' | 'signin' | null

interface LongformState {
  settings: LongformSettingsView | null
  skill: LongformSkillInfo | null
  skillCheck: LongformSkillCheck | null
  claude: AssistantProviderStatus | null
  qwen: QwenCheck | null
  agy: AgyStatus | null
  agyAction: AgyAccountAction
  agyBusy: AgyBusy

  /** Settings, skill and Claude Code were read at least once (the sidebar status needs them). */
  loaded: boolean
  loadError: string | null
  checkingSkills: boolean
  checkingClaude: boolean
  checkingQwen: boolean
  /** agy's check can take up to a minute. */
  checkingAgy: boolean
  agyError: string | null

  saving: boolean
  savedAt: number | null
  saveError: string | null

  /** Reads settings, the skill and Claude Code. Cheap; safe to call again. */
  load: () => Promise<void>
  loadClaude: () => Promise<void>
  loadQwen: () => Promise<void>
  loadAgy: (refresh?: boolean) => Promise<void>
  checkSkills: () => Promise<void>
  /** Runs a settings change. Resolves to null on success or to the real error message. */
  commit: (run: () => Promise<LongformSettingsView | null>) => Promise<string | null>
  applyAgyAction: (state: AgyAccountAction) => void
  runAgyAction: (kind: Exclude<AgyBusy, null>) => Promise<string | null>
  refreshAgyAction: () => Promise<void>
}

let commitSeq = 0
let appliedSeq = 0
let claudeSeq = 0
let agySeq = 0
let loadPromise: Promise<void> | null = null

export const useLongformStore = create<LongformState>((set, get) => ({
  settings: null,
  skill: null,
  skillCheck: null,
  claude: null,
  qwen: null,
  agy: null,
  agyAction: IDLE_ACTION,
  agyBusy: null,
  loaded: false,
  loadError: null,
  checkingSkills: false,
  checkingClaude: false,
  checkingQwen: false,
  checkingAgy: false,
  agyError: null,
  saving: false,
  savedAt: null,
  saveError: null,

  load: () => {
    if (loadPromise) return loadPromise
    const api = getApi().longform
    const before = commitSeq
    loadPromise = (async () => {
      const [settings, skill, claude] = await Promise.allSettled([api.settings(), api.skillInfo(), api.claudeStatus()])
      set({
        // The Claude check takes seconds: a change made meanwhile is newer than what was read before it.
        settings: settings.status === 'fulfilled' && (before === commitSeq || get().settings === null) ? settings.value : get().settings,
        skill: skill.status === 'fulfilled' ? skill.value : get().skill,
        claude: claude.status === 'fulfilled' ? claude.value : get().claude,
        loaded: true,
        loadError: settings.status === 'rejected' ? errorMessage(settings.reason, 'Could not load Long-form settings.') : null
      })
    })().finally(() => { loadPromise = null })
    return loadPromise
  },

  loadClaude: async () => {
    const seq = ++claudeSeq
    set({ checkingClaude: true })
    try {
      const claude = await getApi().longform.claudeStatus()
      if (seq === claudeSeq) set({ claude })
    } catch {
      // The row keeps its last status; Check again is not offered here, sign-in refreshes it.
    } finally {
      if (seq === claudeSeq) set({ checkingClaude: false })
    }
  },

  loadQwen: async () => {
    set({ checkingQwen: true })
    try {
      set({ qwen: await getApi().longform.qwenCheck() })
    } catch (err) {
      set({ qwen: { ok: false, dir: get().settings?.qwen.dir ?? '', python: null, speakScript: false, detail: errorMessage(err, 'Could not check Qwen3-TTS.') } })
    } finally {
      set({ checkingQwen: false })
    }
  },

  loadAgy: async (refresh = false) => {
    const seq = ++agySeq
    set({ checkingAgy: true, agyError: null })
    try {
      const agy = await getApi().longform.agyStatus(refresh)
      if (seq === agySeq) set({ agy })
    } catch (err) {
      if (seq === agySeq) set({ agyError: errorMessage(err, 'Could not check agy.') })
    } finally {
      if (seq === agySeq) set({ checkingAgy: false })
    }
  },

  checkSkills: async () => {
    const api = getApi().longform
    set({ checkingSkills: true })
    try {
      const [skill, skillCheck] = await Promise.all([api.skillInfo(), api.checkSkills()])
      set({ skill, skillCheck })
    } catch (err) {
      set({ skillCheck: { ran: false, lines: [], error: errorMessage(err, 'Could not check the skills.'), copiesMatch: false } })
    } finally {
      set({ checkingSkills: false })
    }
  },

  commit: async (run) => {
    const seq = ++commitSeq
    set({ saving: true })
    try {
      const view = await run()
      // A later change's answer already contains this one, so only newer answers are shown.
      if (view && seq > appliedSeq) {
        appliedSeq = seq
        set({ settings: view, savedAt: Date.now(), saveError: null })
      }
      return null
    } catch (err) {
      const message = errorMessage(err, 'Could not save this setting.')
      set({ saveError: message })
      return message
    } finally {
      if (seq === commitSeq) set({ saving: false })
    }
  },

  applyAgyAction: (state) => {
    const before = get().agyAction.status
    set({ agyAction: state })
    // Signing in or out changes who agy is, so read it again once the action finishes.
    if (state.status === 'succeeded' && before !== 'succeeded') void get().loadAgy(true)
  },

  runAgyAction: async (kind) => {
    const api = getApi().longform
    set({ agyBusy: kind })
    const loadsBefore = agySeq
    try {
      const state = await (kind === 'logout' ? api.agyLogOut() : api.agySignIn())
      get().applyAgyAction(state)
      // A finished Log out answers "idle" and main has already saved who agy is now. Read that saved
      // status: a fresh check would run agy while signed out, which may start a sign-in (BUG-103).
      // A check that started meanwhile runs after the log out in main, so its answer is the newer one.
      if (kind === 'logout' && state.status === 'idle' && agySeq === loadsBefore) await get().loadAgy(false)
      return null
    } catch (err) {
      return errorMessage(err, kind === 'logout' ? 'Could not log agy out.' : 'Could not start the agy sign-in.')
    } finally {
      set({ agyBusy: null })
    }
  },

  refreshAgyAction: async () => {
    try {
      set({ agyAction: await getApi().longform.agyAccountAction() })
    } catch {
      // The state arrives with the next change event.
    }
  }
}))

export type LongformSetupState = 'checking' | 'ready' | 'needed'

/** The sidebar's status line: a storage folder, the skill and a connected Claude Code. */
export function useLongformSetup(): { state: LongformSetupState; gaps: string[] } {
  const settings = useLongformStore((s) => s.settings)
  const skill = useLongformStore((s) => s.skill)
  const claude = useLongformStore((s) => s.claude)
  const loaded = useLongformStore((s) => s.loaded)
  if (!loaded) return { state: 'checking', gaps: [] }
  const gaps: string[] = []
  if (!settings?.storageFolder) gaps.push('storage folder')
  if (!skill?.found) gaps.push('skill')
  if (claude?.state !== 'connected') gaps.push('Claude Code')
  return { state: gaps.length === 0 ? 'ready' : 'needed', gaps }
}
