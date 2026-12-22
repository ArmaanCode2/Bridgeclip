import { useState } from 'react'
import { createPortal } from 'react-dom'
import { modalOpen } from '../lib/navigation'
import { clearUnsavedProblems, useUnsavedProblems } from '../lib/unsaved-work'
import { Button } from './ui/Button'
import { Callout } from './ui/Callout'

/**
 * Save on close couldn't save some Settings text, so the window stayed open. Settings lists it at its top;
 * this says it anywhere else, when Settings can't open by itself: clip edits that couldn't be saved
 * either would be lost, or a dialog is open. It sits above the dialog.
 */
export function UnsavedSettingsNotice({ onOpenSettings }: { onOpenSettings: () => void }): React.JSX.Element | null {
  const problems = useUnsavedProblems((state) => state.problems)
  const [blocked, setBlocked] = useState(false)
  if (problems.length === 0) return null
  return createPortal(
    <div className="no-drag fixed inset-x-0 bottom-4 z-[110] mx-auto w-full max-w-lg px-4">
      <div className="glass-thick rounded-xl">
        <Callout
          tone="danger"
          stacked
          action={
            <Button size="sm" onClick={() => { setBlocked(modalOpen()); onOpenSettings() }}>
              Open Settings
            </Button>
          }
          onDismiss={clearUnsavedProblems}
        >
          BridgeClip stayed open because this Settings text couldn’t be saved. Fix it in Settings, or close again and choose Discard.
          {problems.map((problem) => <span key={problem} className="mt-1 block">{problem}</span>)}
          {blocked && <span className="mt-1 block text-ink-muted">Close the open dialog first.</span>}
        </Callout>
      </div>
    </div>,
    document.body
  )
}
