'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { loadMain, tempDir, fakeElectron, ROOT } = require('../zernio/support/load-main.cjs')

// BUG-027: every fixed message and hint the bridge can send reaches the Jobs page as written. Main
// replaces any worker text with a slash or a web address by a generic sentence, so the bridge's own
// table must contain none.

/** FAILURES from bridge_runner.py, read with Python's ast: nothing in the bridge is imported or run. */
function bridgeFailures() {
  const script = [
    'import ast, json, sys',
    'tree = ast.parse(open(sys.argv[1], encoding="utf-8").read())',
    'for node in tree.body:',
    '    targets = node.targets if isinstance(node, ast.Assign) else [node.target] if isinstance(node, ast.AnnAssign) else []',
    '    if any(getattr(target, "id", None) == "FAILURES" for target in targets):',
    '        print(json.dumps([[message, hint] for _, message, hint in ast.literal_eval(node.value)]))'
  ].join('\n')
  for (const python of ['python', 'python3']) {
    const run = spawnSync(python, ['-I', '-c', script, path.join(ROOT, 'bridge', 'bridge_runner.py')], { encoding: 'utf8' })
    if (run.status === 0 && run.stdout.trim()) return JSON.parse(run.stdout)
  }
  return null
}

test('every message and hint in the bridge’s failure table passes main’s text check unchanged', (t) => {
  const failures = bridgeFailures()
  if (!failures) return t.skip('needs Python to read bridge_runner.py')
  const { dir, cleanup } = tempDir('bridgeclip-bridge-text-')
  try {
    const { electron } = fakeElectron(dir)
    const { safeBridgeText } = loadMain(`export { safeBridgeText } from './src/main/pipeline-runner'`, { electron })
    assert.ok(failures.length > 50, `the table was read (${failures.length} rows)`)
    const changed = failures.flat().filter((text) => safeBridgeText(text) !== text)
    assert.deepEqual(changed, [], 'these would show as "The clipping engine could not complete this step."')
  } finally { cleanup() }
})
