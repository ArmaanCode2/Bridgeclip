'use strict'
// BUG-050: Restart to update starts an installer that closes BridgeClip about a second later, whatever a
// quit prompt answers. So what that would cut short is checked first: an agy run must finish, and other
// work is named for the person to confirm.
const test = require('node:test')
const assert = require('node:assert/strict')
const { loadMain } = require('../zernio/support/load-main.cjs')

const state = { agy: false, jobs: 0, tasks: 0, chat: false, uploads: 0, exports: 0, whisper: false, transcriptions: 0, voice: null, copies: 0 }
const checks = loadMain("export * from './src/main/restart-checks'", {
  './longform/agy-gate': { agyRunActive: () => state.agy },
  './longform/runner': { longformTasksRunning: () => state.tasks },
  './longform/voice-lab': { voiceLabWork: () => state.voice },
  './library-exports': { libraryExportsRunning: () => state.copies },
  './longform/style-busy': { anyStyleChatRunning: () => state.chat },
  './job-manager': { liveJobIds: () => new Set(Array.from({ length: state.jobs }, (_, i) => `job-${i}`)) },
  './zernio/posts': { uploadsRunning: () => state.uploads },
  './clip-editor': { editorOperationsRunning: () => state.exports },
  './whisper-setup': { whisperSetupRunning: () => state.whisper, localTranscriptionsRunning: () => state.transcriptions }
})

test('with nothing running, Restart to update needs no answer', () => {
  Object.assign(state, { agy: false, jobs: 0, tasks: 0, chat: false, uploads: 0, exports: 0, whisper: false, transcriptions: 0 })
  assert.equal(checks.restartBlocker(), null)
  assert.deepEqual(checks.restartStops(), [])
})

test('an agy run blocks the restart: BridgeClip never cuts one short', () => {
  Object.assign(state, { agy: true })
  assert.match(checks.restartBlocker(), /agy run/)
  assert.match(checks.restartBlocker(), /again when the run finishes/, 'nothing is deferred: the person restarts again')
  assert.doesNotMatch(checks.restartBlocker(), /[/]|https?:/, 'shown as written')
  state.agy = false
})

test('every kind of work a restart stops is named, counted in words', () => {
  Object.assign(state, { jobs: 2, tasks: 1, chat: true, uploads: 1, exports: 2, whisper: true, transcriptions: 1 })
  assert.deepEqual(checks.restartStops(3), ['2 clipping jobs', 'a Long-form task', 'a style chat', 'an upload', '2 editor tasks',
    'a Whisper download', 'a Whisper transcription', '3 Assistant replies'])
  assert.deepEqual(checks.restartStops(1).slice(-1), ['an Assistant reply'])
  assert.deepEqual(checks.runningWork(1).map((work) => work.kind), ['clips', 'longform', 'other', 'uploads', 'editor', 'other', 'other', 'other'])
  Object.assign(state, { transcriptions: 0 })
  // A voice nobody saved yet and clips on their way to another folder are lost without a word otherwise (BUG-236).
  Object.assign(state, { voice: 'a voice you haven’t saved', copies: 1 })
  assert.deepEqual(checks.runningWork().filter((work) => ['voice', 'exports'].includes(work.kind)).map((work) => work.text), ['a voice you haven’t saved', 'a clip export'])
  Object.assign(state, { voice: null, copies: 0 })
  Object.assign(state, { jobs: 1, tasks: 3, chat: false, uploads: 0, exports: 0, whisper: false })
  assert.deepEqual(checks.restartStops(), ['a clipping job', '3 Long-form tasks'])
})
