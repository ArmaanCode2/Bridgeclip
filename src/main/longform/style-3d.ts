import { copyFileSync, existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { spawnCli } from '../assistant/cli-process'
import { logger, errorSummary } from '../logger'
import { isWithinDirectory } from '../security'
import { outputTail, resolveNpx } from './hyperframes-cli'
import { readJson, writeJsonAtomicAsync } from './json-file'
import { easeOn } from './pc-limit'
import { loadLongformSettings, longformDataFolder } from './settings'
import { skillFolder } from './skill'
import { holdStyle } from './style-busy'
import { asVersion } from './style-versions'
import { styleFolder, styleLibrary } from './styles'
import { taskEnvironment } from './task-common'
import { checkedLook3d, defaultLook3d, type StyleLook3d } from '../../shared/longform-look3d'
import type { StyleSummary } from '../../shared/longform-look'

/**
 * A style's 3D look in the Style workspace (docs/LONGFORM_NEXT_PLAN.md Phase 6): a starting `look3d`
 * block from the style's own palette, and a test picture of a flat cartoon 3D scene in that look, made
 * with HyperFrames and the skill's `three-kit.js` like a real 3D shot. No tokens.
 */

/** The HyperFrames version the 3D tests and the Phase 4 and 6 measurements used. */
const HYPERFRAMES_VERSION = '0.9.70'
const TEST_SECONDS = 6
const TEST_AT = 3
const TEST_TIMEOUT_MS = 4 * 60 * 1000
const STYLE_MAX = 5 * 1024 * 1024

function summaryOf(name: string): StyleSummary {
  const summary = styleLibrary().find((style) => style.name === name)
  if (!summary) throw new Error('That style is no longer in the styles folder.')
  return summary
}

/** style.json as an object, or an error that says so: it is about to be written back. */
function readStyleJson(folder: string): Record<string, unknown> {
  const raw = readJson(join(folder, 'style.json'), STYLE_MAX, folder)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('style.json can’t be read, so nothing was changed.')
  return raw as Record<string, unknown>
}

/** Adds a starting `look3d` to a style that has none, mapped to its palette. One version. */
export async function addStyleLook3d(name: unknown): Promise<StyleSummary[]> {
  const folder = styleFolder(name)
  const summary = summaryOf(name as string)
  if (!summary.palette.length) throw new Error('This style has no palette yet, so a 3D look has no colours to use.')
  const palette = summary.palette.map((colour) => ({ key: colour.key, shadow: colour.shadow !== null, role: colour.role }))
  await holdStyle(name as string, '3d', async () => {
    // The same test the panel makes: a look3d that isn't an object counts as none, and is replaced.
    if (checkedLook3d(readStyleJson(folder).look3d, palette).look) throw new Error('This style already has a 3D look. Change it in the chat.')
    await asVersion(folder, 'Added a 3D look', async () => {
      const style = readStyleJson(folder)
      style.look3d = defaultLook3d(palette)
      await writeJsonAtomicAsync(join(folder, 'style.json'), style)
    })
  })
  return styleLibrary()
}

/** The test chapter: a root with the palette as CSS variables, one 3D shot, and the skill's three-kit.js. */
function writeTestProject(dir: string, summary: StyleSummary, look: StyleLook3d, kit: string): void {
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(join(dir, 'compositions'), { recursive: true })
  mkdirSync(join(dir, 'assets', 'js'), { recursive: true })
  copyFileSync(kit, join(dir, 'assets', 'js', 'three-kit.js'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'style-3d-test', private: true, type: 'module' }, null, 2))
  writeFileSync(join(dir, 'hyperframes.json'), JSON.stringify({ paths: { blocks: 'compositions', components: 'compositions/components', assets: 'assets' } }, null, 2))
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ id: 'style-3d-test', name: 'style-3d-test' }, null, 2))
  // Palette keys and colours were checked when the style was read; keys become CSS names, so only safe ones.
  const vars = summary.palette
    .filter((colour) => /^[A-Za-z][\w-]{0,40}$/.test(colour.key))
    .flatMap((colour) => [`--c-${colour.key}: ${colour.hex};`, ...(colour.shadow ? [`--c-${colour.key}-shadow: ${colour.shadow};`] : [])])
    .join(' ')
  writeFileSync(join(dir, 'index.html'), `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=1920, height=1080" />
    <script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
    <script>window.CH = { start: function () { return 0; }, dur: function () { return ${TEST_SECONDS}; } };</script>
    <style>
      :root { ${vars} }
      html, body { margin: 0; width: 1920px; height: 1080px; overflow: hidden; background: #000; }
    </style>
  </head>
  <body>
    <div id="root" data-composition-id="style-3d-test" data-start="0" data-duration="${TEST_SECONDS}" data-width="1920" data-height="1080">
      <div id="h-s01" class="clip" data-composition-id="test-s01" data-composition-src="compositions/s01.html" data-start="0" data-duration="${TEST_SECONDS}" data-track-index="1" data-width="1920" data-height="1080"></div>
    </div>
    <script>
      var tl = gsap.timeline({ paused: true });
      tl.set({}, {}, ${TEST_SECONDS});
      window.__timelines = window.__timelines || {};
      window.__timelines["style-3d-test"] = tl;
    </script>
  </body>
</html>
`)
  writeFileSync(join(dir, 'compositions', 's01.html'), `<template>
  <style>
    #s01-root { position: absolute; inset: 0; overflow: hidden; }
    #s01-gl { position: absolute; left: 0; top: 0; width: 1920px; height: 1080px; display: block; }
  </style>
  <div id="s01-root" data-composition-id="test-s01" data-start="0" data-width="1920" data-height="1080">
    <canvas id="s01-gl" width="1920" height="1080"></canvas>
  </div>
  <script>
    window.__hf = window.__hf || {};
    window.__hf.buildReady = window.__hf.buildReady || {};
    window.__hf.buildReady["test-s01-3d"] = new Promise(function (resolve, reject) {
      window.__3d_s01 = resolve;
      setTimeout(function () { reject(new Error("Three.js or the 3D scene did not load within 30 seconds (is the network up?)")); }, 30000);
    });
  </script>
  <script type="module">
    import * as THREE from "https://cdn.jsdelivr.net/npm/three@0.181.2/+esm";
    import { threeShot } from "./assets/js/three-kit.js";
    const S = threeShot(THREE, { shot: "s01", canvas: "s01-gl", look: ${JSON.stringify(look)} });
    const cell = S.outlined(new THREE.SphereGeometry(1.6, 64, 48), "body");
    S.scene.add(cell);
    const doorGeo = new THREE.CylinderGeometry(0.26, 0.26, 0.12, 40);
    for (let i = 0; i < 6; i++) {
      const phi = Math.acos(1 - 2 * (i + 0.5) / 6), theta = Math.PI * (1 + Math.sqrt(5)) * i;
      const n = new THREE.Vector3(Math.sin(phi) * Math.cos(theta), Math.cos(phi), Math.sin(phi) * Math.sin(theta));
      const door = S.outlined(doorGeo, "accent", 0.12);
      door.position.copy(n.clone().multiplyScalar(1.62));
      door.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), n);
      cell.add(door);
    }
    const warm = S.outlined(new THREE.TorusKnotGeometry(0.45, 0.16, 96, 16), "warm", 0.08);
    warm.position.set(3.1, 0.9, -0.6);
    S.scene.add(warm);
    const beads = S.beads({ count: 24, seed: 7, role: "particles" });
    S.draw((t, k) => {
      S.orbit(k, { from: -0.5, to: 0.7, radius: [9.4, 8.2], height: [1.8, 1.4] });
      cell.rotation.y = t * 0.2;
      warm.rotation.set(t * 0.6, t * 0.4, 0);
      beads(t);
    });
  </script>
</template>
`)
}

