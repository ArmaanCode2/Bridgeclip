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

  // A job the page can't draw: it has no request. A waiting one, as the page lists finished jobs from their folders. A
  // sound job comes first, because the sidebar names a job itself while it is the only one.
  const sendJob = (job) => app.evaluate(({ BrowserWindow }, sent) => BrowserWindow.getAllWindows()[0].webContents.send('jobs:update',
    { revision: 1, status: 'queued', queuedAt: '2026-12-23T10:00:00.000Z', startedAt: null, finishedAt: null, step: 'Waiting', percent: 0, ...sent }), job)
  await sendJob({ id: 'sound', request: { videoUrl: '/videos/talk.mp4' } })
  await page.getByText('talk.mp4').first().waitFor()
  await sendJob({ id: 'broken' })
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
  const log = () => fs.readFileSync(path.join(root, 'user-data', 'logs', 'bridgeclip.log'), 'utf8')
  while (!/window\.processGone/.test(log()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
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
  assert.match(log(), /"event":"window\.processGone","ended":"[a-z-]+"/)
})
