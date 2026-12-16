import { useEffect } from 'react'
import { create } from 'zustand'
import type { ActivityEntry, RunnerSnapshot, VideoDetail, VideoSummary } from '../../shared/longform-videos'
import { getApi } from '../lib/ipc'
import { errorMessage } from '../lib/utils'

const ACTIVITY_LIMIT = 500

/** The sub-views of one video that open inside Projects, with a back link to the video. */
export type VideoView = 'sources' | 'script' | 'narration' | 'storyboard' | 'images' | 'sound' | 'chapter' | 'review' | 'youtube'

interface VideosState {
  videos: VideoSummary[] | null
  videosError: string | null
  loadingVideos: boolean

  /** The video whose detail Projects shows; null shows the list. */
  openVideoId: string | null
  /** The sub-view of the open video (Sources, Script, Narration); null shows the video itself. */
  openView: VideoView | null
  /** The chapter phase (ch00, ch01…) the Chapter sub-view shows. */
  openChapter: string | null
  detail: VideoDetail | null
  detailError: string | null
  loadingDetail: boolean

  runner: RunnerSnapshot | null
  activity: ActivityEntry[] | null
  activityError: string | null

  /** A style the Styles page picked for the next video; New video chooses it once, then clears it. */
  newVideoStyle: string | null
  setNewVideoStyle: (name: string | null) => void

  loadVideos: () => Promise<void>
  selectVideo: (id: string | null) => void
  selectView: (view: VideoView | null) => void
  /** Opens the Chapter sub-view for one chapter phase. */
  selectChapter: (chapter: string) => void
  loadDetail: (id: string) => Promise<void>
  /** Takes the answer of any call that returns a video's detail. */
  applyDetail: (detail: VideoDetail) => void
  removeVideo: (id: string) => void
  loadRunner: () => Promise<void>
  loadActivity: () => Promise<void>
}

let videosSeq = 0
let detailSeq = 0
let runnerSeq = 0

export const useVideosStore = create<VideosState>((set, get) => ({
  videos: null,
  videosError: null,
  loadingVideos: false,
  openVideoId: null,
  openView: null,
  openChapter: null,
  detail: null,
  detailError: null,
  loadingDetail: false,
  runner: null,
  activity: null,
  activityError: null,
  newVideoStyle: null,
  setNewVideoStyle: (name) => set({ newVideoStyle: name }),

  loadVideos: async () => {
    const seq = ++videosSeq
    set({ loadingVideos: true })
    try {
      const videos = await getApi().longform.videos()
      if (seq === videosSeq) set({ videos, videosError: null })
    } catch (err) {
      if (seq === videosSeq) set({ videosError: errorMessage(err, 'Could not load your videos.') })
    } finally {
      if (seq === videosSeq) set({ loadingVideos: false })
    }
  },

  selectVideo: (id) => {
    const { detail } = get()
    detailSeq++
    set({ openVideoId: id, openView: null, detail: detail && detail.id === id ? detail : null, detailError: null, loadingDetail: false })
  },

  selectView: (view) => set({ openView: view }),

  selectChapter: (chapter) => set({ openView: 'chapter', openChapter: chapter }),

  loadDetail: async (id) => {
    const seq = ++detailSeq
    set({ loadingDetail: true })
    try {
      const detail = await getApi().longform.video(id)
      if (seq === detailSeq && get().openVideoId === id) set({ detail, detailError: null })
    } catch (err) {
      if (seq === detailSeq) set({ detailError: errorMessage(err, 'Could not load this video.') })
    } finally {
      if (seq === detailSeq) set({ loadingDetail: false })
    }
  },

  applyDetail: (detail) => {
    detailSeq++
    const { videos, openVideoId } = get()
    set({
      detail: openVideoId === detail.id ? detail : get().detail,
      detailError: null,
      loadingDetail: false,
      videos: videos ? videos.map((video) => (video.id === detail.id ? { ...video, ...summaryOf(detail) } : video)) : videos
    })
  },

  removeVideo: (id) => {
    const { videos, openVideoId } = get()
    set({
      videos: videos ? videos.filter((video) => video.id !== id) : videos,
      ...(openVideoId === id ? { openVideoId: null, openView: null, detail: null, detailError: null } : {})
    })
  },

  loadRunner: async () => {
    const seq = ++runnerSeq
    try {
      const runner = await getApi().longform.runner()
      if (seq === runnerSeq) set({ runner })
    } catch {
      // The next runner event brings the state; the cards simply stay as they were.
    }
  },

  loadActivity: async () => {
    try {
      const entries = await getApi().longform.activity()
      set({ activity: sortNewestFirst(entries), activityError: null })
    } catch (err) {
      set({ activityError: errorMessage(err, 'Could not load the activity log.'), activity: get().activity ?? [] })
    }
  }
}))

function summaryOf(detail: VideoDetail): VideoSummary {
  return {
    id: detail.id, title: detail.title, topic: detail.topic, slug: detail.slug, folder: detail.folder, folderExists: detail.folderExists,
    createdAt: detail.createdAt, runMode: detail.runMode, targetMinutes: detail.targetMinutes, format: detail.format, status: detail.status,
    phasesDone: detail.phasesDone, phasesTotal: detail.phasesTotal, current: detail.current
  }
}

function sortNewestFirst(entries: ActivityEntry[]): ActivityEntry[] {
  return [...entries].sort((a, b) => b.at.localeCompare(a.at)).slice(0, ACTIVITY_LIMIT)
}

// One set of event subscriptions shared by everything on screen that wants live data.
let liveUsers = 0
let unsubscribe: (() => void) | null = null
let refreshTimer = 0
const pendingVideos = new Set<string>()

function scheduleRefresh(videoId: string | null): void {
  if (videoId) pendingVideos.add(videoId)
  if (refreshTimer) return
  // A busy phase can announce many changes a second; one refresh covers them.
  refreshTimer = window.setTimeout(() => {
    refreshTimer = 0
    const store = useVideosStore.getState()
    const ids = new Set(pendingVideos)
    pendingVideos.clear()
    void store.loadVideos()
    if (store.openVideoId && ids.has(store.openVideoId)) void store.loadDetail(store.openVideoId)
  }, 200)
}

function startLive(): void {
  const api = getApi().longform
  const offs = [
    api.onVideoChanged(({ videoId }) => scheduleRefresh(videoId)),
    api.onRunner((runner) => { runnerSeq++; useVideosStore.setState({ runner }) }),
    api.onActivity((entry) => {
      const current = useVideosStore.getState().activity
      if (!current) return
      if (current.some((existing) => existing.id === entry.id)) return
      useVideosStore.setState({ activity: sortNewestFirst([entry, ...current]) })
    })
  ]
  unsubscribe = () => offs.forEach((off) => off())
}

/**
 * Subscribes to video, runner and activity events while the calling component is mounted.
 * Subscribe first, then read, so a change between the two is not missed.
 */
export function useLongformLive(): void {
  useEffect(() => {
    if (liveUsers++ === 0) startLive()
    return () => {
      if (--liveUsers === 0) {
        unsubscribe?.()
        unsubscribe = null
        window.clearTimeout(refreshTimer)
        refreshTimer = 0
        pendingVideos.clear()
      }
    }
  }, [])
}
