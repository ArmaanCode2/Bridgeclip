export interface SettingDraftOptions {
  /** For values that ignore surrounding spaces. */
  normalize?: (text: string) => string
  /** A problem with the value, or null. Checked before saving. */
  validate?: (value: string) => string | null
  /** Saves the value; resolves to an error message or null. */
  commit: (value: string) => Promise<string | null>
  /** The field's error to show, or null once it is resolved. */
  onError: (error: string | null) => void
}

/**
 * Text typed into a Settings field. It saves when the field loses focus, when it unmounts (a page
 * shortcut) and before the window closes (BUG-062), never while typing: a half-typed server URL
 * saved mid-word would drop the key saved for the old address. It reads clean as soon as a save
 * succeeds, before main's copy comes back, so a close that saved first can go ahead.
 */
export class SettingDraft {
  /** Why the text couldn't be saved, until it is edited or saved. Kept for when the field is shown again. */
  error: string | null = null
  private text: string
  private saved: string
  /** Typed into since the field last took main's value. */
  private typed = false
  private pending: { value: string; promise: Promise<void> } | null = null
  private lastSave: Promise<void> = Promise.resolve()
  /** Counts resets, so a save that resolves after main's own copy arrived does not undo it. */
  private resets = 0

  constructor(value: string, private options: SettingDraftOptions) {
    this.text = value
    this.saved = value
  }

  /** The latest commit and validation (React passes new functions each render). */
  update(options: SettingDraftOptions): void { this.options = options }

  /** The saved value changed (loaded, or saved elsewhere): the field shows it. */
  reset(value: string): void {
    this.resets++
    this.typed = false
    this.error = null
    this.text = value
    this.saved = value
  }

  /**
   * Syncs an incoming saved value without clobbering active typing from unrelated refreshes.
   * Accepts the value when clean, or when an in-flight commit matches the current text (so main's
   * canonical form arriving mid-save still updates the field unless the user kept typing). Kept text is
   * compared with the new value from then on, so typing the old value back is a change to save (BUG-052).
   */
  sync(value: string): boolean {
    if (this.pending && value === this.saved) return false
    const next = this.next()
    if (this.typed && next !== value && next !== (this.pending ? this.pending.value : this.saved)) {
      this.resets++
      this.saved = value
      return false
    }
    this.reset(value)
    return true
  }

  type(text: string): void {
    this.text = text
    this.typed = true
    this.error = null
  }

  get value(): string { return this.text }

  private next(): string { return this.options.normalize ? this.options.normalize(this.text) : this.text }

  /** While another value is being saved, the text is unsaved even when it matches the last saved one. */
  dirty(): boolean {
    const next = this.next()
    return next !== this.saved || (this.pending !== null && this.pending.value !== next)
  }

  /** Resolves when the last save asked for has ended. It starts none: the text may be half typed. */
  saving(): Promise<void> { return this.lastSave }

  private report(error: string | null): void {
    this.error = error
    this.options.onError(error)
  }

  /** One save per value: a blur and an unmount, or a close, share the save already running. */
  save(): Promise<void> {
    const save = this.start()
    this.lastSave = save.catch(() => {})
    return save
  }

  private start(): Promise<void> {
    const next = this.next()
    if (this.pending?.value === next) return this.pending.promise
    // What that save leaves behind decides whether this text still needs one.
    if (this.pending) return this.pending.promise.catch(() => {}).then(() => this.save())
    if (next === this.saved) {
      this.report(null)
      return Promise.resolve()
    }
    const problem = this.options.validate?.(next) ?? null
    if (problem) {
      this.report(problem)
      return Promise.reject(new Error(problem))
    }
    const resets = this.resets
    const typed = this.text
    const promise = this.options.commit(next).then((error) => {
      if (error) {
        // The value changed elsewhere during the save and took the field: the text that failed comes back.
        if (!this.typed) this.type(typed)
        this.report(error)
        throw new Error(error)
      }
      // Main may save its own form of the text (one term per line, no trailing slash). When that came
      // back meanwhile, it is the saved value.
      if (this.resets === resets) this.saved = next
      this.report(null)
    }).finally(() => { if (this.pending?.promise === promise) this.pending = null })
    this.pending = { value: next, promise }
    return promise
  }
}
