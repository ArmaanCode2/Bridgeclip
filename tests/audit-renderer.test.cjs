// Renderer security regressions: untrusted data (saved run files, LLM titles,
// Zernio responses, pasted links) must never reach a dangerous sink in the
// sandboxed renderer. Run with: node --test tests/audit-renderer.test.cjs
const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const { buildSync } = require('esbuild')
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')

const bundled = buildSync({
  stdin: {
    contents: `export { localFileUrl, youtubeId, sourceLabel, errorMessage } from './src/renderer/lib/utils';
      export { clipFilePath } from './src/renderer/lib/thumbnails';
      export { SourcePicker, chooseLocalVideo } from './src/renderer/components/SourcePicker';
      export { ClipList } from './src/renderer/components/ClipList';
      export { PostsPage } from './src/renderer/pages/PostsPage';
      export { AccountsPage } from './src/renderer/pages/AccountsPage';
      export { SettingsPage } from './src/renderer/pages/SettingsPage';
      export { ApiKeyInput } from './src/renderer/components/ApiKeyInput';
      export { JobFailure } from './src/renderer/components/JobProgress';
      export { ClaudeCard } from './src/renderer/longform/ClaudeCard';
      export { openOrTell } from './src/renderer/lib/open-or-tell';
      export { FreesoundSection } from './src/renderer/longform/FreesoundSection';
      export { SettingsLoadError, UnreadableKeysNotice } from './src/renderer/components/SettingsRecovery';
      export { AutomationAccountChips } from './src/renderer/components/AutomationAccountChips';
      export { PhaseRow, approveBlock } from './src/renderer/longform/PhaseRow';
      export { ModelRow } from './src/renderer/components/WhisperModelsPanel';
      export { canDeleteRun } from './src/renderer/pages/JobsPage';
      export { restartRequestFor } from './src/renderer/components/Updates';
      export { usePostsStore } from './src/renderer/store/use-posts-store';
      export { useAccountsStore } from './src/renderer/store/use-accounts-store';
      export { useSettingsStore } from './src/renderer/store/use-settings-store';
      export { parseJobOutput } from './src/shared/job-output';
      export { formatScheduled } from './src/renderer/components/PostDialog';
      export { postSendingStage } from './src/renderer/lib/post-progress';
      export { rebaseDraft, changedElsewhere, withEnabled } from './src/renderer/lib/automation-draft';
      export { registerUnsavedWork, unsavedKinds, saveAllUnsavedWork, unsavedProblems } from './src/renderer/lib/unsaved-work';
      export { keptDraft, showDraft } from './src/renderer/lib/kept-drafts';
      export { keyDrafts, keyDraftState, showKeyDrafts } from './src/renderer/lib/kept-key-drafts';
      export { SettingDraft } from './src/renderer/lib/setting-draft';
      export { checkEndpointUrl } from './src/shared/providers';
      export { createKeyDrafts } from './src/renderer/lib/api-key-drafts';
      export { OutputStorage } from './src/renderer/components/OutputStorage';
      export { ApprovalCard, UserMessage, AssistantReply } from './src/renderer/components/assistant/MessageView';
      export { AssistantMarkdown } from './src/renderer/components/assistant/AssistantMarkdown';
      export { modalOpen, isTopDialog, keyIsFor } from './src/renderer/lib/navigation';
      export { modelOptions } from './src/renderer/longform/StyleWorkspace';
      export { useAssistantStore } from './src/renderer/store/use-assistant-store';
      export { AssistantSettings } from './src/renderer/components/assistant/AssistantSettings';
      export { DeleteResultView } from './src/renderer/longform/DeleteVideoDialog';
      export { answerFor } from './src/renderer/longform/apply-preview';
      export { useJobStartStore } from './src/renderer/store/use-job-start-store';
      export { chosenProvider, providerProblem } from './src/renderer/store/use-assistant-store';
      export { playFile } from './src/renderer/longform/look-shared';
      export { LibraryPage } from './src/renderer/pages/LibraryPage';
      export { useJobStore } from './src/renderer/store/use-job-store';
      export { AgyCard } from './src/renderer/longform/AgyCard';
      export { useLongformStore } from './src/renderer/longform/use-longform-store';
      export { VideoDetailView } from './src/renderer/longform/VideoDetailView';
      export { useVideosStore } from './src/renderer/longform/use-videos-store';
      export { PageErrorBoundary } from './src/renderer/components/PageErrorBoundary';`,
    resolveDir: path.resolve(__dirname, '..'),
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  loader: { '.svg': 'dataurl', '.css': 'empty' },
  define: { __APP_VERSION__: JSON.stringify(require('../package.json').version) },
  jsx: 'automatic',
  write: false
}).outputFiles[0].text

// Static rendering never runs effects, so the IPC surface only has to exist.
const calls = []
const record = (name) => (...args) => { calls.push([name, ...args]); return new Promise(() => {}) }
globalThis.window = {
  bridgeclip: {
    settings: { load: record('settings.load'), save: record('settings.save'), replaceApiKey: record('settings.replaceApiKey') },
    shell: { openPath: record('shell.openPath'), showItemInFolder: record('shell.showItemInFolder') },
    thumbnails: { generate: record('thumbnails.generate') },
    zernio: { posts: { open: record('posts.open'), probe: record('posts.probe') }, onConnectResult: () => () => {}, onReset: () => () => {} },
    system: { isPackaged: record('system.isPackaged') }
  }
}
const mod = { exports: {} }
new Function('module', 'exports', 'require', bundled)(mod, mod.exports, require)
const {
  localFileUrl, youtubeId, sourceLabel, errorMessage, clipFilePath, SourcePicker, chooseLocalVideo, ClipList, PostsPage, AccountsPage, SettingsPage,
  SettingsLoadError, UnreadableKeysNotice, AutomationAccountChips, PhaseRow, approveBlock, ModelRow, canDeleteRun, restartRequestFor,
  usePostsStore, useAccountsStore, useSettingsStore, parseJobOutput, formatScheduled, postSendingStage, rebaseDraft, changedElsewhere, withEnabled,
  registerUnsavedWork, unsavedKinds, saveAllUnsavedWork, unsavedProblems, keptDraft, showDraft, keyDrafts, keyDraftState, showKeyDrafts, checkEndpointUrl, SettingDraft, createKeyDrafts, OutputStorage, ApprovalCard, modalOpen, isTopDialog, keyIsFor, modelOptions, useAssistantStore, AssistantSettings, DeleteResultView, playFile, LibraryPage, useJobStore,
  UserMessage, AssistantReply, AssistantMarkdown, AgyCard, useLongformStore, VideoDetailView, useVideosStore, PageErrorBoundary
} = mod.exports

const HOSTILE_TEXT = '<img src=x onerror=alert(1)>"onmouseover="alert(2)'
const HOSTILE_SCRIPT = '</span><script>alert(3)</script>'

/**
 * Static rendering asks stores for their *server* snapshot, which zustand v5
 * wires to the store's initial state, so `setState` would be invisible. For
 * these renders the current state is the one under test.
 */
function render(element) {
  const original = React.useSyncExternalStore
  React.useSyncExternalStore = (_subscribe, getSnapshot) => getSnapshot()
  try {
    return renderToStaticMarkup(element)
  } finally {
    React.useSyncExternalStore = original
  }
}

/**
 * Renders once and returns the props of every element whose props pass `pick`, so a test can call a
 * component's real handlers. Static rendering has no events: a handler's effect on a store or a
 * callback can be asserted, not what the component would show next.
 */
function capture(element, pick) {
  const runtime = require('react/jsx-runtime')
  const { jsx, jsxs } = runtime
  const found = []
  const wrap = (real) => (type, props, key) => { if (props && pick(props, type)) found.push(props); return real(type, props, key) }
  runtime.jsx = wrap(jsx)
  runtime.jsxs = wrap(jsxs)
  try {
    return { html: render(element), found }
  } finally {
    runtime.jsx = jsx
    runtime.jsxs = jsxs
  }
}

function unescapeAttr(value) {
  return value.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

/** Every element React emitted, with its attributes. React always quotes values and escapes `<>"&` in them. */
function tags(html) {
  return [...html.matchAll(/<([a-zA-Z][\w-]*)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*\/?>/g)].map((match) => ({
    name: match[1].toLowerCase(),
    attrs: new Map([...match[2].matchAll(/\s+([^\s=>/]+)(?:="([^"]*)")?/g)].map((attr) => [attr[1].toLowerCase(), unescapeAttr(attr[2] ?? '')]))
  }))
}

function attributes(html, name) {
  return tags(html).filter((tag) => tag.attrs.has(name)).map((tag) => tag.attrs.get(name))
}

const FORBIDDEN_TAGS = new Set(['script', 'iframe', 'object', 'embed', 'a', 'form', 'base', 'meta', 'style'])
const URL_ATTRS = new Set(['src', 'srcset', 'poster', 'href', 'action', 'formaction', 'data', 'xlink:href'])
/** Media may come from the main process's local-file protocol, the YouTube thumbnail host, or bundled brand SVGs. */
const ALLOWED_URL = /^(local-file:\/\/media\/[^/?#:\\]*$|https:\/\/i\.ytimg\.com\/|data:image\/svg\+xml)/

/** Hostile strings must end up as text: no injected elements, handlers or URLs anywhere in the markup. */
function assertEscaped(html) {
  assert.doesNotMatch(html, /<script/i, 'script tags must be escaped')
  for (const { name, attrs } of tags(html)) {
    assert.ok(!FORBIDDEN_TAGS.has(name), `no <${name}> element may be rendered`)
    // React's static renderer adds an SSR-only preload hint per <img src>; nothing else may carry a URL attribute.
    if (name === 'link') assert.equal(attrs.get('rel'), 'preload', 'only React preload hints')
    for (const [attr, value] of attrs) {
      assert.doesNotMatch(attr, /^on/, `no inline event handler (${attr})`)
      if (URL_ATTRS.has(attr)) {
        assert.match(value, ALLOWED_URL, `<${name} ${attr}> must be local-file://media/ or the YouTube thumbnail host: ${value}`)
        if (value.startsWith('https://')) assert.equal(new URL(value).hostname, 'i.ytimg.com')
      }
    }
  }
}

test('the escape checks themselves reject injected anchors, handlers, scripts and remote media', () => {
  assert.throws(() => assertEscaped('<p><a href="javascript:alert(1)">x</a></p>'), /no <a> element/)
  assert.throws(() => assertEscaped('<button onclick="alert(1)">x</button>'), /no inline event handler/)
  assert.throws(() => assertEscaped('<div><script>alert(1)</script></div>'), /script tags/)
  assert.throws(() => assertEscaped('<img src="https://evil.example/x.png"/>'), /must be local-file/)
  assert.throws(() => assertEscaped('<video src="javascript:alert(1)"></video>'), /must be local-file/)
  assert.throws(() => assertEscaped('<video src="local-file://media/%2Fclips%2Fa.mp4" poster="file:///etc/passwd"></video>'), /must be local-file/)
  assert.throws(() => assertEscaped('<link rel="stylesheet" href="https://evil.example/x.css"/>'), /preload/)
  assertEscaped('<p title="&lt;img src=x onerror=alert(1)&gt;">&lt;script&gt;x&lt;/script&gt; onerror=y</p><img src="local-file://media/%2Fa.jpg"/>')
})

test('local-file URLs percent-encode the whole path, so a run file cannot smuggle a scheme, query or fragment', () => {
  assert.equal(localFileUrl('/clips/run/clip 1.mp4'), 'local-file://media/%2Fclips%2Frun%2Fclip%201.mp4')
  assert.equal(localFileUrl('javascript:alert(1)'), 'local-file://media/javascript%3Aalert(1)')
  assert.equal(localFileUrl('/a/b?x=1#frag'), 'local-file://media/%2Fa%2Fb%3Fx%3D1%23frag')
  for (const hostile of ['javascript:alert(1)', 'file:///etc/passwd', 'https://evil.example/x', 'C:\\Windows\\..\\evil']) {
    const url = localFileUrl(hostile)
    assert.ok(url.startsWith('local-file://media/'), url)
    assert.doesNotMatch(url.slice('local-file://media/'.length), /[/?#:\\]/, 'every reserved character is encoded')
  }
})

test('clip paths from run files only drop the file:// prefix and are never decoded', () => {
  assert.equal(clipFilePath('file:///clips/run/clip.mp4'), '/clips/run/clip.mp4')
  assert.equal(clipFilePath('/clips/run/clip.mp4'), '/clips/run/clip.mp4')
  // A Windows path in the standard three-slash form (BUG-062); two slashes is how the engine writes it.
  assert.equal(clipFilePath('file:///C:/a/b.mp4'), 'C:/a/b.mp4')
  assert.equal(clipFilePath('file:///d:\\a\\b.mp4'), 'd:\\a\\b.mp4')
  assert.equal(clipFilePath('file://C:\\a\\100%20.mp4'), 'C:\\a\\100%20.mp4')
  assert.equal(clipFilePath('file:///clips/%2e%2e/secret.mp4'), '/clips/%2e%2e/secret.mp4')
  assert.equal(clipFilePath('https://evil.example/clip.mp4'), 'https://evil.example/clip.mp4')
})

test('the renderer settings state never retains raw API keys, even if the main process returned them', async () => {
  const leak = { openrouterApiKey: 'sk-or-SECRET', zernioApiKey: 'sk_SECRET' }
  const settings = { openrouterConfigured: true, zernioConfigured: true, outputDirectory: '/clips', pythonPath: 'python3', customVocabulary: '', ...leak }
  window.bridgeclip.settings.load = async () => settings
  window.bridgeclip.settings.save = async () => settings
  window.bridgeclip.settings.replaceApiKey = async () => settings
  await useSettingsStore.getState().load()
  await useSettingsStore.getState().save({ customVocabulary: 'x' })
  await useSettingsStore.getState().replaceApiKey('openrouterApiKey', 'sk-or-typed')
  const state = JSON.stringify(useSettingsStore.getState())
  assert.doesNotMatch(state, /SECRET|sk-or-typed/, 'state holds configured flags only')
  assert.equal(useSettingsStore.getState().openrouterConfigured, true)
})

test('the settings page shows a configured key as a masked, empty field rather than the stored value', () => {
  useSettingsStore.setState({ openrouterConfigured: true, zernioConfigured: true, loaded: true, outputDirectory: '/clips' })
  const html = render(React.createElement(SettingsPage))
  assert.match(html, /Saved securely\. Paste a new key to replace\./)
  assert.doesNotMatch(html, /sk-or-|sk_SECRET|SECRET/)
  const inputs = [...html.matchAll(/<input[^>]*>/g)].map((match) => match[0]).filter((input) => /type="password"/.test(input))
  assert.equal(inputs.length, 2, 'both key inputs are password fields until the user reveals their own draft')
  for (const input of inputs) assert.match(input, /value=""/)
  assertEscaped(html)
})

test('a pasted YouTube link only ever loads its thumbnail from i.ytimg.com, whatever the video id contains', () => {
  const links = [
    `https://www.youtube.com/watch?v=${encodeURIComponent('abc"><img src=x onerror=alert(1)>')}`,
    'https://www.youtube.com/watch?v=..%2F..%2Fevil.example%2Fx',
    'https://www.youtube.com/watch?v=%2F%2Fevil.example%2Fx',
    'https://youtu.be/abc@evil.example',
    'https://www.youtube.com/shorts/abc%3Fx%23y'
  ]
  for (const link of links) {
    assert.ok(youtubeId(link), link)
    const html = render(React.createElement(SourcePicker, { value: link, onChange() {} }))
    const sources = attributes(html, 'src')
    assert.equal(sources.length, 1, `one thumbnail for ${link}`)
    const url = new URL(sources[0])
    assert.equal(url.protocol, 'https:')
    assert.equal(url.hostname, 'i.ytimg.com')
    assertEscaped(html)
  }
})

test('a non-YouTube link renders no remote media at all, and a local source only a local-file://media/ video', () => {
  const remote = render(React.createElement(SourcePicker, { value: 'https://cdn.example/video.mp4?cb=<img src=x onerror=alert(1)>', onChange() {} }))
  assert.deepEqual(attributes(remote, 'src'), [])
  assertEscaped(remote)

  const local = render(React.createElement(SourcePicker, { value: 'javascript:alert(1)', onChange() {} }))
  assert.deepEqual(attributes(local, 'src'), ['local-file://media/javascript%3Aalert(1)'])
  assertEscaped(local)
})

test('a hostile saved run renders escaped titles and never an anchor, script or javascript: URL', () => {
  const output = parseJobOutput({
    job_id: 'job',
    source_video_title: `Title ${HOSTILE_TEXT}${HOSTILE_SCRIPT}`,
    clips: [
      { clip_index: 0, s3_url: 'javascript:alert(1)', duration_ms: 1000, start_time_ms: 0, end_time_ms: 1000, virality_score: 0.9, summary: HOSTILE_TEXT, tags: [HOSTILE_SCRIPT] },
      { clip_index: 1, s3_url: 'file:///clips/run/<script>alert(1)</script>.mp4', duration_ms: 1000, start_time_ms: 0, end_time_ms: 1000, virality_score: 0.5, summary: HOSTILE_SCRIPT, tags: [] }
    ],
    metrics: { api_costs: { total_estimated_cost_usd: 0.01, planning: { model: HOSTILE_SCRIPT, estimated_cost_usd: 0.01 } } }
  })
  assert.ok(output)
  const html = render(React.createElement(ClipList, { output, outputDir: '/clips/run' }))
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
  assert.match(html, /&lt;script&gt;alert\(3\)&lt;\/script&gt;/)
  assertEscaped(html)
  assert.equal(calls.filter(([name]) => name.startsWith('shell.')).length, 0, 'rendering opens nothing')
})

test('post links and Zernio error text render as escaped text and open only through the main process', () => {
  const post = {
    id: 'post1',
    clipPath: '/clips/run/clip.mp4',
    clipTitle: HOSTILE_TEXT,
    targets: [
      { platform: 'tiktok', accountId: 'a1', handle: `@${HOSTILE_SCRIPT}`, status: 'published', error: null, url: 'javascript:alert(1)', inbox: false },
      { platform: `constructor${HOSTILE_TEXT}`, accountId: 'a2', handle: null, status: 'failed', error: `Zernio said ${HOSTILE_SCRIPT}`, url: 'https://evil.example/"onclick="alert(1)', inbox: false }
    ],
    scheduledFor: null, timezone: null, status: 'partial', error: HOSTILE_SCRIPT,
    createdAt: '2026-09-24T10:00:00.000Z', uploadedAt: '2026-09-24T10:00:00.000Z', refreshedAt: null
  }
  useSettingsStore.setState({ zernioConfigured: true })
  usePostsStore.setState({ posts: [post], loaded: true, error: HOSTILE_SCRIPT })
  const html = render(React.createElement(PostsPage, { onNavigate() {} }))
  assert.equal([...html.matchAll(/title="Open on /g)].length, 2, 'each target with a link gets an open button')
  assert.match(html, /Zernio said &lt;\/span&gt;&lt;script&gt;/)
  assertEscaped(html)
  assert.deepEqual(attributes(html, 'src'), [], 'no remote images: thumbnails come from the main process later')
})

test('hostile Zernio account data (names, platforms, error text) renders escaped and without crashing', () => {
  const account = (id, platform, extra = {}) => ({
    id, platform, username: HOSTILE_TEXT, displayName: HOSTILE_SCRIPT, profileId: 'p1', isActive: true, health: 'warning',
    needsReconnect: false, issue: `Issue ${HOSTILE_SCRIPT}`, ...extra
  })
  useSettingsStore.setState({ zernioConfigured: true })
  useAccountsStore.setState({
    profiles: [{ id: 'p1', name: `Profile ${HOSTILE_TEXT}`, isDefault: true }],
    accounts: [account('a1', 'tiktok'), account('a2', 'constructor'), account('a3', '__proto__', { needsReconnect: true })],
    profileId: 'p1', syncedAt: Date.now(), loaded: true, loading: false,
    error: { message: `Zernio error ${HOSTILE_SCRIPT}`, kind: 'other' },
    notice: { tone: 'danger', text: `Notice ${HOSTILE_SCRIPT}`, action: 'billing' }
  })
  const html = render(React.createElement(AccountsPage, { onNavigate() {} }))
  assert.match(html, /Notice &lt;\/span&gt;&lt;script&gt;/)
  assert.match(html, /Zernio error &lt;\/span&gt;/)
  assertEscaped(html)
  assert.deepEqual(attributes(html, 'src'), [], 'account tiles never load remote avatars')
})

test('source labels and IPC error messages are plain text derived from the URL parser', () => {
  assert.equal(sourceLabel(`https://www.youtube.com/watch?v=${encodeURIComponent('<b>x</b>')}`), 'youtube.com/watch?v=%3Cb%3Ex%3C%2Fb%3E')
  assert.equal(errorMessage(new Error(`Error invoking remote method 'shell:openPath': Error: ${HOSTILE_SCRIPT}`)), HOSTILE_SCRIPT)
  assert.equal(errorMessage({ toString: () => 'evil' }, 'fallback'), 'fallback')
})

test('a settings file that cannot be loaded shows the reason, the file and a way out (BUG-009)', () => {
  const problem = { path: 'C:\\Users\\me\\AppData\\Roaming\\BridgeClip\\settings.json', problem: 'BridgeClip’s settings file is damaged: it is not valid JSON.' }
  const html = render(React.createElement(SettingsLoadError, { problem, onRetry: () => {}, onShowFile: () => {}, onSetAside: async () => {} }))
  assert.match(html, /not valid JSON/)
  assert.match(html, /AppData\\Roaming\\BridgeClip\\settings\.json/)
  assert.match(html, />Retry</)
  assert.match(html, />Show in folder</)
  assert.match(html, /Start with default settings…/, 'starting over asks first')
  assert.doesNotMatch(html, /Please try again/)
  assertEscaped(html)

  const unknown = render(React.createElement(SettingsLoadError, { problem: null, onRetry: () => {}, onShowFile: () => {}, onSetAside: async () => {} }))
  assert.match(unknown, />Retry</)
  assert.doesNotMatch(unknown, /Start with default settings/, 'no reset without a known problem')
})

test('keys this computer could not decrypt are named, with a way to enter them again or forget them (BUG-009)', () => {
  const props = { onOpenSettings: () => {}, onForget: async () => {} }
  const html = render(React.createElement(UnreadableKeysNotice, { keys: ['OpenRouter', 'Zernio'], ...props }))
  assert.match(html, /couldn’t be read on this computer: OpenRouter, Zernio/)
  assert.match(html, /Settings → AI &amp; transcription/, 'names the section the keys are in')
  assert.match(html, />Open settings</)
  assert.match(html, />Forget…</, 'forgetting asks first')
  assert.equal(render(React.createElement(UnreadableKeysNotice, { keys: [], ...props })), '')
})

test('an automation account that needs reconnecting or was disconnected can be removed from its chip (BUG-018)', () => {
  const account = (id, platform, health = {}) => ({ id, platform, username: id, displayName: null, profileId: 'profile-1', isActive: true, health: 'healthy', needsReconnect: false, issue: null, canPost: true, ...health })
  const connected = [
    account('ok-yt', 'youtube'),
    account('broken-ig', 'instagram', { needsReconnect: true, canPost: false }),
    account('broken-fb', 'facebook', { needsReconnect: true, canPost: false })
  ]
  // Selected: the healthy one, the broken Instagram, and a Threads account Zernio no longer lists.
  const selected = [{ accountId: 'ok-yt', platform: 'youtube' }, { accountId: 'broken-ig', platform: 'instagram' }, { accountId: 'gone-th', platform: 'threads' }]
  const props = { connected, selected, accountsLoaded: true, accountsError: false, onChange: () => {} }
  const html = render(React.createElement(AutomationAccountChips, props))
  const chip = (label) => [...html.matchAll(/<button[^>]*>/g)].map((match) => match[0]).find((tag) => tag.includes(label))
  assert.ok(chip('@broken-ig'), 'the broken selected account is shown')
  assert.doesNotMatch(chip('@broken-ig'), /disabled/, 'and can be clicked to remove it')
  assert.match(chip('@broken-ig'), /aria-checked="true"/)
  assert.match(chip('@broken-ig'), /reconnect/i)
  assert.match(chip('@broken-fb'), /disabled/, 'a broken account that is not selected cannot be added')
  assert.ok(chip('no longer in this profile'), 'a disconnected selected account still has a chip')
  assert.doesNotMatch(chip('no longer in this profile'), /disabled/)
  assert.match(html, /Threads account/)
  assert.match(html, /Not connected/)
  assert.doesNotMatch(html, /No supported accounts/, 'no line contradicting the chips')

  const loading = render(React.createElement(AutomationAccountChips, { ...props, connected: [], accountsLoaded: false }))
  assert.doesNotMatch(loading, /Not connected/, 'nothing is called disconnected before the accounts have loaded')
  const failed = render(React.createElement(AutomationAccountChips, { ...props, connected: [], accountsError: true }))
  assert.match(failed, /Status unknown/, 'after a failed refresh, saved accounts can still be taken out')
  assert.doesNotMatch(failed, /Not connected/)

  const overLimit = render(React.createElement(AutomationAccountChips, { ...props, connected: [account('busy-yt', 'youtube', { overLimit: true })], selected: [{ accountId: 'busy-yt', platform: 'youtube' }] }))
  assert.match(overLimit, /Over limit/, 'the label names why it can’t post')
  assert.doesNotMatch(overLimit, />Reconnect</)
})

/** A Long-form phase row as the video page shows it. */
function phaseRow(status, fields = {}, waits = undefined, others = []) {
  const phase = {
    id: 'storyboard', kind: 'storyboard', label: 'Storyboard', chapter: null, status, needs: [], approval: 'storyboard', approved: false,
    outOfDate: false, kept: false, oldInputs: [], tasks: ['storyboard'], choices: {}, slot: 'claude', startedAt: '2026-11-21T10:00:00.000Z', ranBefore: true, finishedAt: null, tokens: null,
    reason: null, resumeAfter: null, canContinue: true, canKeep: false, note: null, renderPending: false, fixRun: false, oldSources: null, fixes: [], costHint: '', progress: null,
    ...fields
  }
  const video = { id: 'video-1', title: 'Test', style: 'default', newStyle: false, autonomous: false, youtube: false, models: {}, phases: [phase, ...others], accounts: {} }
  const { html, found } = capture(React.createElement(PhaseRow, { video, phase, primary: true, waits, onOpenStyle: () => {} }), (props) => typeof props.onClick === 'function')
  return { html, buttons: found, has: (label) => new RegExp(`<button[^>]*>(?:(?!</button>).)*${label}(?:(?!</button>).)*</button>`).test(html) }
}

test('a queued phase says what it waits for, and only while it is queued', () => {
  const why = 'Waits for one of the five Claude phases running now.'
  assert.ok(phaseRow('queued', {}, why).html.includes(why))
  assert.ok(!phaseRow('running', {}, why).html.includes(why))
  assert.ok(!phaseRow('queued').html.includes('Waits for'))
})

test('a step stopped by another step offers that step’s Redo, and asks before it starts', () => {
  const voice = { id: 'voice', kind: 'voice', label: 'Voice', status: 'done' }
  const row = phaseRow('blocked', { id: 'review', kind: 'review', label: 'Review', approval: 'final', fixes: [{ phaseId: 'voice', lines: ['voice: p02 opens with a stray sound'], blocks: true }] }, undefined, [voice])
  assert.ok(row.has('Redo Voice'))
  assert.match(row.html, /The fix is in Voice/)
  assert.match(row.html, /become out of date. Redo those next, then run Review again/)
  const before = calls.length
  window.bridgeclip.longform = { startPhase: record('startPhase') }
  try {
    row.buttons.filter((props) => [props.children].flat().join('') === 'Redo Voice').forEach((props) => props.onClick())
  } finally { delete window.bridgeclip.longform }
  assert.equal(calls.length, before, 'one click never starts it: it clears approvals')
  assert.ok(!phaseRow('blocked').html.includes('The fix is in'))
})

test('an out-of-date step offers Keep as it is, and holds the steps made from it (BUG-201)', () => {
  const voice = { id: 'voice', kind: 'voice', label: 'Voice', status: 'done', outOfDate: true }
  const disabled = (row, label) => {
    const button = [...row.html.matchAll(/<button[^>]*>(?:(?!<\/button>).)*<\/button>/g)].map((match) => match[0]).find((entry) => new RegExp(`>${label}<`).test(entry))
    assert.ok(button, `${label} is shown`)
    return /\sdisabled=""/.test(button.match(/<button[^>]*>/)[0])
  }
  const next = phaseRow('ready', { id: 'sound', kind: 'sound', label: 'Sound', approval: null, oldInputs: ['voice'] }, undefined, [voice])
  assert.match(next.html, /Waits: Voice is out of date\. Redo it first, or choose Keep as it is\./)
  assert.ok(disabled(next, 'Start'))
  // Unfinished work can't be kept, and nor can the final video: only what really helps is named.
  const held = (step) => phaseRow('ready', { id: 'sound', kind: 'sound', label: 'Sound', approval: null, oldInputs: [step.id] }, undefined, [step]).html
  assert.match(held({ ...voice, status: 'interrupted' }), /Voice is out of date\. Finish it first, with Continue or by starting over\./)
  assert.match(held({ id: 'review', kind: 'review', label: 'Review', status: 'done', outOfDate: true }), /Review is out of date\. Run Review again first\./)
  assert.ok(disabled(phaseRow('interrupted', { oldInputs: ['voice'] }, undefined, [voice]), 'Continue'))
  // Being made again now: it is only waited for.
  assert.ok(!disabled(phaseRow('ready', { oldInputs: ['voice'] }, undefined, [{ ...voice, status: 'running' }]), 'Start'))
  assert.ok(!disabled(phaseRow('ready', {}, undefined, [voice]), 'Start'))
  const old = phaseRow('done', { id: 'voice', kind: 'voice', label: 'Voice', approval: null, outOfDate: true })
  assert.ok(old.has('Keep as it is'))
  assert.ok(!phaseRow('done').has('Keep as it is'))
  // The final video is made again, never kept.
  assert.ok(!phaseRow('done', { id: 'review', kind: 'review', label: 'Review', approval: 'final', outOfDate: true }).has('Keep as it is'))
})

test('a blocked, interrupted or paused phase can be started over, not only continued (BUG-021)', () => {
  for (const status of ['blocked', 'interrupted', 'paused']) {
    const row = phaseRow(status)
    assert.ok(row.has('Continue'), `${status}: Continue`)
    assert.ok(row.has('Start over'), `${status}: Start over`)
  }
  for (const status of ['ready', 'running', 'done', 'locked']) assert.ok(!phaseRow(status).has('Start over'), `${status}: no Start over`)
  // Voice keeps every paragraph that passed either way, so it has only Continue.
  assert.ok(!phaseRow('interrupted', { id: 'voice', kind: 'voice', label: 'Voice', approval: null, tasks: ['voice'] }).has('Start over'))
  // A chapter is redone from its Chapter view, where its note and a stopped review fix run are handled.
  const chapter = phaseRow('interrupted', { id: 'ch01', kind: 'chapter', label: 'Chapter 1', chapter: 'ch01', approval: null, tasks: ['animate'], fixRun: true })
  assert.ok(chapter.has('Continue'))
  assert.ok(!chapter.has('Start over'))
})

test('a step that waits for a limit’s reset can be stopped; one paused without a time can’t (BUG-219)', () => {
  const waiting = phaseRow('paused', { resumeAfter: '2026-11-21T15:00:00.000Z' })
  assert.ok(waiting.has('Stop'))
  assert.ok(waiting.has('Continue'))
  assert.ok(!phaseRow('paused').has('Stop'))
  assert.ok(!phaseRow('blocked').has('Stop'))
})

test('a phase waiting for approval can be redone as well as approved (BUG-102)', () => {
  const row = phaseRow('waiting-approval')
  assert.ok(row.has('Approve'))
  assert.ok(row.has('Redo'))
})

test('the final video can’t be approved from the row while Review is out of date; Redo is offered instead (BUG-024)', () => {
  const review = { id: 'review', kind: 'review', label: 'Review', approval: 'final', tasks: ['review'] }
  const stale = phaseRow('waiting-approval', { ...review, outOfDate: true })
  const approve = [...stale.html.matchAll(/<button[^>]*>(?:(?!<\/button>).)*<\/button>/g)].map((match) => match[0]).find((button) => />Approve</.test(button))
  assert.ok(approve, 'the Approve button is still shown')
  // The attribute, not the `disabled:` class every button carries.
  assert.match(approve.match(/<button[^>]*>/)[0], /\sdisabled=""/)
  assert.ok(stale.has('Redo'))
  assert.match(approveBlock({ approval: 'final', outOfDate: true }), /out of date/)
  assert.equal(approveBlock({ approval: 'final', outOfDate: false }), null)
  // Other phases can still be approved again once what they need is settled (main checks that).
  assert.equal(approveBlock({ approval: 'storyboard', outOfDate: true }), null)
  const current = [...phaseRow('waiting-approval', review).html.matchAll(/<button[^>]*>(?:(?!<\/button>).)*<\/button>/g)].map((match) => match[0]).find((button) => />Approve</.test(button))
  assert.doesNotMatch(current, /disabled=""/)
})

function whisperRow(entry, extra = {}) {
  const listing = {
    models: [entry], gpuSetup: false, system: { ramMB: 16384, gpu: null },
    engine: { available: true, backend: 'openai-whisper', detail: 'test', device: 'cpu', modelCached: null }
  }
  const noop = () => {}
  return render(React.createElement(ModelRow, {
    entry, selected: false, tabbable: true, device: 'cpu', listing, anyJobRunning: false,
    confirm: { pending: null, busy: false }, setup: null,
    onSelect: noop, onAsk: noop, onCancel: noop, onDelete: noop, onInstall: noop, onStopSetup: noop, ...extra
  }))
}

test('a model with an unfinished download shows its size and offers to remove it (BUG-035)', () => {
  const entry = {
    name: 'large-v3', installed: false, sizeOnDisk: null, backend: null,
    approxMemoryMB: { cpu: 4500, gpu: 10000 }, partial: { bytes: 3 * 1024 ** 3, backend: 'openai-whisper' }
  }
  const html = whisperRow(entry)
  assert.match(html, /Unfinished download · 3/)
  const remove = html.match(/<button[^>]*aria-label="Remove the unfinished download of large-v3"[^>]*>/)
  assert.ok(remove, 'a Remove button for the unfinished download')
  assert.doesNotMatch(remove[0], /\sdisabled=""/)
  assert.match(whisperRow(entry, { confirm: { pending: 'large-v3', busy: false } }), /Remove the unfinished download\?/)
  // While a Whisper download runs it may still be writing those files.
  const during = whisperRow(entry, { setup: { task: 'download', model: 'small', step: 'download', done: 1, total: 2 } })
  assert.match(during.match(/<button[^>]*aria-label="Remove the unfinished download of large-v3"[^>]*>/)[0], /\sdisabled=""/)
  // Nothing unfinished, nothing to remove.
  assert.doesNotMatch(whisperRow({ ...entry, partial: null }), /Unfinished download/)
})

test('failed, cancelled and interrupted runs can be deleted from Jobs; completed, running and unrecorded ones cannot (BUG-032)', () => {
  for (const status of ['failed', 'cancelled', 'interrupted']) assert.equal(canDeleteRun({ status }), true, status)
  // Completed runs are deleted from Library; a running one is live; an unrecorded folder may not be BridgeClip's.
  for (const status of ['completed', 'running', 'incomplete']) assert.equal(canDeleteRun({ status }), false, status)
})

test('Restart to update shows why it must wait, or names everything a restart stops (BUG-050)', () => {
  const confirmed = []
  assert.equal(restartRequestFor({ started: true }, () => confirmed.push(1)), null)
  const wait = restartRequestFor({ started: false, reason: 'An agy run is going.' }, () => confirmed.push(1))
  assert.equal(wait.notice, true, 'one button: nothing to confirm')
  assert.equal(wait.body, 'An agy run is going.')
  const ask = restartRequestFor({ started: false, confirm: ['2 clipping jobs', 'a Long-form task', 'an upload'] }, () => confirmed.push(1))
  assert.equal(ask.body, 'Restarting stops 2 clipping jobs, a Long-form task and an upload. The update also installs the next time you quit BridgeClip.')
  assert.equal(ask.confirmLabel, 'Restart anyway')
  ask.onConfirm()
  assert.deepEqual(confirmed, [1])
  assert.match(restartRequestFor({ started: false, confirm: ['a style chat'] }, () => {}).body, /^Restarting stops a style chat\. /)
})

// BUG-055: the main window's session refuses every permission request, including the clipboard write
// navigator.clipboard.writeText needs. Copy buttons go through window.bridgeclip.clipboard instead.
test('no renderer code copies with navigator.clipboard, which the window\'s permission policy refuses (BUG-055)', () => {
  const root = path.join(__dirname, '../src/renderer')
  const offenders = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(tsx?|jsx?)$/.test(entry.name) && fs.readFileSync(full, 'utf8').includes('navigator.clipboard')) offenders.push(path.relative(root, full))
    }
  }
  walk(root)
  assert.deepEqual(offenders, [])
})

// BUG-060: Browse, Replace and a dropped file showed a fixed sentence about the picker failing, whatever main said.
test('a refused file shows the reason main gives; a failure without one keeps the fallback', async () => {
  const refusal = 'BridgeClip can’t use .wmv files. Choose an MP4, M4V, MKV, WebM, AVI, MOV or FLV video, or convert it to MP4.'
  const answer = (selectVideo) => { window.bridgeclip.dialog = { selectVideo } }
  try {
    answer(async () => { throw new Error(`Error invoking remote method 'dialog:selectVideo': Error: ${refusal}`) })
    assert.deepEqual(await chooseLocalVideo('Could not open the file picker. Please try again.'), { file: null, error: refusal })
    answer(async () => { throw new Error('') })
    assert.deepEqual(await chooseLocalVideo('Could not open that video. Try another file or use Browse.'), { file: null, error: 'Could not open that video. Try another file or use Browse.' })
    answer(async () => 'C:\\videos\\clip.mp4')
    assert.deepEqual(await chooseLocalVideo('unused'), { file: 'C:\\videos\\clip.mp4', error: null })
    answer(async () => null)
    assert.deepEqual(await chooseLocalVideo('unused'), { file: null, error: null })
  } finally {
    delete window.bridgeclip.dialog
  }
})

// BUG-071: action failures and refresh results shared one error slot, so the next refresh wiped them.
const failedPost = (id, title) => ({
  id, clipPath: `/clips/run/${id}.mp4`, clipTitle: title, scheduledFor: null, timezone: null, status: 'failed', error: null,
  targets: [{ platform: 'youtube', accountId: 'y1', handle: '@channel', status: 'failed', error: null, url: null, inbox: false }],
  createdAt: '2026-09-24T10:00:00.000Z', uploadedAt: '2026-09-24T10:00:00.000Z', refreshedAt: null
})

test('a failed post action keeps its message through later refreshes, one message per post', async () => {
  const posts = [failedPost('post-a', 'Clip A'), failedPost('post-b', 'Clip B'), failedPost('post-c', 'Clip C')]
  const api = window.bridgeclip.zernio.posts
  const saved = { retry: api.retry, refresh: api.refresh, list: api.list, load: api.load }
  let retryAnswer = (id) => Promise.reject(new Error(`Error invoking remote method 'zernio:posts:retry': Error: Zernio refused ${id}`))
  api.retry = (id) => retryAnswer(id)
  api.list = async () => posts
  api.refresh = async () => ({ posts, error: null })
  try {
    usePostsStore.setState({ posts, loaded: true, error: null, busy: {}, actionErrors: {} })
    await Promise.all(posts.map((post) => usePostsStore.getState().retry(post.id)))
    await usePostsStore.getState().refresh(false)
    await usePostsStore.getState().load()
    const { actionErrors, error } = usePostsStore.getState()
    assert.equal(error, null)
    assert.deepEqual(Object.keys(actionErrors).sort(), ['post-a', 'post-b', 'post-c'], 'all three failures survive the refresh and the reload')
    assert.equal(actionErrors['post-a'].message, 'Zernio refused post-a')

    // Success on another post leaves this one's message; success on this post clears it.
    retryAnswer = async () => posts
    await usePostsStore.getState().retry('post-b')
    assert.deepEqual(Object.keys(usePostsStore.getState().actionErrors).sort(), ['post-a', 'post-c'])
    usePostsStore.getState().clearActionError('post-c')
    assert.deepEqual(Object.keys(usePostsStore.getState().actionErrors), ['post-a'])
    assert.equal(usePostsStore.getState().actionErrors['post-a'].title, 'Clip A', 'the message remembers its post')

    // A failed action never lands in the refresh banner; starting one clears a stale refresh banner, as before.
    usePostsStore.setState({ error: 'Could not refresh your posts.' })
    retryAnswer = () => Promise.reject(new Error('Refused again'))
    await usePostsStore.getState().retry('post-b')
    assert.equal(usePostsStore.getState().error, null)
    assert.equal(usePostsStore.getState().actionErrors['post-b'].message, 'Refused again')

    // Opening a link: a failure is kept with its post, and a later open that works clears it.
    let openAnswer = () => Promise.reject(new Error('Could not open that link.'))
    api.open = (...args) => openAnswer(...args)
    usePostsStore.getState().open('post-c', 0)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(usePostsStore.getState().actionErrors['post-c'], { action: 'open', title: 'Clip C', message: 'Could not open that link.' })
    openAnswer = async () => {}
    usePostsStore.getState().open('post-c', 0)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(usePostsStore.getState().actionErrors['post-c'], undefined)

    // Another Zernio workspace's posts are gone, and so are their messages.
    usePostsStore.getState().resetActionErrors()
    assert.deepEqual(usePostsStore.getState().actionErrors, {})

    // Switching Zernio workspace clears posts, errors, busy flags and drops stale in-flight results (BUG-007).
    let staleLoadResolve, staleRefreshResolve, staleRunResolve
    const listQueue = []
    api.list = () => new Promise((resolve) => { listQueue.push(resolve) })
    api.refresh = () => new Promise((resolve) => { staleRefreshResolve = resolve })
    api.retry = () => new Promise((resolve) => { staleRunResolve = resolve })
    usePostsStore.setState({
      posts: [failedPost('old-post', 'Old workspace clip')],
      loaded: true,
      error: 'Old error',
      actionErrors: { 'old-post': { action: 'retry', title: 'Old workspace clip', message: 'Old failure' } },
      busy: {}
    })
    const oldLoad = usePostsStore.getState().load()
    const oldRefresh = usePostsStore.getState().refresh(true)
    const oldRun = usePostsStore.getState().retry('old-post')
    staleLoadResolve = listQueue.shift()
    // Bump postsRevision via upsert before reset so the stale run would otherwise take its else-splice branch.
    usePostsStore.getState().upsert(failedPost('other-old', 'Other old'))
    usePostsStore.getState().reset(true)
    assert.deepEqual(usePostsStore.getState().posts, [])
    assert.equal(usePostsStore.getState().error, null)
    assert.deepEqual(usePostsStore.getState().actionErrors, {})
    assert.deepEqual(usePostsStore.getState().busy, {})
    assert.equal(usePostsStore.getState().refreshing, false)
    assert.equal(listQueue.length, 1, 'reset(true) starts a load for the new workspace')

    const newLoadResolve = listQueue.shift()
    staleLoadResolve([failedPost('stale-load', 'Stale load')])
    staleRefreshResolve({ posts: [failedPost('stale-refresh', 'Stale refresh')], error: 'Stale refresh error' })
    staleRunResolve([failedPost('old-post', 'Stale run splice')])
    await Promise.all([oldLoad, oldRefresh, oldRun])
    assert.deepEqual(usePostsStore.getState().posts, [], 'stale responses must not repopulate the new workspace')
    assert.equal(usePostsStore.getState().loaded, false)
    assert.equal(usePostsStore.getState().error, null)

    const newPost = failedPost('new-post', 'New workspace clip')
    newLoadResolve([newPost])
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(usePostsStore.getState().posts.map((p) => p.id), ['new-post'])
    assert.equal(usePostsStore.getState().loaded, true)

    // reset(false) clears without starting a load.
    usePostsStore.getState().reset(false)
    assert.deepEqual(usePostsStore.getState().posts, [])
    assert.equal(usePostsStore.getState().loaded, false)
    assert.equal(listQueue.length, 0)
  } finally {
    Object.assign(api, saved)
    delete api.open
    api.open = record('posts.open')
  }
})

test('each post action error shows in its own row; one for a post no longer listed shows at the top', () => {
  useSettingsStore.setState({ zernioConfigured: true })
  usePostsStore.setState({
    posts: [failedPost('post-a', 'Clip A'), failedPost('post-b', 'Clip B')], loaded: true, error: null, busy: {},
    actionErrors: {
      'post-a': { action: 'retry', message: `Zernio: channel blocked ${HOSTILE_SCRIPT}` },
      'post-gone': { action: 'dismiss', title: 'Gone clip', message: 'That post is no longer in your history.' }
    }
  })
  const html = render(React.createElement(PostsPage, { onNavigate() {} }))
  const rowA = html.slice(html.indexOf('Clip A'), html.indexOf('Clip B'))
  assert.match(rowA, /Zernio: channel blocked &lt;\/span&gt;&lt;script&gt;/, 'the message sits in its post’s row')
  assert.doesNotMatch(html.slice(html.indexOf('Clip B')), /channel blocked/)
  assert.match(html, /“Gone clip”: That post is no longer in your history\./, 'a banner names its post')
  assertEscaped(html)

  // A post past the first ten Recent ones has no row on screen: its message shows at the top instead.
  const published = Array.from({ length: 12 }, (_, i) => ({ ...failedPost(`recent-${i}`, `Recent ${i}`), status: 'published',
    targets: [{ platform: 'youtube', accountId: 'y1', handle: '@channel', status: 'published', error: null, url: null, inbox: false }],
    createdAt: new Date(Date.parse('2026-09-24T10:00:00.000Z') - i * 60_000).toISOString() }))
  usePostsStore.setState({ posts: published, actionErrors: { 'recent-11': { action: 'dismiss', title: 'Recent 11', message: 'Could not remove the post.' } } })
  const hidden = render(React.createElement(PostsPage, { onNavigate() {} }))
  assert.match(hidden, /“Recent 11”: Could not remove the post\./)
})

// BUG-078: approval cards were built only from events, so a reloaded window had none.
test('a reloaded window gets back the approval cards still waiting, not ones answered while it loaded', async () => {
  const card = (id) => ({ id, conversationId: 'c1', toolCallId: `t-${id}`, tool: 'post_clip', title: 'Post a clip', details: ['Publish now'] })
  let releaseConversations
  const saved = window.bridgeclip.assistant
  window.bridgeclip.assistant = {
    preferences: () => Promise.reject(new Error('use the defaults')),
    conversations: () => new Promise((resolve) => { releaseConversations = () => resolve([]) }),
    running: async () => ['c1'],
    approvals: async () => [card('a'), card('b')],
    status: async () => []
  }
  try {
    useAssistantStore.setState({ initialized: false, approvals: [] })
    const starting = useAssistantStore.getState().init()
    await new Promise((resolve) => setTimeout(resolve, 0))
    useAssistantStore.getState().apply({ type: 'approval-resolved', conversationId: 'c1', requestId: 'b' })
    releaseConversations()
    await starting
    assert.deepEqual(useAssistantStore.getState().approvals.map((request) => request.id), ['a'])
  } finally {
    window.bridgeclip.assistant = saved
  }
})

// BUG-072: the Assistant opening a run remounted the Library under an open Post dialog.
test('navigation waits while a dialog is open, whoever asks for it', () => {
  const asked = []
  const doc = (open) => ({ querySelector: (selector) => { asked.push(selector); return open ? {} : null } })
  assert.equal(modalOpen(doc(true)), true)
  assert.equal(modalOpen(doc(false)), false)
  assert.equal(new Set(asked).size, 1)
})

// BUG-113: a confirmation is a Dialog with role="alertdialog", which the old [role="dialog"] check missed,
// so page shortcuts and editor keys still acted behind it.
test('a confirmation counts as an open dialog (BUG-113)', () => {
  /** A document holding the given modals, answering the two attribute selectors the app uses. */
  const page = (...open) => ({
    querySelector: (selector) => {
      const wanted = [...selector.matchAll(/\[([\w-]+)="([^"]*)"\]/g)].map((match) => [match[1], match[2]])
      return open.find((element) => wanted.every(([name, value]) => element[name] === value)) ?? null
    }
  })
  const confirmation = { role: 'alertdialog', 'aria-modal': 'true' }
  const dialog = { role: 'dialog', 'aria-modal': 'true' }
  const menu = { role: 'dialog' } // a popover such as the model menu: role="dialog" without aria-modal
  assert.equal(modalOpen(page(confirmation)), true)
  assert.equal(modalOpen(page(dialog)), true)
  assert.equal(modalOpen(page(menu)), false)
  assert.equal(modalOpen(page()), false)
  // Dialogs can't be rendered here (they need a document), so the editor's side is pinned by its source:
  // both key handlers ask whether a modal is open, wherever the focus is.
  const editor = fs.readFileSync(path.join(__dirname, '../src/renderer/components/ClipEditor.tsx'), 'utf8')
  const guards = editor.split('\n').filter((line) => /showAudit \|\| replacement/.test(line) && /\breturn\b/.test(line))
  assert.equal(guards.length, 2, 'the playback-key guard and the edit-key guard')
  for (const guard of guards) assert.match(guard, /modalOpen\(\)/)
})

// BUG-074: the approval card is the only thing the person reads before allowing a post.
test('an approval card shows long details in full, in a box that scrolls', () => {
  const caption = `Caption: ${'word '.repeat(220)}last words`
  const html = render(React.createElement(ApprovalCard, { request: { id: 'r1', conversationId: 'c1', toolCallId: 't1', tool: 'post_clip', title: 'Post a clip', details: ['Publish now: “Clip”', caption] }, onAnswer() {} }))
  assert.ok(html.includes(caption.trim()), 'nothing is cut')
  assert.match(html, /<ul(?=[^>]*tabindex="0")(?=[^>]*overflow-y-auto)/, 'the details scroll, and can be scrolled from the keyboard')
  assertEscaped(html)
})

/** Runs `check` with the computer's time zone set to `zone`. Node re-reads TZ when it is assigned. */
function inTimeZone(zone, check) {
  const previous = process.env.TZ
  process.env.TZ = zone
  try { check() } finally {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  }
}

// BUG-069: the clock time was the computer's while the label named the post's saved zone.
test('a scheduled time saved in another zone shows that zone\'s clock time, then the local time', () => {
  inTimeZone('Asia/Kolkata', () => {
    // 13:30 UTC is 9:30 AM in New York (EDT) and 7:00 PM in India.
    assert.match(formatScheduled('2026-10-02T13:30:00.000Z', 'America/New_York'), /^Fri, Oct 2, 9:30\sAM EDT \(7:00\sPM your time\)$/)
    // When the local day differs, the local part names its own day.
    assert.match(formatScheduled('2026-10-03T01:30:00.000Z', 'America/New_York'), /^Fri, Oct 2, 9:30\sPM EDT \(Sat, Oct 3, 7:00\sAM your time\)$/)
    // The computer's own zone, or another name for it, needs no label.
    assert.match(formatScheduled('2026-10-02T13:30:00.000Z', 'Asia/Kolkata'), /^Fri, Oct 2, 7:00\sPM$/)
    assert.match(formatScheduled('2026-10-02T13:30:00.000Z', 'Asia/Calcutta'), /^Fri, Oct 2, 7:00\sPM$/)
    assert.match(formatScheduled('2026-10-02T13:30:00.000Z'), /^Fri, Oct 2, 7:00\sPM$/)
    // A zone name this computer does not know falls back to the local time, unlabelled.
    assert.match(formatScheduled('2026-10-02T13:30:00.000Z', 'Mars/Olympus_Mons'), /^Fri, Oct 2, 7:00\sPM$/)
  })
})

// BUG-065: the dialog showed an upload bar and Cancel upload until publishing began, even when no upload ran.
test('the Post dialog shows an upload only once main reports one', () => {
  assert.equal(postSendingStage(null), 'preparing')
  assert.equal(postSendingStage({ attemptId: 'a', phase: 'uploading', transferred: 0, total: 10 }), 'uploading')
  assert.equal(postSendingStage({ attemptId: 'a', phase: 'publishing', transferred: 10, total: 10 }), 'publishing')
})

// BUG-070: the draft was copied once, so an Assistant change showed as unsaved and Save wrote the old values back.
test('an automation saved elsewhere: an untouched draft follows it; an edited draft is kept and flagged', () => {
  const saved = { name: 'Daily', enabled: true, profileId: 'p1', metadataMode: 'manual', accounts: [], times: ['09:00'], timezone: 'UTC', youtubeVisibility: 'public', youtubeMadeForKids: false }
  const paused = { ...saved, enabled: false }

  const followed = rebaseDraft(saved, saved, paused)
  assert.deepEqual(followed, { draft: paused, base: paused })
  assert.equal(changedElsewhere(followed.draft, followed.base, paused), false)

  // Nothing new (a poll returns an equal copy): the same objects come back, so nothing re-renders.
  const unchanged = rebaseDraft(saved, saved, { ...saved })
  assert.equal(unchanged.draft, saved)
  assert.equal(unchanged.base, saved)

  const edited = { ...saved, times: ['09:00', '18:00'] }
  const kept = rebaseDraft(edited, saved, paused)
  assert.equal(kept.draft, edited, 'the person’s edits stay')
  assert.equal(kept.base, saved)
  assert.equal(changedElsewhere(kept.draft, kept.base, paused), true)
  assert.equal(changedElsewhere(edited, saved, saved), false, 'edits alone are only unsaved')

  // Edited to exactly what was saved elsewhere: nothing is left to save.
  const met = rebaseDraft(paused, saved, { ...paused })
  assert.deepEqual(met, { draft: paused, base: paused })

  // The on/off switch saves only that field. It must not count the other change as seen, or Save
  // would still write the old values back, now without a warning.
  const elsewhere = { ...saved, times: ['07:00'] }
  const toggled = { draft: withEnabled(edited, false), base: withEnabled(saved, false) }
  assert.equal(toggled.draft.enabled, false)
  assert.deepEqual(toggled.draft.times, edited.times)
  assert.equal(changedElsewhere(toggled.draft, toggled.base, { ...elsewhere, enabled: false }), true)
  const untouched = { draft: withEnabled(saved, false), base: withEnabled(saved, false) }
  assert.equal(changedElsewhere(untouched.draft, untouched.base, paused), false)
  assert.deepEqual(untouched.draft, paused)
})

// BUG-062: typed Settings text saved only on blur, so a shortcut or a close could drop it.
test('unsaved work: main hears which kinds are unsaved, and Save before closing saves all of it', async () => {
  const reports = []
  window.bridgeclip.app = { setUnsavedWork: async (kinds) => { reports.push(kinds) } }
  const unregister = []
  try {
    let editorDirty = true
    const saved = []
    unregister.push(registerUnsavedWork({ kind: 'editor', dirty: () => editorDirty, save: async () => { saved.push('editor'); editorDirty = false } }))
    let settingsDirty = false
    unregister.push(registerUnsavedWork({ kind: 'settings', dirty: () => settingsDirty, save: async () => { saved.push('settings'); settingsDirty = false } }))
    assert.deepEqual(unsavedKinds(), ['editor'])
    assert.deepEqual(reports.at(-1), ['editor'])
    settingsDirty = true
    assert.deepEqual(unsavedKinds(), ['editor', 'settings'])

    assert.equal(await saveAllUnsavedWork(), true)
    assert.deepEqual(saved.sort(), ['editor', 'settings'])
    assert.deepEqual(unsavedKinds(), [])
    assert.deepEqual(reports.at(-1), [], 'main hears that nothing is left unsaved')

    // A save that fails keeps the window open: the result is false and the work stays unsaved.
    settingsDirty = true
    unregister.push(registerUnsavedWork({ kind: 'settings', dirty: () => true, save: async () => { throw new Error('Enter a full URL') } }))
    assert.equal(await saveAllUnsavedWork(), false)
    assert.deepEqual(unsavedKinds(), ['settings'])
  } finally {
    for (const stop of unregister) stop()
    delete window.bridgeclip.app
  }
  assert.deepEqual(unsavedKinds(), [], 'unregistered work no longer counts')
})

test('a typed Settings value saves once, reads clean the moment it is saved, and refuses an invalid value', async () => {
  const commits = []
  const errors = []
  let answer = null
  let release
  const draft = new SettingDraft('old terms', {
    normalize: (text) => text.trim(),
    validate: (value) => value.includes(' ') && value.startsWith('http') ? 'Enter a URL without spaces.' : null,
    commit: async (value) => { commits.push(value); await new Promise((resolve) => { release = resolve }); return answer },
    onError: (error) => errors.push(error)
  })
  assert.equal(draft.dirty(), false)
  draft.type('  old terms ')
  assert.equal(draft.dirty(), false, 'surrounding spaces are not a change')

  draft.type('new terms')
  assert.equal(draft.dirty(), true)
  // Blur, then the field unmounts (or the window closes) while the first save runs: one save.
  const blur = draft.save()
  const unmount = draft.save()
  assert.equal(commits.length, 1)
  release()
  await Promise.all([blur, unmount])
  assert.deepEqual(commits, ['new terms'])
  assert.equal(draft.dirty(), false, 'clean before the saved settings come back from main')
  await draft.save()
  assert.equal(commits.length, 1, 'nothing left to save')

  // Main refuses the value: the save fails, the error reaches the field and the text stays unsaved.
  draft.type('refused terms')
  answer = 'Could not save this setting'
  const refused = draft.save()
  release()
  await assert.rejects(refused, /Could not save this setting/)
  assert.equal(draft.dirty(), true)
  assert.equal(errors.at(-1), 'Could not save this setting')

  // An invalid value is never sent.
  draft.type('http://bad host')
  await assert.rejects(draft.save(), /without spaces/)
  assert.equal(commits.length, 2)
  assert.equal(draft.dirty(), true)

  // Main saves its own form of the text (one term per line) and that value comes back before the
  // save resolves: the field shows it and reads clean.
  const normalising = new SettingDraft('A', {
    commit: async () => { normalising.reset('A\nB'); return null },
    onError: () => {}
  })
  normalising.type('A, B')
  await normalising.save()
  assert.equal(normalising.value, 'A\nB')
  assert.equal(normalising.dirty(), false)

  // The saved value changed (loaded again, or saved elsewhere): the field shows it, clean.
  draft.reset('from main')
  assert.equal(draft.value, 'from main')
  assert.equal(draft.dirty(), false)
})

test('the Assistant settings card shows the install command and terminal main chose for this computer (BUG-082)', () => {
  const before = useAssistantStore.getState()
  const status = (id, state, extra = {}) => ({ id, state, version: null, account: null, plan: null, detail: null, checkedAt: '2026-12-10T00:00:00.000Z', installCommand: null, terminal: 'PowerShell', ...extra })
  useAssistantStore.setState({
    initialized: true,
    statuses: {
      claude: status('claude', 'not-installed', { installCommand: 'irm https://claude.ai/install.ps1 | iex', signInCommand: 'claude' }),
      codex: status('codex', 'signed-out', { installCommand: 'npm.cmd install -g @openai/codex', signInCommand: 'codex.cmd login', installNote: 'Needs Node.js.' }),
      openrouter: status('openrouter', 'signed-out')
    }
  })
  try {
    const html = render(React.createElement(AssistantSettings))
    assert.match(html, /Install Claude Code in PowerShell/)
    assert.match(html, /irm https:\/\/claude\.ai\/install\.ps1 \| iex/)
    assert.doesNotMatch(html, /curl -fsSL/)
    assert.match(html, /codex\.cmd login<\/button> in PowerShell/)
    assert.doesNotMatch(html, /in Terminal/)
  } finally {
    useAssistantStore.setState(before, true)
  }
})

test('a Codex that is not installed on Windows says it needs Node.js (BUG-082)', () => {
  const before = useAssistantStore.getState()
  const status = (id, state, extra = {}) => ({ id, state, version: null, account: null, plan: null, detail: null, checkedAt: '2026-12-10T00:00:00.000Z', installCommand: null, signInCommand: null, installNote: null, terminal: 'PowerShell', ...extra })
  useAssistantStore.setState({
    initialized: true,
    statuses: {
      claude: status('claude', 'connected'),
      codex: status('codex', 'not-installed', { installCommand: 'npm.cmd install -g @openai/codex', signInCommand: 'codex.cmd login', installNote: 'Needs Node.js.' }),
      openrouter: status('openrouter', 'signed-out')
    }
  })
  try {
    const html = render(React.createElement(AssistantSettings))
    assert.match(html, /npm\.cmd install -g @openai\/codex/)
    assert.match(html, /Needs Node\.js\./)
  } finally {
    useAssistantStore.setState(before, true)
  }
})

test('the Delete dialog says what to do for each outcome: retry, wait, or remove by hand (BUG-086)', () => {
  const base = { removedFolder: false, claudeSessions: 0, agyConversations: 0, failures: [], notes: [] }
  const inUse = render(React.createElement(DeleteResultView, { result: { ...base, folderInUse: true } }))
  assert.match(inUse, /Nothing was deleted/)
  assert.match(inUse, /delete the video again/)
  assert.doesNotMatch(inUse, /by hand/)
  const later = render(React.createElement(DeleteResultView, { result: { ...base, removedFolder: true, cleanupLater: true, notes: ['project.json was missing, so its Claude and agy sessions weren’t found.'] } }))
  assert.match(later, /removes them later/)
  assert.match(later, /project\.json was missing/)
  assert.doesNotMatch(later, /by hand/)
  const failed = render(React.createElement(DeleteResultView, { result: { ...base, removedFolder: true, failures: ['C:\\claude\\projects\\x\\session.jsonl'] } }))
  assert.match(failed, /by hand/)
})

test('a chapter blocked for its length isn’t told to keep the render (BUG-097)', () => {
  const reason = 'The render has 870 frames, but video/chapters.json says 900 (1.0 s short). Redo the chapter, or correct chapters.json and Continue to scan again.'
  const blocked = phaseRow('blocked', { id: 'ch01', kind: 'chapter', label: 'Chapter 1', chapter: 'ch01', approval: null, tasks: ['animate'], reason, canKeep: false })
  assert.doesNotMatch(blocked.html, /keep it/)
  const keepable = phaseRow('blocked', { id: 'ch01', kind: 'chapter', label: 'Chapter 1', chapter: 'ch01', approval: null, tasks: ['animate'], reason: 'A frame looked odd.', canKeep: true })
  assert.match(keepable.html, /keep it or redo it/)
})

// BUG-104: starting a second paragraph (or pausing) before the first play() settles rejects the first
// promise with AbortError. The newer request is playing, so that is not a failure to report.
test('an interrupted play() is not reported as a failure; a real one is (BUG-104)', async () => {
  assert.equal(typeof playFile, 'function')
  const failures = []
  const player = (error) => ({ src: '', play: () => Promise.reject(error) })
  const interrupted = player(new DOMException('The play() request was interrupted by a new load request.', 'AbortError'))
  playFile(interrupted, 'bridgeclip-file://p01.wav', (err) => failures.push(err))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(interrupted.src, 'bridgeclip-file://p01.wav')
  assert.deepEqual(failures, [], 'the paragraph that replaced it keeps playing, with no error')
  const missing = new DOMException('The element has no supported sources.', 'NotSupportedError')
  playFile(player(missing), 'bridgeclip-file://gone.wav', (err) => failures.push(err))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(failures, [missing])
})

// BUG-114: the Library header's Jobs button kept the job that was last watched, so a finished one
// bounced straight back into its run instead of showing the list.
test('the Library Jobs button opens the jobs list, not the job last watched (BUG-114)', () => {
  const job = { id: 'watched', revision: 1, request: { videoUrl: '/source.mp4' }, status: 'completed', percent: 100, step: '', clipsDone: 0, clipsTotal: 0,
    error: null, errorHint: null, output: null, outputDir: '/clips/watched', queuedAt: '2026-01-01T00:00:00.000Z', startedAt: null, finishedAt: '2026-01-01T00:10:00.000Z' }
  useJobStore.getState().upsert(job)
  useJobStore.getState().focusJob('watched')
  assert.equal(useJobStore.getState().focusedJobId, 'watched')
  const navigated = []
  try {
    const { found } = capture(React.createElement(LibraryPage, { onNavigate: (page) => navigated.push(page) }), (props) => typeof props.onClick === 'function' && props.children === 'Jobs')
    assert.equal(found.length, 1)
    found[0].onClick()
    assert.deepEqual(navigated, ['jobs'])
    assert.equal(useJobStore.getState().focusedJobId, null)
  } finally {
    useJobStore.getState().focusJob(null)
  }
})

// BUG-062: these buttons started a call and dropped it, so a failure was only an unhandled rejection.
test('a button that opens something says so when it doesn’t open', async () => {
  const { openOrTell } = mod.exports
  const told = []
  const settled = () => new Promise((resolve) => setImmediate(resolve))
  openOrTell(async () => { throw new Error('refused') }, (problem) => told.push(problem), 'Could not open it.')
  await settled()
  openOrTell(async () => false, (problem) => told.push(problem), 'It is gone.')
  await settled()
  openOrTell(async () => true, (problem) => told.push(problem), 'Never shown.')
  await settled()
  assert.deepEqual(told, [null, 'Could not open it.', null, 'It is gone.', null], 'each try clears the last message first')
})

test('each link, folder and log button says so when its call is refused, and leaves nothing unhandled (BUG-062)', async () => {
  const { ApiKeyInput, JobFailure, ClaudeCard, FreesoundSection } = mod.exports
  // What each component is told to show: static rendering never draws it again.
  const told = []
  const useState = React.useState
  React.useState = (initial) => [useState(initial)[0], (next) => { if (typeof next === 'string') told.push(next) }]
  const unhandled = []
  const onUnhandled = (error) => unhandled.push(error.message)
  const before = { ...window.bridgeclip }
  const settings = useSettingsStore.getState()
  const assistant = useAssistantStore.getState()
  const opened = []
  const refuse = (name) => (...args) => { opened.push([name, ...args].join(' ')); return Promise.reject(new Error(`${name} refused`)) }
  Object.assign(window.bridgeclip, { shell: { ...before.shell, openPath: refuse('open') }, diagnostics: { openLogFolder: refuse('logs') }, assistant: { ...before.assistant, signIn: { openPage: refuse('sign-in') } } })
  process.on('unhandledRejection', onUnhandled)
  try {
    useSettingsStore.setState({ loaded: true, outputDirectory: '/clips' })
    useAssistantStore.setState({ signIn: { claude: { provider: 'claude', status: 'waiting', url: 'https://claude.ai/x', message: null, acceptsCode: false } } })
    const job = { id: 'j', request: { videoUrl: '/source.mp4' }, status: 'failed', error: 'It broke', errorHint: null }
    const output = { clips: [], total_clips: 0, source_video_title: 'Run' }
    const press = (element, labels) => {
      const { found } = capture(element, (props) => typeof props.onClick === 'function' && labels.includes([props.children].flat().filter((child) => typeof child === 'string').join('').trim()))
      // Button hands its onClick on to the element inside it: each counts once.
      const clicks = new Set(found.map((props) => props.onClick))
      assert.equal(clicks.size, labels.length, labels.join(', '))
      for (const click of clicks) click()
    }
    press(React.createElement(SettingsPage), ['BridgeMind', 'GitHub', 'Report an issue', 'Show logs'])
    press(React.createElement(ApiKeyInput, { label: 'Key', value: '', onChange() {}, getKeyUrl: 'https://openrouter.ai/keys' }), ['Get a key'])
    press(React.createElement(JobFailure, { job, onRetry() {} }), ['Show logs', 'Report an issue'])
    press(React.createElement(ClipList, { output, outputDir: '/clips/run' }), ['Open folder'])
    press(React.createElement(LibraryPage, { onNavigate() {} }), ['Open folder'])
    press(React.createElement(ClaudeCard), ['Open sign-in page'])
    press(React.createElement(FreesoundSection), ['Get a key'])
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(opened.length, 11)
    assert.deepEqual(unhandled, [])
    assert.equal(told.filter((text) => /^Could not (open|show) /.test(text)).length, 11, told.join(' | '))
  } finally {
    React.useState = useState
    process.off('unhandledRejection', onUnhandled)
    Object.assign(window.bridgeclip, { shell: before.shell, diagnostics: before.diagnostics, assistant: before.assistant })
    useSettingsStore.setState(settings, true)
    useAssistantStore.setState(assistant, true)
  }
})

// BUG-117: each streamed chunk re-rendered and re-parsed every message in the chat. The store keeps the
// identity of messages a chunk doesn't touch, so memoised message components skip them.
test('chat messages are memoised, and a streamed chunk leaves earlier messages untouched (BUG-117)', () => {
  const MEMO = Symbol.for('react.memo')
  for (const [name, component] of Object.entries({ UserMessage, AssistantReply, AssistantMarkdown })) {
    assert.equal(component.$$typeof, MEMO, `${name} is memoised`)
    assert.equal(component.compare ?? null, null, `${name} compares props the default way`)
  }
  const message = (id, role, text) => ({ id, role, createdAt: '2026-01-01T00:00:00.000Z', parts: [{ kind: 'text', text }] })
  const conversation = { id: 'c1', title: 'Chat', provider: 'claude', model: '', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    messages: [message('u1', 'user', 'First question'), message('a1', 'assistant', 'An **earlier** answer'), message('u2', 'user', 'Second question'), message('a2', 'assistant', 'Stream')] }
  const before = useAssistantStore.getState()
  try {
    useAssistantStore.setState({ conversation })
    useAssistantStore.getState().apply({ type: 'text-delta', conversationId: 'c1', messageId: 'a2', text: 'ing' })
    const after = useAssistantStore.getState().conversation
    assert.notEqual(after, conversation)
    for (const index of [0, 1, 2]) assert.equal(after.messages[index], conversation.messages[index], 'an untouched message is the same object')
    assert.equal(after.messages[3].parts[0].text, 'Streaming')
    assert.match(render(React.createElement(AssistantReply, { message: after.messages[1], provider: 'claude', model: '', working: false })), /<strong[^>]*>earlier<\/strong>/)
    assert.match(render(React.createElement(UserMessage, { message: after.messages[0] })), /First question/)
  } finally {
    useAssistantStore.setState(before, true)
  }
})

// BUG-103 and BUG-119: what the agy card shows right after Log out, from the status main saved.
test('the agy card after Log out shows the outcome and offers Sign in (BUG-103, BUG-119)', () => {
  const before = useLongformStore.getState()
  const status = (signedIn, detail) => ({ installed: true, version: '1.5.6', signedIn, email: null, label: null, models: [], detail, checkedAt: '2026-01-01T00:00:00.000Z' })
  const card = (agy) => {
    useLongformStore.setState({ agy, checkingAgy: false, agyError: null, agyBusy: null, agyAction: { status: 'idle', message: null } })
    return render(React.createElement(AgyCard))
  }
  try {
    const out = card(status(false, 'Signed out of agy. Use Sign in in Long-form Settings to choose a Google account.'))
    assert.match(out, />Not signed in</)
    assert.match(out, /Signed out of agy\. Use Sign in/)
    assert.match(out, />Sign in</)
    assert.doesNotMatch(out, />Log out</)

    const unknown = card(status(null, 'No saved agy sign-in was found on this computer, so nothing was removed.'))
    assert.match(unknown, />Sign-in unknown</)
    assert.match(unknown, /BridgeClip doesn’t know whether agy is signed in\./)
    assert.match(unknown, /No saved agy sign-in was found/)
    assert.match(unknown, />Sign in</)
    assert.doesNotMatch(unknown, />Log out</)

    const still = card({ ...status(true, null), email: 'me@example.com' })
    assert.match(still, />Log out</)
    for (const html of [out, unknown, still]) assert.doesNotMatch(html, /tell Claude/, 'no note written for the developer')
  } finally {
    useLongformStore.setState(before, true)
  }
})

// BUG-105: a one-go video that expects the person's own report holds Research back; the row says why.
test('the Research row says what a held one-go video is waiting for (BUG-105)', () => {
  const research = { id: 'research', kind: 'research', label: 'Research', chapter: null, status: 'ready', needs: [], approval: 'sources', approved: false,
    outOfDate: false, kept: false, oldInputs: [], tasks: ['research'], choices: {}, slot: 'claude', startedAt: null, finishedAt: null, tokens: null,
    reason: null, resumeAfter: null, canContinue: false, canKeep: false, note: null, renderPending: false, fixRun: false, costHint: '', progress: null }
  const row = (reportWait, phase = research) => render(React.createElement(PhaseRow, {
    video: { id: 'video-1', title: 'Test', style: 'default', newStyle: false, autonomous: false, youtube: false, models: {}, phases: [phase], accounts: {}, reportWait },
    phase, primary: true, onOpenStyle: () => {}
  }))
  assert.match(row('missing'), /Waiting for your report: attach it, then press Start\./)
  assert.match(row('attached'), /Report attached\. Press Start to run the research\./)
  assert.doesNotMatch(row('attached'), /Waiting for your report/)
  assert.doesNotMatch(row(null), /Waiting for your report|Press Start to run the research/)
  assert.doesNotMatch(row('missing', { ...research, status: 'running', startedAt: '2026-11-21T10:00:00.000Z' }), /Waiting for your report/, 'not once Research is running')
})

// BUG-101 and BUG-104 (review): both screens load their data in an effect, so a static render never
// reaches their buttons. Their source is pinned instead: each calls the fixed path and not the old one.
test('the sound library tab and the narration player use the fixed calls (BUG-101, BUG-104)', () => {
  const source = (file) => fs.readFileSync(path.join(__dirname, '../src/renderer/longform', file), 'utf8')
  const tab = source('SoundLibraryTab.tsx')
  assert.match(tab, /getApi\(\)\.longform\.openSoundLibraryFolder\(\)/)
  assert.doesNotMatch(tab, /shell\.openPath/, 'the general channel refuses folders outside the Clips output folder')
  const narration = source('NarrationView.tsx')
  assert.match(narration, /playFile\(audio, localFileUrl\(paragraph\.file, paragraph\.version/)
  assert.doesNotMatch(narration, /\.play\(\)/, 'no play() of its own without the interrupted-play check')
})

test('BUG-036: ClipEditor uses titleDraft, guards trim pointers, optional-chains caption_edits, and binds keydown once', () => {
  const editor = fs.readFileSync(path.join(__dirname, '../src/renderer/components/ClipEditor.tsx'), 'utf8')
  assert.match(editor, /titleDraft/, 'title input must support clearing while typing and restore on blur')
  assert.match(editor, /candidate\.caption_edits\?\.length/, 'canEditCaption must handle missing caption_edits')
  const trimHandles = editor.match(/className="editor-trim-handle"[\s\S]*?startTrimDrag\(/g) ?? []
  assert.equal(trimHandles.length, 2, 'both trim handles checked')
  for (const handle of trimHandles) {
    assert.match(handle, /onPointerDown=\{\(e\) => \{\s*if \(editingDisabled \|\| e\.button !== 0\) return/, 'trim handle must ignore disabled or non-primary clicks before pausing')
  }
  assert.match(editor, /target instanceof HTMLElement/, 'keydown handlers must check HTMLElement before matches/closest')
  assert.match(editor, /window\.removeEventListener\('keydown', handler\)\s*\}\s*\}\s*,\s*\[\s*\]\s*\)/, 'global keydown effect must bind once with [] deps')
  assert.match(editor, /try\s*\{\s*target\.setPointerCapture\((?:e\.)?pointerId\)/, 'scene and crop drags must tolerate setPointerCapture failure')
})

test('BUG-052: OutputStorage stops loading on empty path, SettingDraft.sync preserves dirty edits, KeyDrafts tracks dirty', async () => {
  const html = renderToStaticMarkup(React.createElement(OutputStorage, { outputDirectory: '' }))
  assert.doesNotMatch(html, /Calculating size/)
  assert.match(html, /disabled=""/)

  let release
  const draft = new SettingDraft('old', {
    commit: async () => { await new Promise((resolve) => { release = resolve }); return null },
    onError: () => {}
  })
  assert.equal(draft.sync('from main'), true)
  assert.equal(draft.value, 'from main')
  draft.type('typing')
  assert.equal(draft.sync('unrelated reload'), false)
  assert.equal(draft.value, 'typing')
  // While saving "typing", an echo of the value saved before it is ignored, while canonical "TYPING" still syncs.
  const saving = draft.save()
  assert.equal(draft.sync('unrelated reload'), false)
  assert.equal(draft.value, 'typing')
  assert.equal(draft.sync('TYPING'), true)
  assert.equal(draft.value, 'TYPING')
  release()
  await saving
  assert.equal(draft.dirty(), false)
  // If user keeps typing while save is in flight, canonical echo does not wipe new keystrokes.
  draft.type('first')
  const saving2 = draft.save()
  draft.type('first more')
  assert.equal(draft.sync('FIRST'), false)
  assert.equal(draft.value, 'first more')
  release()
  await saving2

  const keys = createKeyDrafts({
    replaceApiKey: async () => {},
    onChange: () => {},
    onProblems: () => {},
    onSaved: () => {},
    onError: () => {}
  })
  assert.equal(keys.dirty(), false)
  keys.setDraft('openrouterApiKey', 'sk-test')
  assert.equal(keys.dirty(), true)
  keys.setDraft('openrouterApiKey', '   ')
  assert.equal(keys.dirty(), false)

})

const settled = () => new Promise((resolve) => setImmediate(resolve))

test('BUG-052: text typed over a value that changed elsewhere is compared with the new value, so typing the old one back saves it', async () => {
  const commits = []
  const draft = new SettingDraft('A', { commit: async (value) => { commits.push(value); return null }, onError: () => {} })
  draft.type('typing')
  assert.equal(draft.sync('B'), false, 'what is being typed stays')
  assert.equal(draft.value, 'typing')
  draft.type('A')
  assert.equal(draft.dirty(), true, 'the saved value is B now')
  await draft.save()
  assert.deepEqual(commits, ['A'])
  assert.equal(draft.dirty(), false)
})

test('BUG-052: typing the old value back while the new one is still saving saves the old value again', async () => {
  const commits = []
  const release = []
  const draft = new SettingDraft('A', { commit: async (value) => { commits.push(value); await new Promise((resolve) => release.push(resolve)); return null }, onError: () => {} })
  draft.type('B')
  const first = draft.save()
  draft.type('A')
  assert.equal(draft.dirty(), true, 'B is about to be the saved value')
  const second = draft.save()
  assert.deepEqual(commits, ['B'], 'one save at a time')
  assert.equal(draft.sync('B'), false, 'B coming back does not replace what was typed since')
  release[0]()
  await first
  await settled()
  assert.deepEqual(commits, ['B', 'A'])
  release[1]()
  await second
  assert.equal(draft.value, 'A')
  assert.equal(draft.dirty(), false)
})

/** A Settings field as React runs it: made during render, shown by an effect, whose cleanup is leaving the page. */
function field(key, value, options = {}) {
  const errors = []
  const kept = keptDraft(key, value, { label: key, commit: async () => null, ...options, onError: (error) => errors.push(error) })
  return { draft: kept.draft, errors, leave: showDraft(key, kept) }
}

test('BUG-052: an invalid value is still there, with its error, when its field is shown again', async () => {
  const commits = []
  const options = { validate: (value) => (/\s/.test(value) ? 'No spaces.' : null), commit: async (value) => { commits.push(value); return null } }
  const first = field('geminiModel', 'saved-model', options)
  first.draft.type('bad model')
  first.leave()
  await settled()
  assert.deepEqual(commits, [], 'an invalid value is never sent')
  assert.deepEqual(unsavedKinds(), ['settings'], 'closing the window still asks')
  assert.equal(await saveAllUnsavedWork(), false)
  assert.deepEqual(unsavedProblems(), ['geminiModel: No spaces.'], 'Settings can say what kept the window open')

  const second = field('geminiModel', 'saved-model', options)
  assert.equal(second.draft.value, 'bad model')
  assert.equal(second.draft.error, 'No spaces.')
  second.draft.type('good-model')
  assert.equal(second.draft.error, null)
  second.leave()
  await settled()
  assert.deepEqual(commits, ['good-model'])
  assert.deepEqual(unsavedKinds(), [])
  assert.deepEqual(unsavedProblems(), [])
  const third = field('geminiModel', 'good-model', options)
  assert.equal(third.draft.value, 'good-model', 'nothing is kept once it is saved')
  third.leave()
})

test('BUG-052: a value main refused is kept; typing the saved value back drops it; other fields are untouched', async () => {
  const options = { commit: async () => 'Could not save this setting' }
  const first = field('geminiDecisionRpm', '5', options)
  first.draft.type('10')
  first.leave()
  await settled()
  const other = field('geminiTranscriptionRpm', '7')
  assert.equal(other.draft.value, '7', 'each field keeps its own text')
  other.leave()
  const second = field('geminiDecisionRpm', '5', options)
  assert.equal(second.draft.value, '10')
  assert.equal(second.draft.error, 'Could not save this setting')
  second.draft.type('5')
  second.leave()
  assert.deepEqual(unsavedKinds(), [])
  const third = field('geminiDecisionRpm', '6')
  assert.equal(third.draft.value, '6')
  third.leave()
})

test('BUG-052: a field shown again before its save ends, or mounted twice by StrictMode, is one draft', async () => {
  let release
  const commits = []
  const options = { commit: async (value) => { commits.push(value); await new Promise((resolve) => { release = resolve }); return null } }
  const kept = keptDraft('localWhisperUrl', 'old', { label: 'x', ...options, onError: () => {} })
  showDraft('localWhisperUrl', kept)()
  const leave = showDraft('localWhisperUrl', kept)
  kept.draft.type('new')
  // The next page renders its field before this one is cleaned up.
  const next = keptDraft('localWhisperUrl', 'old', { label: 'x', ...options, onError: () => {} })
  assert.equal(next, kept)
  leave()
  const leaveNext = showDraft('localWhisperUrl', next)
  assert.equal(next.draft.sync('old'), false)
  release()
  await settled()
  assert.deepEqual(commits, ['new'])
  next.draft.type('newer')
  assert.deepEqual(unsavedKinds(), ['settings'], 'the field on screen is still watched')
  next.draft.type('new')
  leaveNext()
  assert.deepEqual(unsavedKinds(), [])
})

/** The key forms with a settings store whose saves the test controls. */
async function withKeys(run) {
  const before = useSettingsStore.getState()
  const saved = []
  const refuse = new Map()
  useSettingsStore.setState({
    transcriptionEndpointUrl: 'https://one.example/v1',
    replaceApiKey: async (key, value) => { if (refuse.has(key)) throw new Error(refuse.get(key)); saved.push([key, value]) }
  })
  const leave = showKeyDrafts()
  try {
    await run({ saved, refuse, state: () => keyDraftState.getState() })
  } finally {
    refuse.clear()
    for (const key of Object.keys(keyDraftState.getState().drafts)) keyDrafts.setDraft(key, '')
    leave()
    await settled()
    useSettingsStore.setState(before, true)
  }
  assert.deepEqual(unsavedKinds(), [])
}

test('BUG-052: an API key that could not be saved is still in its field, with the reason, on return', () => withKeys(async ({ saved, refuse, state }) => {
  let leave = showKeyDrafts()
  refuse.set('openrouterApiKey', 'The keychain is locked')
  keyDrafts.setDraft('openrouterApiKey', 'sk-or-typed')
  leave()
  await settled()
  assert.deepEqual(unsavedKinds(), ['settings'])
  leave = showKeyDrafts()
  assert.equal(state().drafts.openrouterApiKey, 'sk-or-typed')
  assert.match(state().problems.openrouterApiKey, /keychain is locked/)
  refuse.clear()
  assert.equal(await keyDrafts.persist(), null)
  assert.deepEqual(saved, [['openrouterApiKey', 'sk-or-typed']])
  assert.equal(state().drafts.openrouterApiKey, '')
  assert.deepEqual(state().problems, {})

  // Cleared: nothing is left to greet the next visit.
  keyDrafts.setDraft('zernioApiKey', 'sk_part two')
  await keyDrafts.persist()
  keyDrafts.setDraft('zernioApiKey', '  ')
  leave()
  assert.equal(state().drafts.zernioApiKey, '')
  assert.deepEqual(state().problems, {})
}))

test('BUG-052: a key that can’t be saved holds up neither the other keys nor a test that doesn’t use it', () => withKeys(async ({ saved, refuse }) => {
  keyDrafts.setDraft('zernioApiKey', 'sk_part two')
  refuse.set('geminiApiKey', 'Invalid API key update')
  keyDrafts.setDraft('geminiApiKey', 'too-long')
  keyDrafts.setDraft('openrouterApiKey', 'sk-or-good')
  assert.equal(await keyDrafts.persist(['openrouterApiKey']), null, 'Test connection for OpenRouter goes ahead')
  assert.deepEqual(saved, [['openrouterApiKey', 'sk-or-good']])
  assert.match(await keyDrafts.persist(['geminiApiKey']), /Invalid API key update/)
  assert.match(await keyDrafts.persist(), /whole Zernio key/)
  assert.equal(await saveAllUnsavedWork(), false)
}))

test('BUG-052: a transcription key is saved only for the server whose address was shown when it was typed', () => withKeys(async ({ saved, refuse, state }) => {
  const key = 'transcriptionEndpointApiKey'
  const otherServer = /typed for a different server address/
  // Its save fails, then the address changes in the same form.
  refuse.set(key, 'busy')
  keyDrafts.setDraft(key, 'key-for-one')
  await keyDrafts.persist()
  refuse.clear()
  useSettingsStore.setState({ transcriptionEndpointUrl: 'https://two.example/v1' })
  assert.match(await keyDrafts.persist([key]), otherServer)
  assert.deepEqual(saved, [])
  assert.equal(state().drafts[key], 'key-for-one', 'still there, never sent')
  assert.match(state().problems[key], otherServer)
  assert.equal(await saveAllUnsavedWork(), false)
  assert.match(unsavedProblems().join(' '), otherServer)

  // Another path on the same server is the same server.
  keyDrafts.setDraft(key, 'key-for-two')
  useSettingsStore.setState({ transcriptionEndpointUrl: 'https://two.example/openai/v1' })
  assert.equal(await keyDrafts.persist(), null)
  assert.deepEqual(saved.at(-1), [key, 'key-for-two'])

  // The new address could not be saved: the key typed beside it isn't stored for the old one.
  let answer = 'Could not save this setting'
  const url = field('transcriptionEndpointUrl', 'https://two.example/openai/v1', {
    commit: async (value) => { await settled(); if (!answer) useSettingsStore.setState({ transcriptionEndpointUrl: value }); return answer }
  })
  url.draft.type('https://three.example/v1')
  void url.draft.save().catch(() => {})
  keyDrafts.setDraft(key, 'key-for-three')
  assert.match(await keyDrafts.persist(), addressFirst)
  // Now it can be: the key waits for the address on its way, and its old problem goes.
  answer = null
  void url.draft.save()
  assert.equal(await keyDrafts.persist(), null)
  assert.deepEqual(saved.at(-1), [key, 'key-for-three'])
  assert.deepEqual(state().problems, {})
  url.leave()
}))

const addressFirst = /address isn’t saved yet/

/** The address field beside the key, as main saves it: an address without http(s) is refused. */
const addressField = (saved) => field('transcriptionEndpointUrl', saved, {
  validate: (value) => { const checked = value ? checkEndpointUrl(value) : { ok: true }; return checked.ok ? null : checked.error },
  commit: async (value) => { await settled(); useSettingsStore.setState({ transcriptionEndpointUrl: value }); return null }
})

test('BUG-052: a key typed while no address is shown belongs to the next address saved, and to no other', () => withKeys(async ({ saved, refuse, state }) => {
  const key = 'transcriptionEndpointApiKey'
  // Typed before there is any address, as on first setup: main keeps it for the first one.
  useSettingsStore.setState({ transcriptionEndpointUrl: '' })
  refuse.set(key, 'busy')
  keyDrafts.setDraft(key, 'first-key')
  await keyDrafts.persist()
  useSettingsStore.setState({ transcriptionEndpointUrl: 'https://one.example/v1' })
  useSettingsStore.setState({ transcriptionEndpointUrl: 'https://two.example/v1' })
  refuse.clear()
  assert.match(await keyDrafts.persist(), /typed for a different server address/, 'it was for the first')
  useSettingsStore.setState({ transcriptionEndpointUrl: 'https://one.example/v1' })
  assert.equal(await keyDrafts.persist(), null)
  assert.deepEqual(saved, [[key, 'first-key']])

  // The address was cleared but that isn't saved: the key isn't for the server still saved.
  const url = addressField('https://one.example/v1')
  url.draft.type('')
  keyDrafts.setDraft(key, 'key-for-the-next')
  assert.match(await keyDrafts.persist(), addressFirst)
  assert.equal(saved.length, 1)
  url.draft.type('https://two.example/v1')
  await url.draft.save()
  assert.deepEqual(state().problems, {}, 'the address is saved, so its message goes')
  assert.equal(await keyDrafts.persist(), null)
  assert.deepEqual(saved.at(-1), [key, 'key-for-the-next'])
  url.leave()
}))

test('BUG-052: a key typed beside a mistyped address is saved once the address is corrected', () => withKeys(async ({ saved }) => {
  const key = 'transcriptionEndpointApiKey'
  useSettingsStore.setState({ transcriptionEndpointUrl: '' })
  const url = addressField('')
  for (const [typed, corrected] of [['api.groq.com/openai/v1', 'https://api.groq.com/openai/v1'], ['localhost:8000/v1', 'http://localhost:8000/v1'], ['http://api.groq.com/v1', 'https://api.groq.com/v1']]) {
    url.draft.type(typed)
    await url.draft.save().catch(() => {})
    keyDrafts.setDraft(key, `key for ${typed}`)
    assert.match(await keyDrafts.persist(), addressFirst)
    url.draft.type(corrected)
    await url.draft.save()
    assert.equal(await keyDrafts.persist(), null)
    assert.deepEqual(saved.at(-1), [key, `key for ${typed}`])
  }
  url.leave()
}))

test('BUG-052: a key typed beside an address that never got saved does not go to the one saved before', () => withKeys(async ({ saved, state }) => {
  const key = 'transcriptionEndpointApiKey'
  const url = addressField('https://one.example/v1')
  for (const shown of ['api.two.example/v1', 'http://two.example/v1', '']) {
    url.draft.type(shown)
    keyDrafts.setDraft(key, 'key-for-two')
    assert.match(await keyDrafts.persist(), addressFirst)
    // Changed elsewhere meanwhile: that isn't the address shown beside the key either.
    useSettingsStore.setState({ transcriptionEndpointUrl: 'https://three.example/v1' })
    assert.match(await keyDrafts.persist(), addressFirst)
    useSettingsStore.setState({ transcriptionEndpointUrl: 'https://one.example/v1' })
    url.draft.type('https://one.example/v1')
    assert.match(await keyDrafts.persist(), /typed for a different server address/, `beside "${shown}"`)
    assert.equal(await saveAllUnsavedWork(), false)
  }
  assert.deepEqual(saved, [])
  assert.equal(state().drafts[key], 'key-for-two')
  // Pasted again, now that the address is right.
  keyDrafts.setDraft(key, 'key-for-one')
  assert.equal(await keyDrafts.persist(), null)
  assert.deepEqual(saved, [[key, 'key-for-one']])
  url.leave()
}))

test('BUG-052: a key waits for every address save under way, not only the first', () => withKeys(async ({ saved }) => {
  const key = 'transcriptionEndpointApiKey'
  const order = []
  const replaceApiKey = useSettingsStore.getState().replaceApiKey
  useSettingsStore.setState({ replaceApiKey: async (...args) => { order.push(`key at ${useSettingsStore.getState().transcriptionEndpointUrl}`); return replaceApiKey(...args) } })
  const url = addressField('https://one.example/v1')
  url.draft.type('https://two.example/v1')
  void url.draft.save()
  keyDrafts.setDraft(key, 'key-for-two')
  const saving = keyDrafts.persist()
  url.draft.type('https://three.example/v1')
  void url.draft.save()
  assert.match(await saving, /typed for a different server address/)
  assert.equal(useSettingsStore.getState().transcriptionEndpointUrl, 'https://three.example/v1')
  assert.deepEqual([order, saved], [[], []])
  url.leave()
}))

test('BUG-052: saving a key never saves an address that is still being typed', () => withKeys(async ({ saved }) => {
  const url = addressField('https://one.example/v1')
  keyDrafts.setDraft('transcriptionEndpointApiKey', 'key-for-one')
  const saving = keyDrafts.persist()
  url.draft.type('https://one.exam')
  assert.equal(await saving, null, 'the saved address is still the one it was typed for')
  assert.deepEqual(saved, [['transcriptionEndpointApiKey', 'key-for-one']])
  assert.equal(useSettingsStore.getState().transcriptionEndpointUrl, 'https://one.example/v1')
  url.draft.type('https://one.example/v1')
  url.leave()
}))

test('BUG-052: text whose save fails comes back when the value changed elsewhere meanwhile', async () => {
  let release
  const draft = new SettingDraft('A', { commit: async () => { await new Promise((resolve) => { release = resolve }); return 'Could not save this setting' }, onError: () => {} })
  draft.type('typed')
  const saving = draft.save()
  assert.equal(draft.sync('elsewhere'), true)
  release()
  await assert.rejects(saving, /Could not save/)
  assert.equal(draft.value, 'typed')
  assert.equal(draft.error, 'Could not save this setting')
  assert.equal(draft.dirty(), true)
})

test('a video whose files can’t be read can still be deleted from its page (BUG-271)', () => {
  const before = useVideosStore.getState()
  try {
    useVideosStore.setState({ detail: null, detailError: 'This video’s project.json could not be read.', videos: [{ id: 'video-1', title: 'Broken' }] })
    const html = render(React.createElement(VideoDetailView, { videoId: 'video-1', onOpenStyle: () => {} }))
    assert.match(html, /could not be read/)
    assert.match(html, />Try again</)
    assert.match(html, />Delete video</)
    useVideosStore.setState({ detailError: null })
    assert.doesNotMatch(render(React.createElement(VideoDetailView, { videoId: 'video-1', onOpenStyle: () => {} })), />Delete video</, 'not while it is only loading')
  } finally { useVideosStore.setState(before) }
})

test('BUG-053: SkillImportDialog guards close/unmount mid-install and StyleBoardPanel checks sizes before arrayBuffer', () => {
  const ws = fs.readFileSync(path.join(__dirname, '../src/renderer/longform/StyleWorkspace.tsx'), 'utf8')
  assert.match(ws, /STYLE_IMAGE_MAX_BYTES/)
  assert.match(ws, /if \(!busyRef\.current\) onClose\(\)/)
  assert.match(ws, /installedId\.current !== stagingId && !busyRef\.current/)
  assert.match(ws, /addingRef\.current/)
  assert.match(ws, /pictures\.find\(\(file\) => file\.size > STYLE_IMAGE_MAX_BYTES\)/)
  assert.ok(ws.indexOf('file.size > STYLE_IMAGE_MAX_BYTES') < ws.indexOf('await file.arrayBuffer()'))
})

test('an answer about one video never becomes the warning for another (BUG-214)', () => {
  const asked = { style: 'warm', videoId: 'video-a' }
  const preview = { videoId: 'video-a', title: 'Video A', refused: null }
  assert.deepEqual(mod.exports.answerFor(asked, { style: 'warm', videoId: 'video-a' }, preview), { ...asked, preview }, 'Apply uses the video the answer is about')
  assert.equal(mod.exports.answerFor(asked, { style: 'warm', videoId: 'video-b' }, preview), null, 'another video was picked meanwhile')
  assert.equal(mod.exports.answerFor(asked, { style: 'cold', videoId: 'video-a' }, preview), null, 'another style was opened meanwhile')
})

test('a start goes on when its page is left: "starting" and the reason it was refused are still there (BUG-207)', async () => {
  const { useJobStartStore } = mod.exports
  const at = (place) => useJobStartStore.getState()[place]
  let answer
  let asked = 0
  const slow = () => { asked++; return new Promise((resolve) => { answer = resolve }) }
  const first = useJobStartStore.getState().start('create', slow, 'x')
  assert.equal(at('create').starting, true)
  assert.equal(await useJobStartStore.getState().start('create', slow, 'x'), null, 'a second click, also from the page opened again, starts nothing')
  assert.equal(asked, 1)
  assert.equal(at('jobs').starting, false, 'Jobs has its own')
  answer({ error: 'Add an OpenRouter key.' })
  assert.equal(await first, null)
  assert.deepEqual(at('create'), { starting: false, error: 'Add an OpenRouter key.' })
  const started = await useJobStartStore.getState().start('create', async () => ({ jobId: 'job-1' }), 'x')
  assert.deepEqual([started.jobId, at('create').error], ['job-1', null])
  await useJobStartStore.getState().start('jobs', async () => { throw new Error('') }, 'Could not start this job again.')
  assert.ok(at('jobs').error)
  useJobStartStore.getState().setError('jobs', null)
  assert.deepEqual(at('jobs'), { starting: false, error: null })
})

test('the chat stays with the saved choice, whatever its state, and never moves to a paid model by itself (BUG-208)', () => {
  const { chosenProvider, providerProblem } = mod.exports
  const state = (provider, statuses) => ({
    preferences: { provider, models: { claude: '', codex: '', openrouter: 'some/model' } },
    statuses: Object.fromEntries(['claude', 'codex', 'openrouter'].map((id) => [id, statuses[id] ? { id, state: statuses[id] } : null]))
  })
  for (const claude of ['unknown', 'signed-out', 'not-installed', 'connected', undefined]) {
    assert.equal(chosenProvider(state('claude', { claude, codex: 'connected', openrouter: 'connected' })), 'claude', String(claude))
  }
  assert.equal(providerProblem(state('claude', { claude: 'unknown', openrouter: 'connected' })), null, 'the message may be sent; Claude answers or says why not')
  assert.match(providerProblem(state('claude', { claude: 'signed-out', openrouter: 'connected' })), /isn’t signed in/)
  assert.match(providerProblem(state('claude', { claude: 'not-installed', openrouter: 'connected' })), /isn’t installed/)
  assert.equal(chosenProvider(state('openrouter', { claude: 'connected', openrouter: 'connected' })), 'openrouter', 'picked by the person')
  // Nothing chosen yet: the first connected one, OpenRouter only once the others have been checked.
  assert.equal(chosenProvider(state(null, { claude: 'signed-out', codex: 'connected', openrouter: 'connected' })), 'codex')
  assert.equal(chosenProvider(state(null, { openrouter: 'connected' })), null)
  assert.equal(chosenProvider(state(null, { claude: 'signed-out', codex: 'not-installed', openrouter: 'connected' })), 'openrouter')
})

test('the style chat’s picker shows a model name set by hand, beside the usual ones (BUG-276)', () => {
  const values = (...used) => modelOptions(...used).map((option) => option.value)
  const usual = values('sonnet')
  assert.ok(usual.includes('sonnet') && usual.includes('opus'))
  assert.deepEqual(values('claude-x', 'claude-x'), [...usual, 'claude-x'])
  assert.deepEqual(values('sonnet', 'claude-x'), [...usual, 'claude-x'], 'it stays on offer after another was chosen')
  assert.deepEqual(values('sonnet', undefined), usual)
})

test('a quick render has its own state: notes can be saved meanwhile, Apply and Render wait (BUG-267)', () => {
  const panel = fs.readFileSync(path.join(__dirname, '../src/renderer/longform/ReviewPanel.tsx'), 'utf8')
  assert.doesNotMatch(panel, /setBusy\('quick'\)/)
  assert.match(panel, /disabled=\{busy !== null \|\| !text\.trim\(\) \|\| !canEdit\} onClick=\{\(\) => void saveNote\(\)\}/)
  for (const run of ['apply', 'render']) assert.match(panel, new RegExp(`disabled=\\{busy !== null \\|\\| watching [^\\n]*runChapter\\('${run}'\\)`))
})

test('a page that fails is replaced by its reason and a Reload, until another page is opened (BUG-305)', () => {
  const boundary = new PageErrorBoundary({ children: 'the page', resetKey: 'jobs' })
  assert.equal(boundary.render(), 'the page')
  boundary.state = PageErrorBoundary.getDerivedStateFromError(new Error(`Broken ${HOSTILE_TEXT}`))
  const html = render(boundary.render())
  assert.match(html, /role="alert"[^>]*>This page ran into a problem/)
  assert.match(html, /Reload/)
  assert.ok(!html.includes('<img'), 'the reason is text, never markup')
  let cleared = null
  boundary.setState = (next) => { cleared = next }
  boundary.componentDidUpdate({ resetKey: 'jobs' })
  assert.equal(cleared, null, 'drawing the same page again would only fail again')
  boundary.componentDidUpdate({ resetKey: 'clip' })
  assert.deepEqual(cleared, { failed: null })
})

test('only the dialog in front takes the keys: a notice over "Keep or skip" hides it from them (BUG-322)', () => {
  const dialog = (system = false) => ({ closest: (selector) => (selector === '[data-layer="system"]' && system ? {} : null) })
  const page = (...open) => ({ querySelectorAll: (selector) => (selector === '[aria-modal="true"]' ? open : []) })
  const sorter = dialog(), notice = dialog(), update = dialog(true)
  assert.equal(isTopDialog(sorter, page(sorter)), true)
  assert.equal(isTopDialog(sorter, page(sorter, notice)), false)
  assert.equal(isTopDialog(notice, page(sorter, notice)), true)
  assert.equal(isTopDialog(sorter, page(update, sorter)), false, 'the system layer lies above, wherever it is in the page')
  assert.equal(isTopDialog(update, page(update, sorter)), true)
  assert.equal(isTopDialog(null, page()), false)
  // The sorter needs a document to be drawn, so its side is pinned by its source: the check comes before anything
  // it does with a key.
  const source = fs.readFileSync(path.resolve(__dirname, '../src/renderer/components/ClipSorter.tsx'), 'utf8').replace(/\r\n/g, '\n')
  assert.match(source, /const onKeyDown = [^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*if \(!isTopDialog\(panel\.current\)\) return\n/)
})

test('one Escape closes one dialog: only the one in front, and only a key nothing else has used', () => {
  const sorter = { closest: () => null }, notice = { closest: () => null }
  const page = (...open) => ({ querySelectorAll: () => open })
  const pressed = { defaultPrevented: false }, used = { defaultPrevented: true }
  assert.equal(keyIsFor(notice, pressed, page(sorter, notice)), true)
  assert.equal(keyIsFor(sorter, pressed, page(sorter, notice)), false)
  assert.equal(keyIsFor(sorter, used, page(sorter)), false, 'the notice has closed itself with this key already')
  // The dialogs need a document to be drawn, so each is pinned by its source: the check comes before anything else.
  const source = (file) => fs.readFileSync(path.resolve(__dirname, '../src/renderer', file), 'utf8').replace(/\r\n/g, '\n')
  for (const file of ['components/ui/ConfirmDialog.tsx', 'components/Changelog.tsx', 'components/EditInspector.tsx', 'longform/DeleteVideoDialog.tsx', 'longform/final-shared.tsx']) {
    assert.match(source(file), /const (?:onKeyDown|key) = \(\w+: KeyboardEvent\): void => \{\n\s*if \(!keyIsFor\(panel(?:Ref)?\.current, \w+\)\) return\n/, file)
  }
  assert.match(source('longform/ClaimPanel.tsx'), /'Escape' && !event\.defaultPrevented && !modalOpen\(\)/)
})

test('Back in the editor saves first, also with a notice about minutes that were not searched (BUG-205)', () => {
  // The editor wraps Back's own click, so Back must reach it bare: a notice around it hid the click, and a save that
  // failed on leaving lost the edits without a word.
  const source = (file) => fs.readFileSync(path.join(__dirname, '../src/renderer/components', file), 'utf8')
  assert.match(source('ClipList.tsx'), /<ClipEditor [^\n]*leading=\{props\.leading\} runNotice=\{notice\}/)
  assert.match(source('ClipEditor.tsx'), /const safeLeading = isValidElement[^\n]*leading\.props\.onClick\s*\n\s*\? cloneElement\(leading, \{ onClick: \(\) => \{ void save\(\)/)
  // Undone to what is saved, a save that failed before is no news any more (BUG-287).
  assert.match(source('ClipEditor.tsx'), /\{saveError && key !== savedKey\.current && <div role="alert"/)
})

test('the note about a framing that failed goes as soon as the framing set by hand is saved (BUG-313)', () => {
  // The editor needs a document, so this is pinned by its source: main takes the mark off the saved project, and the
  // editor's own copy of the clip keeps it until the project is opened again.
  const editor = fs.readFileSync(path.join(__dirname, '../src/renderer/components/ClipEditor.tsx'), 'utf8')
  assert.match(editor, /session\?\.project\.candidates\[selected\]\?\.framing_failed && <p/)
  assert.doesNotMatch(editor, /[{ (]candidate\.framing_failed/)
})
