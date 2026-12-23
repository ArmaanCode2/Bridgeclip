const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { buildApp, launchApp } = require('../zernio/support/electron-app.cjs')

// BUG-209: the New video form was empty again after a trip to another page or a restart.
test('the New video form is still filled in after another page and after a restart, until “Start empty”', { timeout: 180000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridgeclip-typed-text-'))
  const userDataDir = path.join(root, 'user-data')
  const appDir = buildApp(path.join(root, 'app'))
  let session = null
  const quit = async () => {
    if (!session) return
    const current = session
    session = null
    const child = current.app.process()
    await current.close()
    // The next launch uses the same profile; a copy still running would take its single-instance lock.
    if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.once('exit', resolve))
  }
  t.after(async () => { await quit(); fs.rmSync(root, { recursive: true, force: true }) })
  const errors = []
  const open = async () => {
    session = await launchApp({ appDir, userDataDir })
    session.page.setDefaultTimeout(10000)
    session.page.on('pageerror', (error) => errors.push(error.message))
    return session.page
  }
  const goTo = (page, name) => page.getByRole('navigation', { name: 'Long-form' }).getByRole('button', { name }).click()
  const typed = async (page) => [await page.getByLabel('Topic').inputValue(), await page.getByLabel('Audience', { exact: true }).inputValue(), await page.getByLabel('Notes', { exact: true }).inputValue(),
    await page.getByRole('radio', { name: 'Vertical short' }).getAttribute('aria-checked')]
  const FILLED = ['Why Roman concrete never cracked', 'Curious adults', 'Keep it calm', 'true']
  const kept = (page) => page.getByText('This is what you filled in before.', { exact: false })

  let page = await open()
  await page.getByRole('radio', { name: 'Long-form' }).click()
  await goTo(page, /^New video/)
  await page.getByLabel('Topic').fill(FILLED[0])
  await page.getByRole('radio', { name: 'Vertical short' }).click()
  await page.getByLabel('Audience', { exact: true }).fill(FILLED[1])
  await page.getByLabel('Notes', { exact: true }).fill(FILLED[2])
  assert.equal(await kept(page).count(), 0, 'nothing to say while it is being filled in')

  await goTo(page, /^Projects/)
  await page.getByLabel('Topic').waitFor({ state: 'detached' })
  await goTo(page, /^New video/)
  await kept(page).waitFor()
  assert.deepEqual(await typed(page), FILLED)

  await quit()
  page = await open()
  await goTo(page, /^New video/)
  await kept(page).waitFor()
  assert.deepEqual(await typed(page), FILLED)

  await page.getByRole('button', { name: 'Start empty' }).click()
  assert.deepEqual(await typed(page), ['', '', '', 'false'])
  assert.equal(await kept(page).count(), 0)
  assert.deepEqual(errors, [])
})
