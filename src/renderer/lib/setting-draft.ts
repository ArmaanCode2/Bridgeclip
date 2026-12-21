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
  private text: string
  private saved: string
  private pending: { value: string; promise: Promise<void> } | null = null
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
    this.text = value
    this.saved = value
  }

  /**
   * Syncs an incoming saved value without clobbering active typing from unrelated refreshes.
   * Accepts the value when clean, or when an in-flight commit matches the current text (so main's
   * canonical form arriving mid-save still updates the field unless the user kept typing).
   */
  sync(value: string): boolean {
    if (this.pending && value === this.saved) return false
    if (this.dirty() && this.pending?.value !== this.next()) return false
    this.reset(value)
    return true
  }

  type(text: string): void { this.text = text }

  get value(): string { return this.text }

  private next(): string { return this.options.normalize ? this.options.normalize(this.text) : this.text }

  dirty(): boolean { return this.next() !== this.saved }

  valid(): boolean { return !this.options.validate?.(this.next()) }

  /** One save per value: a blur and an unmount, or a close, share the save already running. */
  save(): Promise<void> {
    const next = this.next()
    if (next === this.saved) {
      this.options.onError(null)
      return Promise.resolve()
    }
    if (this.pending?.value === next) return this.pending.promise
    const problem = this.options.validate?.(next) ?? null
    if (problem) {
      this.options.onError(problem)
      return Promise.reject(new Error(problem))
    }
    const resets = this.resets
    const promise = this.options.commit(next).then((error) => {
      if (error) {
        this.options.onError(error)
        throw new Error(error)
      }
      // Main may save its own form of the text (one term per line, no trailing slash). When that came
      // back meanwhile, it is the saved value.
      if (this.resets === resets) this.saved = next
      this.options.onError(null)
    }).finally(() => { if (this.pending?.promise === promise) this.pending = null })
    this.pending = { value: next, promise }
    return promise
  }
}
