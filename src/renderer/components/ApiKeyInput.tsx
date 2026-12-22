import { useId, useState } from 'react'
import { ArrowUpRight, Check, Eye, EyeOff, KeyRound } from 'lucide-react'
import { Field, TextInput } from './ui/Field'
import { Button } from './ui/Button'
import { getApi } from '../lib/ipc'
import { openOrTell } from '../lib/open-or-tell'

interface ApiKeyInputProps {
  label: string
  value: string
  configured?: boolean
  onChange: (value: string) => void
  onRemove?: () => void
  /** Saves the key: called when the field is left (blur or Enter), never on a window switch. */
  onBlur?: () => void
  /** Why the typed key wasn't saved, shown under the field. */
  problem?: string | null
  placeholder?: string
  description?: string
  /** Where to create a key; shown as a link next to the label. */
  getKeyUrl?: string
  disabled?: boolean
}

export function ApiKeyInput({
  label,
  value,
  configured = false,
  onChange,
  onRemove,
  onBlur,
  problem,
  placeholder,
  description,
  getKeyUrl,
  disabled = false
}: ApiKeyInputProps): React.JSX.Element {
  const id = useId()
  const [visible, setVisible] = useState(false)
  const [linkError, setLinkError] = useState<string | null>(null)
  const hasValue = value.trim().length > 0
  // A model card saves its key with its own button; only a field that saves on leaving says so.
  const savesOnLeave = Boolean(onBlur)

  return (
    <Field
      htmlFor={id}
      label={
        <>
          {label}
          {/* Added only for a stored key; a key still in the field isn't saved yet (BUG-056). */}
          {hasValue ? (
            <span className="inline-flex h-5 items-center rounded-full bg-warning/[0.12] px-2 text-2xs font-medium text-warning shadow-[inset_0_0_0_1px_rgb(var(--warning)/0.28)] animate-fade-in">
              Not saved yet
            </span>
          ) : configured && (
            <span className="inline-flex h-5 items-center gap-1 rounded-full bg-success/[0.12] px-2 text-2xs font-medium text-success shadow-[inset_0_0_0_1px_rgb(var(--success)/0.28)] animate-fade-in">
              <Check className="h-3 w-3" strokeWidth={3} />
              Added
            </span>
          )}
        </>
      }
      aside={
        <span className="inline-flex items-center gap-1">
          {configured && onRemove && (
            <button
              type="button"
              onClick={onRemove}
              className="rounded-full px-2 py-1 text-xs text-ink-subtle transition-colors hover:bg-danger/10 hover:text-danger"
            >
              Remove key
            </button>
          )}
          {getKeyUrl && (
            <button
              type="button"
              onClick={() => openOrTell(() => getApi().shell.openPath(getKeyUrl), setLinkError, 'Could not open the page in your browser.')}
              className="inline-flex items-center gap-0.5 rounded-full px-2 py-1 text-xs text-ink-muted transition-colors hover:bg-accent/10 hover:text-accent"
            >
              Get a key
              <ArrowUpRight className="h-3 w-3" />
            </button>
          )}
        </span>
      }
      hint={problem ? undefined : hasValue && savesOnLeave ? 'Press Enter or click outside the field to save it.' : description}
    >
      <TextInput
        id={id}
        type={visible ? 'text' : 'password'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur && ((e) => {
          // Switching to another window blurs the field but leaves it focused in the page. That isn't
          // leaving it: half a key pasted before fetching the rest must not be saved (BUG-056).
          if (e.currentTarget.ownerDocument.activeElement === e.currentTarget) return
          onBlur()
        })}
        onKeyDown={savesOnLeave ? (e) => { if (e.key === 'Enter') e.currentTarget.blur() } : undefined}
        placeholder={configured ? 'Saved securely. Paste a new key to replace.' : placeholder}
        disabled={disabled}
        mono={visible && hasValue}
        leading={<KeyRound className="h-3.5 w-3.5" />}
        trailing={
          <Button
            variant="ghost"
            size="sm"
            iconOnly
            className="h-7 w-7"
            aria-label={visible ? 'Hide key' : 'Show key'}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setVisible(!visible)}
            disabled={disabled}
            icon={visible ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          />
        }
      />
      {problem && <p role="alert" className="text-xs text-danger">{problem}</p>}
      {linkError && <p role="alert" className="text-xs text-danger">{linkError}</p>}
    </Field>
  )
}
