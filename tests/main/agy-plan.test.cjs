'use strict'
// The Google plan: picking clips through the Antigravity CLI (agy) on the person's Google account.
// Fake agy programs print the lines agy 1.5.20 printed in real runs (print mode, stream-json).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { loadMain, tempDir, fakeElectron } = require('../zernio/support/load-main.cjs')
const { directoryLinkType } = require('../support/symlinks.cjs')

const { AI_PROVIDERS, AI_PROVIDER_LABELS, aiReady, agyModelForGroup, agyModelGroups, agyModelParts, agyPlanBlock, agyPlanLabel, providerReadsImages, testSubject } = loadMain("export * from './src/shared/providers'")
const { agyPlanArgs, agyPlanMessage, readAgyRun, askAgyPlan } = loadMain("export * from './src/main/agy-plan/chat'")
const { AGY_SESSIONS_FILE, agyPlanRunner, agyPlanEnvironment, agyPlanWorkspace } = loadMain("export * from './src/main/agy-plan/runner'")
const sessions = loadMain("export * from './src/main/agy-plan/sessions'")
// Long-form's agy check brings the settings store, which reads Electron's paths when it loads.
const statusHome = tempDir('bridgeclip-agy-plan-status-')
process.on('exit', statusHome.cleanup)
const { agyPlanStartBlock } = loadMain("export * from './src/main/agy-plan/status'", { electron: fakeElectron(statusHome.dir).electron })
const { PROVIDER_MESSAGE_PREFIX, ProviderError, chatJson, ownModelTarget } = loadMain("export * from './src/main/ai-chat'")
const { testAiProvider } = loadMain("export * from './src/main/provider-checks'")

function openStore() {
  const { dir, cleanup } = tempDir('bridgeclip-agy-plan-')
  const { electron } = fakeElectron(dir)
  const store = loadMain("export * from './src/main/settings-store'", { electron })
  const file = path.join(dir, 'userData', 'settings.json')
  return {
    store, file, dir, cleanup,
    raw: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    writeRaw: (data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)) }
  }
}

const ONE = '11111111-2222-4333-8444-555555555555'
const TWO = '66666666-7777-4888-9999-000000000000'
const OTHER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const SCHEMA = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false }
const init = (id = ONE) => ({ event: 'init', conversation_id: id, init: { model: 'gemini-3.8-flash-low', cwd: 'C:\\work', tools: [], permission_mode: 'request-review' } })
const step = (id = ONE) => ({ event: 'step_update', step_update: { conversation_id: id, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'x' } })
const usage = { input_tokens: 14571, output_tokens: 1, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 14572 }
const result = (fields) => ({ event: 'result', result: { conversation_id: ONE, status: 'SUCCESS', response: '', duration_seconds: 5, num_turns: 1, usage, ...fields } })
const lines = (events) => events.map((event) => JSON.stringify(event)).join('\n')
const states = (outcome) => Object.fromEntries(outcome.checks.map((check) => [check.id, check.state]))

// ---- Settings ----------------------------------------------------------------------

test('the Google plan is a provider; a new install still starts on OpenRouter, with Gemini 3.8 Flash (High) ready', () => {
  assert.ok(AI_PROVIDERS.includes('agy-plan'))
  assert.equal(AI_PROVIDER_LABELS['agy-plan'], 'Google plan')
  const t = openStore()
  try {
    const view = t.store.publicSettings(t.store.loadSettings())
    assert.equal(view.aiProvider, 'openrouter')
    assert.equal(view.agyPlanModel, 'gemini-3.8-flash-high')
    assert.equal('agyPlanEffort' in view, false, 'the model id carries its level; there is no separate effort')
  } finally { t.cleanup() }
})

test('the Google plan choice and any model agy lists survive a restart', () => {
  const t = openStore()
  try {
    t.store.savePublicSettings({ aiProvider: 'agy-plan', agyPlanModel: 'claude-opus-4-6-thinking' })
    const saved = loadMain("export * from './src/main/settings-store'", { electron: fakeElectron(t.dir).electron }).loadSettings()
    assert.equal(saved.aiProvider, 'agy-plan')
    assert.equal(saved.agyPlanModel, 'claude-opus-4-6-thinking')
    assert.equal(t.raw().version, 15)
  } finally { t.cleanup() }
})

