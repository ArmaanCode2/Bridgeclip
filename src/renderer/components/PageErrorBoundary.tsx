import { Component, type ErrorInfo, type ReactNode } from 'react'
import { RotateCw } from 'lucide-react'
import { getApi } from '../lib/ipc'
import { cn, errorMessage } from '../lib/utils'
import { Button } from './ui/Button'

/**
 * What takes the place of a page that failed (BUG-305). `whole`: everything failed, the sidebar included.
 * The reload goes through main, because the window refuses to be sent anywhere by its own page.
 */
export function PageError({ error, whole = false }: { error: unknown; whole?: boolean }): React.JSX.Element {
  return (
    <div className={cn('flex items-center justify-center px-6', whole ? 'app-backdrop drag h-screen' : 'min-h-[70vh]')}>
      <div className="glass no-drag max-w-md space-y-3 rounded-3xl px-5 py-5 text-center">
        <h1 role="alert" className="text-base font-semibold text-ink">{whole ? 'BridgeClip’s window ran into a problem' : 'This page ran into a problem'}</h1>
        <p className="text-sm text-ink-muted">
          {whole ? '' : 'You can still use the other pages in the sidebar. '}Running jobs go on. Reload the window to try again.
        </p>
        <p className="break-words text-xs text-ink-subtle" data-selectable>{errorMessage(error, 'Unknown problem').slice(0, 300)}</p>
        <Button icon={<RotateCw className="h-4 w-4" />} onClick={() => { void getApi().app.reloadWindow().catch(() => {}) }}>Reload</Button>
      </div>
    </div>
  )
}

interface Props {
  children: ReactNode
  /** Going somewhere else gives the pages another chance. */
  resetKey?: string
  whole?: boolean
}

/** Keeps an error while a page is drawn from emptying the whole window (BUG-305). */
export class PageErrorBoundary extends Component<Props, { failed: { error: unknown } | null }> {
  state: { failed: { error: unknown } | null } = { failed: null }

  static getDerivedStateFromError(error: unknown): { failed: { error: unknown } } {
    return { failed: { error } }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error('A page failed', error, info.componentStack)
  }

  componentDidUpdate(previous: Props): void {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: null })
  }

  render(): ReactNode {
    return this.state.failed ? <PageError error={this.state.failed.error} whole={this.props.whole} /> : this.props.children
  }
}
