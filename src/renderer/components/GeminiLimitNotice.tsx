import { useCallback, useEffect, useRef, useState } from 'react'
import { useJobStore } from '../store/use-job-store'
import { isActiveJobStatus } from '../../shared/jobs'
import { GEMINI_DAILY_LIMIT_CODES, nextPacificMidnight, resetTime } from '../../shared/gemini-day'
import { ConfirmDialog, type ConfirmRequest } from './ui/ConfirmDialog'

/**
 * A dialog when a job started in this session stops because the person's own Gemini daily limit is used
 * (transcription or Gemini Decision). Jobs already failed when the app opened are not announced again.
 */
export function GeminiLimitNotice(): React.JSX.Element | null {
  const jobs = useJobStore((state) => state.jobs)
  const watched = useRef(new Set<string>())
  const [notice, setNotice] = useState<ConfirmRequest | null>(null)

  useEffect(() => {
    for (const job of Object.values(jobs)) {
      if (isActiveJobStatus(job.status)) {
        watched.current.add(job.id)
        continue
      }
      if (!watched.current.has(job.id)) continue
      watched.current.delete(job.id)
      const code = job.failureCode ?? ''
      if (job.status !== 'failed' || !(GEMINI_DAILY_LIMIT_CODES as readonly string[]).includes(code)) continue
      const review = code === 'review.daily_limit'
      const time = resetTime(nextPacificMidnight(Date.now()))
      setNotice({
        title: review ? 'Today’s Gemini Decision limit is used' : 'Today’s Gemini transcription limit is used',
        body: (
          <>
            <span className="block">
              {review
                ? 'The job stopped during the review by Gemini Decision, so no clips were made this time. Its transcript is kept: after the reset, open the job in Jobs and choose Continue from transcript.'
                : 'The job stopped. Whatever it had transcribed is kept: after the reset, open the job in Jobs and choose Continue from transcript if it is offered, or run the job again.'}
            </span>
            <span className="mt-2 block">Your limit resets at {time} (midnight Pacific time).</span>
          </>
        ),
        confirmLabel: 'OK',
        tone: 'primary',
        notice: true,
        onConfirm: () => {}
      })
    }
  }, [jobs])

  const close = useCallback(() => setNotice(null), [])
  return notice ? <ConfirmDialog request={notice} onClose={close} /> : null
}
