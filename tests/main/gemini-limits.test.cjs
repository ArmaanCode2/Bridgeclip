'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron, ROOT } = require('../zernio/support/load-main.cjs')

// The person's own Gemini limits on the app's side: Google's quota day, and the file the engine shares.

const base = tempDir('bridgeclip-gemini-limits-')
test.after(() => base.cleanup())
const limits = loadMain("export * from './src/main/gemini-limits'", { electron: fakeElectron(base.dir).electron })
const FIXTURE = path.join(ROOT, 'tests/fixtures/gemini/usage-log.txt')
const START = 1765612870000 // 2025-12-13 00:01:10 in Los Angeles

test('the quota day is the Pacific date, and it resets at Pacific midnight in either season', () => {
  assert.equal(limits.pacificDate(Date.parse('2026-12-13T07:59:00Z')), '2026-12-12')
  assert.equal(limits.pacificDate(Date.parse('2026-12-13T08:00:00Z')), '2026-12-13')
  assert.equal(new Date(limits.nextPacificMidnight(Date.parse('2026-12-13T12:00:00Z'))).toISOString(), '2026-12-14T08:00:00.000Z')
  assert.equal(new Date(limits.nextPacificMidnight(Date.parse('2026-07-04T12:00:00Z'))).toISOString(), '2026-07-05T07:00:00.000Z')
  // The night the clocks go back: still daylight time at midnight.
  assert.equal(new Date(limits.nextPacificMidnight(Date.parse('2026-10-31T20:00:00Z'))).toISOString(), '2026-11-01T07:00:00.000Z')
  // The night they go forward: still standard time at midnight.
  assert.equal(new Date(limits.nextPacificMidnight(Date.parse('2026-03-07T20:00:00Z'))).toISOString(), '2026-03-08T08:00:00.000Z')
})

test('the shared file is read as the engine writes it', () => {
  assert.equal(limits.usedToday('transcribe', START, FIXTURE), 2)
  assert.equal(limits.usedToday('decision', START, FIXTURE), 1)
})

test('a request is counted in the engine’s format, and a used day throws with the reset time', async () => {
  const file = path.join(base.dir, 'usage.log')
  const sent = await limits.reserveGeminiRequest('transcribe', { rpm: 0, tpm: 0, rpd: 2 }, 7600, { now: () => START, path: file })
  assert.equal(sent, START)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8').trim()), { t: START, m: 'transcribe', k: 7600 })
  await limits.reserveGeminiRequest('transcribe', { rpm: 0, tpm: 0, rpd: 2 }, 7600, { now: () => START, path: file })
  await assert.rejects(limits.reserveGeminiRequest('transcribe', { rpm: 0, tpm: 0, rpd: 2 }, 7600, { now: () => START, path: file }), (error) => {
    assert.ok(error instanceof limits.GeminiDailyLimitError)
    assert.equal(error.limit, 2)
    assert.equal(new Date(error.resetsAt).toISOString(), '2025-12-14T08:00:00.000Z')
    return true
  })
  // The decision model has its own count.
  await limits.reserveGeminiRequest('decision', { rpm: 0, tpm: 0, rpd: 2 }, 100, { now: () => START, path: file })
})

test('per-minute limits wait, and Google’s own token count corrects the estimate', async () => {
  const file = path.join(base.dir, 'minute.log')
  let now = START
  const clock = { now: () => now, sleep: async (ms) => { now += ms }, path: file }
  const first = await limits.reserveGeminiRequest('transcribe', { rpm: 1, tpm: 0, rpd: 0 }, 10, clock)
  const second = await limits.reserveGeminiRequest('transcribe', { rpm: 1, tpm: 0, rpd: 0 }, 10, clock)
  assert.ok(second >= first + 60_000)
  const tokenFile = path.join(base.dir, 'tokens.log')
  now = START
  const sent = await limits.reserveGeminiRequest('transcribe', { rpm: 0, tpm: 10_000, rpd: 0 }, 7600, { ...clock, path: tokenFile })
  limits.correctGeminiRequest('transcribe', sent, 7600, 2000, tokenFile)
  assert.equal(await limits.reserveGeminiRequest('transcribe', { rpm: 0, tpm: 10_000, rpd: 0 }, 7600, { ...clock, path: tokenFile }), START)
})

test('the lock the engine also takes is released, an abandoned one is taken over, and a held one never stops a request', async () => {
  const file = path.join(base.dir, 'locked.log')
  const lock = `${file}.lock`
  const reserve = () => limits.reserveGeminiRequest('transcribe', { rpm: 0, tpm: 0, rpd: 10 }, 1, { path: file })
  await reserve()
  assert.equal(fs.existsSync(lock), false)
  fs.writeFileSync(lock, '')
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(lock, old, old)
  await reserve()
  assert.equal(fs.existsSync(lock), false, 'a lock left by a process that died is taken over')
  fs.writeFileSync(lock, '')
  const started = Date.now()
  await reserve()
  assert.ok(Date.now() - started < 3000, 'a held lock is waited for about a second, then gone without')
  assert.equal(limits.usedToday('transcribe', Date.now(), file), 3)
  fs.rmSync(lock, { force: true })
})

