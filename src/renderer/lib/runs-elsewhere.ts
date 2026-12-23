import type { HistoryEntry } from '../../preload/index'
import { isJobActive, type Job } from '../store/use-job-store'
import { sourceLabel } from './utils'

const plain = (path: string): string => path.replace(/[\\/]+/g, '/').replace(/\/$/, '')

/**
 * This session's ended jobs whose folder lies in another output folder than the one in Settings now: it was changed
 * while they ran. The Library's list leaves them out, and one that failed could not be continued from Jobs (BUG-233).
 */
export function runsElsewhere(jobs: Record<string, Job>, listed: readonly HistoryEntry[], library: string): HistoryEntry[] {
  const known = new Set(listed.map((entry) => entry.jobId))
  return Object.values(jobs)
    .filter((job) => !isJobActive(job) && !known.has(job.id) && plain(job.outputDir) !== `${plain(library)}/${job.id}`)
    .map((job): HistoryEntry => ({
      jobId: job.id, date: job.queuedAt, videoTitle: sourceLabel(job.request.videoUrl), clipCount: job.output?.clips.length ?? 0,
      status: job.status as 'completed' | 'failed' | 'cancelled', outputDir: job.outputDir, totalCostUsd: null, finishedAt: job.finishedAt,
      durationMs: job.startedAt && job.finishedAt ? Date.parse(job.finishedAt) - Date.parse(job.startedAt) : null, errorMessage: job.error
    }))
    .sort((a, b) => b.date.localeCompare(a.date))
}
