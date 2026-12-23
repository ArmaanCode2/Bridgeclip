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
    export { youtubeView } from './src/main/longform/youtube-view'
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
    app, folder, writeSources, checkFile,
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

// BUG-096: a title that starts with "Why" is a title; only an explanation line ("Why it works: …") is skipped.
test('YouTube titles that start with "Why" are listed; explanation lines are not', () => {
  const { app, folder, cleanup } = researchVideo()
  try {
    fs.mkdirSync(path.join(folder, 'upload'), { recursive: true })
    const titles = (text) => {
      fs.writeFileSync(path.join(folder, 'upload', 'title-options.md'), text)
      return app.youtubeView(VIDEO_ID).titles
    }
    assert.deepEqual(titles('1. Why the Moon Is Drifting Away\n   Why it works: curiosity\n2. The Moon Is Leaving\n   Why it works: keyword\n'), ['Why the Moon Is Drifting Away', 'The Moon Is Leaving'])
    assert.deepEqual(titles('- Why the Moon Is Drifting Away\n- Why it works: curiosity\n- The Moon Is Leaving\n- **Why:** clear\n- Why this title works: it asks\n'), ['Why the Moon Is Drifting Away', 'The Moon Is Leaving'])
    assert.deepEqual(titles('1. Why Cats Purr\n2. Why Dogs Bark\n'), ['Why Cats Purr', 'Why Dogs Bark'], 'all of them, when every title starts with Why')
  } finally { cleanup() }
})

// BUG-092: the quote check finds quotes that are on the page, and says "unreadable" for a page longer
// than it reads instead of "not found".
const quoteCheck = () => loadMain("export * from './src/main/longform/quote-check'", { undici: { Agent: class { close() { return Promise.resolve() } } } })

test('footnote markers, named entities and elided quotes match the words on the page', () => {
  const check = quoteCheck()
  const found = (html, quote) => check.findQuote(check.normalizeForMatch(check.htmlToText(html)), quote).found
  assert.equal(found('<p>It ended the war.<sup><a href="#n1">[1]</a></sup> The next year began.</p>', 'It ended the war. The next year began.'), true, 'a bracketed footnote')
  assert.equal(found('<p>It ended the war.<sup><a href="#n12">12</a></sup> The next year began.</p>', 'It ended the war. The next year began.'), true, 'a footnote number that links to its note')
  assert.equal(found('<p>The war ended.[note 1] Peace came.</p>', 'The war ended. Peace came.'), true, 'a named note marker')
  assert.equal(found('<p>It covers 5 km<sup>2</sup> of forest.</p>', 'It covers 5 km² of forest.'), true, 'an exponent stays part of the text')
  assert.equal(found('<p>About 10<sup>6</sup> people live there.</p>', 'About 10 people live there.'), false, 'an exponent is never dropped into a different number')
  assert.equal(found('<p>It cost &pound;5 million and &euro;3, &frac12; of it &mdash; mostly&hellip;</p>', 'It cost £5 million and €3, ½ of it — mostly'), true, 'named entities')
  assert.equal(found('<p>The quick brown fox jumps over the lazy dog.</p>', 'The quick [...] lazy dog.'), true, 'an elided quote still matches')
  assert.equal(found('<p>The quick brown fox jumps over the lazy dog.</p>', 'The slow brown fox.'), false, 'words not on the page')
})

