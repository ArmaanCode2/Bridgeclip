/**
 * Runs a button that opens something and tells the person when nothing opened: the call failed, or main
 * answered that there was nothing to open (BUG-062). `tell(null)` first clears what the last try said.
 */
export function openOrTell(open: () => Promise<boolean>, tell: (problem: string | null) => void, failed: string): void {
  tell(null)
  open().then((opened) => { if (!opened) tell(failed) }, () => tell(failed))
}
