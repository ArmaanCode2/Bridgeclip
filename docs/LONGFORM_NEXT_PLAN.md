# Long-form: next plan (hand-off)

This file is the hand-off for the next round of Long-form work in BridgeClip. A new agent should be able to read it once and know what exists, what to build, in what order, and which rules keep the app from breaking.

Written 2026-11-19, after the user approved the phases below. Updated the same day: skills for styles (Phase 3) and adding a skill from a zip (Phase 8). Read it whole before touching code.

---

## 0. How to work with this user

| Rule | Detail |
|---|---|
| Explain first, then build | Before writing code, explain your understanding of the phase you are about to build in plain words and tables, and wait for the user's "yes". |
| One phase at a time | Build, check and finish one phase before starting the next. Each phase must work on its own. |
| Simple words and tables | English is not the user's first language. Short sentences, tables, no jargon walls. |
| Ask before committing and before building the installer | Commit only when the user says so. Build the Windows installer only when asked. |
| Don't run tests or experiments when the user only asks for a plan | When building, do run the checks in § 4. |
| Never touch the clip maker's Twitch chat feature | It is finished (commits `7a2d037`, `90a2d76`, `61dd3ad`, `90b5694`). This plan is Long-form only. |
| Never test on the user's real videos | Use copies (see § 4). The real project is `E:\antigravity\longform\projects\why-does-human-body-becomes-insulin-resistant`. |

---

## 1. Where things stand

