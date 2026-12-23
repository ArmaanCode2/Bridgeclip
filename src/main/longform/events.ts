import type { BrowserWindow } from 'electron'

/** Sends Long-form's events (`longform:videoChanged`, `longform:runner`, `longform:activity`, `longform:voiceLab`, `longform:musicStep`) to the main window. */

let getWindow: () => BrowserWindow | null = () => null

export function setLongformWindow(getter: () => BrowserWindow | null): void {
  getWindow = getter
}

export function longformWindow(): BrowserWindow | null {
  const window = getWindow()
  return window && !window.isDestroyed() ? window : null
}

export function sendToWindow(
  channel: 'longform:videoChanged' | 'longform:runner' | 'longform:activity' | 'longform:voiceLab' | 'longform:reviewPointed' | 'longform:reviewEvent' | 'longform:styleChat' | 'longform:musicStep',
  data: unknown
): void {
  try {
    longformWindow()?.webContents.send(channel, data)
  } catch { /* the window is closing */ }
}
