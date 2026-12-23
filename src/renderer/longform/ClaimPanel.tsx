import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, Copy, X } from 'lucide-react'
import { getApi } from '../lib/ipc'
import { modalOpen } from '../lib/navigation'
import type { ScriptClaim } from '../../shared/longform-content'
import { Badge } from '../components/ui/Badge'
import { Button } from '../components/ui/Button'
import { VERDICT_LABEL, VERDICT_TONE } from './content-shared'

function Section({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div>
      <h3 className="text-2xs font-medium uppercase tracking-wide text-ink-subtle">{label}</h3>
      <div className="mt-1 text-sm leading-relaxed text-ink-muted [overflow-wrap:anywhere]" data-selectable>{children}</div>
    </div>
  )
}

/** One claim in full: what it says, what it rests on and what the fact-check found. A side panel, not a modal. */
export function ClaimPanel({ claim, onClose }: { claim: ScriptClaim; onClose: () => void }): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)
  const panelRef = useRef<HTMLElement>(null)
  const timer = useRef(0)

  useEffect(() => {
    panelRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent): void => { if (event.key === 'Escape' && !event.defaultPrevented && !modalOpen()) onClose() }
    document.addEventListener('keydown', onKeyDown)
    return () => { document.removeEventListener('keydown', onKeyDown); window.clearTimeout(timer.current) }
  }, [onClose])

  const copy = (text: string): void => {
    setCopyError(null)
    const failed = (): void => setCopyError('Could not copy. Select the text and copy it by hand.')
    // Through the main process: the window's permission policy refuses the browser's clipboard API (BUG-055).
    getApi().clipboard.writeText(text).then(
      (done) => {
        if (!done) { failed(); return }
        setCopied(true)
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(() => setCopied(false), 2000)
      },
      failed
    )
  }

  return createPortal(
    <aside
      ref={panelRef}
      tabIndex={-1}
      aria-label={`Claim ${claim.id}`}
      className="no-drag glass-thick fixed bottom-3 right-3 top-12 z-40 flex w-[min(380px,calc(100vw-24px))] flex-col overflow-hidden rounded-3xl animate-fade focus:outline-none"
    >
      <div className="flex items-center justify-between gap-2 border-b border-white/[0.07] px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="font-mono text-sm font-semibold text-ink">{claim.id}</span>
          {claim.verdict ? <Badge tone={VERDICT_TONE[claim.verdict]}>{VERDICT_LABEL[claim.verdict]}</Badge> : <Badge>Not checked</Badge>}
          {claim.kind && <Badge>{claim.kind}</Badge>}
        </div>
        <Button size="sm" variant="ghost" iconOnly aria-label="Close claim" icon={<X className="h-3.5 w-3.5" />} onClick={onClose} />
      </div>

      <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-4 py-3.5">
        <Section label="Claim">
          <span className="text-ink">{claim.text}</span>
          <span className="mt-1 block font-mono text-xs text-ink-subtle">in {claim.paragraph}</span>
        </Section>

        <Section label="Sources">
          {claim.sources.length > 0
            ? <span className="flex flex-wrap gap-1.5">{claim.sources.map((source) => <Badge key={source} className="font-mono">{source}</Badge>)}</span>
            : 'No source listed.'}
        </Section>

        {claim.onScreen && <Section label="On screen">{claim.onScreen}</Section>}

        {claim.passage.length > 0 && (
          <Section label="Passages it rests on">
            <ul className="space-y-1.5">
              {claim.passage.map((passage, index) => (
                <li key={index} className="glass-well rounded-xl px-3 py-2">
                  <p className="text-ink">&ldquo;{passage.text}&rdquo;</p>
                  <p className="mt-1 font-mono text-xs text-ink-subtle">{passage.source}{passage.where ? ` · ${passage.where}` : ''}</p>
                </li>
              ))}
            </ul>
          </Section>
        )}

        {claim.evidence && <Section label="Evidence">{claim.evidence}</Section>}
        {claim.problem && <Section label="Problem"><span className="text-warning">{claim.problem}</span></Section>}

        {claim.rewrite && (
          <Section label="Suggested rewrite">
            <div className="glass-well rounded-xl px-3 py-2">
              <p className="text-ink">{claim.rewrite}</p>
              <div className="mt-2 flex items-center gap-2">
                <Button size="sm" icon={copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />} onClick={() => copy(claim.rewrite!)}>{copied ? 'Copied' : 'Copy'}</Button>
                {copyError && <span role="alert" className="text-xs text-danger">{copyError}</span>}
              </div>
            </div>
          </Section>
        )}

        {!claim.verdict && <p className="text-xs text-ink-subtle">The fact-check has not looked at this claim yet.</p>}
      </div>
    </aside>,
    document.body
  )
}
