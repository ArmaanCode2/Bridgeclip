import type { AutomationUpdate } from '../../shared/automations'

export function sameDraft(a: AutomationUpdate, b: AutomationUpdate): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * The saved automation changed while the page held a draft of it (the Assistant edits automations
 * too). `base` is the saved copy the draft started from. A draft without edits follows the new saved
 * copy; an edited draft is kept, and the page says the automation changed elsewhere, so Save doesn't
 * quietly undo that change (BUG-070). Returns the same objects when nothing moved.
 */
export function rebaseDraft(draft: AutomationUpdate, base: AutomationUpdate, saved: AutomationUpdate): { draft: AutomationUpdate; base: AutomationUpdate } {
  if (sameDraft(base, saved)) return { draft, base }
  if (sameDraft(draft, base) || sameDraft(draft, saved)) return { draft: saved, base: saved }
  return { draft, base }
}

/**
 * The on/off switch saves that field alone, so it moves in both the draft and its base: a change
 * saved elsewhere is still reported, and an untouched draft stays untouched.
 */
export function withEnabled(update: AutomationUpdate, enabled: boolean): AutomationUpdate {
  return { ...update, enabled }
}

/** Unsaved edits made on top of a saved copy that has since changed. */
export function changedElsewhere(draft: AutomationUpdate, base: AutomationUpdate, saved: AutomationUpdate): boolean {
  return !sameDraft(draft, saved) && !sameDraft(base, saved)
}
