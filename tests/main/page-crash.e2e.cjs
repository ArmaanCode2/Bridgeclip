const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { buildApp, launchApp } = require('../zernio/support/electron-app.cjs')

// BUG-305: one page that failed while it was drawn emptied the whole window, and so did a crash of the window's process.
test('a page that fails leaves the sidebar and a Reload; a crashed window loads again', { timeout: 240000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridgeclip-page-crash-'))
  const session = await launchApp({ appDir: buildApp(path.join(root, 'app')), userDataDir: path.join(root, 'user-data') })
  t.after(async () => { await session.close(); fs.rmSync(root, { recursive: true, force: true }) })
  const { app, page } = session
  page.setDefaultTimeout(10000)
  const sidebar = page.getByRole('navigation', { name: 'Main' })
  await sidebar.getByRole('button', { name: /^Settings/ }).waitFor()

  // Jobs the page can't draw: they have no request. Waiting ones, as the page lists finished jobs from their folders,
  // and two, as the sidebar names a single one itself.
  for (const id of ['broken', 'broken-too']) await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].webContents.send('jobs:update',
    { id, revision: 1, status: 'queued', queuedAt: '2026-12-23T10:00:00.000Z', startedAt: null, finishedAt: null, step: 'Waiting', percent: 0 }), id)
  const problem = page.getByText('This page ran into a problem')
  await sidebar.getByRole('button', { name: /^Jobs/ }).click()
  await problem.waitFor()
  assert.equal(await sidebar.isVisible(), true)

  await sidebar.getByRole('button', { name: /^Settings/ }).click()
  await page.getByLabel('Custom vocabulary', { exact: true }).waitFor()
  assert.equal(await problem.count(), 0, 'the other pages still work')

  await sidebar.getByRole('button', { name: /^Jobs/ }).click()
  await problem.waitFor()
  await page.getByRole('button', { name: 'Reload', exact: true }).click()
  await problem.waitFor({ state: 'detached' })
  await sidebar.getByRole('button', { name: /^Jobs/ }).click()
  await page.waitForTimeout(500)
  assert.equal(await problem.count(), 0, 'main never had that job, so the page is fine after the reload')

  // The window's process itself ends. Playwright gives the page up then, so main is asked what is in the window.
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer() })
  const deadline = Date.now() + 15000
  let shown = false
  while (!shown && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 250))
    shown = await app.evaluate(async ({ BrowserWindow }) => {
      const contents = BrowserWindow.getAllWindows()[0].webContents
      if (contents.isCrashed() || contents.isLoading()) return false
      return contents.executeJavaScript('document.querySelector("nav") !== null').catch(() => false)
    })
  }
  assert.equal(shown, true, 'the window is filled again')
  assert.match(fs.readFileSync(path.join(root, 'user-data', 'logs', 'bridgeclip.log'), 'utf8'), /"event":"window\.processGone","ended":"[a-z-]+"/)
})
