const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { buildApp, launchApp } = require('../zernio/support/electron-app.cjs')
const { editorTools } = require('./editor-e2e-tools.cjs')
const fixture = require('../fixtures/editor/project.json')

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

// BUG-052: text that could not be saved vanished with its field, without a word.
test('Settings text that can’t be saved is still there on return, and a failed Save on close says what it was', { timeout: 240000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridgeclip-settings-kept-'))
  const userDataDir = path.join(root, 'user-data')
  const appDir = buildApp(path.join(root, 'app'))
  fs.mkdirSync(userDataDir, { recursive: true })
  fs.writeFileSync(path.join(userDataDir, 'settings.json'), JSON.stringify({
    version: 6, openrouterApiKey: '', zernioApiKey: '', outputDirectory: path.join(userDataDir, 'BridgeClip'), pythonPath: 'python3', aiProvider: 'gemini', geminiModel: 'gemini-saved'
  }))
  const { app, page, close } = await launchApp({ appDir, userDataDir, env: { BRIDGECLIP_E2E_UNLOAD_CHOICE: 'save' } })
  t.after(async () => {
    await app.evaluate(() => { process.env.BRIDGECLIP_E2E_UNLOAD_CHOICE = 'discard' }).catch(() => {})
    await close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })
  page.setDefaultTimeout(10000)
  page.on('dialog', () => {})
  const savedModel = () => JSON.parse(fs.readFileSync(path.join(userDataDir, 'settings.json'), 'utf8')).geminiModel
  const model = page.getByLabel('Gemini model', { exact: true })
  const zernio = page.getByPlaceholder('sk_…')
  const refusal = page.getByText('Use only letters, numbers')
  // Create (Ctrl+1) shows the Gemini fields too until a key is set, so leave for a page without them.
  const leave = async () => { await page.keyboard.press('Control+2'); await page.getByLabel('Custom vocabulary', { exact: true }).waitFor({ state: 'detached' }) }

  await page.keyboard.press('Control+,')
  await model.fill('bad model')
  await zernio.fill('sk_part two')
  await leave()
  assert.equal(await model.count(), 0)
  await page.keyboard.press('Control+,')
  await model.waitFor()
  assert.equal(await model.inputValue(), 'bad model')
  await refusal.waitFor()
  assert.equal(await zernio.inputValue(), 'sk_part two')
  await page.getByText('That isn’t a whole Zernio key').waitFor()
  assert.equal(savedModel(), 'gemini-saved')

  // Closing from another page: Save can't work, so the window stays and Settings says why, even with the field hidden.
  await zernio.fill('')
  await page.getByRole('radio', { name: /OpenRouter/ }).first().click()
  await model.waitFor({ state: 'detached' })
  await leave()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
  const why = page.getByRole('alert').filter({ hasText: 'BridgeClip stayed open' })
  await why.waitFor()
  assert.match(await why.innerText(), /Gemini model: Use only letters, numbers/)

  // Fixed: the notice goes, the value is saved and the window closes.
  await page.getByRole('radio', { name: /Gemini/ }).first().click()
  await model.fill('gemini-fixed')
  await model.press('Enter')
  await why.waitFor({ state: 'detached' })
  assert.equal(savedModel(), 'gemini-fixed')
  const closed = page.waitForEvent('close')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
  await closed
  const everything = fs.readdirSync(userDataDir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && /\.(json|log|jsonl)$/.test(entry.name))
  for (const entry of everything) assert.doesNotMatch(fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8'), /sk_part/, `${entry.name} has the typed key`)
})

// A failed Save on close opened Settings only when nothing was in the way. With a dialog open, or clip edits
// that couldn't be saved either, the window stayed open without a word about the Settings text.
test('a failed Save on close says which Settings text it was, over an open dialog and beside clip edits that failed too', { timeout: 240000 }, async (t) => {
  const tools = editorTools(t)
  if (!tools) return
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridgeclip-settings-both-'))
  const userDataDir = path.join(root, 'user-data')
  const library = path.join(userDataDir, 'BridgeClip')
  const run = path.join(library, 'review-run')
  fs.mkdirSync(run, { recursive: true })
  execFileSync(tools.ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-f', 'lavfi', '-i', 'sine=sample_rate=48000', '-t', '20', ...tools.encoder, '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(run, 'editor-source.mp4')])
  fs.copyFileSync(path.join(run, 'editor-source.mp4'), path.join(run, 'editor-preview.mp4'))
  const project = { ...structuredClone(fixture), width: 640, height: 360 }
  const projectFile = path.join(run, 'editor-project.json')
  fs.writeFileSync(projectFile, JSON.stringify(project))
  fs.writeFileSync(path.join(run, 'transcript.json'), JSON.stringify({ segments: project.transcript.map((s) => ({ start_time_ms: s.start_ms, end_time_ms: s.end_ms, text: s.text, words: [] })) }))
  fs.writeFileSync(path.join(run, 'job_output.json'), JSON.stringify({ job_id: 'review-run', source_video_url: 'local.mp4', source_video_title: project.title, source_video_duration_seconds: 20, clips: [], total_clips: 0, editor_project: true }))
  fs.writeFileSync(path.join(userDataDir, 'settings.json'), JSON.stringify({ version: 6, openrouterApiKey: '', zernioApiKey: '', outputDirectory: library, pythonPath: 'python3', aiProvider: 'gemini', geminiModel: 'gemini-saved' }))
  const appDir = buildApp(path.join(root, 'app'))
  const { app, page, close } = await launchApp({ appDir, userDataDir, env: { ...tools.appEnv, BRIDGECLIP_E2E_UNLOAD_CHOICE: 'save' } })
  t.after(async () => {
    await app.evaluate(() => { process.env.BRIDGECLIP_E2E_UNLOAD_CHOICE = 'discard' }).catch(() => {})
    await close()
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })
  page.setDefaultTimeout(10000)
  page.on('dialog', () => {})
  const closeWindow = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
  const notice = page.getByRole('alert').filter({ hasText: 'BridgeClip stayed open' })
  const model = page.getByLabel('Gemini model', { exact: true })
  const settingsPage = page.getByLabel('Custom vocabulary', { exact: true })

  await page.keyboard.press('Control+,')
  await model.fill('bad model')
  await page.keyboard.press('Control+2')
  await settingsPage.waitFor({ state: 'detached' })

  // A dialog is open: the notice shows over it, and can be used.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('changelog:show'))
  const dialog = page.getByRole('dialog')
  await dialog.waitFor()
  await closeWindow()
  await notice.waitFor()
  assert.match(await notice.innerText(), /Gemini model: Use only letters, numbers/)
  await notice.getByRole('button', { name: 'Open Settings' }).click()
  assert.match(await notice.innerText(), /Close the open dialog first/)
  assert.equal(await dialog.count(), 1, 'the dialog stays')
  await dialog.getByRole('button', { name: 'Done' }).click()
  await notice.getByRole('button', { name: 'Open Settings' }).click()
  await settingsPage.waitFor()
  assert.equal(await notice.count(), 1, 'Settings lists it itself, once')
  assert.equal(await model.inputValue(), 'bad model')

  // The changelog opened from Settings covers what Settings says, so the notice shows there too.
  await page.getByRole('button', { name: 'Changelog', exact: true }).click()
  await dialog.waitFor()
  await closeWindow()
  const overDialog = notice.filter({ has: page.getByRole('button', { name: 'Open Settings' }) })
  await overDialog.waitFor()
  await dialog.getByRole('button', { name: 'Done' }).click()
  await overDialog.getByRole('button', { name: 'Open Settings' }).click()
  await overDialog.waitFor({ state: 'detached' })
  assert.equal(await notice.count(), 1, 'Settings says it at its top')
  await page.keyboard.press('Control+2')
  await settingsPage.waitFor({ state: 'detached' })
  assert.equal(await notice.count(), 0, 'read, so it goes')

  // Said over a dialog, then Settings opened with its shortcut: Settings says it, and nothing covers it.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('changelog:show'))
  await dialog.waitFor()
  await closeWindow()
  await notice.waitFor()
  await dialog.getByRole('button', { name: 'Done' }).click()
  await dialog.waitFor({ state: 'detached' })
  await page.keyboard.press('Control+,')
  await settingsPage.waitFor()
  await overDialog.waitFor({ state: 'detached' })
  assert.equal(await notice.count(), 1)
  await page.keyboard.press('Control+2')
  await settingsPage.waitFor({ state: 'detached' })

  // Clip edits fail as well: the editor stays, with both reasons on the screen.
  await page.getByRole('button', { name: `Open ${project.title}`, exact: true }).click()
  const title = page.getByLabel('Title', { exact: true })
  await title.waitFor()
  fs.writeFileSync(projectFile, JSON.stringify({ ...project, revision: 7 }))
  await title.fill('Edited, then closed')
  await closeWindow()
  await notice.waitFor()
  assert.match(await notice.innerText(), /Gemini model: Use only letters, numbers/)
  assert.equal(await title.inputValue(), 'Edited, then closed', 'the editor and its edit stay')
  await page.getByRole('region', { name: 'Clip editor' }).getByText(/changed/i).first().waitFor()
  await notice.getByRole('button', { name: 'Dismiss' }).click()
  assert.equal(await notice.count(), 0)
  assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1)
})