test('a model id agy could not print is refused and nothing changes', () => {
  const t = openStore()
  try {
    t.store.savePublicSettings({ aiProvider: 'agy-plan', agyPlanModel: 'gemini-4-hydrogen-high' })
    assert.throws(() => t.store.savePublicSettings({ agyPlanModel: 'gemini 4; rm -rf' }), /Invalid Google plan model/)
    assert.throws(() => t.store.savePublicSettings({ agyPlanModel: '-gemini' }), /Invalid Google plan model/)
    const saved = t.store.loadSettings()
    assert.equal(saved.agyPlanModel, 'gemini-4-hydrogen-high')
  } finally { t.cleanup() }
})

test('damaged saved values load as the defaults rather than stopping the app', () => {
  const t = openStore()
  try {
    t.writeRaw({ version: 15, aiProvider: 'agy-plan', agyPlanModel: 'not a model!', agyPlanEffort: 7 })
    const saved = t.store.loadSettings()
    assert.equal(saved.aiProvider, 'agy-plan')
    assert.equal(saved.agyPlanModel, 'gemini-3.8-flash-high')
  } finally { t.cleanup() }
})

test('a version 14 file upgrades, keeping the Claude plan choice and adding the Google plan defaults', () => {
  const t = openStore()
  try {
    t.writeRaw({ version: 14, aiProvider: 'claude-plan', claudePlanModel: 'opus', claudePlanEffort: 'high', claudePlanVision: 'on', localWhisperMode: 'builtin' })
    const saved = t.store.loadSettings()
    assert.equal(saved.aiProvider, 'claude-plan')
    assert.equal(saved.claudePlanModel, 'opus')
    assert.equal(saved.agyPlanModel, 'gemini-3.8-flash-high')
    const raw = t.raw()
    assert.equal(raw.version, 15)
    assert.equal(raw.agyPlanModel, 'gemini-3.8-flash-high')
  } finally { t.cleanup() }
})

test('a job on the Google plan gets the model id with its level, no separate effort, and no OpenRouter key it does not need', () => {
  const t = openStore()
  try {
    t.store.savePublicSettings({ aiProvider: 'agy-plan', agyPlanModel: 'gemini-4-hydrogen-low', transcriptionSource: 'local' })
    t.store.replaceApiKey('openrouterApiKey', 'sk-or-secret')
    const env = t.store.getSettingsForBridge(t.store.loadSettings())
    assert.equal(env.AI_PROVIDER, 'agy-plan')
    assert.equal(env.AGY_PLAN_MODEL, 'gemini-4-hydrogen-low')
    assert.equal('AGY_PLAN_EFFORT' in env, false)
    assert.equal(Object.values(env).includes('sk-or-secret'), false)
  } finally { t.cleanup() }
})

// ---- The shared rules --------------------------------------------------------------

test('the Google plan needs no key, never gets frames, and a test result belongs to one model id', () => {
  assert.equal(aiReady({ aiProvider: 'agy-plan', openrouterConfigured: false, geminiConfigured: false, openaiCompatibleUrl: '', openaiCompatibleModel: '' }), true)
  assert.equal(providerReadsImages({ aiProvider: 'agy-plan', openaiCompatibleVision: 'on', claudePlanVision: 'on' }), false)
  const base = { openaiCompatibleUrl: '', openaiCompatibleModel: '', geminiModel: '' }
  const a = testSubject('agy-plan', { ...base, agyPlanModel: 'gemini-3.8-flash-high' })
  assert.notEqual(a, testSubject('agy-plan', { ...base, agyPlanModel: 'gemini-3.8-flash-low' }))
})

