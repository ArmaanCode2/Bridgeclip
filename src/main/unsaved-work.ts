/**
 * What the renderer reports as unsaved, for the prompt a blocked close or quit shows (BUG-062).
 * The renderer blocks the unload itself; this only chooses the words.
 */
export type UnsavedKind = 'editor' | 'script' | 'settings'

const KINDS: readonly UnsavedKind[] = ['editor', 'script', 'settings']
let current: UnsavedKind[] = []

export function setUnsavedWork(kinds: unknown): void {
  if (!Array.isArray(kinds) || kinds.length > KINDS.length || new Set(kinds).size !== kinds.length ||
      !kinds.every((kind) => KINDS.includes(kind as UnsavedKind))) throw new Error('Invalid unsaved work')
  current = KINDS.filter((kind) => kinds.includes(kind))
}

export function unsavedWork(): UnsavedKind[] { return [...current] }

/** A reload starts the renderer over, with nothing unsaved. */
export function clearUnsavedWork(): void { current = [] }

export function unsavedCloseMessage(kinds: readonly UnsavedKind[]): { message: string; detail: string } {
  const editor = kinds.includes('editor')
  const settings = kinds.includes('settings')
  if (kinds.includes('script')) {
    if (!editor && !settings) {
      return {
        message: 'Save your script changes?',
        detail: 'Your latest changes to the script of a Long-form video are not saved yet. If you discard them, the script stays as you last saved it.'
      }
    }
    const work = [...(editor ? ['your latest clip edits'] : []), 'your script changes', ...(settings ? ['text you typed in Settings'] : [])]
    const list = `${work.slice(0, -1).join(', ')} and ${work[work.length - 1]}`
    return {
      message: 'Save your changes?',
      detail: `${list[0].toUpperCase()}${list.slice(1)} are not saved yet. If you discard them, BridgeClip keeps what was last saved.`
    }
  }
  if (editor && !settings) {
    return {
      message: 'Save your clip edits?',
      detail: 'Your latest changes in the clip editor are not saved yet. If you discard them, the editor reopens at your last save.'
    }
  }
  if (settings && !editor) {
    return {
      message: 'Save your Settings changes?',
      detail: 'Text you typed in Settings, such as Custom vocabulary, is not saved yet. If you discard it, Settings keeps its last saved values.'
    }
  }
  if (editor && settings) {
    return {
      message: 'Save your changes?',
      detail: 'Your latest clip edits and text you typed in Settings are not saved yet. If you discard them, the editor reopens at your last save and Settings keeps its last saved values.'
    }
  }
  // The renderer's report can still be on its way.
  return { message: 'Save your changes?', detail: 'Some changes are not saved yet. If you discard them, BridgeClip keeps what was last saved.' }
}