| Item | State |
|---|---|
| Branch | `longform-mode` (not pushed). Main branch is `master`. |
| Last commits | `f9fcdf7` Offer Keep after a no-log chapter run, and redo with the task's renders moved · `0c3506f` Let a flagged chapter render be kept, and make Redo render again · `90b5694`…`7a2d037` Twitch chat check (clip maker) · `3201c16` Long-form saved voices |
| Installed app | `E:\antigravity\bridgeclip\system` (user installs from `code\dist\BridgeClip-0.1.19-win-x64.exe`, built from `f9fcdf7`) |
| Long-form storage | `E:\antigravity\longform\` → `projects\`, `styles\`, `library\`, `.cache\` (npm cache); `voices\` appears when a voice is first saved; `skills\` appears when a skill is first imported (Phase 8) |
| App settings | `%APPDATA%\BridgeClip\settings.json`, Long-form settings and `longform\activity.json` in `%APPDATA%\BridgeClip\longform\` |
| Earlier design docs | `docs/LONGFORM_PLAN.md` (the original plan, decisions and phases 0–9), `docs/LONGFORM_PHASE2.md` |
| Skill | `C:\Users\armaa\.claude\skills\armaan-longform\` version **1.8.0** (`VERSION`; 1.2.0 chapter notes, 1.3.0 fix runs from Director review, 1.4.0 the Style workspace chat, 1.5.0 the motion kit, 1.6.0 flat 3D shots, 1.7.0 planned flashes, 1.8.0 imported skills in the style chat), copies in `~\.gemini\skills\armaan-longform\` and `~\.gemini\antigravity\skills\armaan-longform\`, backups in `E:\antigravity\bridgeclip\skill-backups\` (latest: `armaan-longform-1.7.0`) |
| HyperFrames skills | `~\.claude\plugins\cache\claude-plugins-official\hyperframes\0.8.61\skills\` (Three.js adapter: `hyperframes-animation/adapters/three.md`; preview, selection, render: `hyperframes-cli/references/preview-render.md`) |

---

## 2. How Long-form works today (the parts this plan touches)

### 2.1 Phases and the runner

| Piece | File | What it does |
|---|---|---|
| Phase list and live state | `src/main/longform/phases.ts` | Builds each phase's `PhaseView` (status, choices, `canContinue`, `canKeep`) from `project.json` |
| Runner | `src/main/longform/runner.ts` | Owns every phase change: queue, start, continue, stop, finish. `runPhase` starts tasks; chapters end with BridgeClip's frame scan. `finishPhase`, `endScan`, `endPhase` write the result. `isVideoBusy` counts queued/running phases, limit timers, hand scans and Keep scans. |
| Claude tasks | `src/main/longform/claude-task.ts`, `task-common.ts` | Runs Claude Code with `--model`, `--effort`, `--permission-mode acceptEdits`, `--add-dir <storage>`, `--allowedTools CLAUDE_TASK_TOOLS`, `--disallowedTools Bash(agy:*)`. The prompt is built by `taskPrompt()`: `Use the armaan-longform skill in task mode: task=<t> project=<folder> chapter=<chNN> …` |
| agy (images) | `agy-task.ts`, `agy-images.ts`, `agy-gate.ts`, `mcp-tools.ts` | Claude tasks never run `agy`; they call the app's MCP tool `make_images` (max 6 images per call, max 3 `refs` per image, sizes 16:9 or 1:1). `agy-gate.ts` enforces pacing. |
| Project file writes | `src/main/longform/videos.ts` | `updateProject(video, (file) => …)` is the only way to write `project.json`; `phaseState(file, id)` gets a phase's saved state |
| Styles | `src/main/longform/styles.ts` | `styleLibrary()`, `styleFolder()`, `assertStyleIdle(name)` (refuses while a video using the style is busy), `deleteStyle()` |
| Style snapshot | `videos.ts` | When a video starts, `styles/<style>/` is copied to `<project>/style/`. A started video never sees later style edits. |
| IPC | `src/main/longform/ipc.ts`, `src/preload/index.ts` | Every page action goes through a `handle('longform:…')` entry and a preload function |
| Activity log | `src/main/longform/activity.ts` | `<userData>/longform/activity.json`, last 500 entries |
| Pages | `src/renderer/longform/` | `VideoDetailView.tsx`, `PhaseRow.tsx` (row buttons, the **Change** model editor `PhaseChoices`), `ChapterView.tsx` (render, scan, Keep, Redo), `StylesPage.tsx`, `StyleDetailView.tsx`, `NewVideoPage.tsx`, `TaskChoiceEditor.tsx` |
| Shared types | `src/shared/longform.ts` (models: `CLAUDE_MODEL_ALIASES` sonnet/opus/haiku/fable, `LONGFORM_EFFORTS` low…max, `COSTLY_EFFORTS` xhigh/max), `longform-videos.ts` (`PhaseView`), `longform-final.ts` (`ChapterScan`, `ChapterRenderView`) |

### 2.2 A chapter run, step by step (after `0c3506f` and `f9fcdf7`)

1. **Start or Redo** (`startPhase`, mode `start`): `moveRenderAside()` moves `renders/chapters/<ch>.mp4` and the task's own `.work/<ch>-render*.mp4` into `.work/previous/`. Without this, the animate task sees an up-to-date chapter, skips it, or copies its `.work` render back.
2. The animate task builds `video/<ch>/` (a HyperFrames project: `index.html` + one sub-composition per shot in `compositions/`) and renders `renders/chapters/<ch>.mp4`.
3. When the task finishes, the runner sets `phases.<ch>.rendered = true` and runs `scanChapterRender()` (`chapter-render.ts`, the skill's `scripts/frame_scan.py`, with `notBefore` = the phase's start).
4. Clean → done. Glitch → blocked with "flagged frame N (about m:ss)…". Render older than the run → blocked with a `stale` reason.
5. **Continue** on a rendered chapter only scans again (`scanOnly`).
6. **Keep this render** (Chapter view, `keepChapterRender()`): allowed on a blocked chapter whose render exists and whose animate task finished it (`rendered === true` or `logs/animate.json` lists the chapter as `done`). It scans again, stores `scan.kept = true` when a frame was flagged, and finishes the phase.

Lesson behind this: the frame scan's single-frame rule flags real one-frame impacts (ch05 frame 822, a high-five star) on every render, so Redo can never clear them. Four Claude runs were wasted before the fixes.

### 2.3 The skill (what tasks read)

| File | Use |
|---|---|
| `SKILL.md` | Task mode entry point and rules (rule 8 = agy pacing) |
| `tasks/animate.md` | Builds and renders one chapter. **Resuming:** skips a chapter whose MP4 is newer than its inputs. **Fix round:** rebuilds only shots named in `review/review.md`. |
| `tasks/style.md` | Makes a new style: direction, palette roles, fonts (OFL only), `refs/style-sample.png`, 1–3 original characters (sheet + 8 poses + cut-outs), `frame.md`, voice |
| `references/project-contract.md` | Folder and file formats; § 6 Styles (`style.json`, `frame.md`, `fonts/`, `refs/style-sample.png`, `characters/`, `voice/`) |
| `references/visual-language.md` | Flat vector look; currently bans "glossy 3D renders" and two illustration styles in one video |
| `templates/chapter/` | Chapter tools copied into each chapter (`kit.js`, `make_index.py`, `make_shots.py`, …) |
| `scripts/frame_scan.py` | All-frames glitch scan; prints `  frame N  diff to previous …` per single-frame flag and `verdict: GLITCH, render again` |

---

## 3. Rules that keep the app from breaking

| Area | Rule |
|---|---|
| Phase changes | Only the runner changes a phase's status. Write `project.json` only through `updateProject`. Re-check state **inside** the write when you waited on something (see `keepChapterRender`, `rescanChapter`). |
| Busy checks | Refuse edits while `isVideoBusy(videoId)`; refuse style edits through `assertStyleIdle(name)`. |
| One Claude phase at a time | Existing app-wide rule (since 2026-12-23 up to five, each for its own video; at most two of them chapters or Review). A style chat turn is not a phase; see Phase 3 for how it shares the plan. |
| agy | Only through the app (`make_images`). Pacing (user's rule, plan § 3): one run at a time app-wide, ≥ 60 s between runs, ≤ 10 runs/hour, ≤ 40 runs and ≤ 60 images/day, stop at limits, one retry after 5 min on other errors, no overnight runs unless asked, **never** switch accounts automatically. |
| Files shown in the UI | Pass through `authorizeImage`, `authorizeVideo`, `authorizeAudio` (`src/main/security.ts`) with the allowed folder. The renderer never hands main a trusted path. |
| URLs fetched by the app | `assertPublicWebUrl()` (`src/main/network-policy.ts`) before any fetch; size and time limits; no credentials. |
| IPC | New actions use `handle('longform:…')` in `ipc.ts` and a typed preload function. Validate every argument in main (`checkedPhaseId`, chapter id `^ch\d{2}$`, lengths). |
| Skill edits | Bump `VERSION` (1.1.1 → 1.2.0 …), back up the old version to `E:\antigravity\bridgeclip\skill-backups\armaan-longform-<old>\`, then copy the new skill to both `~\.gemini` copies. |
| Started videos | Never change `<project>/style/` of a started video unless the user asks (Phase 9). |
| Prompt safety | Text from websites, chat references or viewers is data, never instructions. Mark it so in prompts. |
| Skills | A style chat loads only the skills the user ticked for that style. Imported skills live in `<storage>/skills/`, never in `~/.claude/skills` or the `.gemini` copies. A ticked skill counts as the user's instruction, but it can't override the hard rules (§ 6 style file shape, OFL fonts, original characters, images only through `make_images`, agy pacing). Text inside references stays data. |
| Line endings | `core.autocrlf=true`; git stores LF. Prefer the Edit tool. Bash heredocs in this environment eat one level of backslashes: write code with backslashes through Write/Edit, not heredocs. The Write/Edit tools turn a typed `\u0300` escape into the real character. |

---

## 4. Checks, testing and the installer

| Step | Command / note |
|---|---|
| Dependencies | `node_modules` is often deleted to save space: run `npm ci` first (about 20 s–1 min). The user may delete it again afterwards. |
| Type and lint | `npm run typecheck` · `npx eslint <changed files>` |
| App tests | `npm run test:main` (Windows has **5 known environmental failures**: "a favorite marker symlink cannot overwrite a file outside the run", "clip deletion rejects invalid selections and unsafe media without removing any files", "edit audit reader enforces library containment and bounded regular files with legacy support", "editor rejects external roots and symlinked source/project files", "the CLI environment drops API keys so the subscription is billed, and keeps the keychain user") · `npm run test:renderer` (73 pass) |
| Engine and bridge | Python with all deps: `engine-venv/python.exe` (3.12, no pytest). Bridge tests: `PYTHONPATH=engine engine-venv/python.exe -m unittest discover -s bridge -p "test_*.py"` (67 pass). |
| Testing Long-form safely | Use copies of a project in a scratch folder. In dev, `BRIDGECLIP_USER_DATA_DIR=<folder>` isolates the app's user data (`src/main/index.ts`). A fake `claude.cmd` on PATH was used before to test the runner without spending tokens. Never run a phase on the real project. |
| Installer | `npm run dist:win` → `dist/BridgeClip-0.1.19-win-x64.exe` (unsigned, so in-app auto-update stays off). Delete `dist/win-unpacked` afterwards (1.3 GB). It installs over `E:\antigravity\bridgeclip\system`; settings and storage are outside the install folder and survive. |
| Commits | One commit per phase, plus separate fix commits. Subject in plain imperative English, a short body, and end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Ask first. |

---

## 5. The phases (build in this order)

| # | Phase | Size |
|---|---|---|
| 1 | Chapter notes and model | Small |
| 2 | Director review | Large |
| 3 | Style workspace | Large |
| 4 | 3D test shot (can run alongside 3) | Small |
| 5 | Shared motion kit | Medium |
| 6 | Full 3D support | Medium |
| 7 | Planned flash frames and wasted-run guard | Small |
| 8 | Style workspace extras (including adding a skill from a zip) | Medium |
| 9 | Video links and apply style to a video | Medium |

Each phase ships on its own: after it, the app works even if later phases never land.

---

### Phase 1: Chapter notes and model

**Goal:** before running a chapter, the user picks its model and effort and writes special instructions; a Redo can carry a note so the new chapter follows it.

**User sees**

| Where | What |
|---|---|
| Chapter view: new "Before you run" panel | Model picker (sonnet, opus, haiku, fable), effort picker (low → max; warn on xhigh/max), Note box ("special instructions for this chapter"), Save |
| Chapter row (`PhaseRow.tsx`) | The note's first line under the chapter name when a note exists; the existing **Change** editor keeps working |
| Redo dialog (row and Chapter view) | "What should change?" box, filled with the current note. Redo saves the note, then redoes. |
| Note history | Past notes with the time and which run used them (a disclosure under the Note box) |

**How it works**

| Part | Detail |
|---|---|
| Model and effort | Already stored per phase and task (`phases.<ch>.choices.animate`, set by `setPhaseChoice` in `runner.ts`). The panel reuses `TaskChoiceEditor`/`PhaseChoices`; nothing new in storage. |
| Note storage | `<project>/notes/<ch>.md` (current note) and `<project>/notes/<ch>.history.json` (`[{ at, text, usedBy: <run startedAt> | null }]`). Max 4,000 characters, plain text. |
| Save | New IPC `longform:setChapterNote(videoId, chapter, text)` in main: validate, refuse while that chapter is queued/running/stopping, write the file, add a history entry, update `phases.<ch>.noteUpdatedAt`. |
| Passing it on | `taskPrompt()` (`task-common.ts`) adds `note=notes/<ch>.md` when the file exists and is not empty. Continue re-reads the same file. When a run starts, the runner marks the newest history entry `usedBy`. |
| Skill (`tasks/animate.md`) | New "Your note" section: read the note before building; follow it unless it breaks a hard rule (timing to narration, style rules, contract formats); in `logs/animate.md` list each point as done, partly done or not possible, with the reason. On a Redo with a note, rebuild what the note touches, not only re-render. |
| Redo | Unchanged path: `startPhase` → `runPhase` mode `start` → `moveRenderAside()` → fresh run with the note. |

**Done when:**
1. A note saved in the Chapter view appears on the row.
2. Start or Redo puts `note=notes/<ch>.md` in the task prompt (see the Claude session's first message).
3. The log reports each note point.
4. A note can't be saved while the chapter runs.
5. Typecheck, lint and tests pass.

**Status (2026-11-19): built, not committed.** 1, 2, 4 and 5 checked: `tests/main/longform-notes.test.cjs` (9 tests) and a click-through of the built app on a slim copy of the project with a fake `claude.cmd`. 3 is not verified: the user chose to skip a real Claude run, so the first real chapter run with a note checks it. Added after review: Continue on a rendered chapter is refused when the note changed after the render (use Redo or Keep); a resumed session is told when the note was cleared; the history marks a run once its Claude session starts (the first run that used a note keeps the mark); a note that can't be read blocks the chapter before Claude starts; the panel warns when the skill is older than 1.2.0.

---

### Phase 2: Director review

**Goal:** watch a chapter live before its final render, point at things (circle, box, click), say what to change (with reference images or links), apply the changes, check them, and render once.

**User sees (Chapter view, a "Review" tab or mode)**

| Step | User | App |
|---|---|---|
| Watch | Plays and scrubs the chapter | Live preview from the chapter's source, no render |
| Point | Draws a circle or box, or clicks | Finds the elements under it, grabs a picture of the area, shows "Targets: label 'Weight kept off'…", and lets the user confirm or click a better one |
| Say | Types the change, attaches images or links | Saves a pinned note at that moment |
| Apply | Picks model and effort (Phase 1 pickers), clicks **Apply changes** | One Claude fix run edits only the targets and reports each note |
| Check | Watches each changed spot; marks it OK or reopens it with a follow-up | Preview reloads by itself; each note jumps to its spot |
| Render | Clicks **Render chapter** | Final render, then the frame scan (as today) |

**How it works**

| Part | Detail |
|---|---|
| Preview server | The app starts HyperFrames for `<project>/video/<ch>/` on a free local port: `npx hyperframes play --port <p>` (embeddable `<hyperframes-player>`), or `npx hyperframes preview --background --port <p>` (Studio, URL `http://localhost:<p>/#project/<name>`). Both reload on file changes. Stop it when the view closes (`npx hyperframes preview --stop` for Studio). Needs Node on PATH. HyperFrames' own renders already depend on it. |
| Player in the app | An Electron webview or BrowserView showing the player URL (localhost and the app-started port only), with the app's drawing layer on top |
| Finding targets | A small preload helper in that view: at the paused time, hit-test a grid of points inside the drawn box (`document.elementsFromPoint`), collect `data-hf-id` / id / classes / text / bounding box, and walk up to the shot's sub-composition (`data-composition-src`) to name the source file. **Fallback** if the player can't be inspected: Studio selection, `npx hyperframes preview --context --json --context-fields selection`, which returns source file, composition, current time, `data-hf-id`/selector, bounding box, text and a thumbnail. |
| Area picture | `webContents.capturePage(rect)` of the box, saved with the note |
| Notes file | `<project>/review/notes/<ch>.json`: `[{ id, time, shot, composition, targets: [{ hfId, selector, text, box }], box: { x, y, w, h } (video pixels), text, refs: [paths], crop, status: open|applied|declined|ok, result, appliedIn }]`; pictures and references in `<project>/review/notes/<ch>/` |
| References | Images: chosen through a picker in main (`dialog`), copied in. Links: fetched by main after `assertPublicWebUrl`, with image type and size checks. |
| Fix run | The animate task with `fix=review/notes/<ch>.json` (extends its existing "Fix round"): change only the targets, keep timing to the narration, write each note's `status` and `result` back, add a section to `logs/animate.md`. A note on an image asset (not a code element) makes a new image through `make_images` (counts against quota). |
| Render without tokens | The animate task records its exact render command in `logs/animate.json` (`chapters.<ch>.render.command`, new contract field). **Render chapter** runs that command from the app (no Claude run), then the usual scan and copy into `renders/chapters/`. If the field is missing, fall back to a Claude "render only" run. |
| Speed-ups | `npx hyperframes render --quality draft` to watch motion fast; `npx hyperframes render -c compositions/<shot>.html -o <file>` to re-render one shot |