test('a long page is read as text, so a quote after a big script is found, and one past the cut is unreadable', async () => {
  const check = quoteCheck()
  const fetchBefore = globalThis.fetch
  const pages = new Map()
  globalThis.fetch = async (url) => new Response(pages.get(String(url)), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
  try {
    const intro = '<p>' + 'An introduction to the story. '.repeat(20) + '</p>'
    pages.set('http://93.184.216.34/script', `<html><body>${intro}<script>${'x'.repeat(1_200_000)}</script><p>The bridge opened in 1932 to great crowds.</p></body></html>`)
    pages.set('http://93.184.216.34/long', `<html><body><p>${'Words fill the page. '.repeat(55_000)}</p><p>The bridge opened in 1932 to great crowds.</p></body></html>`)
    const results = await check.checkSourceQuotes([
      { id: 'S1', title: 'Script', url: 'http://93.184.216.34/script', quotes: [{ text: 'The bridge opened in 1932 to great crowds.' }, { text: 'The tunnel closed in 1950.' }] },
      { id: 'S2', title: 'Long', url: 'http://93.184.216.34/long', quotes: [{ text: 'The bridge opened in 1932 to great crowds.' }] }
    ])
    assert.deepEqual(results.map((result) => [result.source, result.status]), [['S1', 'found'], ['S1', 'not-found'], ['S2', 'unreadable']])
    assert.match(results[2].detail, /longer than BridgeClip reads/)
  } finally {
    globalThis.fetch = fetchBefore
  }
})

// BUG-105: New video with "My own report" (or "Both") and "Run in one go" queued Research at once,
// before a report could be attached, and attaching is refused while a phase runs.
test('a one-go video that expects a report starts nothing until the report is there (BUG-105)', async (t) => {
  const { loadMain: load, tempDir: temp, fakeElectron: electronFor } = require('../zernio/support/load-main.cjs')
  const { dir, cleanup } = temp('bridgeclip-report-first-')
  const env = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, ARMAAN_LONGFORM_ROOT: process.env.ARMAAN_LONGFORM_ROOT }
  const storage = path.join(dir, 'storage')
  fs.mkdirSync(path.join(storage, 'styles', 'default'), { recursive: true })
  fs.writeFileSync(path.join(storage, 'styles', 'default', 'style.json'), '{}')
  fs.mkdirSync(path.join(dir, 'claude', 'skills', 'armaan-longform'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'claude', 'skills', 'armaan-longform', 'SKILL.md'), '# armaan-longform (test)')
  Object.assign(process.env, { CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), HOME: dir, USERPROFILE: dir, ARMAAN_LONGFORM_ROOT: storage })
  // Nothing may be started: the runner is never started here, and any attempt to start a process throws.
  const refuse = (name) => () => { throw new Error(`nothing may start in this test: ${name}`) }
  const noProcess = { spawn: refuse('spawn'), exec: refuse('exec'), execFile: refuse('execFile'), execSync: refuse('execSync'), execFileSync: refuse('execFileSync'), spawnSync: refuse('spawnSync'), fork: refuse('fork') }
  const { electron } = electronFor(dir)
  electron.app.getVersion = () => '0.1.19'
  const app = load(`
    export * from './src/main/longform/runner'
    export { loadLongformSettings } from './src/main/longform/settings'
  `, { electron, child_process: noProcess, 'node:child_process': noProcess })
  t.after(() => {
    try { app.stopLongformForQuit() } catch { /* nothing was started */ }
    for (const [key, value] of Object.entries(env)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    cleanup()
  })
  const models = app.loadLongformSettings().tasks
  const request = (researchMode, runMode, topic, newStyle = false) => ({ topic, targetMinutes: 5, audience: '', angle: '', notes: '', style: newStyle ? 'fresh-look' : 'default', newStyle, voice: null,
    researchMode, runMode, autonomous: false, youtube: false, models })
  const statusOf = (detail, id) => detail.phases.find((phase) => phase.id === id).status
  const queued = () => app.runnerSnapshot().queued.map((entry) => entry.phaseId)

  for (const mode of ['imported', 'both']) {
    const video = await app.createVideo(request(mode, 'one-go', `Own report, ${mode}`))
    assert.equal(statusOf(video, 'research'), 'ready', `${mode}: Research waits for the report`)
    assert.equal(video.reportWait, 'missing')
  }
  assert.deepEqual(queued(), [])

  // A new style's phase is not started alone either: attaching is refused while any phase runs.
  const styled = await app.createVideo(request('imported', 'one-go', 'Own report, new style', true))
  assert.deepEqual([statusOf(styled, 'research'), statusOf(styled, 'style')], ['ready', 'ready'])
  assert.deepEqual(queued(), [])

  // "Run the rest in one go" on a video made one phase at a time follows the same rule.
  const later = await app.createVideo(request('imported', 'phases', 'Own report, phase by phase'))
  assert.equal(later.reportWait, null, 'phase by phase nothing is waiting: the person starts each phase')
  assert.equal(statusOf(await app.setRunMode(later.id, 'one-go'), 'research'), 'ready')
  assert.deepEqual(queued(), [])

  // With the report there, the row says to press Start. Nothing else starts Research, neither "Run the
  // rest in one go" nor the chain after another phase, so a second report can still be attached first.
  fs.writeFileSync(path.join(later.folder, 'research', 'imported', 'report.md'), '# My report')
  assert.equal(app.getVideo(later.id).reportWait, 'attached')
  await app.setRunMode(later.id, 'phases')
  assert.equal(statusOf(await app.setRunMode(later.id, 'one-go'), 'research'), 'ready')
  assert.deepEqual(queued(), [])
  app.startPhase(later.id, 'research')
  assert.equal(statusOf(app.getVideo(later.id), 'research'), 'queued', 'Start is what runs it')
  assert.equal(app.getVideo(later.id).reportWait, null)

  // Automatic research is unchanged: it starts at once.
  const automatic = await app.createVideo(request('auto', 'one-go', 'Automatic research'))
  assert.equal(statusOf(automatic, 'research'), 'queued')
  assert.equal(automatic.reportWait, null)
})

