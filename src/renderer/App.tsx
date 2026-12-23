import { commitBeforeNavigation, modalOpen } from './lib/navigation'
import { clearUnsavedProblems, reportUnsavedWork, saveAllUnsavedWork, unsavedKinds, unsavedProblems } from './lib/unsaved-work'
import { Fragment, useCallback, useEffect, useState } from 'react'
import { Layout } from './components/Layout'
import { NAV_ITEMS, SIDEBAR_SHORTCUT_KEY, type AppPage, type Page } from './components/Sidebar'
import { ClipPage } from './pages/ClipPage'
import { LibraryPage } from './pages/LibraryPage'
import { JobsPage } from './pages/JobsPage'
import { SettingsPage } from './pages/SettingsPage'
import { AccountsPage } from './pages/AccountsPage'
import { PostsPage } from './pages/PostsPage'
import { AutomationsPage } from './pages/AutomationsPage'
import { AssistantPage } from './pages/AssistantPage'
import { BridgeClipLogo } from './components/brand/BridgeClipLogo'
import { useSettingsStore } from './store/use-settings-store'
import { useJobStore } from './store/use-job-store'
import { useSidebarStore } from './store/use-sidebar-store'
import { useModeStore, type AppMode } from './store/use-mode-store'
import { LONGFORM_FIRST_PAGE, LONGFORM_NAV_ITEMS, type LongformPage } from './longform/nav'
import { LongformLibraryPage } from './longform/LongformLibraryPage'
import { LongformSettingsPage } from './longform/LongformSettingsPage'
import { NewVideoPage } from './longform/NewVideoPage'
import { ProjectsPage } from './longform/ProjectsPage'
import { StylesPage } from './longform/StylesPage'
import { useStylesStore } from './longform/use-styles-store'
import { ActivityPage } from './longform/ActivityPage'
import { useVideosStore } from './longform/use-videos-store'
import { useUpdateStore } from './store/use-update-store'
import { useChangelogStore } from './store/use-changelog-store'
import { useAssistantStore } from './store/use-assistant-store'
import { useDataVersionStore } from './store/use-data-version-store'
import { usePostsStore } from './store/use-posts-store'
import { requestSettingsSection } from './lib/settings-focus'
import { ChangelogDialog } from './components/Changelog'
import { SettingsLoadError, UnreadableKeysNotice, type SettingsFileProblem } from './components/SettingsRecovery'
import { GeminiLimitNotice } from './components/GeminiLimitNotice'
import { PageErrorBoundary } from './components/PageErrorBoundary'
import { UnsavedSettingsNotice } from './components/UnsavedSettingsNotice'
import { getApi } from './lib/ipc'