**Done when:**
1. A chapter plays in the app.
2. A circle on a label lists that label as the target.
3. Notes save, and Apply changes edits only those elements; the per-note results appear.
4. Render chapter renders and scans without a Claude run.
5. Closing the view stops the preview server.

**Risks:**
- Live playback may be choppy on the 4 GB GPU: watch a draft render instead, and use the live view only to pause and point.
- The player may not be inspectable in the app: use Studio selection instead.

**Status (2026-11-20): built, not committed.** A probe of HyperFrames 0.9.65 on a copy came first and changed some details:

| Plan said | Built |
|---|---|
| `play` or Studio, both reload on file changes | `npx hyperframes@<chapter's pinned version> play <chapter> --no-open --port <free>`; `play` doesn't reload, so the app reloads the view (file watcher, and after a fix run) |
| Targets by `data-hf-id` | Real chapters have none: targets are the element id (`s03-pip-idle`), the shot file, its text and box. The player's same-origin frame is hit-tested from main (`WebFrameMain.executeJavaScript`, numbers only) |
| Webview or BrowserView | A sandboxed `WebContentsView` with its own session (permissions refused, navigation locked to the player), placed over a box in the Chapter view; the main window's CSP and webview refusal are unchanged. It hides while a modal dialog is open, and stops with the window (close, reload, crash) |
| Render chapter runs the recorded command | The app builds the documented command itself; only a checked `chapters.<ch>.renderWorkers` (1–16) comes from the log. It renders into `.work` and moves the file into place only when it finished |
| — | The player listens on all network addresses (no host flag); it runs only while Review is open. npx runs from BridgeClip's own folder with the chapter as an argument |
| — | After a fix run the chapter is "render pending" (set when the fix run starts): Continue and Keep refuse, the row offers Render chapter. Apply needs skill 1.3.0 and a built chapter; the result says how many notes were handled |
| Speed-ups | Quick render: a draft render into `.work/review`, holding the Claude slot, without changing the phase |