test('limits typed in Settings: a whole number from 1, anything else is no limit', () => {
  assert.equal(limits.limitNumber('30'), 30)
  for (const value of ['', ' ', '0', '-3', '2.5', 'abc', undefined]) assert.equal(limits.limitNumber(value), 0, String(value))
})

test('old lines are pruned and today’s kept', () => {
  const file = path.join(base.dir, 'prune.log')
  fs.writeFileSync(file, fs.readFileSync(FIXTURE, 'utf8'))
  // Three days after the newest day's first line: that day's four lines stay; the day before and damaged lines go.
  limits.pruneUsageLog(1765612800000 + 3 * 24 * 60 * 60_000, file)
  const kept = fs.readFileSync(file, 'utf8').trim().split('\n')
  assert.equal(kept.length, 4, kept.join('|'))
  assert.ok(kept.every((line) => JSON.parse(line).t >= 1765612800000), kept.join('|'))
})

test('non-fix negative and out-of-range counts are ignored, while fix negative counts stay', async () => {
  const file = path.join(base.dir, 'bad-counts.log')
  fs.writeFileSync(file, [
    JSON.stringify({ t: START, m: 'transcribe', k: -50 }),
    JSON.stringify({ t: START, m: 'transcribe', k: -10, fix: 'yes' }),
    JSON.stringify({ t: START, m: 'transcribe', k: 1e13 }),
    JSON.stringify({ t: START, m: 'transcribe', k: 100 }),
    JSON.stringify({ t: START, m: 'transcribe', k: -20, fix: 1 })
  ].join('\n') + '\n')
  assert.equal(limits.usedToday('transcribe', START, file), 1)
  // Valid non-fix entry (100) + valid fix (-20) = 80; 9920 fits inside 10000 TPM, whereas -50 would have let 9970 through.
  let waited = false
  const sent = await limits.reserveGeminiRequest('transcribe', { rpm: 0, tpm: 10_000, rpd: 0 }, 9950, {
    now: () => START,
    sleep: async () => { waited = true; throw new Error('waited') },
    path: file
  }).catch((error) => error.message)
  assert.equal(waited, true)
  assert.equal(sent, 'waited')
  const guarded = path.join(base.dir, 'guarded.log')
  await limits.reserveGeminiRequest('transcribe', { rpm: 0, tpm: 0, rpd: 0 }, Number.NaN, { now: () => START, path: guarded })
  await limits.reserveGeminiRequest('transcribe', { rpm: 0, tpm: 0, rpd: 0 }, Number.POSITIVE_INFINITY, { now: () => START, path: guarded })
  limits.correctGeminiRequest('transcribe', START, Number.NaN, 50, guarded)
  limits.correctGeminiRequest('transcribe', START, 10, 1e13, guarded)
  limits.correctGeminiRequest('transcribe', START, 10, -5, guarded)
  limits.correctGeminiRequest('transcribe', START, 10, '50', guarded)
  const rows = fs.readFileSync(guarded, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(rows.map((row) => row.k), [0, 0])
})

test('lock files store a non-empty owner token and clean up .reap on stale takeover', async () => {
  const file = path.join(base.dir, 'token.log')
  const lock = `${file}.lock`
  const reap = `${lock}.reap`
  fs.writeFileSync(lock, 'dead-process-token')
  fs.writeFileSync(reap, '')
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(lock, old, old)
  fs.utimesSync(reap, old, old)
  const seen = []
  await limits.reserveGeminiRequest('transcribe', { rpm: 0, tpm: 0, rpd: 10 }, 1, {
    path: file,
    now: () => { seen.push(fs.existsSync(lock) ? fs.readFileSync(lock, 'utf8') : null); return START }
  })
  assert.ok(seen.length >= 1 && seen[0] && seen[0] !== 'dead-process-token', `expected fresh lock token, got ${JSON.stringify(seen)}`)
  assert.equal(fs.existsSync(lock), false)
  assert.equal(fs.existsSync(reap), false)
})

test('lock release preserves foreign .lock and foreign .reap owners', async () => {
  const file = path.join(base.dir, 'foreign.log')
  const lock = `${file}.lock`
  const reap = `${lock}.reap`
  await limits.reserveGeminiRequest('transcribe', { rpm: 0, tpm: 0, rpd: 10 }, 1, {
    path: file,
    now: () => {
      fs.writeFileSync(lock, 'foreign-lock-token')
      fs.writeFileSync(reap, 'foreign-reap-token')
      return START
    }
  })
  assert.equal(fs.readFileSync(lock, 'utf8'), 'foreign-lock-token')
  assert.equal(fs.readFileSync(reap, 'utf8'), 'foreign-reap-token')
  fs.rmSync(lock, { force: true })
  fs.rmSync(reap, { force: true })
})
