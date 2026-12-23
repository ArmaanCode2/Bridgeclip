const assert = require('node:assert/strict')
const { test } = require('node:test')
const vm = require('node:vm')
const path = require('node:path')
const { buildSync } = require('esbuild')

const bundle = buildSync({
  stdin: {
    contents: `export { useJobStore } from './src/renderer/store/use-job-store';
      export { useSettingsStore } from './src/renderer/store/use-settings-store';
      export { useLongformStore } from './src/renderer/longform/use-longform-store';
      export { parseTimecode } from './src/renderer/lib/utils';
      export { parseJobOutput } from './src/shared/job-output';
      export { loadThumbnail } from './src/renderer/lib/thumbnails';
      export { createEditorSaveRunner, reportedSave } from './src/renderer/lib/editor-save';`,
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  bundle: true, platform: 'node', format: 'cjs', packages: 'external', write: false
}).outputFiles[0].text

function load(api = {}) {
  const module = { exports: {} }
  vm.runInNewContext(bundle, { module, exports: module.exports, require, window: { bridgeclip: api } })
  return module.exports
}

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const settings = {
  openrouterConfigured: false, outputDirectory: '/clips',
  pythonPath: 'python3', 
}

function snapshot(id, revision, patch = {}) {
  return {
    id, revision, request: { videoUrl: '/source.mp4' }, status: 'queued', percent: 0, step: '', clipsDone: 0, clipsTotal: 0,
    error: null, errorHint: null, output: null, outputDir: `/clips/${id}`, queuedAt: '2026-01-01T00:00:00.000Z',
    startedAt: null, finishedAt: null, ...patch
  }
}

test('job snapshots apply in revision order, so a late update cannot undo a newer one', () => {
  const { useJobStore } = load()
  const state = useJobStore.getState()
  state.upsert(snapshot('one', 3, { status: 'rendering', percent: 75 }))
  state.upsert(snapshot('one', 2, { status: 'transcribing', percent: 20 }))
  assert.equal(useJobStore.getState().jobs.one.status, 'rendering')
  assert.equal(useJobStore.getState().jobs.one.percent, 75)
  state.upsert(snapshot('one', 4, { status: 'cancelled' }))
  state.upsert(snapshot('one', 3, { status: 'rendering', percent: 90 }))
  assert.equal(useJobStore.getState().jobs.one.status, 'cancelled')
})

test('hydrating from the main process adds missing jobs without replacing newer live updates', () => {
  const { useJobStore } = load()
  const state = useJobStore.getState()
  // An update pushed while the list request was in flight is newer than the list.
  state.upsert(snapshot('live', 5, { status: 'completed', percent: 100 }))
  state.hydrate([snapshot('live', 4, { status: 'rendering', percent: 80 }), snapshot('other', 1, { status: 'pending' })])
  assert.equal(useJobStore.getState().jobs.live.status, 'completed')
  assert.equal(useJobStore.getState().jobs.other.status, 'pending')
})

test('removing the focused job returns the jobs page to its list', () => {
  const { useJobStore } = load()
  const state = useJobStore.getState()
  state.upsert(snapshot('one', 1, { status: 'failed' }))
  state.focusJob('one')
  state.remove('one')
  assert.equal(useJobStore.getState().focusedJobId, null)
  assert.equal(useJobStore.getState().jobs.one, undefined)
})

test('finished job snapshots stay bounded while active jobs remain visible', () => {
  const { useJobStore } = load()
  const state = useJobStore.getState()
  state.upsert(snapshot('active', 1, { status: 'rendering' }))
  for (let index = 0; index < 60; index++) {
    state.upsert(snapshot(`done-${index}`, 1, {
      status: 'completed', finishedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()
    }))
  }
  const jobs = useJobStore.getState().jobs
  assert.equal(Object.keys(jobs).length, 51)
  assert.ok(jobs.active)
  assert.equal(jobs['done-0'], undefined)
  assert.ok(jobs['done-59'])
})

test('overlapping settings writes merge at dispatch and retain saving state', async () => {
  const first = deferred()
  const writes = []
  const { useSettingsStore } = load({ settings: {
    load: async () => settings,
    save: async (next) => {
      writes.push(next)
      if (writes.length === 1) await first.promise
      return next
    }
  } })
  await useSettingsStore.getState().load()
  const a = useSettingsStore.getState().save({ pythonPath: '/usr/bin/python3' })
  const b = useSettingsStore.getState().save({ outputDirectory: '/new-clips' })
  await Promise.resolve()
  assert.equal(writes.length, 1)
  assert.equal(useSettingsStore.getState().saving, true)
  first.resolve()
  await Promise.all([a, b])
  assert.equal(writes[1].pythonPath, '/usr/bin/python3')
  assert.equal(useSettingsStore.getState().outputDirectory, '/new-clips')
  assert.equal(useSettingsStore.getState().saving, false)
})

test('failed settings write does not poison subsequent writes', async () => {
  let calls = 0
  const { useSettingsStore } = load({ settings: {
    load: async () => settings,
    save: async (next) => {
      if (++calls === 1) throw new Error('Unavailable')
      return next
    }
  } })
  await useSettingsStore.getState().load()
  const a = useSettingsStore.getState().save({ outputDirectory: '/failed' })
  const b = useSettingsStore.getState().save({ pythonPath: '/usr/bin/python3' })
  await assert.rejects(a, /Unavailable/)
  await b
  assert.equal(useSettingsStore.getState().outputDirectory, '/clips')
  assert.equal(useSettingsStore.getState().pythonPath, '/usr/bin/python3')
  assert.equal(useSettingsStore.getState().saving, false)
})

test('API key changes share the settings queue and keep the saving indicator active', async () => {
  const first = deferred()
  const keyWrite = deferred()
  const calls = []
  const { useSettingsStore } = load({ settings: {
    load: async () => settings,
    save: async (next) => {
      calls.push('settings')
      await first.promise
      return next
    },
    replaceApiKey: async (key) => {
      calls.push(key)
      await keyWrite.promise
      return { ...settings, outputDirectory: '/new-clips', openrouterConfigured: true }
    }
  } })
  await useSettingsStore.getState().load()
  const folder = useSettingsStore.getState().save({ outputDirectory: '/new-clips' })
  const key = useSettingsStore.getState().replaceApiKey('openrouterApiKey', 'test-key')
  await Promise.resolve()
  assert.deepEqual(calls, ['settings'])
  first.resolve()
  await folder
  assert.deepEqual(calls, ['settings', 'openrouterApiKey'])
  assert.equal(useSettingsStore.getState().saving, true)
  keyWrite.resolve()
  await key
  assert.equal(useSettingsStore.getState().openrouterConfigured, true)
  assert.equal(useSettingsStore.getState().saving, false)
})

test('tool check errors clear stale successful status and remain retryable', async () => {
  const { useSettingsStore } = load({ system: { checkTools: async () => { throw new Error('Check failed') } } })
  useSettingsStore.setState({ toolStatus: { python: true } })
  await useSettingsStore.getState().checkTools()
  assert.equal(useSettingsStore.getState().toolStatus, null)
  assert.equal(useSettingsStore.getState().checkingTools, false)
  assert.ok(useSettingsStore.getState().toolError)
})

test('late system check result cannot replace a newer result', async () => {
  const first = deferred()
  let calls = 0
  const { useSettingsStore } = load({ system: { checkTools: async () => {
    if (++calls === 1) return first.promise
    return { python: true, ffmpeg: true }
  } } })
  const oldCheck = useSettingsStore.getState().checkTools()
  await useSettingsStore.getState().checkTools()
  assert.equal(useSettingsStore.getState().toolStatus.ffmpeg, true)
  first.resolve({ python: false, ffmpeg: false })
  await oldCheck
  assert.equal(useSettingsStore.getState().toolStatus.ffmpeg, true)
  assert.equal(useSettingsStore.getState().checkingTools, false)
})

test('timecode parser rejects invalid minute/second fields and infinity', () => {
  const { parseTimecode } = load()
  assert.equal(parseTimecode('1:02:03.5'), 3723.5)
  assert.equal(parseTimecode('90'), 90)
  assert.equal(parseTimecode(''), null)
  assert.ok(Number.isNaN(parseTimecode('1:99')))
  assert.ok(Number.isNaN(parseTimecode('1:60:00')))
  assert.ok(Number.isNaN(parseTimecode('9'.repeat(400))))
})

test('failed thumbnail generation can retry and successful results stay cached', async () => {
  let calls = 0
  const { loadThumbnail } = load({ thumbnails: {
    generate: async () => ++calls === 1 ? null : '/clip_thumb.jpg'
  } })
  assert.equal(await loadThumbnail('/clip.mp4'), null)
  assert.equal(await loadThumbnail('/clip.mp4'), '/clip_thumb.jpg')
  assert.equal(await loadThumbnail('/clip.mp4'), '/clip_thumb.jpg')
  assert.equal(calls, 2)
})

test('historical clip results reject paths, duplicate indexes, and impossible time ranges', () => {
  const { parseJobOutput } = load()
  const clip = {
    clip_index: 0,
    s3_url: 'file:///clips/clip.mp4',
    duration_ms: 6000,
    start_time_ms: 10_000,
    end_time_ms: 16_000,
    virality_score: 0.8
  }
  const valid = parseJobOutput({ job_id: 'old-run', clips: [clip] })
  assert.equal(valid.clips[0].summary, null)
  assert.equal(valid.clips[0].render_fallback, null)
  assert.equal(valid.total_clips, 1)
  assert.equal(parseJobOutput({ clips: [{ ...clip, s3_url: ' ' }] }), null)
  assert.equal(parseJobOutput({ clips: [clip, { ...clip }] }), null)
  assert.equal(parseJobOutput({ clips: [{ ...clip, start_time_ms: 20_000 }] }), null)
})

test('clip results retain bounded framing, pacing, and complete cost metrics', () => {
  const { parseJobOutput } = load()
  const output = parseJobOutput({
    job_id: 'run-one', clips: [], metrics: {
      analysis_duration_seconds: 120,
      smart_framing_available: true, failed_clip_count: 1, rejected_clip_count: 2,
      failed_clips: [{ title: 'A clip', reason: 'disk_full', path: 'C:/private' }, { title: 5, reason: 'raw text' }, 'x'],
      unsearched_parts: [{ start_ms: 0, end_ms: 60_000, reason: 'busy' }, { start_ms: 9, end_ms: 3, reason: 'busy' }, { start_ms: 1, end_ms: 2, reason: 'x' }],
      stage_durations_seconds: { rendering: 12.5, 'invalid/name': 99 },
      clip_layouts: [{ clip_index: 0, layout_type: 'screen_cam', pacing_removed_ms: 1200,
        render_fallback: 'letterbox', shots: [{ start_ms: 0, end_ms: 5000,
          layout: 'screen_cam', source: 'vision', cam_box: [0.5, 0.5, 0.4, 0.4],
          screen_box: [0, 0, 1, 1], secret: 'ignored' }] }],
      api_costs: { total_estimated_cost_usd: 0.04,
        planning: { provider: 'openrouter', model: 'example', prompt_tokens: 100,
          completion_tokens: 20, total_tokens: 120, attempts: 1, estimated_cost_usd: 0.03, secret: 'ignored' } },
      secret: 'ignored'
    }
  })
  assert.deepEqual([output.metrics.failed_clip_count, output.metrics.rejected_clip_count], [1, 2])
  assert.deepEqual(JSON.parse(JSON.stringify(output.metrics.failed_clips)), [{ title: 'A clip', reason: 'disk_full' }, { title: '', reason: 'other' }])
  assert.deepEqual(JSON.parse(JSON.stringify(output.metrics.unsearched_parts)),
    [{ start_ms: 0, end_ms: 60_000, reason: 'busy' }, { start_ms: 1, end_ms: 2, reason: 'unavailable' }])
  assert.equal(output.metrics.clip_layouts[0].pacing_removed_ms, 1200)
  assert.deepEqual(Array.from(output.metrics.clip_layouts[0].shots[0].cam_box), [0.5, 0.5, 0.4, 0.4])
  assert.equal(output.metrics.clip_layouts[0].shots[0].secret, undefined)
  assert.equal(output.metrics.api_costs.planning.prompt_tokens, 100)
  assert.equal(output.metrics.api_costs.planning.completion_tokens, 20)
  assert.equal(output.metrics.stage_durations_seconds['invalid/name'], undefined)
  assert.equal(output.metrics.secret, undefined)
  assert.equal(output.metrics.analysis_duration_seconds, 120)
})


test('Jev custom thresholds survive unrelated queued settings saves and failed writes', async () => {
  let persisted = { ...settings, jevCutThreshold: '0.91', jevThreshold: '0.82' }
  const { useSettingsStore } = load({ settings: {
    load: async () => persisted,
    save: async (next) => { if (next.jevCutThreshold === 'invalid') throw new Error('Invalid threshold'); persisted = next; return next }
  } })
  await useSettingsStore.getState().load()
  assert.equal(useSettingsStore.getState().jevCutThreshold, '0.91')
  await Promise.all([useSettingsStore.getState().save({ jevThreshold: '0.81' }), useSettingsStore.getState().save({ customVocabulary: 'Jev' })])
  assert.equal(persisted.jevThreshold, '0.81')
  assert.equal(persisted.jevCutThreshold, '0.91')
  await assert.rejects(useSettingsStore.getState().save({ jevCutThreshold: 'invalid' }))
  assert.equal(useSettingsStore.getState().jevCutThreshold, '0.91')
  assert.equal(useSettingsStore.getState().saving, false)
})

test('Jev review and web research show as opt-in betas, with thresholds editable while Jev is off', async () => {
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const code = buildSync({
    stdin: {
      contents: `export { JevSettings } from './src/renderer/components/JevSettings';
        export { useSettingsStore } from './src/renderer/store/use-settings-store';`,
      resolveDir: path.resolve(__dirname, '..'), loader: 'ts'
    },
    bundle: true, platform: 'node', format: 'cjs', packages: 'external', loader: { '.css': 'empty' }, jsx: 'automatic', write: false
  }).outputFiles[0].text
  const mod = { exports: {} }
  vm.runInNewContext(code, { module: mod, exports: mod.exports, require, window: { bridgeclip: { settings: { load: async () => settings } } } })
  const { JevSettings, useSettingsStore } = mod.exports
  // Before settings load, and when an older main process omits the fields.
  assert.equal(useSettingsStore.getState().jevEnabled, 'off')
  assert.equal(useSettingsStore.getState().sourceContextWebResearch, 'off')
  await useSettingsStore.getState().load()
  assert.equal(useSettingsStore.getState().jevEnabled, 'off')
  assert.equal(useSettingsStore.getState().sourceContextWebResearch, 'off')
  // Server rendering reads the store's initial state; mark it loaded.
  useSettingsStore.getInitialState().loaded = true
  const html = renderToStaticMarkup(React.createElement(JevSettings))
  assert.match(html, /Beta/)
  assert.match(html, /extra OpenRouter credit/)
  assert.match(html, /aria-checked="false"/)
  assert.match(html, /Review &amp; edit still uses Jev with the thresholds below/)
  assert.doesNotMatch(html, /<fieldset[^>]*disabled/)
  assert.doesNotMatch(html, /inert|data-open/)
  assert.match(html, /type="range"/)
})

test('a settings save can be a function of the settings as they are when its turn in the queue comes', async () => {
  const saved = []
  let release
  const slow = new Promise((resolve) => { release = resolve })
  const { useSettingsStore } = load({
    settings: {
      save: async (settings) => {
        saved.push({ mode: settings.localWhisperMode, model: settings.localWhisperModel, device: settings.localWhisperDevice })
        if (saved.length === 1) await slow
        return settings
      }
    }
  })
  const { save } = useSettingsStore.getState()
  // The first save is still in flight when the second is asked for.
  const first = save({ localWhisperMode: 'server', localWhisperModel: 'whisper-1' })
  const second = save((current) => ({ localWhisperMode: 'builtin', ...(current.localWhisperModel === 'whisper-1' ? { localWhisperModel: 'small' } : {}) }))
  release()
  await Promise.all([first, second])
  assert.deepEqual(saved, [
    { mode: 'server', model: 'whisper-1', device: 'auto' },
    { mode: 'builtin', model: 'small', device: 'auto' }
  ], 'the second save saw the model the first one saved')
  assert.equal(useSettingsStore.getState().localWhisperModel, 'small')
})

test('an object save is still copied when it is asked for, not when its turn comes', async () => {
  const saved = []
  const { useSettingsStore } = load({ settings: { save: async (settings) => { saved.push(settings.localWhisperDevice); return settings } } })
  const patch = { localWhisperDevice: 'cpu' }
  const pending = useSettingsStore.getState().save(patch)
  patch.localWhisperDevice = 'gpu'
  await pending
  assert.deepEqual(saved, ['cpu'])
})

test('a failing function save rejects and leaves the stored settings alone', async () => {
  const { useSettingsStore } = load({ settings: { save: async (settings) => settings } })
  await assert.rejects(useSettingsStore.getState().save(() => { throw new Error('nope') }), /nope/)
  assert.equal(useSettingsStore.getState().saving, false)
  assert.equal(useSettingsStore.getState().localWhisperDevice, 'auto')
  await useSettingsStore.getState().save({ localWhisperDevice: 'cpu' })
  assert.equal(useSettingsStore.getState().localWhisperDevice, 'cpu', 'later saves still work')
})

// BUG-103: a successful agy Log out answers "idle", and the store read agy's status again only on
// "succeeded", so the card kept saying "Signed in".
test('after agy Log out the store shows the status main saved, without starting an agy check (BUG-103)', async () => {
  const asked = []
  const signedOut = { installed: true, version: '1.5.6', signedIn: false, email: null, label: null, models: [], detail: 'Signed out of agy.', checkedAt: '2026-01-01T00:00:00.000Z' }
  let answer = { status: 'idle', message: null }
  const { useLongformStore } = load({ longform: {
    agyLogOut: async () => answer,
    agyStatus: async (refresh) => { asked.push(refresh); return signedOut }
  } })
  const signedIn = { ...signedOut, signedIn: true, email: 'me@example.com', detail: null }
  useLongformStore.setState({ agy: signedIn })

  assert.equal(await useLongformStore.getState().runAgyAction('logout'), null)
  assert.equal(useLongformStore.getState().agy.signedIn, false)
  assert.deepEqual(asked, [false], 'the saved status: a fresh check would run agy while signed out')
  assert.equal(useLongformStore.getState().agyBusy, null)

  // A refused or failed Log out changes nothing about who agy is.
  asked.length = 0
  useLongformStore.setState({ agy: signedIn })
  answer = { status: 'failed', message: 'An agy run is going. Log out when it finishes.' }
  assert.equal(await useLongformStore.getState().runAgyAction('logout'), null)
  assert.deepEqual(asked, [])
  assert.equal(useLongformStore.getState().agy.signedIn, true)

  // The same "idle" also arrives as an event, and after Cancel: neither reads the status again.
  useLongformStore.getState().applyAgyAction({ status: 'idle', message: null })
  assert.deepEqual(asked, [])
  // A finished sign-in still asks for a fresh check, once.
  useLongformStore.getState().applyAgyAction({ status: 'succeeded', message: 'Signed in.' })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(asked, [true])
})

// BUG-103 (review): the read after Log out must not replace a check that started while Log out waited.
// Main runs that check after the log out, so its answer is the newer one.
test('a check started while agy Log out was pending is the one the card ends up showing (BUG-103)', async () => {
  const asked = []
  let finishLogOut
  let finishCheck
  const { useLongformStore } = load({ longform: {
    agyLogOut: () => new Promise((resolve) => { finishLogOut = () => resolve({ status: 'idle', message: null }) }),
    // A fresh check stays open until the test answers it; a read of the saved status answers at once.
    agyStatus: (refresh) => { asked.push(refresh); return refresh ? new Promise((resolve) => { finishCheck = resolve }) : Promise.resolve({ ...account, signedIn: false, email: null }) }
  } })
  const account = { installed: true, version: '1.5.6', signedIn: true, email: 'me@example.com', label: null, models: [], detail: null, checkedAt: '2026-01-01T00:00:00.000Z' }
  useLongformStore.setState({ agy: account })
  const logOut = useLongformStore.getState().runAgyAction('logout')
  const check = useLongformStore.getState().loadAgy(true)
  finishLogOut()
  await logOut
  assert.deepEqual(asked, [true], 'no second read is started over the running check')
  assert.equal(useLongformStore.getState().checkingAgy, true, 'the card stays locked until that check answers')
  finishCheck({ ...account, email: 'other@example.com' })
  await check
  assert.equal(useLongformStore.getState().agy.email, 'other@example.com')
  assert.equal(useLongformStore.getState().checkingAgy, false)
})

test('a setting changed while Settings is still loading keeps the new value', async () => {
  let finishClaude
  const saved = { claudeAtOnce: 5 }
  const { useLongformStore } = load({ longform: {
    // Read before the change; the Claude Code check that is loaded with it takes seconds.
    settings: async () => ({ ...saved }),
    skillInfo: async () => null,
    claudeStatus: () => new Promise((resolve) => { finishClaude = () => resolve(null) }),
    updateSettings: async (update) => Object.assign(saved, update) && { ...saved }
  } })
  useLongformStore.setState({ settings: { claudeAtOnce: 5 } })
  const loading = useLongformStore.getState().load()
  await useLongformStore.getState().commit(() => Promise.resolve({ claudeAtOnce: 2 }))
  finishClaude()
  await loading
  assert.equal(useLongformStore.getState().settings.claudeAtOnce, 2)
  // With no change meanwhile, what was read is shown.
  const again = useLongformStore.getState().load()
  await new Promise((resolve) => setImmediate(resolve))
  finishClaude()
  await again
  assert.equal(useLongformStore.getState().settings.claudeAtOnce, 5)
})

test('editor save runner serializes overlapping saves with monotonic revisions and skips state updates after unmount (BUG-005)', async () => {
  const { createEditorSaveRunner } = load()
  let session = { project: { revision: 0 } }
  let edits = [{ title: 'v1' }]
  let savedKey = JSON.stringify([{ title: 'v0' }])
  let mounted = true
  let inFlight = 0
  let maxInFlight = 0
  let conflict = false
  const calls = []
  const stateUpdates = []

  const save = createEditorSaveRunner({
    getSession: () => session,
    getEdits: () => edits,
    getKey: (items) => JSON.stringify(items),
    getSavedKey: () => savedKey,
    setSavedKey: (k) => { savedKey = k },
    setSessionRef: (s) => { session = s },
    saveRemote: (revision, snapshot) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      const d = deferred()
      calls.push({ revision, snapshot: snapshot[0].title, d })
      return d.promise.then((next) => { inFlight -= 1; return next }, (err) => { inFlight -= 1; throw err })
    },
    onSaving: (v) => stateUpdates.push(`saving:${v}`),
    onSession: (s) => stateUpdates.push(`session:${s.project.revision}`),
    isConflict: (err) => String(err).includes('conflict'),
    onConflict: () => { conflict = true; stateUpdates.push('conflict') },
    isMounted: () => mounted
  })

  // Launch 3 overlapping save calls while edits mutate between waves.
  const p1 = save()
  const p2 = save()
  const p3 = save()
  assert.equal(calls.length, 1, 'only one save IPC starts immediately')
  assert.equal(calls[0].revision, 0)
  assert.equal(calls[0].snapshot, 'v1')

  // Mutate edits while save 1 is in flight; save 1 must send v2 with revision 1 next.
  edits = [{ title: 'v2' }]
  calls[0].d.resolve({ project: { revision: 1 } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 2)
  assert.equal(calls[1].revision, 1)
  assert.equal(calls[1].snapshot, 'v2')

  // Unmount before save 2 finishes and mutate edits again; save 3 persists v3 without calling React setters.
  mounted = false
  edits = [{ title: 'v3' }]
  const updatesBeforeUnmountFinish = stateUpdates.length
  calls[1].d.resolve({ project: { revision: 2 } })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 3)
  assert.equal(calls[2].revision, 2)
  assert.equal(calls[2].snapshot, 'v3')
  calls[2].d.resolve({ project: { revision: 3 } })
  await Promise.all([p1, p2, p3])

  assert.equal(maxInFlight, 1, 'never runs two editor.save IPC calls concurrently')
  assert.equal(conflict, false)
  assert.equal(session.project.revision, 3)
  assert.equal(savedKey, JSON.stringify([{ title: 'v3' }]))
  assert.equal(stateUpdates.length, updatesBeforeUnmountFinish, 'skips state setters after unmount')
})