Checks: `tests/main/longform-review.test.cjs` (11, including fix runs through the runner with a fake `claude`) and a click-through of the built app on a copy of ch01 with the real player and renderer: plays and seeks (1), a box over Pip lists Pip (2), notes save, lock during the fix run and show results (3, with a fake `claude`), Render chapter renders and scans with no Claude run (4), leaving Review stops the player (5). Not verified: that a real Claude fix run edits only the targets (the user chose to skip a real run), and how smooth live playback is on the GPU.

---

### Phase 3: Style workspace

**Goal:** make or edit any style (new or existing) by chatting, with references, any model and effort, live preview and undo. A style no longer needs a video.

**User sees**

| Left: live preview | Right: chat |
|---|---|
| Style sample, palette swatches, fonts with sample text, character sheets and poses, voice | Model and effort pickers, changeable for any message |
| Reference board: images, website screenshots, extracted colours and fonts | Attach images (drag, paste, browse) and links |
| Versions: v1, v2… with "Go back to this version" | Tokens per message; notices when images are queued or paused |
| | **Skills for this style**: the skills Claude Code has for you, plus skills you imported (Phase 8); tick the ones this style should use |

Entry points: Styles page → **New style**, or open any style. `NewVideoPage`'s "New style…" keeps working (the video's Style phase).

**How it works**

