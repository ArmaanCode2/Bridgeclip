'use strict'
// BUG-061: the Jobs page listed history every 10 seconds, and each listing opened and parsed every
// run's job_output.json. Main now keeps each run's summary until that file changes.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')

function fixture() {
  const temp = tempDir('bridgeclip-job-history-')
  const library = path.join(temp.dir, 'library')
  const runs = ['run-a', 'run-b'].map((name, index) => {
    const dir = path.join(library, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'job_output.json'), JSON.stringify({ source_video_title: `Title ${index}`, clips: [] }))
    return dir
  })
  const opened = []
  const mocks = {
    electron: fakeElectron(temp.dir).electron,
    'fs/promises': { ...fsp, open: (file, ...rest) => { if (path.basename(String(file)) === 'job_output.json') opened.push(String(file)); return fsp.open(file, ...rest) } }
  }
  const main = loadMain("export * as files from './src/main/file-manager'", mocks)
  return { ...temp, library, runs, opened, files: main.files }
}

test('a second listing of an unchanged library opens no result file', async () => {
  const f = fixture()
  try {
    const first = await f.files.getJobHistory(f.library)
    assert.equal(f.opened.length, 2)
    const second = await f.files.getJobHistory(f.library)
    assert.equal(f.opened.length, 2, 'nothing was opened again')
    assert.deepEqual(second, first)
  } finally { f.cleanup() }
})

test('a changed or replaced result file is read again; the favourite marker is never cached', async () => {
  const f = fixture()
  try {
    await f.files.getJobHistory(f.library)
    const output = path.join(f.runs[0], 'job_output.json')
    fs.writeFileSync(output, JSON.stringify({ source_video_title: 'Renamed title', clips: [] }))
    let entries = await f.files.getJobHistory(f.library)
    assert.equal(f.opened.length, 3)
    assert.equal(entries.find((entry) => entry.jobId === 'run-a').videoTitle, 'Renamed title')

    // Same size and time, but a different file put in its place.
    const before = fs.statSync(output)
    const swapped = path.join(f.runs[0], 'swap.json')
    fs.writeFileSync(swapped, JSON.stringify({ source_video_title: 'Swapped title', clips: [] }))
    fs.utimesSync(swapped, before.atime, before.mtime)
    fs.renameSync(swapped, output)
    entries = await f.files.getJobHistory(f.library)
    assert.equal(f.opened.length, 4)
    assert.equal(entries.find((entry) => entry.jobId === 'run-a').videoTitle, 'Swapped title')

    fs.writeFileSync(path.join(f.runs[1], '.bridgeclip-favorite'), '')
    entries = await f.files.getJobHistory(f.library)
    assert.equal(entries.find((entry) => entry.jobId === 'run-b').favorite, true)
    assert.equal(f.opened.length, 4)

    // A result file that turns unreadable is reported, not served from the cache.
    fs.writeFileSync(path.join(f.runs[1], 'job_output.json'), '{ not json')
    entries = await f.files.getJobHistory(f.library)
    assert.equal(entries.find((entry) => entry.jobId === 'run-b').status, 'failed')
  } finally { f.cleanup() }
})
