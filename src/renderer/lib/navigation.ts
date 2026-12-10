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
 */
export function modalOpen(doc: Pick<Document, 'querySelector'> = document): boolean {
  return doc.querySelector('[role="dialog"][aria-modal="true"]') !== null
}
