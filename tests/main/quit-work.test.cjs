'use strict'
// BUG-006: closing the window or quitting must not kill running clip jobs without asking. BUG-236: nor
// exports, uploads, chats or downloads, which Restart to update asks about.
const test = require('node:test')
const assert = require('node:assert/strict')
const { loadMain } = require('../zernio/support/load-main.cjs')

const JOBS = [{ kind: 'clips', text: '2 clipping jobs' }]

function guard({ work = [] } = {}) {
  const state = { work, quits: 0, reopened: 0, asked: [], answers: [] }
  const electron = {
    app: { quit: () => { state.quits += 1 } },
    dialog: {
      showMessageBox: (...args) => {
        state.asked.push(args.at(-1))
        return new Promise((resolve) => state.answers.push((response) => resolve({ response })))
      }
    }
  }
  const mod = loadMain("export * from './src/main/quit-work'", { electron })
  const beforeQuit = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true } }
    mod.guardWorkQuit(event, state.work, null, () => { state.reopened += 1 })
    return event
  }
  return { mod, state, beforeQuit }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

test('with no work going on, quitting is not held', () => {
  const { mod, state, beforeQuit } = guard()
  assert.equal(beforeQuit().prevented, false)
  assert.equal(mod.workHoldsQuit(state.work), false)
  assert.equal(state.asked.length, 0)
})

test('a running clip job holds the quit and asks once (BUG-006)', () => {
  const { mod, state, beforeQuit } = guard({ work: JOBS })
  assert.equal(beforeQuit().prevented, true)
  assert.equal(mod.workHoldsQuit(state.work), true, 'the other quit handlers see the hold')
  assert.equal(state.asked.length, 1)
  assert.match(state.asked[0].message, /2 clipping jobs/)
  assert.equal(beforeQuit().prevented, true, 'a second quit while asking is held too')
  assert.equal(state.asked.length, 1, 'without a second question')
})

test('Keep BridgeClip open cancels the quit and brings the window back (BUG-006)', async () => {
  const { mod, state, beforeQuit } = guard({ work: JOBS })
  beforeQuit()
  state.answers[0](1)
  await settle()
  assert.equal(state.quits, 0)
  assert.equal(state.reopened, 1)
  assert.equal(mod.workHoldsQuit(state.work), true, 'the next quit asks again')
  beforeQuit()
  assert.equal(state.asked.length, 2)
})

test('Quit and stop them lets the quit go ahead (BUG-006)', async () => {
  const { mod, state, beforeQuit } = guard({ work: JOBS })
  beforeQuit()
  state.answers[0](0)
  await settle()
  assert.equal(state.quits, 1)
  assert.equal(mod.workHoldsQuit(state.work), false, 'the quit that follows is not held again')
  assert.equal(beforeQuit().prevented, false)
})

test('every kind of work holds the quit, is named, and says how to go on (BUG-236)', () => {
  const { state, beforeQuit } = guard({ work: [{ kind: 'editor', text: 'an editor task' }] })
  assert.equal(beforeQuit().prevented, true)
  assert.match(state.asked[0].message, /working on an editor task\./)
  assert.match(state.asked[0].detail, /exports are kept/)
  assert.doesNotMatch(state.asked[0].detail, /Jobs can start|Interrupted/, 'only what is going on is explained')
  const several = guard({ work: [{ kind: 'longform', text: 'a Long-form task' }, { kind: 'uploads', text: '2 uploads' }, { kind: 'other', text: 'a style chat' }, { kind: 'other', text: 'a Whisper download' }] })
  several.beforeQuit()
  assert.match(several.state.asked[0].message, /a Long-form task, 2 uploads, a style chat and a Whisper download\./)
  assert.equal(several.state.asked[0].detail.match(/Downloads, transcriptions/g).length, 1)
})

test('the answer still holds after unsaved edits were saved, and the open question is known (BUG-236)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { mod, state, beforeQuit } = guard({ work: JOBS })
  assert.equal(mod.quitQuestionOpen(), false)
  beforeQuit()
  assert.equal(mod.quitQuestionOpen(), true)
  state.answers[0](0)
  await settle()
  assert.equal(mod.quitQuestionOpen(), false)
  const sameAnswer = mod.keepQuitAnswer()
  t.mock.timers.tick(10_000)
  assert.equal(mod.workHoldsQuit(JOBS), true, 'a cancelled quit asks again')
  sameAnswer()
  assert.equal(mod.workHoldsQuit(JOBS), false, 'the same quit, after saving, does not')
  t.mock.timers.tick(10_000)
  mod.keepQuitAnswer()()
  assert.equal(mod.workHoldsQuit(JOBS), true, 'no answer, nothing to keep')
})
