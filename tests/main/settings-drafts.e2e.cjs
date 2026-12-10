const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { buildApp, launchApp } = require('../zernio/support/electron-app.cjs')

// BUG-062: Settings text saved only when its field lost focus, so a page shortcut or closing the
// window could drop what was just typed. Main answers the close prompt from BRIDGECLIP_E2E_UNLOAD_CHOICE.
test('typed Settings text survives a page shortcut; closing asks first: Cancel keeps the window, Save keeps the text, Discard drops it', { timeout: 240000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridgeclip-settings-drafts-'))
  const userDataDir = path.join(root, 'user-data')
  const appDir = buildApp(path.join(root, 'app'))
  let session = null
  const quit = async () => {
    if (!session) return
    const current = session
    session = null
    const child = current.app.process()
    // Never let leftover typed text cancel the harness's own quit.
    await current.app.evaluate(() => { process.env.BRIDGECLIP_E2E_UNLOAD_CHOICE = 'discard' }).catch(() => {})
    const stop = setTimeout(() => child.kill('SIGTERM'), 5000)
    try { await current.close() } catch { /* The app quit with its last window. */ } finally { clearTimeout(stop) }
    // The next launch uses the same profile; a copy still running would take its single-instance lock.
    if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.once('exit', resolve))
  }
  t.after(async () => { await quit(); fs.rmSync(root, { recursive: true, force: true }) })
  const log = () => fs.readFileSync(path.join(userDataDir, 'logs', 'bridgeclip.log'), 'utf8')
  const savedVocabulary = () => JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf8')).customVocabulary ?? ''
  const eventually = async (check, what) => {
    const deadline = Date.now() + 10_000
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error(`Timed out: ${what}`)
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  const openSettings = async (choice) => {
    session = await launchApp({ appDir, userDataDir, env: { BRIDGECLIP_E2E_UNLOAD_CHOICE: choice } })
    session.page.setDefaultTimeout(10000)
    session.page.on('dialog', () => {})
    await session.page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: /^Settings/ }).click()
    const field = session.page.getByLabel('Custom vocabulary', { exact: true })
    await field.waitFor()
    return field
  }
  const windows = () => session.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
  const closeWindow = () => session.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
  // Typing reaches main as "Settings has unsaved text"; give that message a moment, as a person would.
  const typeInto = async (field, text) => { await field.fill(text); await session.page.waitForTimeout(200) }

  // A page shortcut while the field still has focus.
  let field = await openSettings('cancel')
  await typeInto(field, 'BridgeMind\nOpus 5.5')
  await session.page.keyboard.press('Control+1')
  await field.waitFor({ state: 'detached' })
  await session.page.keyboard.press('Control+,')
  await field.waitFor()
  await eventually(async () => await field.inputValue() === 'BridgeMind\nOpus 5.5', 'the text typed before Ctrl+1 is kept')
  await eventually(() => savedVocabulary() === 'BridgeMind\nOpus 5.5', 'the text typed before Ctrl+1 is saved')

  // Cancel keeps the window and the typed text, unsaved.
  await typeInto(field, 'Cancelled close')
  await closeWindow()
  await session.page.waitForTimeout(300)
  assert.equal(await windows(), 1)
  assert.match(log(), /"event":"editor.unsavedClose","intent":"close","choice":"cancel","unsaved":"settings"/)
  assert.equal(await field.inputValue(), 'Cancelled close')
  assert.equal(savedVocabulary(), 'BridgeMind\nOpus 5.5')

  // Save writes the text, then the window closes.
  await session.app.evaluate(() => { process.env.BRIDGECLIP_E2E_UNLOAD_CHOICE = 'save' })
  await typeInto(field, 'Saved on close')
  const closed = session.page.waitForEvent('close')
  await closeWindow()
  await closed
  assert.match(log(), /"choice":"save","unsaved":"settings"/)
  assert.equal(savedVocabulary(), 'Saved on close')
  await quit()

  // Discard closes without saving: the next start shows the last saved text.
  field = await openSettings('discard')
  assert.equal(await field.inputValue(), 'Saved on close')
  await typeInto(field, 'Discarded on close')
  const closedAgain = session.page.waitForEvent('close')
  await closeWindow()
  await closedAgain
  assert.match(log(), /"choice":"discard","unsaved":"settings"/)
  assert.equal(savedVocabulary(), 'Saved on close')
  await quit()
})