test('a number on the page that goes on beyond the quote is another number (BUG-243)', () => {
  const check = quoteCheck()
  const find = (text, quote) => check.findQuote(check.normalizeForMatch(text), quote)
  for (const page of ['About 25 million people live there.', 'About 1.5 million people live there.', 'About 1,5 million people live there.']) {
    assert.equal(find(page, '5 million people').found, false, page)
  }
  assert.equal(find('It cost 250,000 dollars in 1,250 places.', 'It cost 250').found, false)
  assert.equal(find('In 1,250 places.', '250 places').found, false)
  assert.equal(find('It took 25 million, then 5 million people came.', '5 million people').found, true, 'the next one is found')
  assert.equal(find('It was 1932. People came.', 'It was 1932').found, true, 'a full stop ends a number')
  assert.equal(find('The total: 250, no more.', 'total: 250').found, true)
  const short = find('5 of them, and far away a million others.', '5 ... million others')
  assert.equal(short.found, false)
  assert.match(short.detail, /too short/)
})

test('a footnote number after a number doesn’t hide a quote, and a power stays another number (BUG-243)', () => {
  const check = quoteCheck()
  const found = (html, quote) => check.findQuote(check.normalizeForMatch(check.htmlToText(html)), quote).found
  assert.equal(found('<p>It ended in 2019<sup>3</sup>. Peace came.</p>', 'It ended in 2019'), true)
  assert.equal(found('<p>It ended in 2019³ at last.</p>', 'It ended in 2019'), true)
  // A link around the footnote, or a full stop before it.
  assert.equal(found('<p>It ended in 2019<a href="#n3"><sup>3</sup></a> at last.</p>', 'It ended in 2019'), true)
  assert.equal(found('<p>It ended in 2019.<sup>3</sup> Peace came.</p>', 'It ended in 2019'), true)
  assert.equal(found('<p>It ended in 2019.³ Peace came.</p>', 'It ended in 2019'), true)
  assert.equal(found('<p>It fell to <b>1.5</b><sup>3</sup> points.</p>', 'It fell to 1'), false, 'still another number')
  assert.equal(found('<p>It ended in 2019<sup>3</sup> at last.</p>', 'ended in 20193 at last'), true, 'copied with its footnote')
  assert.equal(found('<p>It ended in 2019<sup><a href="#n3">3</a></sup> at last.</p>', 'ended in 2019 at last'), true)
  assert.equal(found('<p>About 10<sup>6</sup> people live there.</p>', 'About 10'), false)
  assert.equal(found('<p>About 10<sup>6</sup> people live there.</p>', 'About 10⁶ people'), true)
  assert.equal(found('<p>It was, by all accounts, the greatest battle.</p>', 'It was … the greatest battle'), true, 'two short words are enough')
})
