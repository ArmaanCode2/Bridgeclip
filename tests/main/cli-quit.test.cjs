'use strict'
// Quitting BridgeClip must end the whole chain a CLI run started. On Windows the processes BridgeClip
// started itself end with it, and that includes a `taskkill` still at work, but what a cmd in the chain
// started does not. A quit with Review open left HyperFrames' player (npx -> cmd -> node) running for good.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { tempDir, ROOT } = require('../zernio/support/load-main.cjs')

const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** What the CLI starts: it writes its process id, then runs on. It holds BridgeClip's output open, as the player does. */
const PLAYER = `require('fs').writeFileSync(process.env.PID_FILE, String(process.pid)); setTimeout(() => {}, 60000)`
/** The CLI. As npx does, it starts its program through cmd on Windows (Node would end a direct child of its own). */
const CLI = `
  const [command, args] = process.platform === 'win32'
    ? ['cmd.exe', ['/d', '/s', '/c', '""' + process.execPath + '" "' + process.env.PLAYER_FILE + '""']]
    : [process.execPath, [process.env.PLAYER_FILE]]
  require('child_process').spawn(command, args, { stdio: 'inherit', windowsVerbatimArguments: true })
  setInterval(() => {}, 1000)`
/** BridgeClip: starts the CLI, waits for the player, then quits as will-quit does. */
const APP = `
  const { loadMain } = require('./tests/zernio/support/load-main.cjs')
  const app = loadMain("export * from './src/main/assistant/cli-process'; export * from './src/main/longform/board-video'; export * from './src/main/longform/style-refs'", { electron: { app: { isPackaged: false, getPath: () => process.cwd() } } })
  const board = process.env.STARTED_BY === 'board'
  const abort = new AbortController()
  const run = board ? null : app.spawnCli({ command: process.execPath, prefixArgs: [], pathValue: '' }, ['-e', ${JSON.stringify(CLI)}], { cwd: process.cwd(), env: process.env })
  if (board) app.runProcess(process.execPath, ['-e', ${JSON.stringify(CLI)}], { timeout: 60000, signal: abort.signal, env: process.env }).catch(() => {})
  const quit = () => { if (board) { abort.abort(); app.stopBoardVideosForQuit() } else app.stopAllCliRuns(); process.exit(0) }
  const timer = setInterval(() => {
    let started = false
    try { started = require('fs').readFileSync(process.env.PID_FILE, 'utf8') !== '' } catch {}
    if (!started) return
    clearInterval(timer)
    const gap = Number(process.env.STOPPED_BEFORE_MS)
    if (gap < 0) return quit()
    run.stop()
    setTimeout(quit, gap)
  }, 20)`

/** Runs APP; `stoppedBeforeMs`: how long before the quit the run was already told to stop, or -1 for not at all. */
async function quitWith(dir, stoppedBeforeMs, startedBy = 'cli') {
  const pidFile = path.join(dir, `player${stoppedBeforeMs}${startedBy}.pid`)
  const playerFile = path.join(dir, 'player.cjs')
  fs.writeFileSync(playerFile, PLAYER)
  const app = spawn(process.execPath, ['-e', APP], { cwd: ROOT, env: { ...process.env, PID_FILE: pidFile, PLAYER_FILE: playerFile, STOPPED_BEFORE_MS: String(stoppedBeforeMs), STARTED_BY: startedBy }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  let errors = ''
  app.stderr.on('data', (chunk) => { errors += chunk })
  let closed = false
  app.once('close', () => { closed = true })
  let player = 0
  try {
    const code = await new Promise((resolve) => app.once('exit', resolve))
    assert.equal(code, 0, errors)
    player = Number(fs.readFileSync(pidFile, 'utf8'))
    for (let tries = 0; tries < 30 && (alive(player) || !closed); tries++) await wait(100)
    return { playerLeft: alive(player), outputHeldOpen: !closed }
  } finally {
    if (player && alive(player)) process.kill(player, 'SIGKILL')
  }
}

test('quitting ends what a running CLI started, also when it was told to stop just before', { timeout: 40_000 }, async () => {
  const { dir, cleanup } = tempDir('bridgeclip-cli-quit-')
  try {
    const gaps = [-1, 0, 50, 100, 200]
    const results = await Promise.all(gaps.map((gap) => quitWith(dir, gap)))
    gaps.forEach((gap, index) => assert.deepEqual(results[index], { playerLeft: false, outputHeldOpen: false }, gap < 0 ? 'still running at the quit' : `told to stop ${gap} ms before the quit`))
  } finally { cleanup() }
})

test('quitting ends what a reference video’s download started (yt-dlp.exe is a launcher with a Python child)', { timeout: 40_000 }, async () => {
  const { dir, cleanup } = tempDir('bridgeclip-board-quit-')
  try {
    assert.deepEqual(await quitWith(dir, -1, 'board'), { playerLeft: false, outputHeldOpen: false })
  } finally { cleanup() }
})
