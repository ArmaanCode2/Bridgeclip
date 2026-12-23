/** Editors finish a pending save before in-app navigation can unmount them. */
let commit: (() => Promise<void>) | null = null
export function registerNavigationCommit(save: () => Promise<void>): () => void {
  commit = save
  return () => { if (commit === save) commit = null }
}
export async function commitBeforeNavigation(): Promise<void> { await commit?.() }

/**
 * A modal dialog is open. Navigation waits until it closes, whether the sidebar, a mode switch or the
 * Assistant asks for it, so a dialog's progress and Cancel controls stay mounted during an upload (BUG-072).
 * Matched on aria-modal, which only the shared Dialog sets: a confirmation is a Dialog with
 * role="alertdialog", and a role-based check missed it (BUG-113).
 */
export function modalOpen(doc: Pick<Document, 'querySelector'> = document): boolean {
  return doc.querySelector('[aria-modal="true"]') !== null
}

/**
 * Whether this dialog is the one in front. A notice can open over any dialog by itself, and the keys then belong to
 * the notice (BUG-322). The later one in the page lies in front, except that the system layer is above the rest.
 */
export function isTopDialog(panel: Element | null, doc: Pick<Document, 'querySelectorAll'> = document): boolean {
  const layer = (dialog: Element): number => (dialog.closest('[data-layer="system"]') ? 1 : 0)
  const top = [...doc.querySelectorAll('[aria-modal="true"]')].reduce<Element | null>((front, dialog) => (front && layer(front) > layer(dialog) ? front : dialog), null)
  return top !== null && top === panel
}

/**
 * Whether a key pressed anywhere is for this dialog: it is the one in front, and nothing has used the key yet. The
 * front one marks the key as used and can be gone before the one below hears of it, so both are asked.
 */
export function keyIsFor(panel: Element | null, event: Pick<Event, 'defaultPrevented'>, doc?: Pick<Document, 'querySelectorAll'>): boolean {
  return !event.defaultPrevented && isTopDialog(panel, doc)
}