export default function App(): React.JSX.Element {
  const [loadError, setLoadError] = useState(false)
  const [fileProblem, setFileProblem] = useState<SettingsFileProblem | null>(null)
  const [retry, setRetry] = useState(0)
  const [page, setPage] = useState<Page>('clip')
  /** Each mode remembers its own page while the app is open; Long-form's first page is its Settings. */
  const [lfPage, setLfPage] = useState<LongformPage>(LONGFORM_FIRST_PAGE)
  const mode = useModeStore((s) => s.mode)
  const [pageVisit, setPageVisit] = useState(0)
  const [libraryRun, setLibraryRun] = useState<{ outputDir: string; clipIndex?: number } | null>(null)
  /** Set when Help → Check for Updates… asks for Settings → About. */
  const [showUpdates, setShowUpdates] = useState(0)

  const loadSettings = useSettingsStore((s) => s.load)
  const checkTools = useSettingsStore((s) => s.checkTools)
  const settingsLoaded = useSettingsStore((s) => s.loaded)
  const unreadableKeys = useSettingsStore((s) => s.unreadableKeys)
  const changelogOpen = useChangelogStore((s) => s.open)
  const closeChangelog = useCallback(() => useChangelogStore.getState().setOpen(false), [])

  /** Every way off a page: an open dialog keeps it, and unsaved work is saved first or given up on purpose. */
  const leavePage = useCallback((go: () => void): void => {
    // Keep a modal's progress and cancel controls mounted during an upload.
    if (modalOpen()) return
    // A failed save (e.g. the project changed elsewhere) must not trap the user in the editor.
    void commitBeforeNavigation().then(go, () => {
      if (window.confirm('Your latest clip edits could not be saved. Leave the editor and discard them?')) go()
    })
  }, [])

  // Sidebar destinations always open the page root, even when already active.
  // In-page navigation keeps setPage so links to a specific job retain focus.
  const navigateRoot = useCallback((destination: AppPage): void => {
    leavePage(() => {
      if (destination.startsWith('lf-')) {
        useModeStore.getState().setMode('longform')
        // The Projects entry in the sidebar always opens the list, not the last video.
        if (destination === 'lf-projects') useVideosStore.getState().selectVideo(null)
        // The Styles entry always opens the grid, not the last style.
        if (destination === 'lf-styles') useStylesStore.getState().selectStyle(null)
        setLfPage(destination as LongformPage)
      } else {
        // A Clips destination (from the assistant, say) switches to Clips first.
        useModeStore.getState().setMode('clips')
        if (destination === 'jobs') useJobStore.getState().focusJob(null)
        setLibraryRun(null)
        setPage(destination as Page)
      }
      setPageVisit((visit) => visit + 1)
    })
  }, [leavePage])

  /** Switching mode keeps each mode's page; a pending editor save finishes first. */
  const switchMode = useCallback((next: AppMode): void => {
    if (useModeStore.getState().mode === next) return
    leavePage(() => {
      useModeStore.getState().setMode(next)
      setPageVisit((visit) => visit + 1)
    })
  }, [leavePage])

  /** Opens one video's phases in Projects (after New video creates it, or from Activity). */
  const openLongformVideo = useCallback((videoId: string): void => {
    useModeStore.getState().setMode('longform')
    useVideosStore.getState().selectVideo(videoId)
    setLfPage('lf-projects')
    setPageVisit((visit) => visit + 1)
  }, [])

  /** Opens one finished video's YouTube files inside Projects (from the Library). */
  const openLongformYoutube = useCallback((videoId: string): void => {
    useModeStore.getState().setMode('longform')
    const videos = useVideosStore.getState()
    videos.selectVideo(videoId)
    videos.selectView('youtube')
    setLfPage('lf-projects')
    setPageVisit((visit) => visit + 1)
  }, [])

  /** Opens one style's detail on the Styles page (from a video's Style phase or header). */
  const openLongformStyle = useCallback((styleName: string): void => {
    useModeStore.getState().setMode('longform')
    useStylesStore.getState().selectStyle(styleName)
    setLfPage('lf-styles')
    setPageVisit((visit) => visit + 1)
  }, [])

  useEffect(() => { if (page !== 'library') setLibraryRun(null) }, [page])
  // Read once Settings is left, not before it is reached: an open dialog can keep it from opening.
  const settingsOpen = mode === 'clips' && page === 'settings'
  // Over Settings itself the notice shows only when a dialog opened from there hid what Settings says.
  const [noticeOverDialog, setNoticeOverDialog] = useState(false)
  useEffect(() => {
    if (!settingsOpen) return undefined
    setNoticeOverDialog(false)
    return clearUnsavedProblems
  }, [settingsOpen])

  // Unsaved clip edits, script changes or typed Settings text block a close, quit or reload. Main then asks Save /
  // Discard / Cancel and, for Save, asks for all of it to be saved before the close goes on (BUG-062).
  useEffect(() => {
    reportUnsavedWork()
    const prevent = (event: BeforeUnloadEvent): void => { if (unsavedKinds().length > 0) event.preventDefault() }
    window.addEventListener('beforeunload', prevent)
    const stop = getApi().editor.onSaveBeforeClose?.(() => {
      void saveAllUnsavedWork().then((saved) => {
        setNoticeOverDialog(modalOpen())
        // Settings text that couldn't be saved may be on a page that isn't open: go where it is explained. With unsaved
        // clip edits or script changes, or a dialog open, that isn't possible, and UnsavedSettingsNotice explains it here.
        if (!saved && unsavedProblems().length > 0 && unsavedKinds().every((kind) => kind === 'settings')) navigateRoot('settings')
        return getApi().editor.closeReady(saved)
      }, () => getApi().editor.closeReady(false)).catch(() => {})
    })
    return () => { window.removeEventListener('beforeunload', prevent); stop?.() }
  }, [navigateRoot])
  const viewLibraryRun = useCallback((outputDir: string, clipIndex?: number): void => {
    useModeStore.getState().setMode('clips')
    setLibraryRun({ outputDir, clipIndex })
    setPage('library')
    setPageVisit((visit) => visit + 1)
  }, [])

  useEffect(() => {
    setLoadError(false)
    void loadSettings().then(() => checkTools()).catch(() => {
      setLoadError(true)
      // Say what is wrong and where, instead of a Retry that repeats it (BUG-009).
      void getApi().settings.fileProblem().then(setFileProblem, () => setFileProblem(null))
    })
  }, [loadSettings, checkTools, retry])

  // The main process owns the job list. Subscribe first, then load the list,
  // so a reload or reopened window picks up jobs that are still running.
  useEffect(() => {
    const api = getApi()
    const unsubscribe = api.job.onUpdate((job) => useJobStore.getState().upsert(job))
    void api.job.list().then((jobs) => useJobStore.getState().hydrate(jobs)).catch(() => {})
    return unsubscribe
  }, [])

  // The assistant runs in the main process: mirror its events whichever page
  // is open, refresh pages whose data it changed, and follow its navigation.
  useEffect(() => {
    const api = getApi()
    const assistant = useAssistantStore.getState()
    const unsubscribes = [
      api.assistant.onEvent((event) => useAssistantStore.getState().apply(event)),
      api.assistant.onStatus((status) => useAssistantStore.getState().applyStatus(status)),
      api.assistant.signIn.onState((state) => useAssistantStore.getState().applySignIn(state)),
      api.app.onDataChanged((scope) => {
        useDataVersionStore.getState().bump(scope)
        if (scope === 'settings') void useSettingsStore.getState().load().catch(() => {})
        if (scope === 'posts') void usePostsStore.getState().load().catch(() => {})
      }),
      api.zernio.onReset(({ configured }) => usePostsStore.getState().reset(configured)),
      api.app.onNavigate(({ page: destination, runDir }) => {
        // The Assistant opening a run waits out an open dialog and unsaved work too, as the sidebar does (BUG-072, BUG-238).
        if (runDir) leavePage(() => viewLibraryRun(runDir))
        else navigateRoot(destination)
      })
    ]
    void assistant.init().catch(() => {})
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe())
  }, [navigateRoot, viewLibraryRun, leavePage])

  const openAssistantSettings = useCallback((section: 'assistant' | 'keys' = 'assistant'): void => {
    requestSettingsSection(section)
    navigateRoot('settings')
  }, [navigateRoot])

  // Update state lives in the main process, which keeps checking in the
  // background. Subscribe first, then read it, so no change is missed.
  useEffect(() => {
    const api = getApi()
    const unsubscribes = [
      api.update.onState((state) => useUpdateStore.getState().set(state)),
      api.update.onShow(() => leavePage(() => {
        useModeStore.getState().setMode('clips')
        setPage('settings')
        setShowUpdates((count) => count + 1)
      }))
    ]
    void api.update.getState().then((state) => useUpdateStore.getState().set(state)).catch(() => {})
    return () => unsubscribes.forEach((unsubscribe) => unsubscribe())
  }, [leavePage])

  // Optional: a renderer hot-reloaded over an older preload has no changelog bridge.
  useEffect(() => getApi().changelog?.onShow(() => {
    // Another dialog owns focus and Escape (a post may be uploading); don't stack on it.
    if (document.querySelector('[aria-modal="true"]')) return
    useChangelogStore.getState().setOpen(true)
  }), [])

  // Clips: ⌘1 Create, ⌘2 Library, ⌘3 Jobs, ⌘4 Accounts, ⌘5 Posts, ⌘6 Automations, ⌘7 Chat, ⌘, Settings.
  // Long-form: ⌘1 New video, ⌘2 Projects, ⌘3 Activity, ⌘4 Styles, ⌘5 Library, ⌘, Settings.
  // ⌘\ collapse or expand the sidebar (Ctrl on Windows/Linux).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
      if (e.key === SIDEBAR_SHORTCUT_KEY) {
        e.preventDefault()
        useSidebarStore.getState().toggle()
        return
      }
      const items: readonly { id: AppPage; shortcut: string }[] = useModeStore.getState().mode === 'clips' ? NAV_ITEMS : LONGFORM_NAV_ITEMS
      const item = items.find((n) => n.shortcut === e.key)
      if (!item) return
      e.preventDefault()
      navigateRoot(item.id)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [navigateRoot])

  // Each page starts at the top.
  useEffect(() => {
    document.getElementById('page-scroll')?.scrollTo({ top: 0 })
  }, [page, lfPage, mode, pageVisit])

  return (
    <>
      {settingsLoaded ? (
        <Layout currentPage={mode === 'clips' ? page : lfPage} onNavigate={navigateRoot} onModeChange={switchMode}>
          <GeminiLimitNotice />
          {/* A page that fails leaves the sidebar, and going to another page clears it (BUG-305). */}
          <PageErrorBoundary resetKey={`${pageVisit} ${mode} ${mode === 'clips' ? page : lfPage}`}><Fragment key={pageVisit}>
            {mode === 'clips' && <UnreadableKeysNotice keys={unreadableKeys} onOpenSettings={() => openAssistantSettings('keys')}
              onForget={async () => { await getApi().settings.forgetUnreadableKeys(); await useSettingsStore.getState().load() }} />}
            {mode === 'clips' && page === 'clip' && <ClipPage onNavigate={setPage} />}
            {mode === 'clips' && page === 'library' && <LibraryPage onNavigate={setPage} initialRun={libraryRun?.outputDir} initialClipIndex={libraryRun?.clipIndex} />}
            {mode === 'clips' && page === 'jobs' && <JobsPage onNavigate={setPage} onViewLibrary={viewLibraryRun} />}
            {mode === 'clips' && page === 'assistant' && <AssistantPage onOpenSettings={openAssistantSettings} />}
            {mode === 'clips' && page === 'accounts' && <AccountsPage onNavigate={setPage} />}
            {mode === 'clips' && page === 'posts' && <PostsPage onNavigate={setPage} />}
            {mode === 'clips' && page === 'automations' && <AutomationsPage onNavigate={setPage} onViewLibrary={viewLibraryRun} />}
            {mode === 'clips' && page === 'settings' && <SettingsPage showUpdates={showUpdates} />}
            {mode === 'longform' && lfPage === 'lf-settings' && <LongformSettingsPage />}
            {mode === 'longform' && lfPage === 'lf-new' && <NewVideoPage onOpenVideo={openLongformVideo} onOpenSettings={() => navigateRoot('lf-settings')} />}
            {mode === 'longform' && lfPage === 'lf-projects' && <ProjectsPage onNavigate={navigateRoot} onOpenStyle={openLongformStyle} />}
            {mode === 'longform' && lfPage === 'lf-activity' && <ActivityPage onOpenVideo={openLongformVideo} />}
            {mode === 'longform' && lfPage === 'lf-styles' && (
              <StylesPage
                onNewVideo={(styleName) => { useVideosStore.getState().setNewVideoStyle(styleName); navigateRoot('lf-new') }}
                onOpenSettings={() => navigateRoot('lf-settings')}
              />
            )}
            {mode === 'longform' && lfPage === 'lf-library' && <LongformLibraryPage onOpenYoutube={openLongformYoutube} />}
          </Fragment></PageErrorBoundary>
        </Layout>
      ) : (
        <div className="app-backdrop drag flex h-screen items-center justify-center">
          {loadError ? (
            <SettingsLoadError
              problem={fileProblem}
              onRetry={() => setRetry((value) => value + 1)}
              onShowFile={() => { void getApi().settings.showFile().catch(() => {}) }}
              onSetAside={async () => { await getApi().settings.setAside(); setRetry((value) => value + 1) }}
            />
          ) : <BridgeClipLogo className="h-7 animate-pulse opacity-80" />}
        </div>
      )}
      {changelogOpen && <ChangelogDialog onClose={closeChangelog} />}
      {(!settingsOpen || noticeOverDialog) && (
        <UnsavedSettingsNotice onOpenSettings={() => { if (!modalOpen()) setNoticeOverDialog(false); navigateRoot('settings') }} />
      )}
    </>
  )
}