// What `agy models` listed on 2026-11-30 (agy 1.5.20), in its own order.
const LISTED = [
  ['gemini-4-hydrogen-high', 'Gemini 4 Hydrogen (High)'], ['gemini-4-hydrogen-xhigh', 'Gemini 4 Hydrogen (XHigh)'],
  ['gemini-4-hydrogen-medium', 'Gemini 4 Hydrogen (Medium)'], ['gemini-4-hydrogen-low', 'Gemini 4 Hydrogen (Low)'],
  ['gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)'], ['gemini-3.8-flash-medium', 'Gemini 3.8 Flash (Medium)'],
  ['gemini-3.8-flash-low', 'Gemini 3.8 Flash (Low)'], ['claude-sonnet-4-6', 'Claude Sonnet 4.6 (Thinking)'],
  ['claude-opus-4-6-thinking', 'Claude Opus 4.6 (Thinking)'], ['gpt-oss-120b-medium', 'GPT-OSS 120B (Medium)']
].map(([id, label]) => ({ id, label }))

test('agy’s list becomes models and the levels agy offers for each, so Model and Effort never disagree', () => {
  const groups = agyModelGroups(LISTED)
  assert.deepEqual(groups.map((group) => group.label), ['Gemini 4 Hydrogen', 'Gemini 3.8 Flash', 'Claude Sonnet 4.6 (Thinking)', 'Claude Opus 4.6 (Thinking)', 'GPT-OSS 120B'])
  const hydrogen = groups[0]
  assert.deepEqual(hydrogen.options.map((option) => option.level), ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(hydrogen.options.map((option) => option.id), ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh'])
  // A model agy lists without a level has one fixed level; "thinking" is part of its name.
  assert.deepEqual(groups[2].options, [{ level: null, id: 'claude-sonnet-4-6' }])
  assert.deepEqual(groups[3].options, [{ level: null, id: 'claude-opus-4-6-thinking' }])
  assert.deepEqual(groups[4].options, [{ level: 'medium', id: 'gpt-oss-120b-medium' }])
  // Every id saved from the pickers is one agy listed.
  for (const group of groups) for (const option of group.options) assert.ok(LISTED.some((model) => model.id === option.id))
  assert.deepEqual(agyModelParts('gemini-4-hydrogen-xhigh'), { base: 'gemini-4-hydrogen', level: 'xhigh' })
  assert.deepEqual(agyModelParts('claude-opus-4-6-thinking'), { base: 'claude-opus-4-6-thinking', level: null })
})

test('switching model keeps the level when the new model has it, else medium, else the one level it has', () => {
  const groups = agyModelGroups(LISTED)
  assert.equal(agyModelForGroup(groups[1], 'high'), 'gemini-3.8-flash-high')
  assert.equal(agyModelForGroup(groups[1], 'xhigh'), 'gemini-3.8-flash-medium')
  assert.equal(agyModelForGroup(groups[2], 'xhigh'), 'claude-sonnet-4-6')
  assert.equal(agyModelForGroup(groups[0], null), 'gemini-4-hydrogen-medium')
  assert.equal(agyPlanLabel('gemini-4-hydrogen-xhigh'), 'gemini-4-hydrogen · Extra high effort')
  assert.equal(agyPlanLabel('claude-sonnet-4-6'), 'claude-sonnet-4-6')
})

test('agy that is missing or not signed in blocks a job with the fix; a signed-in agy does not', () => {
  assert.match(agyPlanBlock({ installed: false, signedIn: null }), /not installed/)
  assert.match(agyPlanBlock({ installed: true, signedIn: null }), /signed in/)
  assert.equal(agyPlanBlock({ installed: true, signedIn: true }), null)
})

test('a job checks agy first; a Long-form agy run hiding the sign-in does not block it', async () => {
  const status = (fields) => async () => ({ installed: true, version: '1.5.20', signedIn: true, email: null, label: null, models: [], detail: null, checkedAt: '', ...fields })
  assert.match(await agyPlanStartBlock({ last: () => null, check: status({ installed: false, signedIn: null }), busy: () => false }), /not installed/)
  assert.match(await agyPlanStartBlock({ last: () => null, check: status({ signedIn: null }), busy: () => false }), /signed in/)
  assert.equal(await agyPlanStartBlock({ last: () => null, check: status({ signedIn: null }), busy: () => true }), null)
  assert.equal(await agyPlanStartBlock({ last: () => null, check: status({}), busy: () => false }), null)
  // A signed-in check from the last few minutes is reused; an older one is not.
  const recent = { installed: true, signedIn: true, checkedAt: new Date(1_000_000).toISOString() }
  let checked = 0
  const counting = async () => { checked++; return status({ signedIn: null })() }
  assert.equal(await agyPlanStartBlock({ last: () => recent, now: () => 1_000_000 + 60_000, check: counting, busy: () => false }), null)
  assert.equal(checked, 0)
  assert.match(await agyPlanStartBlock({ last: () => recent, now: () => 1_000_000 + 11 * 60_000, check: counting, busy: () => false }), /signed in/)
  assert.equal(checked, 1)
  // A check that fails outright does not stop the job; the job reports a signed-out agy itself.
  assert.equal(await agyPlanStartBlock({ last: () => null, check: async () => { throw new Error('EPERM') }, busy: () => false }), null)
})

// ---- How the engine starts agy -------------------------------------------------------

test('the environment a run gets holds no API key, whatever this process has', () => {
  const secrets = { GEMINI_API_KEY: 'gm', GOOGLE_API_KEY: 'gk', OPENROUTER_API_KEY: 'sk-or', ANTHROPIC_API_KEY: 'sk-ant' }
  const saved = Object.fromEntries(Object.keys(secrets).map((key) => [key, process.env[key]]))
  Object.assign(process.env, secrets)
  try {
    const runner = agyPlanRunner({ command: 'agy.exe', prefixArgs: [], pathValue: 'C:\\bin' }, 'C:\\work')
    assert.deepEqual(runner.command, ['agy.exe'])
    assert.equal(runner.cwd, 'C:\\work')
    assert.equal(runner.env.PATH, 'C:\\bin')
    for (const key of Object.keys(secrets)) assert.equal(key in runner.env, false, key)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('only a job on the Google plan is told how to start agy, from an empty folder of BridgeClip’s own, and where to list its conversations', () => {
  const { dir, cleanup } = tempDir('bridgeclip-agy-plan-')
  try {
    const find = () => ({ command: 'agy.exe', prefixArgs: [], pathValue: '' })
    assert.deepEqual(agyPlanEnvironment('claude-plan', { find, root: dir }), {})
    assert.deepEqual(agyPlanEnvironment('agy-plan', { find: () => null, root: dir }), {})
    const run = path.join(dir, 'library', 'job-1')
    const runner = JSON.parse(agyPlanEnvironment('agy-plan', { find, root: dir, runFolder: run }).AGY_PLAN_RUNNER)
    assert.deepEqual(runner.command, ['agy.exe'])
    assert.equal(runner.cwd, agyPlanWorkspace(dir))
    assert.equal(runner.sessions, path.join(run, AGY_SESSIONS_FILE))
    assert.deepEqual(fs.readdirSync(runner.cwd), [])
    assert.equal('sessions' in JSON.parse(agyPlanEnvironment('agy-plan', { find, root: dir }).AGY_PLAN_RUNNER), false)
  } finally { cleanup() }
})

test('a job’s own conversations are known, so Long-form never counts them as runs outside its pacing', () => {
  const { dir, cleanup } = tempDir('bridgeclip-agy-plan-')
  try {
    const run = path.join(dir, 'job-2')
    fs.mkdirSync(run)
    fs.writeFileSync(path.join(run, AGY_SESSIONS_FILE), `${TWO}\n`)
    // One bundle, so the runner and the list it adds to are the same module, as in the app.
    const both = loadMain("export * from './src/main/agy-plan/runner'; export { clipsAgyConversationIds } from './src/main/agy-plan/sessions'")
    assert.equal(both.clipsAgyConversationIds().has(TWO), false)
    both.agyPlanEnvironment('agy-plan', { find: () => ({ command: 'agy.exe', prefixArgs: [], pathValue: '' }), root: dir, runFolder: run })
    assert.ok(both.clipsAgyConversationIds().has(TWO))
  } finally { cleanup() }
})

// ---- Cleaning up after a job -------------------------------------------------------

test('a job’s list gives only well-formed ids, once each; a list that is not a small plain file gives none', () => {
  const { dir, cleanup } = tempDir('bridgeclip-agy-plan-')
  try {
    fs.writeFileSync(path.join(dir, AGY_SESSIONS_FILE), `${ONE}\n../../etc\n${ONE}\n  ${TWO}  \nnot-an-id\n`)
    assert.deepEqual(sessions.readAgySessionIds(dir), [ONE, TWO])
    const big = path.join(dir, 'big')
    fs.mkdirSync(big)
    fs.writeFileSync(path.join(big, AGY_SESSIONS_FILE), `${ONE}\n`.repeat(20000))
    assert.deepEqual(sessions.readAgySessionIds(big), [])
    const folder = path.join(dir, 'folder')
    fs.mkdirSync(path.join(folder, AGY_SESSIONS_FILE), { recursive: true })
    assert.deepEqual(sessions.readAgySessionIds(folder), [])
    assert.deepEqual(sessions.readAgySessionIds(path.join(dir, 'missing')), [])
  } finally { cleanup() }
})

/** agy's data folder in a test's own temp folder, with what one conversation leaves: brain/<id>/, conversations/<id>.db, presence/<id>.lock. */
function agyData(dir, ids) {
  const data = path.join(dir, 'antigravity-cli')
  for (const id of ids) {
    fs.mkdirSync(path.join(data, 'brain', id, '.system_generated', 'logs'), { recursive: true })
    fs.writeFileSync(path.join(data, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'), '{}')
    fs.mkdirSync(path.join(data, 'conversations'), { recursive: true })
    fs.writeFileSync(path.join(data, 'conversations', `${id}.db`), 'x')
    fs.mkdirSync(path.join(data, 'presence'), { recursive: true })
    fs.writeFileSync(path.join(data, 'presence', `${id}.lock`), '')
  }
  return data
}

function fakeAgy(dir, { stdout = '', exit = 0, wait = 0 } = {}) {
  const record = path.join(dir, 'record.json')
  // agy's own delete is a second program run; it keeps its own record.
  const cleanRecord = path.join(dir, 'record-clean.json')
  const script = path.join(dir, 'fake-agy.js')
  fs.writeFileSync(script, `
    const fs = require('fs')
    let stdin = ''
    const done = () => setTimeout(() => {
      const file = process.argv[2] === 'conversations' ? ${JSON.stringify(cleanRecord)} : ${JSON.stringify(record)}
      fs.writeFileSync(file, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env, stdin }))
      process.stdout.write(${JSON.stringify(stdout)} + '\\n')
      process.exit(${exit})
    }, ${wait})
    if (process.argv[2] === 'conversations') done()
    else { process.stdin.on('data', (chunk) => { stdin += chunk }); process.stdin.on('end', done) }
  `)
  return {
    cli: { command: process.execPath, prefixArgs: [script], pathValue: process.env.PATH },
    record: () => JSON.parse(fs.readFileSync(record, 'utf8')),
    cleanRecord: () => (fs.existsSync(cleanRecord) ? JSON.parse(fs.readFileSync(cleanRecord, 'utf8')) : null)
  }
}

test('deleting a job asks agy to delete exactly its conversations, then removes what agy left of them, and nothing else', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-agy-plan-')
  try {
    const run = path.join(dir, 'run')
    fs.mkdirSync(run)
    fs.writeFileSync(path.join(run, AGY_SESSIONS_FILE), `${ONE}\n${TWO}\n`)
    const data = agyData(dir, [ONE, TWO, OTHER])
    const fake = fakeAgy(dir)
    await sessions.removeAgyRunSessions(run, { cli: fake.cli, data, cwd: dir })
    const clean = fake.cleanRecord()
    assert.deepEqual(clean.argv, ['conversations', 'clean', '--yes', ONE, TWO])
    // From the folder the runs started in, never from the run folder being deleted.
    assert.equal(fs.realpathSync(clean.cwd), fs.realpathSync(dir))
    assert.deepEqual(fs.readdirSync(path.join(data, 'brain')), [OTHER])
    assert.deepEqual(fs.readdirSync(path.join(data, 'conversations')), [`${OTHER}.db`])
    assert.deepEqual(fs.readdirSync(path.join(data, 'presence')), [`${OTHER}.lock`])
  } finally { cleanup() }
})

test('with no agy on this computer, or an agy that fails, the files are still removed and nothing throws', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-agy-plan-')
  try {
    const run = path.join(dir, 'run')
    fs.mkdirSync(run)
    fs.writeFileSync(path.join(run, AGY_SESSIONS_FILE), `${ONE}\n`)
    const data = agyData(dir, [ONE])
    await sessions.removeAgyRunSessions(run, { cli: null, data, cwd: dir })
    assert.deepEqual(fs.readdirSync(path.join(data, 'brain')), [])
    agyData(dir, [ONE])
    await sessions.removeAgyRunSessions(run, { cli: fakeAgy(dir, { exit: 1 }).cli, data, cwd: dir })
    assert.deepEqual(fs.readdirSync(path.join(data, 'conversations')), [])
    // A file where agy's data folder should be: every step fails, quietly.
    const blocked = path.join(dir, 'data-is-a-file')
    fs.writeFileSync(blocked, 'x')
    await sessions.removeAgyRunSessions(run, { cli: null, data: blocked, cwd: dir })
  } finally { cleanup() }
})

test('a job with no list never starts agy', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-agy-plan-')
  try {
    const fake = fakeAgy(dir)
    await sessions.removeAgyRunSessions(dir, { cli: fake.cli, data: path.join(dir, 'data'), cwd: dir })
    assert.equal(fake.cleanRecord(), null)
  } finally { cleanup() }
})

test('a link in place of agy’s brain folder is not followed, so a tampered list cannot reach anything else', { skip: !directoryLinkType && 'links are not available here' }, () => {
  const { dir, cleanup } = tempDir('bridgeclip-agy-plan-')
  try {
    const elsewhere = path.join(dir, 'elsewhere')
    fs.mkdirSync(path.join(elsewhere, ONE), { recursive: true })
    const data = path.join(dir, 'antigravity-cli')
    fs.mkdirSync(data)
    fs.symlinkSync(elsewhere, path.join(data, 'brain'), directoryLinkType)
    assert.equal(sessions.removeAgyConversationFiles([ONE], data), 0)
    assert.ok(fs.existsSync(path.join(elsewhere, ONE)))
  } finally { cleanup() }
})

// ---- One question from the main process ----------------------------------------------

const question = { system: 'Write titles.', prompt: 'A transcript.', schema: SCHEMA, model: 'gemini-3.8-flash-high', timeoutMs: 20000 }
const after = (args, flag) => args[args.indexOf(flag) + 1]

test('a question runs agy in print mode with no tool allowed, the message on stdin, and the chosen model id with no separate effort', () => {
  const args = agyPlanArgs(question)
  assert.equal(args[0], '-p=')
  assert.equal(after(args, '--input-format'), 'stream-json')
  assert.equal(after(args, '--output-format'), 'stream-json')
  assert.equal(after(args, '--model'), 'gemini-3.8-flash-high')
  // agy refuses "--model gemini-4-hydrogen-xhigh --effort low": the level lives in the id alone.
  assert.equal(args.includes('--effort'), false)
  assert.ok(args.includes('--disable-slash-commands'))
  assert.deepEqual(JSON.parse(after(args, '--settings')), { permissions: { allow: [] } })
  assert.deepEqual(JSON.parse(after(args, '--json-schema')), SCHEMA)
  assert.equal(args.includes('--dangerously-skip-permissions'), false)
  assert.deepEqual(JSON.parse(agyPlanMessage(question)), { event: 'user', message: { role: 'user', content: 'Write titles.\n\nA transcript.' } })
})

test('a run’s answer is its response; a cut-off or failed run gives one fixed sentence, never agy’s own words', () => {
  assert.deepEqual(readAgyRun(lines([init(), step(), result({ response: '{"answer":"yes"}\n' })]), ''), { ok: true, content: '{"answer":"yes"}' })
  const partial = readAgyRun(lines([init(), result({ response: '{"ans', finished_reason: 'print_timeout' })]), '')
  assert.equal(partial.ok, false)
  const failure = (error, stderr = '') => readAgyRun(lines([result({ status: 'ERROR', error: `${error} SECRET-PROMPT-ECHO`, finished_reason: 'error' })]), stderr)
  assert.match(failure('RESOURCE_EXHAUSTED: You have exhausted your capacity').message, /usage limit/)
  assert.match(failure('', 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","code":429}').message, /usage limit/)
  assert.match(failure('UNAUTHENTICATED: please sign in').message, /not signed in/)
  assert.match(failure('unknown model "gemini-9"').message, /cannot use this model/)
  assert.match(failure('something else broke').message, /could not answer/)
  assert.match(failure('Post "https://oauth2.googleapis.com/token": dial tcp: lookup oauth2.googleapis.com: no such host').message, /could not answer/)
  assert.match(failure('Request had invalid authentication credentials.').message, /not signed in/)
  assert.match(failure('model request failed', 'AGY_ERROR: {"status":"UNAUTHENTICATED","code":401}').message, /not signed in/)
  assert.match(failure('model request failed', 'AGY_ERROR: {"status":"INTERNAL","code":500,"retryable":true}').message, /could not answer/)
  assert.match(readAgyRun(lines([result({ response: '{"a', finished_reason: 'print_timeout' })]), '').message, /took too long/)
  for (const text of ['RESOURCE_EXHAUSTED', 'UNAUTHENTICATED', 'unknown model', 'something']) {
    const outcome = failure(text)
    assert.match(outcome.message, PROVIDER_MESSAGE_PREFIX)
    assert.equal(outcome.message.includes('SECRET-PROMPT-ECHO'), false)
  }
})

test('a question goes in on stdin from the empty folder, and the answer comes back', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-agy-plan-')
  try {
    const fake = fakeAgy(dir, { stdout: lines([init(), result({ response: '{"answer":"yes"}' })]) })
    const workspace = agyPlanWorkspace(dir)
    const data = agyData(dir, [ONE, OTHER])
    assert.deepEqual(await askAgyPlan(question, { cli: fake.cli, cwd: workspace, cleanup: { data, cwd: workspace } }), { ok: true, content: '{"answer":"yes"}' })
    const record = fake.record()
    assert.equal(fs.realpathSync(record.cwd), fs.realpathSync(workspace))
    assert.equal(JSON.parse(record.stdin).event, 'user')
    assert.equal('GEMINI_API_KEY' in record.env, false)
    // A question belongs to no job, so agy's saved conversation for it is deleted as soon as it answered.
    assert.deepEqual(fake.cleanRecord().argv, ['conversations', 'clean', '--yes', ONE])
    assert.deepEqual(fs.readdirSync(path.join(data, 'brain')), [OTHER])
  } finally { cleanup() }
})

test('a run that takes too long is stopped, and no agy says so', async () => {
  const { dir, cleanup } = tempDir('bridgeclip-agy-plan-')
  try {
    const slow = fakeAgy(dir, { stdout: lines([result({ response: 'late' })]), wait: 20000 })
    const started = Date.now()
    assert.match((await askAgyPlan({ ...question, timeoutMs: 400 }, { cli: slow.cli, cwd: dir })).message, /took too long/)
    assert.ok(Date.now() - started < 10000)
    assert.match((await askAgyPlan(question, { cli: null, cwd: dir })).message, /not installed/)
    assert.match((await askAgyPlan(question, { cli: { command: path.join(dir, 'gone.exe'), prefixArgs: [], pathValue: '' }, cwd: dir })).message, /not installed/)
  } finally { cleanup() }
})

// ---- Titles, captions and Test connection --------------------------------------------

const own = { aiProvider: 'agy-plan', agyPlanModel: 'gemini-4-hydrogen-medium', claudePlanModel: 'sonnet', geminiApiKey: '', geminiModel: '', openaiCompatibleUrl: '', openaiCompatibleApiKey: '', openaiCompatibleModel: '', openaiCompatibleTimeout: '30' }

test('titles and captions are written by the Google plan when it is the provider, on the chosen model id', async () => {
  const target = ownModelTarget(own)
  assert.equal(target.provider, 'agy-plan')
  assert.equal(target.model, 'gemini-4-hydrogen-medium')
  let asked = null
  const answer = await chatJson(target, { messages: [{ role: 'system', content: 'Rules.' }, { role: 'user', content: 'Clip text.' }], schema: SCHEMA, schemaName: 'meta', maxTokens: 100 },
    { askAgyPlan: async (request) => { asked = request; return { ok: true, content: '{"answer":"Title"}' } } })
  assert.deepEqual(answer, { answer: 'Title' })
  assert.equal(asked.system, 'Rules.')
  assert.equal(asked.prompt, 'Clip text.')
  assert.equal('effort' in asked, false)
  assert.equal(asked.model, 'gemini-4-hydrogen-medium')
  await assert.rejects(chatJson(target, { messages: [{ role: 'user', content: 'x' }], schema: SCHEMA, schemaName: 'meta', maxTokens: 10 },
    { askAgyPlan: async () => ({ ok: false, message: 'Your Google plan reached its usage limit. Try again after it resets.' }) }),
  (error) => error instanceof ProviderError && PROVIDER_MESSAGE_PREFIX.test(error.message))
})

const signedIn = { installed: true, version: '1.5.20', signedIn: true, email: 'me@example.com', label: 'Account A', checkedAt: '', detail: null,
  models: [{ id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' }, { id: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' }] }
const saved = { agyPlanModel: 'gemini-4-hydrogen-medium', openaiCompatibleUrl: '', openaiCompatibleModel: '', geminiModel: '' }

test('Test connection checks agy, its sign-in, the model among agy’s own, and a JSON answer on that exact model', async () => {
  let asked = null
  const outcome = await testAiProvider('agy-plan', saved, {
    agyStatus: async () => signedIn,
    askAgyPlan: async (request) => { asked = request; return { ok: true, content: '{"ok":true,"word":"clip"}' } }
  })
  assert.equal(outcome.ok, true)
  assert.deepEqual(states(outcome), { server: 'ok', key: 'ok', model: 'ok', json: 'ok', images: 'skipped' })
  assert.deepEqual(outcome.models, ['gemini-3.8-flash-high', 'gemini-4-hydrogen-medium'])
  assert.equal(asked.model, 'gemini-4-hydrogen-medium')
  // No lower effort for the test: agy refuses an effort that disagrees with the model id (the bug seen on 2026-11-30).
  assert.equal('effort' in asked, false)
  assert.equal(outcome.subject, testSubject('agy-plan', saved))
  assert.equal(JSON.stringify(outcome).includes('me@example.com'), false)
})

test('Test connection stops at the first thing that is missing, before asking anything', async () => {
  const never = async () => { throw new Error('must not ask') }
  const missing = await testAiProvider('agy-plan', saved, { agyStatus: async () => ({ ...signedIn, installed: false, signedIn: null }), askAgyPlan: never })
  assert.deepEqual(states(missing), { server: 'failed' })
  const out = await testAiProvider('agy-plan', saved, { agyStatus: async () => ({ ...signedIn, signedIn: null, detail: 'agy did not list its models, so its sign-in could not be read. It may be signed out or offline.' }), askAgyPlan: never })
  assert.deepEqual(states(out), { server: 'ok', key: 'failed' })
  assert.match(out.message, /signed out or offline/)
  const unlisted = await testAiProvider('agy-plan', { ...saved, agyPlanModel: 'gemini-9-ultra' }, { agyStatus: async () => signedIn, askAgyPlan: never })
  assert.equal(states(unlisted).model, 'failed')
  assert.match(unlisted.message, /gemini-9-ultra/)
})

test('Test connection fails a model that answers without JSON, and shows why one did not answer', async () => {
  const prose = await testAiProvider('agy-plan', saved, { agyStatus: async () => signedIn, askAgyPlan: async () => ({ ok: true, content: 'Sure! Here you go.' }) })
  assert.equal(prose.ok, false)
  assert.equal(states(prose).json, 'failed')
  const limited = await testAiProvider('agy-plan', saved, { agyStatus: async () => signedIn, askAgyPlan: async () => ({ ok: false, message: 'Your Google plan reached its usage limit. Try again after it resets.' }) })
  assert.match(limited.message, /usage limit/)
})