test('editor save runner keeps waiting callers serialized after a rejected save (BUG-005)', async () => {
  const { createEditorSaveRunner } = load()
  let session = { project: { revision: 0 } }
  let edits = [{ title: 'v1' }]
  let savedKey = JSON.stringify([{ title: 'v0' }])
  let inFlight = 0
  let maxInFlight = 0
  let conflicts = 0
  const calls = []

  const save = createEditorSaveRunner({
    getSession: () => session,
    getEdits: () => edits,
    getKey: (items) => JSON.stringify(items),
    getSavedKey: () => savedKey,
    setSavedKey: (k) => { savedKey = k },
    setSessionRef: (s) => { session = s },
    saveRemote: (revision, snapshot) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      const d = deferred()
      calls.push({ revision, snapshot: snapshot[0].title, d })
      return d.promise.then((next) => { inFlight -= 1; return next }, (err) => { inFlight -= 1; throw err })
    },
    onSaving: () => {},
    onSession: () => {},
    isConflict: (err) => String(err).includes('conflict'),
    onConflict: () => { conflicts += 1 },
    isMounted: () => true
  })

  const p1 = save()
  const p2 = save()
  const p3 = save()
  calls[0].d.reject(new Error('transient'))
  await assert.rejects(p1, /transient/)
  // Let p2 acquire the lock while p3 re-checks the while loop and waits on p2.
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(calls.length, 2, 'only one retry runs at a time')
  calls[1].d.resolve({ project: { revision: 1 } })
  await Promise.all([p2, p3])
  assert.equal(maxInFlight, 1)
  assert.equal(conflicts, 0)
  assert.equal(session.project.revision, 1)
})

