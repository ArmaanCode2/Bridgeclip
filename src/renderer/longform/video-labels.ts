import type { VideoStatus } from '../../shared/longform-videos'
import type { Tone } from '../components/ui/Badge'

export const VIDEO_STATUS: Record<VideoStatus, { label: string; tone: Tone }> = {
  idle: { label: 'Not started', tone: 'neutral' },
  running: { label: 'Running', tone: 'accent' },
  waiting: { label: 'Needs approval', tone: 'warning' },
  held: { label: 'Has old steps', tone: 'warning' },
  stopped: { label: 'Stopped', tone: 'warning' },
  paused: { label: 'Paused', tone: 'warning' },
  blocked: { label: 'Blocked', tone: 'danger' },
  done: { label: 'Done', tone: 'success' }
}

/** "Idle" reads differently before the first phase and between phases. */
export function videoStatusLabel(video: { status: VideoStatus; phasesDone: number }): { label: string; tone: Tone } {
  if (video.status === 'idle' && video.phasesDone > 0) return { label: 'Ready for the next phase', tone: 'neutral' }
  return VIDEO_STATUS[video.status]
}

export const RUN_MODE_LABEL = { 'one-go': 'Run in one go', phases: 'Divided in phases' } as const
