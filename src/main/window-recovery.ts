import { dialog, type BrowserWindow, type RenderProcessGoneDetails } from 'electron'
import { logger } from './logger'

type Ask = (window: BrowserWindow) => Promise<'reload' | 'close'>

const askPerson: Ask = async (window) => {
  const { response } = await dialog.showMessageBox(window, {
    type: 'error',
    buttons: ['Reload', 'Close the window'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    message: 'BridgeClip’s window stopped working',
    detail: 'Reload it to carry on. Running jobs go on. Changes that were not saved yet are lost.'
  })
  return response === 1 ? 'close' : 'reload'
}

/**
 * The window's own process ended (a crash, or out of memory), which leaves the window empty: offer to load it
 * again (BUG-305). Jobs run in other processes and go on. `quitting` keeps a quit from being asked about.
 */
export function offerReloadAfterCrash(window: BrowserWindow, quitting: () => boolean, ask: Ask = askPerson): void {
  let asking = false
  window.webContents.on('render-process-gone', (_event, details: RenderProcessGoneDetails) => {
    if (details.reason === 'clean-exit') return
    // Not named "reason": the logger leaves such a field out.
    logger.error('window.processGone', { ended: details.reason, exitCode: details.exitCode })
    if (asking || quitting() || window.isDestroyed()) return
    asking = true
    void ask(window).then((choice) => {
      if (window.isDestroyed()) return
      if (choice === 'close') window.close()
      else window.webContents.reload()
    }).catch(() => {}).finally(() => { asking = false })
  })
}
