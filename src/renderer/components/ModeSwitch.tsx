import { Clapperboard, Scissors, type LucideIcon } from 'lucide-react'
import { cn } from '../lib/utils'
import type { AppMode } from '../store/use-mode-store'
import { onRadioKeyDown } from './ui/Segmented'

const MODES: { id: AppMode; label: string; icon: LucideIcon }[] = [
  { id: 'clips', label: 'Clips', icon: Scissors },
  { id: 'longform', label: 'Long-form', icon: Clapperboard }
]

interface ModeSwitchProps {
  mode: AppMode
  expanded: boolean
  onChange: (mode: AppMode) => void
}

/**
 * Clips or Long-form. A two-option segmented control in the full sidebar and two
 * stacked icon buttons in the rail; both are a radiogroup with a roving tab stop.
 */
export function ModeSwitch({ mode, expanded, onChange }: ModeSwitchProps): React.JSX.Element {
  return (
    <div
      role="radiogroup"
      aria-label="Mode"
      className={cn(
        expanded
          ? 'flex items-center gap-0.5 rounded-full bg-black/25 p-[3px] shadow-[inset_0_1px_2px_rgb(0_0_0/0.35),inset_0_0_0_1px_rgb(255_255_255/0.07)]'
          : 'flex flex-col items-center gap-1'
      )}
    >
      {MODES.map((option) => {
        const selected = mode === option.id
        const Icon = option.icon
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={option.label}
            title={expanded ? undefined : option.label}
            tabIndex={selected ? 0 : -1}
            onKeyDown={onRadioKeyDown}
            onClick={() => onChange(option.id)}
            className={cn(
              'flex items-center justify-center font-medium transition-[background,color,box-shadow] duration-200 ease-out',
              expanded ? 'h-7 min-w-0 flex-1 rounded-full px-2 text-xs' : 'h-9 w-9 rounded-xl',
              selected
                ? 'bg-white/[0.12] text-ink shadow-[inset_0_1px_0_rgb(255_255_255/0.2),inset_0_0_0_1px_rgb(255_255_255/0.1),0_2px_8px_-2px_rgb(0_0_0/0.5)]'
                : 'text-ink-muted hover:bg-white/[0.05] hover:text-ink'
            )}
          >
            {/* The full sidebar has room for both labels only without icons; the rail shows icons alone. */}
            {expanded
              ? <span className="truncate">{option.label}</span>
              : <Icon className="h-3.5 w-3.5 shrink-0" strokeWidth={selected ? 2.2 : 1.9} aria-hidden />}
          </button>
        )
      })}
    </div>
  )
}