/** Runs HyperFrames and waits for it; the output's last lines when it fails. */
async function runSnapshot(dir: string, out: string): Promise<void> {
  const npx = resolveNpx()
  if (!npx) throw new Error('Node.js (npx) was not found. HyperFrames needs it; install Node.js, then try again.')
  const storage = loadLongformSettings().storageFolder
  if (!storage) throw new Error('Choose a storage folder in Long-form Settings first.')
  const env = taskEnvironment(npx.pathValue, { videoFolder: dir, storageFolder: storage })
  const cwd = join(longformDataFolder(), 'hyperframes')
  mkdirSync(cwd, { recursive: true })
  const run = spawnCli(npx, ['--yes', `hyperframes@${HYPERFRAMES_VERSION}`, 'snapshot', dir, '--at', String(TEST_AT), '--no-end', '--output', out], { cwd, env })
  easeOn(run.child)
  run.child.stdin?.on('error', () => {})
  run.child.stdin?.end()
  let output = ''
  const keep = (chunk: Buffer): void => { output = (output + chunk.toString('utf8')).slice(-16 * 1024) }
  run.child.stdout?.on('data', keep)
  run.child.stderr?.on('data', keep)
  const timer = setTimeout(() => run.stop(), TEST_TIMEOUT_MS)
  const exit = await run.exited
  clearTimeout(timer)
  if (exit.code !== 0) {
    const why = exit.code === null ? ' (stopped after 4 minutes: Three.js and GSAP load from the internet, so check the connection)' : ''
    throw new Error(`HyperFrames couldn’t make the 3D test${why}.\n${outputTail(output)}`)
  }
}

