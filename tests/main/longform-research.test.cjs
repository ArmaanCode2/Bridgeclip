'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

// BUG-025: a saved quote check only counts for the quotes it checked. A quote whose text or source
// changed since loses its old "found" or "not found", and the view says how many results are out of date.

const VIDEO_ID = '00000000-0000-4000-8000-000000000025'

/** Sources without a web address, so Check quotes never opens a page. */
const SOURCES = [
  { id: 'S1', title: 'One', url: '', quotes: [{ text: 'The first quote.' }, { text: 'The second quote.' }] },
  { id: 'S2', title: 'Two', url: '', quotes: [{ text: 'Another quote.' }] }
]

function researchVideo() {
  const { dir, cleanup } = tempDir('bridgeclip-research-')
  const folder = path.join(dir, 'storage', 'projects', 'video')
  const { electron } = fakeElectron(dir)
  electron.app.getVersion = () => '0.1.19'
  const app = loadMain(`
    export * from './src/main/longform/research'
    export { forgetVideo } from './src/main/longform/runner'
  `, { electron })
  fs.mkdirSync(path.join(folder, 'research'), { recursive: true })
  fs.writeFileSync(path.join(folder, 'project.json'), JSON.stringify({
    schema: 2, createdAt: '2026-11-21T09:00:00.000Z', topic: 'Test', slug: 'video', targetMinutes: 5, style: 'default',
    newStyle: false, autonomous: false, runMode: 'phases', youtube: { enabled: false }, models: {}, approvals: {}, tasks: {},
    phases: { research: { status: 'done' } }
  }))
  const registry = path.join(dir, 'userData', 'longform', 'videos.json')
  fs.mkdirSync(path.dirname(registry), { recursive: true })
  fs.writeFileSync(registry, JSON.stringify([{ id: VIDEO_ID, folder, title: 'Test', createdAt: '2026-11-21T09:00:00.000Z' }]))
  const writeSources = (sources) => fs.writeFileSync(path.join(folder, 'research', 'sources.json'), JSON.stringify(sources))
  writeSources(SOURCES)
  const checkFile = path.join(folder, 'research', 'quote-check.json')
  return {
    app, writeSources, checkFile,
    cleanup: () => { app.forgetVideo(VIDEO_ID); cleanup() }
  }
}

const keys = (view) => view.quoteCheck.results.map((result) => `${result.source}#${result.quote}`).sort()

test('a quote whose text changed after the check loses its old result; the others keep theirs', async () => {
  const { app, writeSources, cleanup } = researchVideo()
  try {
    let view = await app.checkQuotes(VIDEO_ID)
    assert.deepEqual(keys(view), ['S1#0', 'S1#1', 'S2#0'])
    assert.equal(view.quoteCheck.outdated, 0)

    // The research ran again: S1's second quote is a different one now.
    writeSources([{ ...SOURCES[0], quotes: [SOURCES[0].quotes[0], { text: 'A quote that was never checked.' }] }, SOURCES[1]])
    view = app.researchView(VIDEO_ID)
    assert.deepEqual(keys(view), ['S1#0', 'S2#0'])
    assert.equal(view.quoteCheck.outdated, 1)
    // Said once, beside the check (Sources), not as a problem with the research files.
    assert.ok(!view.problems.some((problem) => /quote check/i.test(problem)), view.problems.join(' | '))

    // A source that now points somewhere else: its results are out of date too.
    writeSources([{ ...SOURCES[0], url: 'https://example.com/elsewhere' }, SOURCES[1]])
    view = app.researchView(VIDEO_ID)
    assert.deepEqual(keys(view), ['S2#0'])
    assert.equal(view.quoteCheck.outdated, 2)
  } finally { cleanup() }
})

test('a quote check saved before results were tied to their quotes is shown as out of date, not as current', () => {
  const { app, checkFile, cleanup } = researchVideo()
  try {
    fs.writeFileSync(checkFile, JSON.stringify({
      checkedAt: '2026-11-21T10:00:00.000Z',
      results: [{ source: 'S1', quote: 0, status: 'found', detail: null }, { source: 'S2', quote: 0, status: 'not-found', detail: null }]
    }))
    const view = app.researchView(VIDEO_ID)
    assert.deepEqual(view.quoteCheck.results, [])
    assert.equal(view.quoteCheck.outdated, 2)
    assert.ok(!view.problems.some((problem) => /not found on/.test(problem)), 'no "not found" warning from a result that may belong to another quote')
  } finally { cleanup() }
})