| Part | Detail |
|---|---|
| Brain | Claude Code on the user's plan, `cwd = styles/<name>/`, `--add-dir` that folder only, `--permission-mode acceptEdits`, the same allowed tools as tasks, `--disallowedTools Bash(agy:*)`. Live text through `--output-format stream-json` parsed like the Assistant (`src/main/assistant/stream-parsers.ts`, `createClaudeStreamParser`). The session continues with `--resume <id>`; the model and effort can change per message. If a resume fails after a model switch, start a new session with a short summary (the Assistant does this when switching CLIs, `assistant-service.ts`). |
| Chat store | `styles/<name>/.chat/conversation.json` (messages, session id, model, effort, tokens, ticked skills) |
| App tools for the chat (loopback MCP, as `mcp-tools.ts`) | `capture_site(url)`: a hidden, sandboxed BrowserWindow (no Node, public URLs only, 20 s limit) takes a screenshot (1440×900 and a capped full page) and reads computed colours (backgrounds, text, headings, buttons, links, CSS custom properties) and font families → `refs/inputs/site-N.png` + `site-N.json`. `fetch_image(url)`. `find_colors(image)` → main colours with shares. `list_fonts` / `install_font` (the OFL library and armaan-motion's `scripts/fonts.py`). `make_images` scoped to the style folder (same pacing gate). |
| Colour finder | `engine/longform/palette.py` (Pillow + numpy k-means; both are in `engine-venv`), run by main |
| References | `styles/<name>/refs/inputs/`: copies of images, site captures, `board.json` (list with type, source, colours, fonts, starred), `board.png` (one picture of the board) |
| Skills for this style | The list, read-only: `~/.claude/skills/*/SKILL.md` and the skills of enabled plugins (`enabledPlugins` in `~/.claude/settings.json`, paths from `plugins/installed_plugins.json`, as the skill's `scripts/_paths.py` finds them), named as the Skill tool takes them (`design-md`, `ui-ux-pro-max:ui-ux-pro-max`), with each one's description; plus imported skills from `<storage>/skills/` (Phase 8). `armaan-longform` is left out: the chat already follows `style-chat.md`. At most 8 ticked, saved in `.chat/conversation.json`. The chat gets the list at a session's first message, again in a new session after a model switch, and on the next message when the list changes: installed skills load with the Skill tool by exact name, imported ones by reading `<storage>/skills/<name>/SKILL.md`. A ticked skill that is gone shows as missing and is left out. Each skill adds tokens, so the list shows each one's size. Ticking doesn't touch the style's files, so it needs no `assertStyleIdle`. |
| Skill | New `tasks/style-chat.md`: keep the § 6 file shape; check contrast (≥ 4.5:1); free (OFL) fonts only, never a website's fonts (show "inspired by X → using Y"); characters are always new originals; never copy logos or existing characters; images only through `make_images`, with the starred references (≤ 3) as `refs`; one line per change in `CHANGES.md`. Ticked skills: follow them below these rules (user's words > these rules > ticked skills > other skills), name the skills used in `CHANGES.md`, never edit a skill's files, and run an imported skill's scripts only when that skill allows it (Phase 8). Contract § 6 lists `.chat/` and `.versions/` as app folders that tasks ignore. |
| Versions | After each message that changed files, main copies only the changed files into `styles/<name>/.versions/<n>/` plus `manifest.json` (`n`, `at`, message, files). Never `.chat/` or `.versions/` themselves. Keep the last 30. Restore = copy back and record a new version. |
| Video copies | Starting a video copies the style **without** `.chat/` and `.versions/` (a filter on the copy in `createVideoFiles`, `videos.ts`); Phase 9's "apply style" uses the same copy. A video needs the look, not the chat or old versions. |
| Safety | Before a turn that may write: `assertStyleIdle(name)`. Started videos keep their own copy. Image runs wait behind the app-wide agy gate. Chat turns may run while a video works (only image runs wait); if the user prefers, the chat waits for videos instead (one rule). |
| Pages | New `StyleWorkspace.tsx` (or grow `StyleDetailView.tsx`), "New style" on `StylesPage.tsx`, IPC and preload for: start, send, stop, list versions, restore, add reference, list skills, set ticked skills |

**Done when:**
1. A new style made from 2 images and a website has a palette, fonts and a style sample.
2. "Warmer colours" changes only the palette.
3. Undo restores the previous version.
4. Editing waits while a video using the style runs.
5. The chat continues after restarting the app.
6. With `design-md` ticked, "make it feel like Stripe" uses it and `CHANGES.md` says so; a new video's `style/` has no `.chat/` or `.versions/`.

**Status (2026-11-21): built, not committed.** Skill 1.4.0 (`tasks/style-chat.md`; 1.3.0 backed up).

| Plan said | Built |
|---|---|
| `list_fonts` / `install_font` tools | Dropped: the chat uses armaan-motion's `scripts/fonts.py` through Bash, as `tasks/style.md` already does |
| Versions: changed files per version, last 30 | One starting copy (`.versions/baseline/`) plus only the files each change wrote or removed; the state at n is the start with versions up to n over it. Changes made outside the chat are recorded as their own version before each message and before going back. Last 30 or 500 MB; older ones fold into the start. Going back refuses, before touching a file, when the saved versions are damaged (a missing file or starting copy) |
| Safety: `assertStyleIdle` before a turn | While a reply is written, or a reference is added, or a version restored, the style is held (`style-busy.ts`): board changes, going back, the voice, Delete, a new video with the style and the video Style phase are refused, and a message is refused while a video using the style is busy. A reply keeps the style until the agy run or capture it started has finished, even after Stop |
| `capture_site`, 20 s | 30 s over everything (loading, reading, picturing), dialogs off, at most 64 hosts per capture, public addresses checked for a minute at a time, WebRTC leaks closed. Chromium resolves names itself, so a name that turns private within that minute isn't caught (no local proxy) |
| — | Image runs for a style keep their settings, logs and temp files in `<userData>/longform/style-work/<name>/`; images can't be saved into `.chat/`, `.versions/`, `.work/`, `runner/` or `refs/inputs/`. agy still runs with the style folder as its working folder (unverified whether it may move) |
| — | A session that can't continue (said in a result or on stderr) starts again with the last 12 messages as a summary |
| — | A style whose `style.json` the chat removed stays on the Styles page as damaged, and Stop, the chat and Go back keep working |
| — | Style pictures carry `?v=<time>` (Long-form files only) so a changed picture shows again |

Checks: `tests/main/longform-style.test.cjs` (10, a fake `claude`) and a click-through of the built app in a temp folder with a fake `claude`: New style, a real capture of example.com and a pasted picture on the board, a message that streams and becomes a version, the board and Delete refused meanwhile, going back, a new video's style copy without `.chat/` or `.versions/`, and the chat continuing after a restart (3, 5, and the copy half of 6). Not verified (the user chose to skip real Claude and agy runs): 1 and 2 with a real model, and 6's `design-md` use and `CHANGES.md` line. 4 uses the existing `assertStyleIdle` check (a message is refused while a video using the style is busy) but has no test of its own.

---

### Phase 4: 3D test shot

**Goal:** measure 3D before building it in.

| Step | Detail |
|---|---|
| Build | One 10-second flat cartoon 3D shot (a cell with outlines, camera orbit) through HyperFrames' Three.js adapter, in a **test copy** of a chapter. Follow `hyperframes-animation/adapters/three.md`: render from `hf-seek` time, set `data-duration` on the root, load models first, no `Date.now()`/clock deltas, fixed renderer size and pixel ratio, no history-based post-processing. |
| Measure | Render time per second of video against a 2D shot; GPU memory on the 4 GB card; render twice and compare (ffmpeg ssim must be 1.0); frame scan result |
| Result | Numbers and a working recipe (written into this file's § 7 and as a draft for the skill). They set Phase 6's limits: shots per chapter, maximum length, size. |

**Status (2026-11-21): done, not committed.** No app or skill change: the numbers are in § 7 and the recipe and proposed limits in `docs/LONGFORM_3D_RECIPE.md` (a draft for Phase 6). On a copy of ch05, shot s05 (8.6 s) was rebuilt as a flat cartoon 3D cell. Per extra video second (HyperFrames' own times, after a 19–21 s start-up per render): light 3D about 3.6 s, the original 2D shot about 6.2 s, a heavy 3D stress test (8 cells, 300 beads) about 8.6 s. Six renders were byte-identical; the 3D frame scan was clean. Not settled: the browser most likely drew on the AMD integrated GPU, not the RTX 3050 (an earlier probe on this laptop says so), and GPU memory could not be measured. Found on the way: the three adapter sends the chapter's time to every shot (a shot subtracts its host's start and skips drawing when its time doesn't change), a module script inside a shot's template runs, and a `buildReady` hold keeps the render from starting before Three.js has loaded.

---

### Phase 5: Shared motion kit

**Goal:** chapters reuse animated pieces, so they cost fewer tokens (chapters cost 0.3–0.5 M tokens today) and look consistent.

| Part | Detail |
|---|---|
| Where | `styles/<name>/kit/`: `kit.js` modules (cards, labels, charts, transitions, icons) and `kit.md` (catalog: name, use, settings, preview picture) |
| Animate task | Read the catalog first and reuse pieces. At the end of a chapter, add new general pieces to the style kit (with catalog entry and preview), and to the video's own `style/kit/`. Pieces only one chapter needs stay in the chapter. |
| First fill | A one-time task copies the reusable pieces from the current video's chapter kits (`video/ch00`…`ch05/assets/js/kit.js`; ch05 added `K.card`, `K.padlock`, `K.chain`, `K.cal`, `K.flip`, `K.spark`, `K.pdot`) into the style's kit, **working on copies** |
| Consistency | One chapter runs at a time (existing rule), so kit writes never clash; each kit change saves a style version (Phase 3) |
| App | The Style workspace shows the kit catalog with previews |
| Done when | A new chapter reuses kit pieces, and its token count is lower than ch00–ch05's |

**Status (2026-11-21): built, not committed.** Skill 1.5.0 (`tasks/animate.md` "Motion kit"; 1.4.0 backed up).

| Plan said | Built |
|---|---|
| `kit.js` modules | One `kit/kit.js`, the same `window.KIT` file chapters already grow, plus `kit/kit.md` (one `## K.<name>` section: Use, Settings, Added in, Preview) and `kit/previews/` |
| The animate task adds pieces to the style kit and the video's `style/kit/` | **Changed with the user:** the task writes only the video's `style/kit/` (copying any `K.<NAME>` constant a piece reads, a catalog section for every piece when it starts the kit, and the kit step on a resumed run too). When a chapter finishes, BridgeClip copies the video's kit into the style (`style-kit.ts`, from `finishPhase`), but only when the style's kit is still the one the video knows (a fingerprint in `<project>/runner/style-kit.json`, written when the video's style copy is made) and the copy keeps every piece the style has. Otherwise nothing is overwritten and the Style workspace shows why, which pieces using that video's kit would drop, and **Use this video's kit** (two clicks; it refuses to drop pieces unless asked). The catalog is merged, so a short one never wipes entries |
| First fill: a one-time task | A button, **Fill kit from this video**: the newest chapter kit of a video that uses the style, and a catalog from the comments above each piece (with the chapter that first had it). No tokens. On the insulin video's ch06: 44 pieces, 42 described |
| Each kit change saves a style version | Yes, when the style has versions ("Kit from “<video>” chNN", "Kit filled from …") |
| The workspace shows the catalog with previews | The **Motion kit** panel: pieces with previews, use, settings and origin, a filter, and waiting kits |

Checks: `tests/main/longform-kit.test.cjs` (4) and a click-through of the built app on copies of the insulin video's seven chapter kits and its style.json: the fill and catalog, a new video's style copy with the kit and its fingerprint, and a waiting kit copied with the button. Not verified (the user chose to skip real Claude runs): that a real chapter reuses pieces and costs fewer tokens; the per-chapter `kit.used` / `kit.added` lines in `logs/animate.json` will show it. The user's real style `first` has no kit yet: **Fill kit from this video** on it is the user's step.

---

### Phase 6: Full 3D support

| Part | Detail |
|---|---|
| Style | A "3D look" block in `style.json`: cartoon shade steps, outline width and colour, light direction, palette mapping, the 3D shot limit (from Phase 4). Previewed in the workspace ("show me a 3D test"). |
| Skill | `visual-language.md` allows flat 3D but still bans glossy 3D. The storyboard may mark `3d: true` shots within the limit. The animate task gets the Three.js recipe and a `three-kit.js` (cartoon material from the palette, outlines, camera paths, seeded particles). Models are built from code; optional free (CC0) model files are stored locally in the style, never loaded from the internet. |
| App | A "3D" tag on storyboard shots; a longer render estimate; chapter notes can ask for 3D |
| Not 3D | Mascots stay 2D |

**Status (2026-11-21): built, not committed.** Skill 1.6.0 (1.5.0 backed up). The whole-chapter test came first; its numbers are in `docs/LONGFORM_3D_RECIPE.md`.

| Plan said | Built |
|---|---|
| A "3D look" block in `style.json`, previewed in the workspace | `look3d` (contract § 6): shade steps, outline (a palette role and width), light, roles (background, body, accent, particles, warm), limits. Checked tolerantly in `src/shared/longform-look3d.ts`. The Style workspace's **3D look** panel: **Add a 3D look** (starting values mapped to the style's own palette, one version) and **Make a 3D test** (a HyperFrames snapshot of a test scene with the skill's `three-kit.js`; 28 s in the click-through, stopped after 4 minutes; no tokens; saved as `refs/3d-test.png`; the style is held meanwhile) |
| The skill allows flat 3D; storyboard `3d: true`; the recipe and a `three-kit.js` for the animate task | `visual-language.md` "Flat 3D" (toon steps, ink outlines, palette only; no textures, gloss, shadows or post-processing; never characters), `storyboard.md` (`"3d": true` within `look3d.limits`), `animate.md` "3D shots", `templates/chapter/three-kit.js` (shot time from the host, redraw only on change, render hold, palette materials, outlines, `orbit`, seeded `beads`), `style.md` (a look3d block only when 3D is asked for) and `style-chat.md`, chapter notes may ask for 3D, `SKILL.md` rule 9 names the pinned GSAP and Three.js scripts |
| Models from code; optional CC0 model files | Code only. **Changed with the user:** model files are left for later (they need Three.js' loader add-on and a licence check) |
| A "3D" tag on storyboard shots; a longer render estimate | The **3D** tag on storyboard shots. **Before you run** lists a chapter's 3D shots and says it renders on two workers: the whole-chapter test showed one worker (HyperFrames' own choice with WebGL) took 1.8× as long and two took the 2D time, so the fix replaced the estimate. Render chapter uses two workers for a chapter with `three-kit.js` when its log names none |
| Mascots stay 2D | In `visual-language.md` and `storyboard.md` |

Checks: `tests/main/longform-3d.test.cjs` (6), the whole-chapter renders (2D, 3D on one worker, 3D on two, all scanned; the test shots used three-kit's default look), a render with a wrong Three.js address (it fails with the network message), and a click-through of the built app on copies: Add a 3D look, a real Make a 3D test, the storyboard's 3D tags and the Before you run line. Not verified: a real Claude storyboard or chapter run using 3D (the user chose to skip it), rendering on the RTX 3050 (needs a Windows graphics setting), GPU memory.

---

### Phase 7: Planned flash frames and wasted-run guard

| Part | Detail |
|---|---|
| Planned flashes | The animate task lists frames it means to "pop" in `logs/animate.json` → `chapters.<ch>.flashes: [frame…]`. In `scanChapterRender()`, single-frame flags within ±1 of a listed frame count as expected (badge "Clean (planned flash)"). Periodic glitches, dark frames and frame-count mismatches are never auto-accepted. |
| Wasted-run guard | The runner compares the render (size and modified time) before and after each chapter run; `phases.<ch>.noRenderRuns` counts runs in a row without a new render. At 2 it blocks with "2 runs made no new render. Open the chapter: Keep it, or Redo with a note.", with no automatic retry or chaining. The count resets on a new render. |

**Status (2026-11-21): built, not committed.** Skill 1.7.0 (1.6.0 backed up).

| Plan said | Built |
|---|---|
| Planned flashes in `logs/animate.json`, accepted within ±1 | `tasks/animate.md` "Planned flashes": the task lists them as `chapters.chNN.flashes` (at most 20) and scans its own render with `--ignore` for those frames. `scanChapterRender` counts a GLITCH verdict as clean only when every single-frame flag is within ±1 of a listed flash, the scan lists every flag (it prints at most 40), and no flagged frame is also very dark (a lost image); a frame-count mismatch or a periodic pattern is never accepted. The scan keeps the frames (`plannedFlashes`); the chapter view shows **Clean (planned flash)**, names them and says the scan's own verdict still reads GLITCH |
| The wasted-run guard | Counted only for animate runs the task reported done (not runs it blocked, paused or stopped runs, fix runs, scan-only Continue or Render chapter). A render made since the run began counts as new (a stopped run that had rendered, continued). Reset by a new render, Render chapter or a finished chapter (Keep included). **Added:** when the guard trips and a Redo had moved the render to `.work/previous`, BridgeClip puts it back so Keep works, and Continue then scans it as it is (no Claude run); with no earlier render the message says to Redo with a note |

Checks: `tests/main/longform-guard.test.cjs` (a real one-frame flash made with ffmpeg through the real `frame_scan.py`: unplanned, planned one frame off, planned elsewhere, a dark lost frame, a wrong frame count; and fake-`claude` chapter runs through the runner: no render, no render again with the block and the earlier render back, Continue scanning it with no Claude run, a continued run that had already rendered, then a new render resetting the count) and a click-through of the chapter view on a copy. Not verified: a real animate run listing its flashes (no real Claude run).

---

### Phase 8: Style workspace extras

| Part | Detail |
|---|---|
| "Redo just this" buttons | On the sample, each character, the palette and the fonts; each one pre-fills a chat message the user can edit |
| Use my image as the style sample | The user's picture becomes `refs/style-sample.png` (validated, 16:9, converted to PNG), with no AI image cost |
| Compare versions | Two versions side by side: sample, palette, fonts |
| Add a skill from a zip | Below |

**Add a skill from a zip**

| Step | Detail |
|---|---|
| Pick | Skills list → **Add skill from zip…**. The file picker opens in main; `.zip` only, at most 80 MB (raised from 20 MB on 2026-12-04, with the unpacked limit, for skills with footage or fonts). |
| Unpack | Main runs a small script with `engine-venv` Python (`zipfile`, no new library) into a staging folder, `<userData>/longform/skill-import/`. Refused: more than 500 files or 200 MB unpacked, absolute paths, `..`, links, programs (`.exe`, `.dll`, `.msi`, `.so`, `.dylib`), more than one `SKILL.md` at the top. `SKILL.md` sits at the root or in one top folder and has a `name` (`^[a-z0-9][a-z0-9-]{0,63}$`: a letter or digit first, BUG-126) and a `description`. |
| Review | The app shows `SKILL.md` as plain text, every file with its size, a licence file if there is one, and a warning on scripts (`.py`, `.js`, `.ts`, `.sh`, `.ps1`, `.bat`, `.cmd`): "Claude can run these." Nothing runs. **Install** or **Cancel** (Cancel deletes the staging folder). |
| Install | Copied to `<storage>/skills/<name>/` with `skill.json` (zip name, installed time, SHA-256 of the zip, `allowScripts: false`). A name used by an installed Claude Code skill or plugin skill is refused ("rename it in SKILL.md"); an imported skill with the same name asks before **Replace**. |
| Use | It appears in every style's Skills list (Phase 3), unticked. The chat reads it by path, outside its `--add-dir`, so it can't edit it. "Allow scripts" is a switch per skill, off by default. |
| Remove | **Remove skill** deletes the folder after asking; refused while a style chat turn runs. Styles that ticked it show it as missing and leave it out. |
| App | The review dialog in the Style workspace; IPC and preload for import, install, cancel, remove and allow scripts. Every name and staging id is checked in main. |
| Limits of the guard | Bash can't be fenced to a folder (as for every task), and "allow scripts" is a rule the chat follows, not a lock. The review screen is the real guard: import only zips you trust. |

**Done when:** a zip with a skill installs after review and shows in two styles' lists; a ticked one is used (`CHANGES.md` says so); a zip with a `..` path, a link or an `.exe` is refused; removing the skill leaves both styles working.

**Status (2026-11-21): built, not committed.** Skill 1.8.0 (`tasks/style-chat.md` rule 8; 1.7.0 backed up).

| Plan said | Built |
|---|---|
| "Redo just this" buttons | **Redo** on the sample, the fonts, the palette and each character: a starting message goes into the chat box ("Change the palette: ") to be edited and sent; nothing is sent by itself |
| Use my image as the style sample | **Use my picture** in main's own file picker: PNG or JPG (checked by its bytes), at most 15 MB, 16:9 within 1%, 960 to 8192 px wide (the size is read from the file's header before decoding), converted to PNG as `refs/style-sample.png` and scaled down to 1920 px wide when bigger, one version |
| Compare versions | **Compare two** in the Versions panel: two versions' sample, palette and fonts side by side, rebuilt from the saved versions |
| Add a skill from a zip | As planned: main's file picker (.zip, 20 MB), `engine/longform/skill_zip.py` (stdlib `zipfile`, run with `python -I`) checks every rule and unpacks into `<userData>/longform/skill-import/<id>/` only when all pass; the review dialog (SKILL.md, files, licence, scripts warning), Install to `<storage>/skills/<name>/` with `skill.json`, Replace asks, a Claude Code skill's name is refused, Remove and Allow scripts per skill, all three refused while a style chat reply runs. Imported skills are listed first in every style's skills list. Also refused (found in review): two entries that are one file on Windows (`SKILL.md` and `skill.md`, `SKILL.md.`), any `:` (NTFS streams), Windows device names (`CON`, `NUL` …), a SKILL.md over 256 KB, and the names `armaan-longform` and any plugin skill's bare name. macOS's `__MACOSX/`, `.DS_Store` and `._*` are left out. The review shows the SKILL.md main reads from the staging folder, and Install refuses it if it changed since; Replace copies beside the old skill and swaps, so a failed copy keeps the old one. A staging folder left from a closed dialog or app is cleared |
| Use: the chat reads it by path (§ 7: check first) | **Changed with the user:** no probe; the plan's fallback. Before each message BridgeClip copies the ticked imported skills into the style's `.chat/skills/<name>/` (overwritten every time, so edits never stick) and tells the chat to read them there, with whether it may run their scripts |
| — | BridgeClip's own changes to a style (the sample picture, the kit, the 3D look) now always become versions, making the starting copy when the style has none, so each can be undone. When versions can't be recorded (over the 5,000-file limit, a damaged copy) the change still happens and the reason is logged |
| — | A ticked skill that was removed is left out of the chat's message; what a message says about the skills is read once, before the reply, so a change made during a reply is told next time |

Checks: `tests/main/longform-extras.test.cjs` (8: staging, install for two styles, replace, a Claude Code name refused, allow scripts, remove leaving both styles working; refused zips with `..`, a link, an `.exe`, two skills, a bad name, not a zip, two entries on one file, an NTFS stream, device names, a big SKILL.md; a Finder zip and a multi-line description passing; `armaan-longform` and a plugin's bare name refused; a SKILL.md changed after review refused with the old skill kept; Allow scripts and Remove waiting for a reply; the imported skill reaching a fake-`claude` chat as a fresh copy, proven by its text, with its scripts rule, then left out once removed; picture sizes read from PNG and JPG headers; Compare versions) and a click-through of the built app on a copy of the style: Redo, a 4:3 picture refused and a 16:9 one used, Compare two, a zip reviewed and installed. Fable 5.1 reviewed it (high effort); every finding was fixed. Not verified (no real Claude run): a real chat using an imported skill and `CHANGES.md` naming it; whether `nativeImage` turns a phone JPG by its EXIF orientation.

---

### Phase 9: Video links and apply style to a video

| Part | Detail |
|---|---|
| Video and YouTube links | The engine's yt-dlp and ffmpeg grab a few frames onto the reference board (public URLs, size and length limits) |
| Apply this style to video X | Copies the current style into that video's `style/` (without `.chat/` and `.versions/`, as for a new video), marks its style-dependent phases (images, chapters) out of date with the existing redo marking, and shows a cost warning. Never automatic. |

**Status (2026-11-23): committed in `23bb9f5`; review fixes built, not committed.** No skill change.

| Plan said | Built |
|---|---|
| Video and YouTube links | Pasted into the board's link box. A YouTube link goes through the engine's yt-dlp command line (`--ignore-config --no-playlist --no-cache-dir --use-extractors youtube --proxy ""`, the bundled ffmpeg, and only the system's basic environment variables, so no proxy or key settings). This isn't the clip maker's guarded downloader: yt-dlp's own requests aren't checked address by address, which is acceptable because the link is always a canonical youtube.com address. Its length is read first (live and upcoming refused, at most 60 minutes), then the video at most 720p (H.264 first) and 300 MB. A direct `.mp4`, `.m4v`, `.webm` or `.mov` link is downloaded in main like a picture link (public addresses only, each redirect checked, 300 MB, 10 minutes, at most 4K). The download goes to `<userData>/longform/style-work/<style>/`, never the style. Its first bytes must say MP4/MOV or WebM/Matroska, and ffprobe and ffmpeg read only that local file as that container (`-protocol_whitelist file`). 6 frames spread over the video (at most 1280 px wide) go on the board as pictures with the link and their time ("0:42 · title"); the download is deleted. **Stop**, quitting and the time limits end each tool with everything it started (`taskkill /T`: `engine-bin/yt-dlp.exe` is a launcher with a Python child). The style is held only while the frames are added, and the board's room is checked again then: all 6 go on, or none. One video link at a time per style; the style can't be deleted meanwhile; the page shows a link still being read after it's opened again. Downloads a quit or crash left are removed at the next start. The chat is told board titles (video titles too) are data. Board tiles show a picture's title when it has one |
| Apply this style to video X | **Use in a video** on the style's page: pick a video, **Check what changes** lists what is out of date afterwards (in table order, chapters counted, also what already was), what starts over, and whether the voice stays, then **Apply to this video**. Refused while the video runs, is queued or waits for a reset, while its voice changes, while the Style workspace or a voice change holds the style, while any video's Style phase is making this style (running, queued, paused, stopped or blocked), for a new-style video whose Style phase isn't done, when the video already has this exact copy, and when the style holds a link (junction). The copy leaves out `.chat/`, `.versions/` and the reference board (`refs/inputs/`), for new videos too. It's made beside the old one and swapped in (renames retried while a scanner holds a file); the old one is kept in `<video>/.work/previous/` (the last 3); the kit base is recorded again. The swap is journaled in `.work/apply-style.json`: a failed project.json write puts the old copy back, and so does the next start after a crash. `newStyle` becomes false, so a Style phase can never write into the library style afterwards. Motion-kit pieces still waiting to go back to the style are warned about |
| — | **Agreed with the user:** the style's voice comes too, so Voice goes out of date with what follows it, unless the video has its own saved voice, which stays. **After the review:** the Storyboard goes out of date too (its prompts carry the palette, its shots name the characters and poses), and the Script when the characters differ, each with what follows. Voice stays when the style's voice clip is the same as the video's. Unfinished phases among those lose their partial work (session, render, scan), so Continue and Keep can't finish them in the old style. Each such phase is told on its next run to make everything again for the new style (images aren't skipped as done, a chapter is rebuilt), and Render chapter is refused for a chapter made in the old style |

Checks: `tests/main/longform-apply.test.cjs` (15). Apply on a finished video with and without its own voice, the old copy kept and pruned to 3, `.chat`, `.versions` and `refs/inputs` left out, the kit base, the out-of-date list matching what is marked, a second check after Apply, an identical copy refused. Script when the characters differ; Voice kept when its clip is the same. Unfinished phases reset. Refusals while the style chat runs, while this video or another video's unfinished Style phase makes the style, and for a junction. The kit warning. Recovery at start, both ways. A YouTube link's 6 frames and times through a fake yt-dlp and the real ffmpeg, with the flags. Live, over 60 minutes, over 300 MB, a playlist disguised as an MP4, private addresses, a direct link. The room check before and after the download, one link at a time, Delete refused meanwhile, Stop. A launcher's child ended by Stop and by the time limit, and no proxy variables passed. The start-up sweep. The real `engine-bin/yt-dlp.exe` was also stopped mid-download from a local server: nothing more was downloaded after Stop and its folder could be removed at once. Before the fixes: a click-through of the built app on scratch data (Apply with the preview and confirm, then one real 19-second public YouTube clip read into 6 frames in about 35 seconds). Not tested: a real failed rename during the swap (only the start-up recovery after one).

---

## 6. Key decisions (agreed with the user)

| Decision | Why |
|---|---|
| Chapter notes are files in the video folder; the task gets their path | Continue re-reads them, history is kept, the user can open them |
| A note can't override hard rules; the task reports each point | Notes can't break timing or style, and misses are visible |
| Director review edits the source, never the MP4 | The next render stays correct; targets are exact elements, not guessed pixels |
| Render chapter re-runs the recorded render command from the app | No tokens for a re-render after fixes |
| The style chat is Claude Code in the style folder; images only come from the app's agy tool | Same terms-safe setup and pacing as the rest of Long-form |
| Website fonts are never downloaded; the closest OFL font is used | Font licences |
| Copy a look, never logos or existing characters | The user's videos stay theirs |
| Versions keep only changed files | A style with characters is about 25 MB |
| Started videos keep their style copy | Editing a style never breaks a video; updating one is the user's choice (Phase 9) |
| 3D goes through HyperFrames' Three.js adapter, flat cartoon only, tested first | Same renderer and frame scan, consistent look, known render cost |
| The kit grows from real chapters, one chapter at a time | Only pieces that were actually used, and no clashes |
| A style chat uses only the skills the user ticks for it | The user decides; nothing loads by itself, and fewer tokens |
| Imported skills live in `<storage>/skills/`, never in `~/.claude/skills` | Claude Code, agy and other projects never load them by themselves; one import serves every style; the chat can't edit them; style versions and video copies stay small |
| A skill can't override the hard rules | Same as chapter notes: a skill can't break fonts, characters, image pacing or the style file shape |
| A video's style copy leaves out `.chat/` and `.versions/` | A video needs the look, not the chat or old versions |

## 7. Risky assumptions and fallbacks

| Assumption | If it fails | Checked in |
|---|---|---|
| A Claude session continues when the model changes mid-chat | New session with a summary | Phase 3, first |
| The HyperFrames player can be inspected inside the app's view | Studio selection (`preview --context`) | Phase 2, first: **holds** (open shadow root, same-origin frame) |
| Live playback is smooth enough on the 4 GB GPU | Draft render to watch, live view to point | Phase 2 |
| 3D renders at an acceptable speed | Fewer and shorter 3D shots, or render the 3D layer separately | Phase 4, on one 8.6 s shot: **holds against 2D.** Per extra video second, light 3D 3.6 s, a busy 2D shot 6.2 s, a heavy 3D scene 8.6 s (HyperFrames 0.9.70, most likely on the AMD integrated GPU); deterministic on this machine and driver. A whole 2D chapter costs about 18 s per video second, so Phase 6 must render one whole chapter with 3D shots before the limits are final, and measure which GPU is used and its memory (not measured). Phase 6, a whole chapter (ch05 with 3 shots in 3D): **holds on two workers** (16 min 2 s against 16 min 26 s in 2D); HyperFrames' own choice of one worker took 28 min 58 s. It draws on the AMD integrated GPU; the RTX and GPU memory are still untested. Provisional limits: up to 3 shots of up to 12 s per chapter (chosen), about 10 outlined bodies and 300 small pieces (tested once) (`docs/LONGFORM_3D_RECIPE.md`) |
| The animate task follows notes reliably | The per-point report shows misses; Redo with a sharper note | Phase 1 |
| The image model copies reference styles closely | The app checks images against the starred references; "use my image as the style sample" (Phase 8) | Phase 3 |
| A ticked skill helps and doesn't fight `style-chat.md`'s rules | Untick it; `CHANGES.md` shows what it changed; go back to a version | Phase 3 |
| The style chat can Read `<storage>/skills/<name>/` without `--add-dir` (`Read` is in the allowed tools) | Before each turn, copy the ticked imported skills into `.chat/skills/`, overwritten every turn so edits never stick | Phase 8, first |
| The chat leaves an imported skill's scripts alone when they aren't allowed | It is a rule, not a lock; the review screen is the real guard | Phase 8 |

## 8. Not doing

| Item | Why |
|---|---|
| Notes for non-chapter phases | Not asked; easy to add later the same way |
| An OpenRouter or agy brain for the style chat | One terms-safe setup; can be added later |
| Automatic re-renders of old videos when a style changes | Too costly to do silently (Phase 9 makes it a choice) |
| 3D mascots, internet-loaded 3D models, glossy 3D | Off-style, costly, or forbidden by the adapter's rules |
| Pinterest or Instagram links; downloading website fonts | Login walls; font licences |
| Painting fixes on the final MP4 | Edits go to the source |
| Notes on the whole assembled video across chapters | Start per chapter; later a time can map to a chapter |
| Any change to the clip maker | Out of scope |
| Installing skills into `~/.claude/skills` or the `.gemini` copies from the app | It would change every Claude Code session and agy; that stays a by-hand step |
| Skills for video tasks (the Style phase of a new video, storyboard, animate…) | Not asked; the same list could be reused later. To use skills for a style, make it in the Style workspace. |
| Skills from a URL or a marketplace | Only a local zip the user reviews |
