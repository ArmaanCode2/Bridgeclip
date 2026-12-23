'use strict'
// BUG-006: closing the window or quitting must not kill running clip jobs without asking.
const test = require('node:test')
const assert = require('node:assert/strict')
const { loadMain } = require('../zernio/support/load-main.cjs')

function guard({ live = [] } = {}) {
  const state = { live: new Set(live), quits: 0, reopened: 0, asked: [], answers: [] }
  const electron = {
    app: { quit: () => { state.quits += 1 } },
    dialog: {
      showMessageBox: (...args) => {
        state.asked.push(args.at(-1))
        return new Promise((resolve) => state.answers.push((response) => resolve({ response })))
      }
    }
  }
  const mod = loadMain("export * from './src/main/clip-jobs-quit'", { electron, './job-manager': { liveJobIds: () => state.live } })
  const beforeQuit = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true } }
    mod.guardClipJobsQuit(event, null, () => { state.reopened += 1 })
    return event
  }
  return { mod, state, beforeQuit }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

test('with no clip job running or queued, quitting is not held', () => {
  const { mod, state, beforeQuit } = guard()
  assert.equal(beforeQuit().prevented, false)
  assert.equal(mod.clipJobsHoldQuit(), false)
  assert.equal(state.asked.length, 0)
})

test('a running clip job holds the quit and asks once (BUG-006)', () => {
  const { mod, state, beforeQuit } = guard({ live: ['job-1', 'job-2'] })
  assert.equal(beforeQuit().prevented, true)
  assert.equal(mod.clipJobsHoldQuit(), true, 'the other quit handlers see the hold')
  assert.equal(state.asked.length, 1)
  assert.match(state.asked[0].message, /2 clip jobs/)
  assert.equal(beforeQuit().prevented, true, 'a second quit while asking is held too')
  assert.equal(state.asked.length, 1, 'without a second question')
})

test('Keep BridgeClip open cancels the quit and brings the window back (BUG-006)', async () => {
  const { mod, state, beforeQuit } = guard({ live: ['job-1'] })
  beforeQuit()
  state.answers[0](1)
  await settle()
  assert.equal(state.quits, 0)
  assert.equal(state.reopened, 1)
  assert.equal(mod.clipJobsHoldQuit(), true, 'the next quit asks again')
  beforeQuit()
  assert.equal(state.asked.length, 2)
})

test('Quit and stop them lets the quit go ahead (BUG-006)', async () => {
  const { mod, state, beforeQuit } = guard({ live: ['job-1'] })
  beforeQuit()
  state.answers[0](0)
  await settle()
  assert.equal(state.quits, 1)
  assert.equal(mod.clipJobsHoldQuit(), false, 'the quit that follows is not held again')
  assert.equal(beforeQuit().prevented, false)
})
