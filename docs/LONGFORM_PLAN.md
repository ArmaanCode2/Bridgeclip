# Long-form mode: implementation plan

Status (2026-11-13):
- Phase 0 is done.
- The sample video is done and proved the whole pipeline end to end (see § 2).
- On 2026-11-13 the user answered the plan's questions and added run modes and video phases (§ 1, § 5a). Every question is answered (§ 10).
- Phase 0b is done (2026-11-13): the skill is v1.1.0, copied to both `~/.gemini` folders. Backup of 1.0.0 in `E:\antigravity\bridgeclip\skill-backups\`.
- Phase 1 is built (2026-11-13): the mode switch, the Long-form pages and Long-form Settings. Log out and Sign in for `agy` are built but not yet checked with the user (§ 4).
- Phase 2 is built (2026-11-13): videos, phases, the runner, the image and Freesound tools, Activity and Delete video. Details in `docs/LONGFORM_PHASE2.md`. Checked end to end with a stand-in for Claude Code; no real task has run yet.
- Phases 3 and 4 are built (2026-11-14): Sources review with angles and BridgeClip's own quote check, the Script editor with claims and fact-check, and the app's own Qwen3-TTS voice runner with word timings and chapter cuts. Research and script were checked with a stand-in for Claude Code; the voice ran for real on Qwen and Whisper.
- Phases 5 and 6 are built (2026-11-14): the Styles page with a sound library and music tab, and a video's Storyboard (with approval), Images and Sound views. Checked in the app with the sample's real style, storyboard, images and sounds.
- Phases 7 and 8 are built (2026-11-14): each chapter's render is scanned frame by frame by BridgeClip after its task (a glitch blocks the phase), the Chapter and Review views with fix rounds and **Approve final video**, the Library, and the YouTube files view with its on/off switch. Checked in the app with the sample's renders and a synthetic glitched render.
- **Every phase is built. No real Claude or agy task has run through the app yet**: the first real video is the true end-to-end test. Log out and Sign in for agy still need checking with the user.
- Phase 9 (Voices) was added and built on 2026-11-14: saved narrator voices made in the app (§ 12). Not committed.

Long-form makes 5–10 minute YouTube explainer videos in animated motion graphics from a topic. The work is done by the `armaan-longform` skill, which these tools run:
- Claude Code, on the Claude Max plan;
- the Antigravity CLI `agy`, on Google AI Pro;
- Qwen3-TTS, on this PC's CPU;
- HyperFrames.

BridgeClip gets a second, fully separate mode that starts these tasks, shows their progress and keeps each video's files.

## 1. Decisions already made (by the user)

| Date | Decision |
|---|---|
| 2026-11-07 | Long-form is a **separate mode**, switched from a toggle in the top bar (Clips / Long-form). It has its own pages, settings, saved data and folder, and shares nothing visible with Clips. |
| 2026-11-07 | Settings choose the **provider, model and effort per task**. Claude and `agy` options only show when they are found and signed in, the same way Clips checks providers today. |
| 2026-11-07 | Settings show the text **"Skill used: armaan-longform"** with its version (§ 4). |
| 2026-11-07 | Voice is **local Qwen3-TTS on the CPU** (24 GB RAM). Design the voice once with VoiceDesign, then clone it per paragraph with the 1.7B Base model. |
| 2026-11-07 | Sound effects are **found automatically on Freesound (CC0 only)**. A library grows with each video. |
| 2026-11-08 | Google accounts: **manual switch only.** "Switch account" signs `agy` out, then opens Google sign-in, and the user picks the account. Never automatic. Each task records the account it used (§ 4). |
| 2026-11-08 | **Keep using `agy` on the Google AI Pro subscription.** The user heard the risk in the Antigravity FAQ (§ 8) and chose to keep it. |
| 2026-11-08 | **Use `agy` like a normal person:** one run at a time, pauses between runs, small batches, daily caps, stop on limits (§ 5). Agents can't turn this off. |
| 2026-11-12 | For the sample, the user asked for **the final video only**, with no YouTube files. Whether the app keeps Phase 8's YouTube folder is to be confirmed (§ 10). |
| 2026-11-12 | Usage: the sample's Sonnet-xhigh subagents were **92% of the user's Claude usage**. The app must default to lower effort and show the expected cost (§ 6). |
| 2026-11-13 | **Run modes.** Before a video starts, the user picks **Run in one go** or **Divide in phases**. In phases, nothing starts by itself: the user starts each phase, including each chapter, by hand. Progress is saved after every phase, so the user can close the app and continue any time (§ 5a). |
| 2026-11-13 | **Effort defaults to medium** for every task. The New video page shows each task's model and effort, copied from Settings, and the user can change them before the video starts. |
| 2026-11-13 | **The storage folder is picked in Settings.** Each video gets its own folder inside it. Every task of that video starts in that folder and keeps its temp files there. Claude Code and `agy` keep their session files where they normally do (on C:). But **deleting a video deletes every file related to it, wherever it is** (§ 5b). |
| 2026-11-13 | **Google account: Log out and Sign in buttons, for `agy` only.** Log out signs `agy` out. Sign in opens Google's sign-in page in the browser, where the user picks the account. Both run only on a click. This replaces the single "Switch account" button. **The app never signs Claude Code out.** |
| 2026-11-13 | **The app runs every `agy` run and every Freesound call itself.** Claude tasks ask for images and sounds through BridgeClip's own tools. They never run `agy` and never see the Freesound key. The user enters the Freesound key in Settings. |
| 2026-11-13 | **Stop never cuts an `agy` run short.** For an `agy` task, Stop waits for the current run to finish, then stops. |
| 2026-11-13 | **The mode switch sits at the top of the sidebar**, under the logo, with two icons in the collapsed rail. The sidebar's running card and the shortcuts follow the mode. |
| 2026-11-13 | **Phase 8's YouTube folder is kept**, optional per video and off by default. |
| 2026-11-13 | **Tests:** no new tests unless asked. After each app phase, run `npm run typecheck`, `npm run lint` and `npm test` so Clips still works. Each phase's design can get a quick `armaan-think` pass at low usage. |
| 2026-11-13 | **The skill is backed up before Phase 0b** to `E:\antigravity\bridgeclip\skill-backups\armaan-longform-1.0.0`, outside `~/.claude/skills` so it doesn't load as a second skill. The skill becomes v1.1.0. |
| 2026-11-13 | **One Claude phase at a time** across the whole app; a second one waits in a queue. Images (`agy`) and Voice (CPU) can run beside it. Changed on 2026-12-22: two at once, for two videos, with one chapter at a time. |
| 2026-11-13 | **Download caches are shared** in one `.cache/` folder inside the storage folder, so npm packages and similar aren't downloaded again for every video. Temp files stay per video. |
| 2026-11-13 | **The phase list in § 5a is confirmed.** |
| 2026-11-14 | **Voices.** The user can make narrator voices in the app and save them: design one from a description, or copy one from their own audio file. A saved voice can be given to a style, picked for a new video, or changed on one video later. Qwen runs one job at a time, so making a voice and a Voice phase take turns (§ 12). |

## 2. What the sample run proved (2026-11-08 to 2026-11-12)

The sample, "Achilles and his greatness in the Trojan War", is a 3-minute video.
- **Folder:** `E:\antigravity\bridgeclip\sample\`.
- **Notes and skill gaps:** `CHECKPOINT.md`.
- **Video:** `projects\achilles-greatness-in-the-trojan-war\renders\final.mp4`.
- **Task logs:** every task wrote `logs/<task>.json` and `logs/<task>.md`.

| Area | What happened | What it changes in the plan |
|---|---|---|
| Whole pipeline | Research → script → fact-check → style → storyboard → voice → sound → images → animate (5 chapters) → review all worked. The result is 177 s, 41 shots, 489 words, −14.0 LUFS, −1.2 dBTP. All quotes match the source word for word. Whisper heard 489 of 489 words. | The task order and files in the skill are right. Build the app around them. |
| `agy` headless | `agy -p ... --model gemini-3.8-flash-high --output-format json` works for research, fact-check and images. `--mode auto` is not available on this account. Tools are soft-denied unless a `--settings` JSON allows them with scoped rules: `read_file(<dir>/)`, `write_file(<dir>/)`, `search_web`, `read_url_content`, `generate_image`, `invoke_subagent`. Folder-prefix rules work, `**` globs don't, and paths need forward slashes. | The runner writes a per-task settings file with only the rules that task needs. Never `--dangerously-skip-permissions`. |
| `agy` reads its own skill copy | `agy` reads the skill from `~/.gemini/skills/` and `~/.gemini/antigravity/skills/`, not `~/.claude/skills/`. | The app keeps the three copies in sync and checks that their `VERSION` files match before a task starts. |
| `agy` results | The run JSON can say `SUCCESS` while the real result is only in `~/.gemini/antigravity-cli/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`, including a 429 limit with its reset time. | The runner reads the transcript after every `agy` run. |
| `agy` images | Images land in agy's `brain/<conversation_id>/` folder, often as JPEG data under a `.png` name. Told to copy with `write_file`, it once wrote the file **path as text** into the `.png`. It hands work to an image sub-agent even when told not to, and once wasted quota on test pictures. | The runner copies images from the artifacts folder itself, converts them to real PNGs and checks every file with an image library. |
| Image limits | Usable images per 5-hour window were 8, then 6, then 1, then 2. That is nowhere near "about 100 a day". Sizes are only 16:9 (1376×768) and 1:1 (1024×1024). There is no model choice (it reported `gemini-3.1-flash-image`, never Nano Banana Pro). | The image budget drops to about 10–20 new images per video. The rest is code-drawn props and backgrounds plus the reusable style library. The image step can span days and shows the next reset time. The image model setting only records a request. |
| Voice | Design-then-clone works. Speed is about **12–14× slower than real time** on the CPU, so a 7-minute narration takes about 1.5 hours. Retries need a new seed. | Show progress per paragraph, and allow closing the app and continuing later. |
| Animate | Each chapter is its own HyperFrames project. Chapters tile the narration on frame-exact boundaries (`video/chapters.json`), and the chapter MP4s join with pixel-identical seams. Building one chapter took Claude 45–90 minutes and 0.3–0.5 M tokens at Sonnet xhigh; rendering took 1–2 minutes (GPU, 6 workers). One render silently lost an image on one worker (every 6th frame dark). | Animate runs one chapter per task. After each render, decode every frame and scan for glitches. Re-render if any show. |
| Review and master | The voice peaks near −1.5 dBTP, so loudness normalisation needs a peak limiter first. ffmpeg 9's `alimiter` delays audio by 239 samples, and ffmpeg 9 has no `-vsync`. | Copy the review task's working mix chain into the skill (Phase 0b). |
| Freesound | The API key works; it is kept in a local file and never printed. | Settings stores the key encrypted (Electron `safeStorage`). It is never logged, never in `project.json`, and only sent to freesound.org. |
| Usage | The 92% usage came from subagents running at Sonnet xhigh. | Per-task effort defaults and a cost hint in Settings (§ 6). |

## 3. Phases

Each phase ends with something you can use. Phases run in order, because each one needs the one before it.

| Phase | Name | What gets built | After this you can… | Status |
|---|---|---|---|---|
| 0 | Setup | `armaan-longform` skill; `agy` installed and signed in; Qwen ready on the CPU (VoiceDesign and Base models, `speak.py`); sample video made | Make a video by hand in Claude Code with `/armaan-longform <topic>` | **Done** |
| 0b | Skill fixes from the sample | Back up the skill first. Fix every gap in `sample\CHECKPOINT.md` "Findings" and in each `logs/<task>.md` "Needs fixing upstream" (about 90 items; summary in § 9). Images, style and sound use BridgeClip's tools when the app runs them, and run `agy` and Freesound themselves only in a hand run. Bump `VERSION` to 1.1.0 and re-copy to both `~/.gemini` folders | Run the skill by hand with the lessons built in | **Done** |
| 1 | Mode and settings | Mode switch at the top of the sidebar (Clips / Long-form); a separate Long-form mode with its own pages and settings; the **storage folder** picker; finding Claude Code and `agy` (`agy` isn't detected anywhere in the app today); one row per task (provider, model, effort, cost hint; medium by default), with model lists that pick up new models without an app update (§ 4); the "Skill used" text; the **Google account** section with **Log out** and **Sign in** for `agy`; Qwen settings; the **Freesound key** field (encrypted) | Switch modes, pick the storage folder, set every task's model, enter the Freesound key, and see, log out of and sign in to the Google account `agy` uses | **Built**; Log out and Sign in not yet checked with the user |
| 2 | Videos, phases and task runner | **New video** page with **Run in one go / Divide in phases** and each task's model and effort. One folder per video, where its tasks start and keep their temp files (§ 5b). The video's phase list (§ 5a). **Delete video**, which cleans up every related file wherever it is (§ 5b). A runner that survives restarts and runs Claude Code, `agy` and voice tasks in the background, under the `agy` rules in § 5. BridgeClip's image and Freesound tools for Claude tasks. Start, stop and continue per phase; waiting through limits with the reset time shown; **Activity** page | Create a video, start its phases one by one or all at once, close the app, and continue later; delete a video and everything related to it | **Built**; no real task run yet |
| 3 | Research and script | Research (automatic, or attach your own Gemini Deep Research report) with a sources screen to approve; a quote check against each page; script writing; fact-checking on a different model; a script editor | Get a researched, fact-checked script and approve it | **Built**; no real research or script task run yet |
| 4 | Voice | Design the narrator's voice once (VoiceDesign), read every paragraph in that voice (Base model), word timings with Whisper, progress per paragraph (about 1.5 hours for 7 minutes on the CPU), and the chapter cut file `video/chapters.json` | Hear the full narration of your script | **Built**; checked with a real Qwen run on a short script |
| 5 | Look and images | **Styles** page (colours, fonts, characters, voice; made once and reused); storyboard with an approval screen; images made by the app through `agy`, with cut-outs; continuing after the image limit resets | See every picture for a video, and reuse your characters in every video | **Built**; no real image run through the app yet |
| 6 | Sound | Freesound search run by the app (CC0 only, key from Settings), a sound library that grows with each video, a music folder, and where each sound goes | Hear the sound effects and music picked for each shot | **Built**; no real Sound task run through the app yet |
| 7 | Animation and final video | Each chapter as its own phase, built and rendered with HyperFrames; an all-frames glitch scan; review with contact sheets and fix rounds; final mix with music under the voice; −14 LUFS master; `final.mp4` | Run chapters one at a time, and watch the finished video | **Built**; no real animate or review task run through the app yet |
| 8 | YouTube and Library | **Library** page for finished videos. YouTube folder, optional per video and off by default (title options, description with sources and chapters, tags, captions, three thumbnails, upload checklist) | Find every finished video, and upload to YouTube | **Built**; no real YouTube task run through the app yet |
| 9 | Voices | A **Voices** tab on the Styles page. Saved voices to play, rename and delete. **Design a voice** from a description, or **copy one from a file** (cut a part, fix Whisper's words). Hear a test sentence, then save. Give a saved voice to a style, pick one for a new video, or change it on one video (§ 12) | Make or copy a narrator voice, save it, and use it in any video | **Built**; copy from a file checked with real Whisper; design and test checked with a stand-in for `speak.py`, because real Qwen ran out of memory in float32 on this PC that day (§ 12) |

**How each app phase is worked:**
1. Before the phase, show a short table of what will change and wait for the user's OK. Run an optional quick `armaan-think` pass on the design.
2. Build it.
3. Run `npm run typecheck`, `npm run lint` and `npm test`. Add no new tests unless asked.
4. Report what is done, what was checked and what is not verified.

Never commit or push unless asked.

### Code to build on (already in BridgeClip)

| File | Use for Long-form |
|---|---|
| `src/main/claude-plan/runner.ts`, `sessions.ts` | Starting Claude Code with a model and effort, and saving and resuming its session id. `sessions.ts` already removes a deleted Clips job's Claude sessions by id, safely: only listed ids, only the one real folder, never through a link. Deleting a video reuses that pattern (§ 5b). |
| `src/main/assistant/cli-process.ts`, `sign-in.ts`, `providers.ts` | Spawning CLIs, detecting sign-in, provider lists |
| `src/main/provider-checks.ts` | Checking Claude Code's sign-in. It has no `agy` check, and `resolveCli` only knows `claude` and `codex` and doesn't search `agy`'s folder (`~/AppData/Local/agy/bin`). Phase 1 adds both. |
| `src/main/assistant/mcp-server.ts` | The loopback MCP server for BridgeClip's image and Freesound tools. Each Claude task gets its own token, which stops working when the task ends. |
| `src/main/settings-store.ts` | Pattern for Long-form's own, separate settings store, including the encrypted Freesound key (`safeStorage`) |
| `src/main/job-manager.ts`, `job-start.ts`, `run-history.ts` | Patterns only. The job manager keeps everything in memory and runs 2 at once, so Long-form needs its own runner that saves its queue, phase states and `agy` hourly and daily counts to disk. That way a restart can't lose progress or reset the caps. |
| `src/main/assistant/cli-process.ts` `stopAllCliRuns` / `signalTree` | On Windows, Stop is `taskkill /T /F` at once. Long-form uses it for Claude and voice tasks, never for an `agy` run (§ 5). |
| `DESIGN.md`, `docs/ARCHITECTURE.md`, `docs/development.md` | UI rules, the app's structure, and how to build and test |

Read these before Phase 1. Reuse the helpers without sharing visible settings or data with Clips.

## 4. How the app looks

| Part | What it does |
|---|---|
| Mode switch | A segmented control at the top of the sidebar, under the logo: **Clips** and **Long-form**. The app has no top bar, so the sidebar holds it, with two icons in the collapsed rail. Clicking one switches the whole app. It opens on the mode used last. The sidebar's pages, its running card and the ⌘ shortcuts follow the mode. Background work in the other mode keeps running. |
| Kept fully separate | Long-form has its own pages, settings, saved data and storage folder, picked in Settings (§ 5b). Nothing you see or set is shared with Clips. Behind the scenes, a few code helpers are reused (above). |
| Long-form pages | **New video** (topic, 5–10 min, style, research type, run mode, each task's model and effort) · **Projects** (each video and its phases, with start / stop / continue / approve per phase) · **Activity** (what each model and `agy` run is doing now) · **Styles** (channel look) · **Library** (finished videos) · **Settings** |

### Settings: storage folder

- **Storage folder** is picked with the folder picker. `ARMAAN_LONGFORM_ROOT`, if set, fills it in the first time. Until a folder is picked, New video asks for one first.
- Every new video gets its own folder inside it (§ 5b). The shared styles, sound library and music folder live there too.
- Changing the folder later affects only new videos. Videos already made stay where they are, and the Projects page still lists them, because the app remembers each video's folder.

### Settings: Skill used

At the top of Long-form Settings, show this as text:

> **Skill used: armaan-longform** · v<the skill's `VERSION` file> · `~/.claude/skills/armaan-longform`
> Each task below follows its own file in this skill. The skill also loads other installed skills for each task (HyperFrames, GSAP, UI UX Pro Max, Impeccable, frontend-design, no-ai-slop, ffmpeg-skill, deep-research and armaan-motion's motion rules).
> [Open skill folder] [Edit instructions] [Check skills]

- **Open skill folder** opens the folder.
- **Edit instructions** opens the task's file from the skill (for example `tasks/script.md`).
- **Check skills** runs the skill's `scripts/preflight.py`, shows its READY, LIMITED and BLOCKED lines, and checks that the two `~/.gemini` copies have the same `VERSION`.
- If the skill folder is missing, show "armaan-longform skill not found" and disable **Start**.

### Settings: Google account (`agy` only)

The user has two Google AI Pro accounts. This section shows which one `agy` uses and records it. It does **not** keep both signed in side by side or switch with one click. Changing accounts works like a normal manual login: click **Log out**, then click **Sign in** and pick the account in the browser.

| Part | What it does |
|---|---|
| **Signed in as** | The Google account `agy` is signed into now, read from `agy` itself (how exactly is found in Phase 1), shown by its label, for example "Account A". |
| **Log out** | Only on a click, after a confirm dialog: "This signs agy out of Account A." It runs `agy`'s own sign-out, which clears the saved sign-in from Windows Credential Manager (entry `gemini:antigravity`). It's disabled while any `agy` run is going, with the reason shown. Paused tasks (waiting for a limit) don't block it. |
| **Sign in** | Only on a click. It runs `agy acp --login` ("Log in with Google interactively, then exit"). Google's sign-in page opens in the browser, the user picks the account, and the app shows "Signed in as Account B". The browser may pre-select the last account. The first time the app sees a new account, it asks for a label. |
| **Not signed in** | Shows "Not signed in" with the **Sign in** button. No `agy` task can start until `agy` is signed in. If sign-in is cancelled or fails, it stays here. |
| **Saved labels** | The user names each account once, so logs show a label instead of an email. |
| **Per task** | Before each `agy` run, the app reads the current account and passes it to the task (`account=<label>`). The task log and `project.json` record it. If the account changes during a task, the task stops as `blocked`. Paused tasks continue on the new account and record it. |
| **Per project** | The Projects page shows which account ran each task. |
| **Claude Code** | Shown with its account and plan, and no Log out button. **The app never signs Claude Code out.** If Claude Code is signed out, a **Sign in** button runs Claude Code's own sign-in, as Clips does today. |

The app never signs in, signs out or switches by itself.

**Found in Phase 1** (`agy` 1.5.6, 2026-11-13, read-only commands only):
- **Reading the account works without a session:** `agy --log-file <file> models` lists the models (one `id<TAB>label` line each) and writes `applyAuthResult: email=<account>` into that log file. The app runs this once per session and on **Check again**.
- **There is no sign-out command for scripts.** `/logout` is typed inside `agy`. The saved sign-in is the Windows credential `gemini:antigravity` (seen with `cmdkey /list`), so **Log out** removes it with `cmdkey /delete:gemini:antigravity`. After that the app shows "Signed out" without running `agy`, because a check might start a sign-in.
- **Sign in** runs `agy acp --login`. If `agy` prints a Google link instead of opening the browser, Settings offers **Open sign-in page**.

**Still to check with the user clicking the buttons** (the agent building the app never runs these):
- that **Log out** signs `agy` out, and `agy` then asks to sign in;
- that **Sign in** opens Google's page, lets the user pick the account, and exits once signed in;
- what `agy models` does while signed out (it might start a sign-in by itself).

Until the user has checked them, Settings marks the two buttons as not yet checked.

**Why not one-click switching** (checked 2026-11-08, `agy` 1.5.3):
- `agy` keeps one sign-in in Windows Credential Manager.
- No documented flag or folder selects an account. Undocumented names in the binary (`AGY_ACCOUNT`, `ANTIGRAVITY_APP_DATA_DIR`, `JETSKI_APP_DATA_DIR`) are untested.
- Third-party switchers swap saved credentials, which the Antigravity terms (clause 6) treat as third-party access.
- Sign-out, then sign-in is the official way.
- Forum replies (staff status not shown) call switching by hand between your own paid accounts permitted, and call automated rotation to dodge limits a violation.
- Two Pro accounts in one Google Family group may share one quota.

### Settings: one row per task

Each row shows its skill file as small grey text, and a cost hint (for example "about 0.4 M tokens per chapter at high").

| Task | Skill file | Runs on | You choose | Default |
|---|---|---|---|---|
| Planner (leader) | `SKILL.md` (leader mode) | Claude | Model, effort | Sonnet, medium |
| Researcher | `tasks/research.md` | Gemini (`agy`) or Claude | Model, effort | Gemini 3.8 Flash High |
| Script writer | `tasks/script.md` | Claude or Gemini | Model, effort | Sonnet, medium |
| Fact-checker | `tasks/factcheck.md` | Gemini or Claude (different from the writer) | Model, effort | Gemini 3.8 Flash High |
| Style | `tasks/style.md` | Claude, asking the app for images | Model, effort | Sonnet, medium |
| Storyboard | `tasks/storyboard.md` | Claude or Gemini | Model, effort | Sonnet, medium |
| Image maker | `tasks/images.md` | Claude, asking the app for images (the app runs `agy`) | Model and effort of the driver; requested image model (agy chooses) | Sonnet, medium |
| Voice | `tasks/voice.md` | Qwen3-TTS on the CPU | Qwen folder (`QWEN_TTS_DIR`), voice-design model, Base model, narrator clip, speed | — |
| Sound | `tasks/sound.md` | Claude, asking the app to search Freesound | Model, effort | Sonnet, medium |
| Animator | `tasks/animate.md` | Claude | Model, effort | Sonnet, medium |
| Reviewer | `tasks/review.md` | Claude | Model, effort | Sonnet, medium |
| YouTube files (optional, off by default) | `tasks/youtube.md` | Claude or Gemini | Model, effort | Sonnet, medium |
| Output | — | This PC | 1080p 30 fps | — |

Separate fields in Settings: the **Freesound API key** (typed in by the user, stored encrypted with Electron `safeStorage`, never shown again in full, never logged, never in `project.json`, only sent to freesound.org by the main process), and the storage folder (above).

**Defaults are medium effort for every task** (decided 2026-11-13). Gemini models carry their level in the name. xhigh is available but marked as costly. The **New video** page copies these rows into the video, where the user can change any model or effort before the video starts. The choices are saved into the video's `project.json` (`models.<task>`), in the format in the skill's `references/project-contract.md`. Changing Settings later doesn't change a video already made.

### Model lists (new models without an app update)

Clips today uses a fixed list in the code (`CLAUDE_PLAN_MODELS` in `src/shared/providers.ts`). Long-form doesn't. A new model must show up without a new BridgeClip version.

| Provider | Where the list comes from | When a new model comes out |
|---|---|---|
| Claude Code | The short names `sonnet`, `opus`, `haiku` and `fable`. Claude Code always maps each one to the newest model of that family. Plus an **Other…** box where the user types any full model id, for example `claude-sonnet-5-5`. | A new version of a family is used automatically. A new family is typed into **Other…**. |
| `agy` | Read live from `agy models` when Settings or New video opens, kept until **Refresh** is clicked. | It appears in the list by itself. |

- A model name that doesn't work stops that phase as `blocked` and shows Claude Code's or `agy`'s own error. No usage is spent checking names ahead of time.
- A video keeps the exact model name it was started with in `project.json`, so a later change to the list doesn't change a video in progress.
- **Checked in Phase 1:** `agy models` works without a terminal (`agy` 1.5.6). It listed `gemini-3.8-flash-high`, `-medium`, `-low` and three other models. When the list is empty, `agy` gets a type-in box instead. There's no known Claude Code command that prints its model list, so Claude uses the short names plus **Other…**.

## 5. How the app runs a task

- **Claude task:** start Claude Code with the video's folder as its working folder and the prompt `Use the armaan-longform skill in task mode: task=<name> project=<folder>`. Use the model and effort saved in the video's `project.json`, and save its session id there.
  - The task can't run `agy`: its tool rules block it.
  - It asks for images and sounds through BridgeClip's tools (below).
  - Animate runs once per chapter (`chapter=chNN`).
  - Which other tools a task may use is settled in Phase 2 with a test run. Tasks also need to read installed skills and plugins, run `npx hyperframes` and reach the Qwen folder, and Claude Code's Bash tool can't be fenced to one folder. Phase 2 states plainly what isn't locked down.
- **BridgeClip's tools for Claude tasks:** the loopback MCP server gives each Claude task a token that works only while that task runs. It offers two tools.
  - **Make images:** queues an `agy` run under the rules below, then reads agy's transcript. It copies the images from agy's folder into the video, converts them to real PNGs and checks every file. It returns the paths, or the limit and its reset time.
  - **Find sounds:** searches and downloads CC0 sounds from Freesound into the library, with the key from Settings. The key stays in the app and never reaches the task.
- **Gemini task:** start `agy -p` in the video's folder with the same prompt plus `account=<label>`, `--model`, `--output-format json` and a per-task `--settings` file with scoped allow-rules (§ 2). After the run, record its conversation id in `project.json` (needed for clean-up when the video is deleted) and read agy's transcript for limits and errors.
- **Voice task:** run `speak.py` from `QWEN_TTS_DIR` with a jobs file, in the background.
- **Temp files:** each task runs with TEMP/TMP and the Python cache pointed into the video's own `.work/` folder, and the npm cache into the shared `.cache/` in the storage folder (the sample's `env.sh` shows how; § 5b).
- **Stop:**
  - A Claude task stops at once and can continue from its saved session.
  - A voice task stops at once and redoes only the paragraph it was on.
  - An `agy` task waits for the current `agy` run to finish, then stops. Stop never cuts an `agy` run short; a run still going after three hours is ended (BUG-026).
- **Quitting BridgeClip:** if an `agy` run is going, the app asks: "Quit when this agy run finishes", "End the agy run and quit", or "Keep BridgeClip open". Claude and voice tasks stop. They show "Interrupted" and can be continued on the next start.
- **Claude's sign-in:** the app never signs Claude Code out.
- **Result:** the app reads `logs/<task>.json`. `done` moves on, `paused` waits until `resumeAfter`, and `blocked` shows the reason. Only the app writes `project.json`.

### Using `agy` like a normal person

The app and every agent use `agy` the way one person would at a keyboard: one thing at a time, at a normal pace, in reasonable amounts. The rules are built into the task runner and the skill, and agents can't turn them off.

| Rule | Default | What it means |
|---|---|---|
| **One at a time** | Always | Only one `agy` run across the whole app, even with two videos open. Others wait in a queue. |
| **A pause between runs** | At least 60 s | After an `agy` run ends, the next one waits at least a minute. |
| **Sensible batches** | 2–6 images per run | One run asks for a few related images. Research and fact-check are one run each. |
| **Runs per hour** | At most 10 | More waits for the next hour. |
| **Runs per day** | At most 40 | More waits until tomorrow. |
| **Images per day** | At most 60 | In practice the plan's own limit (about 1–8 per 5 hours) is hit first. |
| **Limits** | Stop at once | On any quota or rate-limit message (including one found only in the transcript), `agy` tasks stop until the reset time. No retry loops. |
| **Errors** | One retry | After an error that isn't a limit, wait 5 minutes and try once more. Then the task is `blocked` and the user decides. |
| **Only what you start** | Always | `agy` runs only for videos you started, while BridgeClip is open. No overnight or scheduled runs unless you turn that on. |
| **No account rotation** | Always | Never switch accounts to get past a limit. |
| **Never cut short** | Always | Stop and Quit wait for the current `agy` run to finish. |
| **Only the app runs `agy`** | Always | Claude tasks ask through BridgeClip's image tool, so every run goes through this one queue and these counts. |

The user can make these stricter in Settings, never looser. The counts are saved to disk, so a restart doesn't reset them. The Activity page shows every `agy` run with its start time, length, account and result.

## 5a. Video phases and run modes

A video is a list of **phases**. A phase is one or more skill tasks that run as one unit and end with saved files, a log and an updated `project.json`. **This can be built:**
- the skill already runs every task as a fresh session that reads its inputs from the video's folder and writes its own log;
- animate already runs one chapter at a time;
- `project.json` already records each task's status.

So phases are the app's way of grouping and starting those tasks.

### The phases of a video

| # | Phase | Tasks in it | Can start when these are done | Approval after | Runs on |
|---|---|---|---|---|---|
| 1 | Research | research, quote check against each page | — | Sources | `agy` (or Claude) |
| 2 | Style | style. Only for a new style; with an existing style, the style is copied and this phase is skipped. | — | Style | Claude + the app's image tool |
| 3 | Script | script, fact-check on a different model, rewrite rounds | Research (and Style, when new) | Script | Claude + `agy` |
| 4 | Storyboard | storyboard and the image list | Script | Storyboard | Claude |
| 5 | Voice | voice per paragraph, word timings, `video/chapters.json` | Script | — | Qwen on the CPU |
| 6 | Images | images and cut-outs, in batches; can span days because of the image limit | Storyboard | — | the app, through `agy` |
| 7 | Sound | sound effects, music, `audio/cues.json` | Storyboard, Voice | — | Claude + the app's Freesound tool |
| 8 … | Chapter 1 … Chapter N | animate, render and the all-frames scan for that one chapter | Storyboard, Voice, and the images that chapter's shots use | — | Claude |
| next | Review | contact sheets, fix rounds, join the chapters, mix, master, `final.mp4` | Every chapter, Sound | Final video | Claude |
| last | Ending | YouTube files (if turned on for this video), final report, add to Library | Review | — | Claude |

- **Chapter count.** It comes from the script's chapters, about one per minute (the sample's 3 minutes had 5 chapters and 41 shots, so a 10-minute video has roughly 8–10). The chapter phases appear in the list once the Script phase is done. Before that, the list shows "Chapters (set by the script)".
- **Sound doesn't block chapters.** Chapter renders carry only the narration, and music and sound effects are mixed in Review. So Sound can run any time before Review.
- **Parallel phases.** Up to five Claude phases run at once (the **Claude runs at once** setting, 1 to 5). At most two of them are chapters or Review, which make the video, and Sound and Style each run for one video at a time (since 2026-12-23; the day before, two at once and one chapter; before that, one across the whole app). Starting another puts it in a queue. One video runs one Claude phase at a time, except that Images, which runs on Claude too and counts as one, may run beside another step of its video: a chapter starts early only when all its own pictures are done. Voice (the processor) and agy phases don't use Claude, so they run beside all of these, one of each.

### Run modes

| Rule | What it means |
|---|---|
| **Choose before starting** | New video asks: **Run in one go** or **Divide in phases**. |
| **Run in one go** | Phases start one after another by themselves. They stop at each approval, unless "Don't stop for approvals" is ticked. They wait through limits and continue at the reset time. |
| **Divide in phases** | Creating the video makes its folder, `project.json` and phase list, and starts nothing. Every phase has its own **Start** button. Each chapter is its own phase and can be run on its own. |
| **Start any ready phase** | A phase can start once what it needs is done. Until then its button says what's missing, for example "Needs Voice". Chapters can run in any order. |
| **Saved progress** | After each phase, its files, log and `project.json` are saved. The user can close the app and continue any time, even days later, from the phases already done. |
| **Closing during a phase** | A Claude phase shows "Interrupted": **Continue** resumes its Claude session, and **Start again** redoes it. Voice continues from the next unfinished paragraph, and Images from the next unfinished batch. An `agy` run in progress is finished first (§ 5). |
| **Model and effort per phase** | Before starting a phase, its model and effort can be changed for this video only, for example to redo one chapter at high. |
| **Redo** | A finished phase can be run again. Phases that used its output are marked **Out of date** and show **Redo** and **Keep as it is**; nothing is made from them until one of the two is chosen (since 2026-12-23), and Review is only redone. For example, redoing Chapter 3 marks Review and Ending out of date. |
| **Switching mode** | A video running in one go has **Stop after this phase**, which turns it into a divided video. A divided video has **Run the rest in one go**. |
| **Usage shown** | Each phase shows its cost hint before Start, and the tokens it used after, when Claude Code reports them. |

`project.json` records `runMode` (`one-go` or `phases`) and each phase's status, start, finish, model, effort, tokens and out-of-date flag. The skill's contract documents these fields (Phase 0b), so a video started in the app can still be continued by hand.

## 5b. Each video's own folder

Every video gets `<storage folder>/projects/<slug>/`, laid out as in the skill's `references/project-contract.md`, plus:

Every task of the video starts with this folder as its working folder.

| Folder | What goes there |
|---|---|
| `runner/` | The per-task `agy` settings files and the video's `agy` run log |
| `.work/tmp/` | TEMP and TMP for every task of this video |
| `.work/pycache/` | This video's Python cache |

Shared by every video on purpose, and still inside the storage folder:
- `styles/`, `library/sfx/` and `library/music/`;
- `.cache/`, for download caches such as the npm cache, so packages aren't downloaded again for every video.

**Files Claude Code and `agy` keep in their own places.** These stay where each tool normally keeps them. The app doesn't move them, and it records what belongs to each video, so deleting the video can find them.

| Tool | Where it keeps them | What the app does |
|---|---|---|
| Claude Code | `~/.claude/projects/<folder named after the working folder>/`, plus any other per-session files Claude Code keeps by session id | Leaves them there. Every task starts in the video's folder, so this video's sessions sit in their own project folder. The app records each session id in `project.json`. |
| `agy` | `~/.gemini/antigravity-cli/brain/<conversation id>/` | Leaves them there. The app records each conversation id in `project.json`. |
| HyperFrames | Its Chrome download in `~/.cache/hyperframes/` | Shared by every video and tied to none, so it's never deleted with a video. If HyperFrames has a setting for its cache folder (checked in Phase 7), it points into the storage folder's `.cache/`. |
| BridgeClip itself | Its own settings and log in the app data folder | Unchanged. It holds no video files. |

### Deleting a video

Deleting a video removes every file related to it, wherever it is.

| Step | What happens |
|---|---|
| **Check** | Delete is disabled while any phase of the video is running or queued, with the reason shown. |
| **Confirm** | A dialog lists what will go: the video folder (including `final.mp4`), how many Claude sessions and how many `agy` conversations. Shared styles, the sound library, music and download caches stay. |
| **Video folder** | Deleted, with its temp files and run logs. |
| **Claude Code** | For every session id the video recorded, its files are removed from each place Claude Code keeps per-session data. Any other session in the video's project folder is removed too, when its own log says it ran in this video's folder; that catches sessions from a hand run. Then the project folder is removed if it's empty. Phase 2 checks the exact list of places by looking at Claude Code's folders. |
| **`agy`** | For every conversation id the video recorded (in `project.json` or the task logs), `brain/<conversation id>/` is removed, plus any other per-conversation files `agy` keeps. Phase 2 checks the exact list. |
| **Safety** | Only ids recorded for this video, or sessions whose own log points at this video's folder. Only inside Claude Code's and `agy`'s own folders, never through a link, never the whole `~/.claude` or `~/.gemini`. Nothing that belongs to another video or to Clips is touched. |
| **Report** | Anything that couldn't be removed (for example a file in use) is listed after the delete, not hidden. |

## 6. Cost and usage

- Claude tasks run on the user's Claude Max plan. In the sample, Sonnet at xhigh effort used 0.3–0.5 M tokens per animate chapter, 0.37 M for review and 0.23 M for one image run. Together these were 92% of the user's usage.
- Defaults are medium effort for every task (§ 4). The user can change any task's effort per video before it starts, and per phase before starting that phase. xhigh is available but marked as costly.
- **Divide in phases** is the main way to control usage: nothing runs until the user starts it, and the user can spread the chapters over days (§ 5a).
- Settings shows a cost hint per task. Each phase shows its cost hint before Start. The Activity page shows the tokens each finished task used, when Claude Code reports them.

## 7. Limits to keep in mind

- **Images:** about 1–8 usable images per 5-hour window through `agy`; only 16:9 or 1:1. Plan about 10–20 new images per video and draw the rest in code. Upscale backgrounds 2× with lanczos.
- **Voice:** about 12–14× slower than real time on the CPU (about 1.5 hours for a 7-minute narration).
- **Animate:** 45–90 minutes of Claude work per chapter; a 7-minute video has about 7 chapters.
- **Renders:** 1–2 minutes per chapter on this PC's GPU, plus a full frame scan.
- **Wall time:** with image limits, one video can take 1–3 days. The app must survive restarts and continue each task.

## 8. Running `agy` from BridgeClip (decided: keep it)

The Antigravity FAQ says headless `agy -p` "is intended for direct scripting and CI workflows", and that "Wrapping `agy` inside third-party coding agents or applications … is not supported under consumer plans". An unconfirmed forum reply allows a personal subprocess on a single account.

On 2026-11-08 the user chose to keep `agy` on the Google AI Pro sign-in. The app reduces the risk:
- the "normal person" rules (§ 5);
- one account at a time;
- no rotation.

If Google objects, these are the fallbacks:

| Fallback | Cost |
|---|---|
| `agy` with a Gemini API key (`GEMINI_API_KEY`, documented by Antigravity) | Paid per use |
| Calling the Gemini API directly for research and images | Paid per use |
| Research and fact-check on Claude, with only images on Gemini | Fewer `agy` runs |

## 9. Phase 0b: skill fixes from the sample

From `sample\CHECKPOINT.md` and every `logs/<task>.md` "Needs fixing upstream". The logs hold about 90 items: images 33, animate 13, script 11, style 11, voice 10, and the rest in review, sound, storyboard, research and fact-check. The table below is the summary; Phase 0b goes through every item.

**Before any edit:**
- Copy the whole skill folder to `E:\antigravity\bridgeclip\skill-backups\armaan-longform-1.0.0`. The skill isn't in git, so this is the only way back.
- Keep `SKILL.md` under agy's 24 KB limit (it is 14 KB now). Most fixes go into the task files.

| Area | Fix |
|---|---|
| Contract | Add these fields:<br>• voice: design-then-clone fields, `language`, `autonomous`;<br>• images: `priority`, `batch`, `fallback`;<br>• events: word occurrence;<br>• animate: per-chapter status;<br>• sound: cue fields (`offset`, `duration`, fades) and a rule for cues past the end;<br>• claims: the passage each claim rests on;<br>• task logs: rounds;<br>• `project.json`: `runMode`, phase status and out-of-date flags (§ 5a);<br>• each task's Claude session ids and `agy` conversation ids, in `project.json` and in the task logs (a hand run records them in the logs), so deleting a video can clean them up;<br>• the video folder's `runner/`, `.work/tmp/` and `.work/pycache/`, and the shared `.cache/` in the storage folder (§ 5b). |
| Contract examples | Bring them up to date: Sonnet and medium effort instead of Opus and high; no "Nano Banana Pro" (agy has no image model choice); the voice is the 1.7B Base model clone, not "0.6B"; the root is the storage folder picked in the app, not a fixed `~/BridgeClip Long-form`. |
| App tools | `images.md` and `style.md`: when BridgeClip's **make images** tool is there, ask it for images and never run `agy`. In a hand run without the app, run `agy` yourself under rule 8, as in the sample. `sound.md`: when BridgeClip's **find sounds** tool is there, use it. In a hand run, use `scripts/freesound.py` with the key from the environment, and never print it. |
| Order | Style runs before Script for a new style. Writing `video/chapters.json` (frame-exact chapter cuts) becomes a standard step after Voice. Fix `SKILL.md`'s "Animate needs … Sound": animate needs Images and Voice, and only Review needs Sound. |
| Research | After research, re-open each source page and compare every quote word for word. Gemini paraphrased or invented quotes. |
| Images | • The real quota and sizes.<br>• Read agy's transcript.<br>• No test images.<br>• Never drop the references.<br>• The task copies images from agy's artifacts folder itself, not with `write_file`.<br>• Open every `.png` with an image library.<br>• Green-screen prompts never name a ground.<br>• No exact green promised. |
| Cut-outs | `chroma_key.py` gets an enclosed-green ("holes") mode and a gentler defringe: erosion 1, threshold about 20, feather 1. Working helpers are in the sample's `.work/`. |
| Voice | Fix the pace band for the cloned voice, use a new seed per retry, and state the real speed (12–14×). |
| Animate | • An all-frames scan after every render.<br>• `data-layout-allow-occlusion` on wipe and dip blocks.<br>• Text fades with any overlay that covers it.<br>• Content on screen at frame 0.<br>• `immediateRender: false` on chained `fromTo`s.<br>• A visible from-state in `fromTo` paints from time 0.<br>• A CSS overlay flash as the default; registry shaders force the slower render path.<br>• `check --range` must end inside the chapter.<br>• Quote plates and the craft pass's 1.95 s rule.<br>• Copy the chapter tools (`make_index.py`, `make_words.py`, `kit.js`) into the skill as templates. |
| Review | • Peak limiter before two-pass loudnorm.<br>• `alimiter` latency in ffmpeg 9.<br>• `-fps_mode` instead of `-vsync`.<br>• Sync rule vs `words.json` lateness.<br>• Known Impeccable false positives on video. |
| Pacing | `agy -p "/usage"` doesn't work headless. Every task that runs `agy` gets rule 8 in its prompt. |

## 10. Questions

**Answered on 2026-11-13** (details in § 1):

| Question | Answer |
|---|---|
| Phase 8 YouTube folder | Keep it, optional per video, off by default |
| Effort defaults | Medium for every task, changeable per video before it starts |
| Phase 0b first | Yes, before Phase 1 |
| Tests | No new tests; `typecheck`, `lint` and `npm test` after each app phase; optional quick `armaan-think` per phase |
| Images through `agy` | The app runs every `agy` run; Claude tasks use BridgeClip's image tool |
| Freesound key | The app calls Freesound; the user types the key in Settings |
| Stop on an `agy` task | Waits for the current run to finish |
| Google account | Log out and Sign in buttons for `agy` only; Claude Code is never signed out |
| Storage | Folder picked in Settings; each video's tasks start in its own folder and keep temp files there |
| Session files | Stay where Claude Code and `agy` normally keep them; deleting a video deletes every related file wherever it is (§ 5b) |
| Claude phases at once | Up to five, a setting; at most two of them make a video (chapters and Review); Images counts as one, Voice doesn't |
| Download caches | One shared `.cache/` in the storage folder; temp files per video |
| Phase split | The list in § 5a |
| Mode switch | Top of the sidebar |
| Skill backup | Yes, to `E:\antigravity\bridgeclip\skill-backups\` |
| Run modes | Run in one go, or Divide in phases with a manual Start per phase and per chapter (§ 5a) |

**Still open:** nothing. The next step is the user's confirmation, then Phase 0b.

## 11. Where things are

| Thing | Path |
|---|---|
| Skill | `C:\Users\armaa\.claude\skills\armaan-longform\` (copies in `~/.gemini/skills/` and `~/.gemini/antigravity/skills/`) |
| Skill backup (before Phase 0b) | `E:\antigravity\bridgeclip\skill-backups\armaan-longform-1.0.0\` |
| Skill backup (before Phase 9) | `E:\antigravity\bridgeclip\skill-backups\armaan-longform-1.1.0\` |
| Storage folder | Picked in Long-form Settings; one folder per video inside it (§ 5b) |
| Qwen | `E:\antigravity\bridgeclip\qwen tts\` (`speak.py`, `venv`, VoiceDesign and Base models; env `QWEN_TTS_DIR`, `QWEN_TTS_PYTHON`) |
| `agy` | `~/AppData/Local/agy/bin/agy` (1.5.3), conversations in `~/.gemini/antigravity-cli/brain/` |
| Sample | `E:\antigravity\bridgeclip\sample\` (`CHECKPOINT.md`, `env.sh`, `runner/` settings files, the project with every task log) |
| Freesound key | `E:\antigravity\bridgeclip\sample\freesound.txt`. Never print it or copy it into the repo. |
| Style prompt (original) | `E:\antigravity\prompts\video\vidoe.txt` |

## 12. Phase 9: Voices

Today a voice comes only from a new style: the Style phase writes a description, and the first Voice phase turns it into `style/voice/ref.wav`. Nothing in the app makes, saves or imports a voice. Phase 9 adds that.

### What the user gets

| Part | What it does |
|---|---|
| **Voices tab** (Styles page, next to Looks and Sounds & music) | Every saved voice: play its clip and test sentence, read its words and description, rename, delete, open its folder. |
| **Design a voice** | Write a description and the words to speak. VoiceDesign makes the clip (about 5 minutes on the CPU) and Whisper checks the words. Listen, then **Try another take** (the next seed) or keep it. |
| **Copy from a file** | Pick an audio or video file. Play it, set where the part starts and ends (10–15 s is best). The app cuts and levels that part, and Whisper writes down the words. Fix any word Whisper got wrong: the words must match the clip exactly. |
| **Test** | The Base model, the one that reads every paragraph, says a test sentence in the new voice (about 2 minutes). Optional. |
| **Save** | Give it a name. A copied voice needs a tick: "This is my voice, or I have permission to use it." |
| **On a style** | Style page → Voice → **Use a saved voice** copies it into the style. Videos already made keep theirs. **Save to Voices** copies a style's own voice into the list. |
| **On a new video** | New video → **Voice**: the style's voice (default) or a saved voice, for this video only. |
| **On one video later** | Narration view → **Voice** → change it. Refused while the video runs. A finished Voice phase and every phase after it becomes out of date, and the next Voice run speaks every paragraph again. |

### Where the files live

| Path | What |
|---|---|
| `<storage>/voices/<name>/ref.wav` | The clip, mono 24 kHz. |
| `<storage>/voices/<name>/ref.txt` | The exact words in the clip. |
| `<storage>/voices/<name>/voice.json` | Title, kind (designed or copied), description, seed, source file name, date. |
| `<storage>/voices/<name>/preview.wav` | The test sentence, when one was made. |
| `<storage>/voices/.draft/` | The voice being made. One at a time; removed on save, on discard and when the app starts. |
| `<video>/voice/` | A copy of the saved voice picked for this video. When it exists, the Voice phase clones it instead of `style/voice/`, and never designs or copies a voice back to the style. |
| `<storage>/styles/<style>/voice/` | A style's voice. **Use a saved voice** copies `ref.wav` and `ref.txt` here and records `voice.preset` in `style.json`. |

### How it runs

| Rule | Why |
|---|---|
| One Qwen job at a time. The voice lab refuses to start while a Voice phase runs, and a Voice phase waits in the queue while the lab works. | Qwen 1.7B needs 7–8 GB; two at once run out of memory. |
| The lab runs `speak.py` and `voice_tools.py check` the same way the Voice phase does. Whisper's words come from `check` with an empty text. | No new Python. |
| A file is decoded with ffmpeg (first 20 minutes) to a mono 24 kHz WAV for playback. The cut part is levelled to −20 LUFS. | Any format plays in the app, and Qwen gets a clean, even clip. |
| Lengths: a cut is 3–20 s. Outside 10–15.5 s is a note, not an error. | The same band the Voice phase warns about. |
| Every name, text, seed and time from the page is checked in main. Files are picked with the native dialog in main and played through the scoped audio authorization. | The page is not trusted. |
| A saved voice is a copy everywhere it goes. Deleting it never changes a style or a video. | Same rule as styles. |

### Not doing

| Not doing | Why |
|---|---|
| Qwen's named CustomVoice speakers | Needs another model, which isn't installed. |
| Languages other than English | Every video is English today. |
| Editing a saved voice's clip | Make a new one instead; a voice in use shouldn't change under a video. |
| Giving a new style the saved voice of its first video | The style page's **Use a saved voice** does it in one click. |

### Files

| | Files |
|---|---|
| New | `src/shared/longform-voices.ts`, `src/main/longform/voices.ts` (the list and its files), `src/main/longform/voice-use.ts` (styles and videos), `src/main/longform/voice-lab.ts` (design, copy, test, save), `src/main/longform/qwen-turn.ts` (one Qwen job at a time), `src/renderer/longform/VoicesTab.tsx`, `src/renderer/longform/VoiceLab.tsx`, `src/renderer/longform/use-voices-store.ts` |
| Changed | `ipc.ts`, `events.ts`, `runner.ts` (the queue waits for the lab), `voice/task.ts`, `voice/logs.ts` and `voice/view.ts` (`<video>/voice/`), `voice/audio.ts` (the WAV length reader moved here), `videos.ts` (New video's voice), `styles.ts`, the shared types, `src/preload/index.ts`, `StylesPage.tsx`, `StyleDetailView.tsx`, `NewVideoPage.tsx`, `NarrationView.tsx` |
| Docs | This plan, `ARCHITECTURE.md`, `DESIGN.md`, `CHANGELOG.md`. The skill's `project-contract.md` and `tasks/voice.md` learn `<video>/voice/` (back up 1.1.0 first, then 1.1.1, copied to both `~/.gemini` folders). |

### Checks

| Check | How |
|---|---|
| Nothing else broke | `npm run typecheck`, `npm run lint`, `npm test`, `npm run build`; the earlier app drivers run again. |
| Design | In the real app with a separate profile: design a voice on Qwen for real, try another take, test, save. |
| Copy | Copy from `qwen tts/samples/test-clone.wav`: cut, fix the words, test, save. |
| Use | Give a saved voice to a style; make a new video with a saved voice; change the voice on a video and see the Voice phase go out of date; run a short Voice phase with a saved voice. |
| Turns | Start a voice while a Voice phase runs (refused), and a Voice phase while the lab works (waits, then starts). |

### What was checked (2026-11-14)

| Check | Result |
|---|---|
| Copy from a file | In the app with real ffmpeg and Whisper: `test-clone.wav` cut to 6.4 s, Whisper wrote its words exactly; the save needs the permission tick; rename works. |
| Design, another take, test, save | In the app with a stand-in `speak.py` that reads the same job file: seeds 7 then 8, Whisper heard 100% of the words, the test used the draft clip and the fixed words, and the save kept it as `preview.wav`. |
| Real Qwen | Not finished. With other apps using about 16 GB, the 1.7B model can't load in float32 ("not enough memory"). The bfloat16 fallback loads, but took over 30 minutes for 18 words. Close other apps before designing a voice. |
| Style and New video | A saved voice given to a style, a style's voice saved back to the list, a new video with a saved voice (files, `project.json`, `brief.md`). |
| Voice phase | Cloned `<video>/voice/ref.wav` and said so in `logs/voice.md`; it designed nothing. Changing the voice made the finished phase out of date. |
| Turns and locks | A Voice phase stayed queued while the lab worked, then started when it stopped; the lab refused while the Voice phase ran. A swap that stops halfway is seen as unfinished and blocks the phase until the voice is picked again. |
| Nothing else broke | typecheck, lint, build; `npm test` with only the 5 known Windows failures; the Phase 5–6 app driver passes. |
