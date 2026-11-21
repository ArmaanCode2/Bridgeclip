# Long-form: flat cartoon 3D shots (recipe and measurements)

Written in Phase 4 of `docs/LONGFORM_NEXT_PLAN.md` (2026-11-21). Phase 6 moved the recipe into the armaan-longform skill 1.6.0: `tasks/animate.md` "3D shots" and `templates/chapter/three-kit.js`. This file keeps the measurements behind it.

## Phase 6: a whole chapter

The whole of ch05 (50.3 s, 1510 frames) of a copy, rendered with HyperFrames 0.9.70: as it is, and with three shots rebuilt in 3D with `three-kit.js` (s01 a cell with doors, s05 the cell with insulin beads, s08 a glucose molecule; 23.3 s of 3D).

| Render | Workers | Time | Frame scan |
|---|---|---|---|
| 2D | 2 (chosen by HyperFrames) | 16 min 26 s | flags frame 822, the known one-frame high-five star |
| 3D | 1 (chosen by HyperFrames: "webgl-context detected", so it falls back to screenshot capture) | 28 min 58 s | clean |
| 3D | 2 (`--workers 2`) | 16 min 2 s | clean |

- **A chapter with 3D shots renders with two workers** (the skill says so and records `renderWorkers: 2`; BridgeClip's Render chapter uses two for a chapter with `three-kit.js`). With two, it took the 2D chapter's time.
- The one-worker and two-worker 3D renders look the same: SSIM 0.997, PSNR 52 dB, lowest single frame 0.992 (`compare-1v2.txt` and `ssim-1v2.txt` next to the renders). 1435 of 1510 frames differ in their bytes, most likely because the two runs split the encode differently (not checked further).
- The test shots passed no `look`, so they used three-kit's defaults (the same values as `LOOK3D_DEFAULTS`); a style's own `look3d` was exercised by Make a 3D test.
- **When Three.js can't load:** the render hold rejects after 30 seconds and the render fails with "Three.js or the 3D scene did not load within 30 seconds (is the network up?)" (tested with a wrong Three.js address: it failed after 44 s). Without the rejection, HyperFrames gives up by itself after about 55 s with only "buildReady never resolved".
- **The GPU:** HyperFrames' probe in this render reports hardware WebGL through ANGLE on the **AMD Radeon integrated GPU**. Putting its browser on the RTX 3050 needs a Windows graphics setting that wasn't changed. `--gpu` (NVENC encoding) had no effect with two workers: the file was still encoded by x264 (HyperFrames needs the software encoder for fixed-length segments). Forced hardware WebGL (`--browser-gpu`) is what it picks anyway.
- **Timing on this laptop varies a lot:** the same 12-second render took 1 min 54 s once and 5 min 13 s later, with byte-identical output. The numbers above are single runs; the one-worker slowdown matches the halved parallelism, but its exact size isn't firm.
- The limits stay as proposed (up to 3 shots of up to 12 s, about 10 bodies and 300 pieces): the test chapter had 3 shots and 23 s of 3D.

## What was tested

One shot of ch05 (`s05`, 8.6 s, frames 663–920) of a **copy** of the insulin video, built again as a flat cartoon 3D scene: a toon-shaded cell (three flat light steps) with ink outlines, six yellow doors, 28 cyan beads on seeded orbits, a 120° camera orbit with a slow push-in, and a 2D label over it. HyperFrames 0.9.70, Three.js 0.181.2, on a laptop with an AMD Radeon integrated GPU and an RTX 3050 Laptop (4 GB), 16 cores.

**Which GPU drew it:** hardware WebGL through ANGLE (Direct3D 11). The adapter isn't named in these renders' logs; the HyperFrames probe in an earlier full render on this laptop (the real ch05, 0.9.69, same automatic mode) reports the **AMD Radeon integrated GPU**, so the RTX 3050 was most likely not used. `--browser-gpu` (forced) gave a byte-identical file, which only shows both modes picked the same path.

| Render of the same 8.6 s (HyperFrames' own "rendered in") | Times | Per extra video second¹ |
|---|---|---|
| The original 2D shot (images, clip-paths, characters) | 64.6 s, 67.2 s | about 6.2 s |
| 3D, light (1 cell, 6 doors, 28 beads) | 49.7 s, 46.7 s, 49.3 s (54.1 s and 57.1 s with other work running) | about 3.6 s |
| 3D, heavy stress test (8 cells, 300 beads, each with an outline) | 87.1 s | about 8.6 s |

¹ A 1-second render of the same shot takes 21.4 s (3D) or 19.1 s (2D) whatever is in it: browser start, page, audio, encoder. Per extra video second = (time − that) / 7.6 s. Each 8.6-second render also loses about 10 s (3D) to 17 s (2D) to HyperFrames 0.9.70 retrying three chunks in screenshot mode on Windows ("Capture attempt made no forward progress … retrying in screenshot mode", in the 2D renders too); the figures include it. Add about 7 s of `npx` start-up to each time for the wall clock.

| Check | Result |
|---|---|
| Same sources rendered six times | Byte-identical MP4s, every one of the 258 frames the same. Deterministic **on this machine and driver**; HyperFrames notes hardware WebGL can differ between drivers, and `--no-browser-gpu` (software) is its deterministic path |
| Frame scan (`scripts/frame_scan.py`) | 3D light and heavy: clean (the heavy one lists 187 "large jumps" for information: 300 moving beads at the scan's 240×135 size; the verdict stays clean). The 2D slice flags frame 159, which is ch05 frame 822, the known one-frame high-five star |
| GPU memory | **Not measured.** `nvidia-smi` read 0, and the Windows GPU counters showed 0 for the render's Chrome processes. Whether 3D fits the 4 GB card is open, and so is whether the RTX is used at all |
| `hyperframes lint` | 0 errors, 0 warnings |

**A whole chapter costs more per second than a slice.** The real ch05 (50.3 s, 2D) took 15 min 14 s, about 18 s per video second, three times the slice figure above. The numbers here compare 3D with 2D; they don't set a chapter's render time.

## Limits for Phase 6 (provisional)

All three are provisional until Phase 6 renders one whole chapter with 3D shots.

| Limit | Value | Based on |
|---|---|---|
| 3D shots per chapter | up to 3 | Chosen: keeps the 2D look in charge. Every 3D shot keeps its own WebGL context and drawing buffer for the whole chapter |
| Length of one 3D shot | up to 12 s | Chosen: a camera orbit longer than that drags. Tested at 8.6 s |
| Scene size | up to about 10 outlined bodies and 300 small pieces | Tested once: the heavy scene (8 + 300) rendered at about 1.4× the busy 2D shot's cost per second |
| Mascots | 2D only | Plan § 6 |

## Recipe

1. **A 3D shot is a normal shot.** One sub-composition `compositions/sNN.html`, mounted by `make_index.py`, with its own one GSAP timeline registered at `window.__timelines["<chapter>-sNN"]` (for 2D labels over the 3D, and the shot's length: end it with `tl.set({}, {}, DUR)`). That timeline is why the shot root needs no `data-duration`: the adapter guide's rule is for compositions with no timeline.
2. **Hold the render until Three.js has loaded.** A classic script before the module registers `window.__hf.buildReady["<chapter>-sNN-3d"] = new Promise(r => window.__sNNReady = r)`, and the module calls `window.__sNNReady()` after its first draw. Without it, a slow CDN could give blank first frames (the adapter waits on `THREE.DefaultLoadingManager` only once the import has finished).
3. **Load Three.js as a module inside the shot's `<template>`**, pinned, the way chapters load GSAP today (the render needs the network for it; vendoring a copy into `assets/js/` is better and untested):
   `import * as THREE from "https://cdn.jsdelivr.net/npm/three@0.181.2/+esm";` and then `window.THREE = THREE;` (the runtime waits for `THREE.DefaultLoadingManager` only when it can see it on `window`). A module script inside a shot's template runs (tested).
4. **Time is the chapter's, not the shot's.** The three adapter sends root time to every listener. Subtract the host's start, because the shot's GSAP timeline runs on host time and the 3D must match it: `const START = Number(document.getElementById("h-sNN").getAttribute("data-start"))` (22.096 for s05, where `CH.start("s05")` says 22.1: `make_index.py` starts each host 4 ms early). Then `t = clamp(time - START, 0, DUR)`. Render on `window.addEventListener("hf-seek", e => renderAt(e.detail.time))` and once at load with `window.__hfThreeTime`.
5. **Draw only when the shot's time changes.** Every 3D shot hears every seek of the chapter. Keep the last drawn `t` and return early when the clamped `t` equals it: outside the shot's time nothing is drawn, and the canvas already holds the right picture when the clip shows (tested: byte-identical output).
6. **Fixed output.** `<canvas width="1920" height="1080">`, `renderer.setPixelRatio(1)`, `renderer.setSize(1920, 1080, false)`, `antialias: true`, `preserveDrawingBuffer: true` (used in the test; not tried without; it keeps one extra buffer per shot), clear colour from the palette. No `requestAnimationFrame`, `setAnimationLoop`, `Date.now()` or clock deltas: every position is a function of `t`.
7. **The flat cartoon look.**
   - Colours from the palette's CSS variables (the kit already has `KIT.cv(role)`; `three-kit.js` should wrap it): `new THREE.Color(KIT.cv("primary"))`.
   - `MeshToonMaterial` with a three-step `gradientMap`: a `DataTexture` of `[90, 170, 255]` in `RedFormat`, `NearestFilter`, no mipmaps.
   - Ink outlines: the same geometry again with `MeshBasicMaterial({ color: <deep-shadow>, side: THREE.BackSide })`, scaled by 1.035 for big bodies and up to 1.18 for small beads.
   - One `AmbientLight` (0.55) and one `DirectionalLight` (2.2) from the upper right. No shadows, no environment maps, no glossy materials, no post-processing.
8. **Seeded motion.** Randomness only from `KIT.rng(seed)` at build time; motion from `t` (orbits as `angle = a0 + t * speed`). Camera paths eased in code (smoothstep), from `t`.
9. **Check like any shot:** `npx hyperframes lint`, a snapshot at three times inside the shot (the snapshot shows the 3D), the render, and the frame scan (its "large jumps" list grows with many moving pieces; only the verdict counts).

## The test shot

`compositions/s05.html` of the test copy, kept as the reference (about 130 lines). Phase 6 turns its helpers (toon material, outline, palette colour, host time, the render hold) into `three-kit.js`.

```html
<script>
  window.__hf = window.__hf || {};
  window.__hf.buildReady = window.__hf.buildReady || {};
  window.__hf.buildReady["ch05-s05-3d"] = new Promise(function (resolve) { window.__s05Ready = resolve; });
</script>
<script type="module">
  import * as THREE from "https://cdn.jsdelivr.net/npm/three@0.181.2/+esm";
  window.THREE = THREE;
  var css = getComputedStyle(document.documentElement);
  var col = function (role) { return new THREE.Color(css.getPropertyValue("--c-" + role).trim()); };
  var host = document.getElementById("h-s05");
  var START = host ? Number(host.getAttribute("data-start")) : CH.start("s05");
  var DUR = CH.dur("s05");
  var renderer = new THREE.WebGLRenderer({ canvas: document.getElementById("s05-gl"), antialias: true, alpha: false, preserveDrawingBuffer: true });
  renderer.setPixelRatio(1);
  renderer.setSize(1920, 1080, false);
  renderer.setClearColor(col("deep"), 1);
  var steps = new Uint8Array([90, 170, 255]);
  var ramp = new THREE.DataTexture(steps, steps.length, 1, THREE.RedFormat);
  ramp.minFilter = ramp.magFilter = THREE.NearestFilter; ramp.generateMipmaps = false; ramp.needsUpdate = true;
  var toon = function (role) { return new THREE.MeshToonMaterial({ color: col(role), gradientMap: ramp }); };
  var outlined = function (geometry, material, width) {
    var group = new THREE.Group();
    group.add(new THREE.Mesh(geometry, material));
    var hull = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color: col("deep-shadow"), side: THREE.BackSide }));
    hull.scale.setScalar(1 + width);
    group.add(hull);
    return group;
  };
  // … scene, lights, the cell, doors and seeded beads …
  var lastT = null;
  function renderAt(rootTime) {
    var t = Math.min(Math.max(rootTime - START, 0), DUR);
    if (t === lastT) return;
    lastT = t;
    var k = t / DUR, e = k * k * (3 - 2 * k);
    // camera, rotations and bead positions from t only
    renderer.render(scene, camera);
  }
  window.addEventListener("hf-seek", function (event) { renderAt(event.detail.time); });
  renderAt(window.__hfThreeTime || START);
  window.__s05Ready();
</script>
```

## Not tested (Phase 6 does these first)

- Which GPU the render uses: capture HyperFrames' `browserGpuMode probe` line (or `hyperframes doctor`). To use the RTX 3050, set the headless browser to "High performance" in Windows' Graphics settings, then measure again, GPU memory included.
- A whole chapter with 3D shots (only one shot range was rendered), joins into and out of a 3D shot, and several 3D shots in one chapter.
- `InstancedMesh` for many small pieces (it should be cheaper than one mesh each).
- Rendering without the network (Three.js from a local copy).
- Rendering without `preserveDrawingBuffer`.
- Another machine or GPU driver.