/** `refs/` inside the style, made when missing; refused when the style is gone or `refs` is a link. */
function refsFolder(name: string): string {
  const folder = styleFolder(name)
  const refs = join(folder, 'refs')
  if (existsSync(refs) && (!lstatSync(refs).isDirectory() || lstatSync(refs).isSymbolicLink() || !isWithinDirectory(refs, folder))) {
    throw new Error('The style’s refs folder is not a plain folder inside the style.')
  }
  mkdirSync(refs, { recursive: true })
  return refs
}

/**
 * A picture of a flat cartoon 3D scene (a cell with doors, a knot, particles) in the style's 3D look,
 * saved as refs/3d-test.png. Needs the style's look3d, the skill's three-kit.js (1.6.0) and the network
 * (Three.js and GSAP come pinned from a CDN, as in the chapters).
 */
export async function makeStyleTest3d(name: unknown): Promise<StyleSummary[]> {
  const folder = styleFolder(name)
  const style = name as string
  const summary = summaryOf(style)
  if (!summary.look3d) throw new Error('This style has no 3D look yet. Add one first.')
  const kit = join(skillFolder(), 'templates', 'chapter', 'three-kit.js')
  if (!existsSync(kit)) throw new Error('The 3D test needs version 1.6.0 or newer of the armaan-longform skill (templates/chapter/three-kit.js).')
  // The look as the style holds it now, with the defaults filled in, exactly as a 3D shot would get it.
  const look = checkedLook3d(readStyleJson(folder).look3d, summary.palette.map((colour) => ({ key: colour.key, shadow: colour.shadow !== null }))).look
  if (!look) throw new Error('This style’s 3D look can’t be read.')
  const dir = join(longformDataFolder(), 'style-work', style, '3d-test')
  try {
    // Held for the whole render: the chat, Delete and a new video wait, and a second test is refused.
    await holdStyle(style, '3d', async () => {
      writeTestProject(dir, summary, look, kit)
      const out = join(dir, 'snaps')
      await runSnapshot(dir, out)
      const picture = join(out, `frame-00-at-${TEST_AT}s.png`)
      if (!existsSync(picture) || !lstatSync(picture).isFile()) throw new Error('HyperFrames finished but made no picture.')
      copyFileSync(picture, join(refsFolder(style), '3d-test.png'))
    })
  } catch (error) {
    logger.warn('longform.style_3d.test_failed', errorSummary(error))
    throw error
  }
  return styleLibrary()
}

