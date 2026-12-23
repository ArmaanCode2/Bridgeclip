'use strict'
// BUG-111: an open Library run kept showing clips the Assistant had deleted. The page re-read the run
// and passed the fresh result down, but the clip list copied its result into state once and never
// looked at the prop again. It lives beside the main tests only so the `tests/main/*.test.cjs` run
// picks it up; what it tests is a renderer rule.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { buildSync } = require('esbuild')

const ROOT = path.resolve(__dirname, '../..')
const bundled = buildSync({
  stdin: {
    contents: `export { refreshedOutput } from './src/renderer/components/ClipList';
      export { missingRunMessage } from './src/renderer/pages/LibraryPage';
      export { parseJobOutput } from './src/shared/job-output';`,
    resolveDir: ROOT,
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  loader: { '.svg': 'dataurl', '.css': 'empty' },
  define: { __APP_VERSION__: JSON.stringify(require('../../package.json').version) },
  jsx: 'automatic',
  write: false
}).outputFiles[0].text
globalThis.window ??= { bridgeclip: {} }
const mod = { exports: {} }
new Function('module', 'exports', 'require', bundled)(mod, mod.exports, require)
const { refreshedOutput, parseJobOutput } = mod.exports

const clip = (index) => ({ clip_index: index, s3_url: `C:/clips/run/clip_0${index}.mp4`, duration_ms: 1000, start_time_ms: index * 1000, end_time_ms: index * 1000 + 1000, virality_score: 0.5, summary: `Clip ${index}`, tags: [] })
const run = (...indices) => parseJobOutput({ job_id: 'job', source_video_title: 'Run', source_video_url: 'local.mp4', clips: indices.map(clip), total_clips: indices.length })

test('a re-read with fewer clips replaces what is shown (BUG-111)', () => {
  assert.equal(typeof refreshedOutput, 'function')
  const shown = run(0, 1)
  const fresh = run(1)
  assert.equal(refreshedOutput(shown, fresh), fresh, 'the same job id, one clip deleted elsewhere')
  assert.deepEqual(refreshedOutput(shown, fresh).clips.map((item) => item.clip_index), [1])
})

test('a re-read with the same content keeps the very object already shown (BUG-111, BUG-072)', () => {
  // Every Library change re-reads the open run, whatever changed. An identical result must not look
  // like a new one: the list resets its notices on a new result, and nothing may disturb an upload.
  const shown = run(0, 1)
  assert.equal(refreshedOutput(shown, run(0, 1)), shown)
})

test('the clip list follows the refreshed result without closing an open Post dialog (BUG-111, BUG-072)', () => {
  // The component's effects can't run without a DOM, so its source is pinned: the run view re-reads when
  // the page hands it a new result, and a changed result no longer clears the Post dialog, the
  // add-to-automation dialog, the inspector or the selection.
  const source = fs.readFileSync(path.join(ROOT, 'src/renderer/components/ClipList.tsx'), 'utf8').replace(/\r\n/g, '\n')
  assert.match(source, /\}, \[props\.output, reread\]\)/, 'ClipRun reacts to a new result from the page')
  assert.match(source, /refreshedOutput\(shownRef\.current, fresh\)/, 'and applies a re-read only when its content differs')
  assert.match(source, /const seq = \+\+readSeq\.current\n[^\n]*getJob\(outputDir\)\.then\(\(raw\) => \{\n\s*if \(seq !== readSeq\.current\) return/,
    'only the latest read issued is applied, so an older one can not bring a deleted clip back')
  const reset = /useEffect\(\(\) => \{\n((?:(?!\n {2}useEffect)[\s\S])*?)\n {2}\}, \[output\]\)/.exec(source)
  assert.ok(reset, 'the effect that runs when the shown result changes')
  for (const cleared of ['setPosting(null)', 'setBankClips(null)', 'setSelected(new Set())', 'setInspectEdits(false)']) {
    assert.equal(reset[1].includes(cleared), false, `a changed result must not call ${cleared}`)
  }
  assert.match(reset[1], /setNotice\(null\)/, 'it still clears what belonged to the old result')
  // Cards report their shape once, when the thumbnail loads; forgetting it left the grid in the wrong layout.
  assert.equal(reset[1].includes('setAspect(null)'), false, 'the run keeps its shape')
})

test('a run saved in another output folder says where it is (BUG-233)', () => {
  const { missingRunMessage } = mod.exports
  assert.match(missingRunMessage('D:\\Old\\run-1', 'E:\\New'), /saved in D:\\Old, because/)
  assert.match(missingRunMessage('/clips/run-1', '/clips/'), /no longer in this Library/)
  assert.match(missingRunMessage('D:\\clips\\run-1', 'd:/Clips'), /no longer in this Library/)
})

test('every way off a page waits for open dialogs and unsaved work, Check for Updates too (BUG-238)', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src/renderer/App.tsx'), 'utf8').replace(/\r\n/g, '\n')
  assert.match(source, /onShow\(\(\) => leavePage\(\(\) => \{\n\s*useModeStore\.getState\(\)\.setMode\('clips'\)\n\s*setPage\('settings'\)/)
  assert.match(source, /if \(runDir\) leavePage\(\(\) => viewLibraryRun\(runDir\)\)/)
  const leave = source.slice(source.indexOf('const leavePage'), source.indexOf('// Sidebar destinations'))
  assert.match(leave, /if \(modalOpen\(\)\) return\n[\s\S]*commitBeforeNavigation\(\)\.then\(go,/)
  assert.equal(source.match(/commitBeforeNavigation\(\)/g).length, 1, 'in one place')
})
