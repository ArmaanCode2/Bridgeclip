'use strict'
// BUG-119 and BUG-103: what agy Log out reports. Log out removes one saved Windows credential with
// `cmdkey`. These tests must never reach the real cmdkey (it would sign the developer out of agy), so
// child_process is replaced for the whole bundle and each test first checks that the fake is wired in.
const test = require('node:test')
const assert = require('node:assert/strict')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

/** agy.ts with a child_process that can only answer the one cmdkey call, with `answer`. */
function load(t, answer) {
  const { dir, cleanup } = tempDir('bridgeclip-agy-logout-')
  t.after(cleanup)
  const calls = []
  const refuse = (name) => () => { throw new Error(`nothing else may start: ${name}`) }
  const fake = {
    execFile: (command, args, _options, callback) => {
      calls.push([command, ...args])
      if (command !== 'cmdkey' || args.length !== 1 || args[0] !== '/delete:gemini:antigravity') throw new Error(`unexpected command ${command}`)
      setImmediate(() => callback(answer.code === 0 ? null : Object.assign(new Error('Command failed'), { code: answer.code }), answer.output, ''))
      return {}
    },
    spawn: refuse('spawn'), exec: refuse('exec'), execSync: refuse('execSync'), execFileSync: refuse('execFileSync'), spawnSync: refuse('spawnSync'), fork: refuse('fork')
  }
  const app = loadMain(`
    export * from './src/main/longform/agy'
    export { execFile as wiredExecFile } from 'child_process'
  `, { electron: fakeElectron(dir).electron, child_process: fake, 'node:child_process': fake })
  assert.equal(app.wiredExecFile, fake.execFile, 'the module under test holds the fake')
  assert.notEqual(app.wiredExecFile, require('node:child_process').execFile, 'never the real child_process')
  // Log out is offered on Windows only; the fake makes the platform safe to pretend.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'win32' })
  t.after(() => Object.defineProperty(process, 'platform', platform))
  const emitted = []
  app.onAgyAccountAction((state) => emitted.push(state))
  return { app, calls, emitted }
}

const everything = (result, emitted, status) => JSON.stringify([result, emitted, status])

test('a saved sign-in that was not found is not reported as a sign-out (BUG-119)', async (t) => {
  const { app, calls, emitted } = load(t, { code: 1, output: '\r\nCMDKEY: Element not found.\r\n' })
  const result = await app.logOutAgy()
  const status = app.lastAgyStatus()
  assert.deepEqual(calls, [['cmdkey', '/delete:gemini:antigravity']])
  assert.doesNotMatch(everything(result, emitted, status), /signed out of agy\.|"signedIn":false/i, 'nothing claims agy was signed out')
  assert.notEqual(status, null, 'the page can read this status without starting agy')
  assert.equal(status.signedIn, null, 'unknown until the next check')
  assert.equal(status.email, null)
  assert.match(status.detail, /No saved agy sign-in was found/)
  assert.match(status.detail, /\/logout/)
  assert.deepEqual({ ...result }, { status: 'idle', message: null })
  assert.equal(emitted.length, 1)
})

test('a removed sign-in shows as signed out, with the result on the status the card reads (BUG-103)', async (t) => {
  const { app, emitted } = load(t, { code: 0, output: '\r\nCMDKEY: Credential deleted successfully.\r\n' })
  const result = await app.logOutAgy()
  const status = app.lastAgyStatus()
  assert.equal(status.signedIn, false)
  assert.match(status.detail, /^Signed out of agy\./)
  // The action outlives a later check, so the outcome isn't kept there: it would still say "Signed out"
  // after a check found an account.
  assert.deepEqual({ ...result }, { status: 'idle', message: null })
  assert.deepEqual(emitted.map((state) => state.status), ['idle'])
})

test('any other cmdkey failure is a failure and leaves the status alone', async (t) => {
  const { app } = load(t, { code: 5, output: 'CMDKEY: Access is denied.\r\n' })
  const result = await app.logOutAgy()
  assert.equal(result.status, 'failed')
  assert.match(result.message, /could not be signed out/)
  assert.equal(app.lastAgyStatus(), null)
})