test('editor save runner does not deadlock after a synchronous throw and stops queued saves on conflict (BUG-005)', async () => {
  const { createEditorSaveRunner } = load()
  let throwSync = true
  let calls = 0
  let savedKey = 'v0'
  let session = { project: { revision: 0 } }
  const edits = [{ title: 'v1' }]
  const save = createEditorSaveRunner({
    getSession: () => session,
    getEdits: () => edits,
    getKey: (items) => JSON.stringify(items),
    getSavedKey: () => savedKey,
    setSavedKey: (k) => { savedKey = k },
    setSessionRef: (s) => { session = s },
    saveRemote: () => {
      calls += 1
      if (throwSync) { throwSync = false; throw new Error('sync boom') }
      return Promise.resolve({ project: { revision: 1 } })
    },
    onSaving: () => {},
    onSession: () => {},
    isConflict: (err) => String(err).includes('conflict'),
    onConflict: () => {},
    isMounted: () => true
  })
  await assert.rejects(save(), /sync boom/)
  await save()
  assert.equal(calls, 2, 'must recover after synchronous throw without hanging')
  assert.equal(session.project.revision, 1)

  // Conflict rejection stops queued callers instead of firing duplicate doomed saves.
  let conflictCalls = 0
  let rejectConflict
  savedKey = 'v0'
  const conflictSave = createEditorSaveRunner({
    getSession: () => session,
    getEdits: () => edits,
    getKey: (items) => JSON.stringify(items),
    getSavedKey: () => savedKey,
    setSavedKey: (k) => { savedKey = k },
    setSessionRef: (s) => { session = s },
    saveRemote: () => {
      conflictCalls += 1
      return new Promise((_, reject) => { rejectConflict = reject })
    },
    onSaving: () => {},
    onSession: () => {},
    isConflict: (err) => String(err).includes('conflict'),
    onConflict: () => {},
    isMounted: () => true
  })
  const c1 = conflictSave()
  const c2 = conflictSave()
  rejectConflict(new Error('revision conflict'))
  await assert.rejects(c1, /conflict/)
  await assert.rejects(c2, /conflict/)
  assert.equal(conflictCalls, 1)

  // Synchronous throw inside onSaving(true) must not deadlock lock.current either.
  let throwOnSaving = true
  let savingCalls = 0
  const savingSave = createEditorSaveRunner({
    getSession: () => session,
    getEdits: () => edits,
    getKey: (items) => JSON.stringify(items),
    getSavedKey: () => savedKey,
    setSavedKey: (k) => { savedKey = k },
    setSessionRef: (s) => { session = s },
    saveRemote: () => { savingCalls += 1; return Promise.resolve({ project: { revision: 2 } }) },
    onSaving: (v) => { if (v && throwOnSaving) { throwOnSaving = false; throw new Error('saving boom') } },
    onSession: () => {},
    isConflict: (err) => String(err).includes('conflict'),
    onConflict: () => {},
    isMounted: () => true
  })
  await assert.rejects(savingSave(), /saving boom/)
  await savingSave()
  assert.equal(savingCalls, 1)
})

test('a failed editor save is told once and taken back by the next good one (BUG-287)', async () => {
  const { reportedSave } = load()
  let message = null, broken = true
  const save = reportedSave(async () => { if (broken) throw new Error('The file is in use.') }, (error) => { message = error && error.message })
  await assert.rejects(save(), /in use/)
  assert.equal(message, 'The file is in use.')
  broken = false
  await save()
  assert.equal(message, null)
})

test('a new or removed key on a saved model is noticed, so an old test result goes (BUG-250)', async () => {
  const { useSettingsStore } = load({ settings: { saveModelPreset: async () => ({ ...settings }), get: async () => ({ ...settings }) } })
  const save = (apiKey) => useSettingsStore.getState().saveModelPreset({ id: 'one', name: 'One', url: 'https://api.example.com/v1', model: 'm', apiKey, vision: 'off', timeout: '5' })
  const count = () => useSettingsStore.getState().presetKeySaves
  await save(null)
  assert.equal(count(), 0, 'the key stayed')
  await save('new-key')
  await save('')
  assert.equal(count(), 2)
})
