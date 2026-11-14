import { useEffect } from 'react'
import { cn } from '../lib/utils'
import { StatusDot } from '../components/ui/Badge'
import { useLongformSetup, useLongformStore } from './use-longform-store'

/** Sidebar status line for Long-form: a dot and text. It opens Long-form Settings. */
export function LongformStatus({ expanded, onOpenSettings }: { expanded: boolean; onOpenSettings: () => void }): React.JSX.Element {
  const { state, gaps } = useLongformSetup()
  useEffect(() => { void useLongformStore.getState().load() }, [])

  const tone = state === 'ready' ? 'success' : state === 'needed' ? 'warning' : 'idle'
  const label = state === 'ready' ? 'Ready to make videos' : state === 'needed' ? 'Setup needed' : 'Checking setup…'
  const title = state === 'needed' ? `${label}: ${gaps.join(', ')}` : label

  return (
    <button
      onClick={onOpenSettings}
      aria-label={`${title}. Open Long-form settings`}
      title={title}
      className={cn(
        'flex h-8 min-w-0 items-center gap-2 rounded-full text-xs transition-colors hover:bg-white/[0.06]',
        expanded ? 'flex-1 justify-start px-3' : 'w-9 justify-center',
        state === 'ready' ? 'text-ink-subtle hover:text-ink-muted' : 'text-ink-muted hover:text-ink'
      )}
    >
      <StatusDot tone={tone} />
      {expanded && <span className="truncate">{label}</span>}
    </button>
  )
}
