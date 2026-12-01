import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { TextInput } from '../components/ui/Field'
import { cn } from '../lib/utils'

interface CommitInputProps {
  /** Accessible name; the input has no visible label of its own. */
  label: string
  id?: string
  /** The saved value. The draft follows it whenever it changes. */
  value: string
  /** Saves the trimmed draft. Resolves to null on success or to the real error message. */
  onCommit: (draft: string) => Promise<string | null>
  /** Returns a message when the draft can't be saved, or null. */
  validate?: (draft: string) => string | null
  placeholder?: string
  type?: 'text' | 'number'
  min?: number
  max?: number
  step?: number
  mono?: boolean
  autoFocus?: boolean
  className?: string
}

/**
 * A text box that saves on blur or Enter, not on every key. Escape puts the saved value back.
 * An empty draft never saves, and an invalid one shows its message under the box.
 */
export function CommitInput({
  label, id, value, onCommit, validate, placeholder, type = 'text', min, max, step, mono = true, autoFocus, className
}: CommitInputProps): React.JSX.Element {
  const [draft, setDraft] = useState(value)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const pending = useRef<string | null>(null)
  const errorId = useId()

  useEffect(() => { setDraft(value) }, [value])

  const commit = async (): Promise<void> => {
    const next = draft.trim()
    if (next === '' || next === value || pending.current === next) {
      if (next === '') setDraft(value)
      if (next === value) setError(null)
      return
    }
    const invalid = validate?.(next) ?? null
    if (invalid) { setError(invalid); return }
    pending.current = next
    setBusy(true)
    const failure = await onCommit(next)
    pending.current = null
    setBusy(false)
    setError(failure)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') { event.preventDefault(); void commit() }
    else if (event.key === 'Escape') { setDraft(value); setError(null) }
  }

  return (
    <div className={cn('min-w-0', className)}>
      <TextInput
        id={id}
        inputSize="sm"
        mono={mono}
        aria-label={label}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        aria-busy={busy || undefined}
        type={type}
        min={min}
        max={max}
        step={step}
        placeholder={placeholder}
        value={draft}
        autoFocus={autoFocus}
        onChange={(event) => { setDraft(event.target.value); if (error) setError(null) }}
        onBlur={() => void commit()}
        onKeyDown={onKeyDown}
        className={cn(error && 'border-danger/60')}
      />
      {error && <p id={errorId} role="alert" className="mt-1 text-2xs text-danger">{error}</p>}
    </div>
  )
}
