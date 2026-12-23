import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ClaimVerdict, NarrationParagraphStatus } from '../../shared/longform-content'
import type { PhaseKind, PhaseView, VideoDetail } from '../../shared/longform-videos'
import { registerNavigationCommit } from '../lib/navigation'
import type { Tone } from '../components/ui/Badge'
import { ConfirmDialog, type ConfirmRequest } from '../components/ui/ConfirmDialog'
import { useVideosStore } from './use-videos-store'

/** Verdict badges: supported green, partly amber, unsupported and contradicted red, the rest neutral. */
export const VERDICT_TONE: Record<ClaimVerdict, Tone> = {
  supported: 'success',
  partly: 'warning',
  unsupported: 'danger',
  contradicted: 'danger',
  unverifiable: 'neutral'
}

export const VERDICT_LABEL: Record<ClaimVerdict, string> = {
  supported: 'Supported',
  partly: 'Partly supported',
  unsupported: 'Unsupported',
  contradicted: 'Contradicted',
  unverifiable: 'Unverifiable'
}

export const VERDICT_ORDER: readonly ClaimVerdict[] = ['supported', 'partly', 'unsupported', 'contradicted', 'unverifiable']

export const NARRATION_STATUS: Record<NarrationParagraphStatus, { label: string; tone: Tone }> = {
  passed: { label: 'Passed', tone: 'success' },
  noted: { label: 'Noted', tone: 'warning' },
  failed: { label: 'Failed', tone: 'danger' },
  todo: { label: 'To do', tone: 'neutral' }
}

/** "812 B", "14 KB", "1.2 MB". */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Changes whenever the phase starts, finishes or changes state, so a view knows to read its files again. */
export function phaseSignature(phase: PhaseView | null): string {
  return phase ? `${phase.status}|${phase.startedAt ?? ''}|${phase.finishedAt ?? ''}|${phase.approved ? 1 : 0}${phase.outOfDate ? '!' : ''}` : ''
}

/** The open video's detail and one of its phases, loading the detail when the view opens first. */
export function useVideoPhase(videoId: string, kind: PhaseKind): { detail: VideoDetail | null; phase: PhaseView | null } {
  const detail = useVideosStore((s) => (s.detail?.id === videoId ? s.detail : null))
  const missing = detail === null
  useEffect(() => { if (missing) void useVideosStore.getState().loadDetail(videoId) }, [videoId, missing])
  return { detail, phase: detail?.phases.find((phase) => phase.kind === kind) ?? null }
}

/**
 * Asks before unsaved work is lost. `leave(go)` runs `go` at once when there is nothing to lose, or
 * after a confirm. The sidebar and the mode switch go through the app's navigation commit, which
 * waits here: a confirmed discard lets it continue, Cancel leaves it waiting so the user stays.
 */
export function useLeaveGuard(dirty: boolean, what: string): { leave: (go: () => void) => void; dialog: ReactNode } {
  const [request, setRequest] = useState<ConfirmRequest | null>(null)
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty
  const close = useCallback(() => setRequest(null), [])

  const ask = useCallback((onConfirm: () => void): void => {
    setRequest({
      title: 'Discard unsaved changes?',
      body: `You have unsaved changes to the ${what}. Leaving now throws them away.`,
      confirmLabel: 'Discard changes',
      onConfirm
    })
  }, [what])

  useEffect(() => registerNavigationCommit(() => (
    dirtyRef.current ? new Promise<void>((resolve) => ask(resolve)) : Promise.resolve()
  )), [ask])

  const leave = useCallback((go: () => void): void => {
    if (dirtyRef.current) ask(go)
    else go()
  }, [ask])

  return { leave, dialog: request ? <ConfirmDialog request={request} onClose={close} /> : null }
}
