# Long-form Phase 2: build notes

Phase 2 of [LONGFORM_PLAN.md](LONGFORM_PLAN.md) covers videos, phases and the task runner. These notes fix the details the plan leaves open. Read the plan's § 5, § 5a and § 5b first.

## Contract (already written)

- `src/shared/longform-videos.ts`: every shape main and the renderer exchange (`VideoSummary`, `VideoDetail`, `PhaseView`, `NewVideoRequest`, `RunnerSnapshot`, `ActivityEntry`, `DeletePreview`, `DeleteResult`, `AgyLimits`).
- `src/preload/index.ts`: the `longform.*` calls and events for Phase 2. Channel names are `longform:<call>`. Events are `longform:videoChanged` (`{ videoId }`), `longform:runner` (`RunnerSnapshot`) and `longform:activity` (`ActivityEntry`).
- `src/main/longform/agy-gate.ts`: the pacing gate. **Every** `agy` run asks `acquireAgyRun()` first and calls `ticket.finish()` when the run ends.
- `src/main/longform/settings.ts`:
  - `loadLongformSettings()` (storage folder, task choices, Qwen, `agyLimits`);
  - `freesoundKey()` (main only);
  - `accountLabel(email)`.
- `src/main/longform/agy.ts`: `checkAgy()` gives the signed-in email and label. `parseAgyEmail(log)` reads an agy `--log-file`.
- `src/main/longform/skill.ts`: `skillFolder()`, `skillInfo()`.

## Files on disk

| File | What |
|---|---|
| `<userData>/longform/videos.json` | Registry: `[{ id, folder, title, createdAt }]`, newest first. The app remembers every video's folder even if the storage folder changes. |
| `<userData>/longform/runner.json` | Queue and running entries, so a restart knows what was queued or running. |
| `<userData>/longform/activity.json` | The last 500 `ActivityEntry` records. |
| `<userData>/longform/agy-runs.json` | The pacing gate's record (owned by `agy-gate.ts`). |
| `<video>/project.json` | Schema 2 from the skill's `references/project-contract.md` § 2. Only the app writes it, atomically, one write at a time per video. |

Write every file atomically through `src/main/durable-file.ts`: a temp file in the same folder, flushed to the disk, then renamed, so a power cut leaves the old file or the new one (BUG-203). `project.json`, `videos.json` and `agy-runs.json` also keep `<name>.last-good.json`, what the file held before its last change. When the file turns out damaged (read, but not JSON), the copy takes its place, the damaged file stays beside it, and Activity says so. A file that only can't be read right now is never replaced.

## Creating a video

`createVideo(request)`:
1. Validate everything.
   - `topic`: 3–200 characters.
   - `targetMinutes`: 5–10.
   - `style`: a folder name, `[a-z0-9-]{1,40}`.
   - `models`: through the same checks as Settings (`checkedChoice` in `settings.ts`, which you may export).
   - The storage folder must be set and exist; otherwise throw "Choose a storage folder in Long-form Settings first."
   - The skill must be found.
2. Slug: the topic in kebab-case, at most 60 characters. Add `-2`, `-3` if the folder exists.
3. Make `projects/<slug>/` with these folders: `research/imported`, `script`, `style`, `storyboard`, `assets/raw`, `assets/cut`, `audio/narration`, `audio/sfx`, `audio/music`, `video`, `renders/chapters`, `review/sheets`, `logs`, `runner`, `.work/tmp`, `.work/pycache`. Also make `<storage>/.cache/npm`, `<storage>/styles`, `<storage>/library/sfx` and `<storage>/library/music`.
4. Write `project.json` (schema 2, `skillVersion` from `skillInfo()`, `runMode`, `autonomous`, `newStyle`, `youtube: { enabled }`, `language: "English"`, `research.mode`, `voice` from Qwen settings, and `output`). Write all approvals as `null`, `tasks: {}`, `phases: {}`. Fill `models` from the request; the `planner` model stays in `models`. Also write `brief.md` in plain words.
5. With an existing style (`newStyle: false` and `styles/<style>/style.json` exists), copy `styles/<style>/` into `<video>/style/`, never as a link. With `newStyle: false` and no such style, throw "That style doesn't exist yet. Tick New style to make it."
6. Add the video to the registry. With `runMode: "one-go"`, queue the first ready phase.

## Phases

The phase list follows plan § 5a. Each phase keeps its state in `project.json` `phases.<id>`: `status`, `startedAt`, `finishedAt`, `tokens`, `reason`, `resumeAfter`, `outOfDate`, and `choices` (per-phase model/effort overrides).

| id | Tasks run, in order | Needs (done, and approved where it has an approval) | Approval | Slot |
|---|---|---|---|---|
| `research` | research | — | sources | `agy` when research runs on agy, else `claude` |
| `style` | style | — (skipped unless `newStyle`) | style | `claude` |
| `script` | script, factcheck; then rewrite rounds (below) | research (+ style when new) | script | `claude` |
| `storyboard` | storyboard | script | storyboard | `claude` |
| `voice` | voice | script | — | `voice` |
| `images` | images | storyboard | — | `images` |
| `sound` | sound | storyboard, voice | — | `claude` |
| `ch00`…`chNN` | animate with `chapter=chNN` | storyboard, voice, and every asset the chapter's shots use is `done` or `skipped` in `assets/manifest.json` (or the images phase is done) | — | `claude` |
| `review` | review | every chapter, sound | final | `claude` |
| `ending` | youtube (only when on; otherwise the phase is just marked done) | review | — | `claude` |

- **Chapters** come from `video/chapters.json` when it exists; otherwise from `script/script.md`'s `##` headings, in order: `ch00` (the cold open), `ch01`, …. Labels: "Cold open", "Chapter 1: <title>", …. Before a script exists, show a single locked row: id `chapters`, label "Chapters (set by the script)".
- **Rewrite rounds:** after `factcheck`, read `script/factcheck.json` `summary`. If `unsupported + contradicted + partly > 0` and fewer than 2 rewrite rounds have run, run `script` again, then `factcheck` again. Then the phase is done.
- **Phase status** for the view is derived from the saved state plus the runner: queued and running come from the runner. `waiting-approval` means done but the approval is null and `autonomous` is false. With `autonomous`, record the approval as `{ by: "autonomous" }` when the phase finishes. `locked` means a need is missing; list the missing phases' labels in `needs`.
- **Redo:** `startPhase` on a done phase runs it again. When it starts, set `outOfDate: true` on every finished phase that needs it, directly or further down, and clear its approval if it has one. A phase that finishes clears its own `outOfDate`. A script edit does the same for everything after the script, whatever its approval says (BUG-202).
- **Out of date holds what comes after (BUG-201):** a phase doesn't start, chain, continue or get approved while an earlier phase it is made from, directly or further up (chapters also use Images), is `outOfDate`; `oldInputs` in `phases.ts` lists them. The person redoes that phase or presses **Keep as it is** (`keepSteps`), which clears `outOfDate`, sets `kept`, and approves it where it has an approval. What changed (`inputsChanged`, `styleRedo`) stays saved, so a later redo still makes everything again. Review is never kept: the final video is made again. Approving an out-of-date script or storyboard keeps it.
- **Model and effort:** for each task, use `phases.<id>.choices.<task>` if set, else `models.<task>`. The `voice` task has no model or effort: since Phase 4 it runs on BridgeClip's own Qwen3-TTS runner (`src/main/longform/voice/`). `setPhaseChoice` refuses choices a task doesn't allow (same rules as Settings).

## Running a task

The runner has one slot each for `agy`, `images` and `voice` across all videos, and up to five for `claude` (the `claudeAtOnce` setting; an Images phase counts as one, since it runs on Claude too). Two `claude` phases never belong to the same video (they share its files; Images has its own slot and may run beside one), and are never both Sound (the task may edit the sound library's lists itself) or both Style (two videos may make a new style of the same name). At most two make a video (a chapter, Review or a quick render): one render used 94-97% of a 16-thread processor by itself, and HyperFrames lets one render at a time run on the computer, so the second is built or checked meanwhile. A chapter pinned to a HyperFrames older than 0.9.65, which has no such turns, is never made beside another video. After two others have passed such a chapter, the next free place is kept for it (`givesWay`). After the Claude plan's limit every phase that begins on Claude is held until the reset Claude Code names (at least 5 minutes, at most 6 hours; an hour when it names none); then one tries, or the one the person started, continued or pressed **Try now** on, and the rest follow when Claude has answered it (`trying` in `runner.ts`). The hold is saved with the queue, so a restart doesn't end it. A phase whose next task runs on agy (a fact-check) neither waits for the hold nor ends it. At start-up a video in Run in one go queues what is ready, in case BridgeClip closed between two steps. A phase the limit stopped goes back in the queue by itself when its video runs in one go. A phase waits in a FIFO queue until its slot is free, and the pages say what it waits for (`slotWait` in `runner.ts`). The queue is saved to `runner.json`.

**Claude task.** Spawn the CLI from `resolveCli('claude')` with `spawnCli`:
- Working folder: the video folder.
- Input: end stdin right away.
- Arguments, all checked in a real run (2026-11-13):

```
-p "<prompt>" --model <model> --effort <effort> --output-format stream-json --verbose
--permission-mode acceptEdits --add-dir <storage folder>
--allowedTools Bash,Read,Glob,Grep,Skill,WebSearch,WebFetch,TodoWrite,Agent,mcp__bridgeclip
--disallowedTools "Bash(agy:*)" "Bash(agy.exe:*)"
--setting-sources user --strict-mcp-config --mcp-config <json with the bridgeclip server>
[--resume <session id>]   (Continue)
```

- **The prompt:** `Use the armaan-longform skill in task mode: task=<name> project=<absolute video folder>[ chapter=chNN][ account=<label>]. Skill folder: <skill folder>. Read <skill folder>/SKILL.md first.` For Continue, add: ` You were stopped partway; continue from where the files show you got to.`
- **What the flags do:** `acceptEdits` plus `--add-dir` lets Write and Edit change files only inside the video folder and the storage folder; edits anywhere else are refused. The `--disallowedTools` rule stops the task from running `agy`. `--setting-sources user` loads the user's skills and plugins.
- **MCP config:** the same shape as `claudeTurnArgs` in `src/main/assistant/providers.ts`. The token goes in a config file passed to `--mcp-config` and removed once Claude Code is up, never in argv or the child's environment, which the task's Bash commands inherit (BUG-019). Set `MCP_TOOL_TIMEOUT` to 3 hours in milliseconds.
- **Environment:** `cliEnvironment(cli.pathValue, extra)`, where `extra` is:
  - `TEMP`, `TMP` and `TMPDIR` = `<video>/.work/tmp`;
  - `PYTHONPYCACHEPREFIX` = `<video>/.work/pycache`;
  - `npm_config_cache` = `<storage>/.cache/npm`;
  - `ARMAAN_LONGFORM_ROOT` = the storage folder;
  - `QWEN_TTS_DIR` and `QWEN_TTS_PYTHON` (from `qwenPython`);
  - `PYTHONIOENCODING=utf-8`;
  - the MCP token.
- **Reading stream-json:** the `system`/`init` line carries `session_id`. Save it **immediately** to `project.json` `tasks.<task>.claudeSessions` (a list). The `result` line carries `usage`: add `input_tokens + output_tokens + cache_creation_input_tokens` to the phase's `tokens`. A result that is an error matching Claude's usage-limit wording (see `src/main/assistant/stream-parsers.ts`) (`CLAUDE_LIMIT`), or a run that fails after a `rate_limit_event` with the status `rejected`, makes the phase `paused`, with no `resumeAfter`; the user continues by hand, or the queue does in Run in one go.
- **Paid extra usage (BUG-248):** a `rate_limit_event` with `isUsingOverage` means the plan's limit is reached and the run goes on with paid extra usage. Unless `extraUsage` is on in Long-form Settings (off by default), BridgeClip ends the run and treats it as a usage limit; with it on, the row and Activity say so. A run whose own log, written by that run, says done counts as done although the plan refused its closing words (BUG-269); the plan is still held for the other phases.
- **The end of a run (BUG-268):** `runEnd` waits for the output to close, or 5 seconds after the program ended, or 30 seconds after Stop. A program the run left behind can hold the output open for good.
- **After exit:** read `logs/<task>.json`.
  - `done`: next task.
  - `paused`: the phase is `paused` with `resumeAfter`.
  - `blocked`: the phase is `blocked` with `reason`.
  - Missing or still `running`: the phase is `blocked`, reason "The task ended without writing its log." If the user stopped it, the phase is `interrupted`.
- **Stop:** `run.stop()`. The phase becomes `interrupted` and `canContinue` is true when a session id is saved.

**agy task** (research or fact-check set to Gemini):
1. Call `checkAgy()`. With no email: `blocked`, "agy is not signed in. Sign in under Long-form Settings → Accounts." Note the email and label.
2. Write `<video>/runner/<task>.agy.json`: `{ "permissions": { "allow": [ "read_file(<video>/)", "write_file(<video>/)", "read_file(<skill folder>/)", "read_file(<~/.gemini/skills/armaan-longform>/)", "read_file(<~/.gemini/antigravity/skills/armaan-longform>/)", "search_web", "read_url_content" ] } }`. Paths use forward slashes and end with `/`.
3. `acquireAgyRun({ videoId, images: 0, maxWaitMs: 15 * 60 * 1000 })`. Refused: the phase is `paused` with the given `resumeAfter`.
4. Spawn `agy -p "<prompt>" --model <model> --effort <effort> --output-format json --settings <file> --log-file <video>/.work/agy-<task>-<time>.log`, with the video folder as the working folder, the same environment rules (no `GEMINI_API_KEY`: `cliEnvironment` already leaves it out), and stdin ended.
   - **Never stop it partway.** Stop sets a flag; the phase stops when the run ends.
   - On app quit the runner asks first (below).
5. After exit:
   - Parse stdout JSON: `conversation_id`, `status`, `usage.total_tokens`, `error`. Add the conversation id to `tasks.<task>.agyConversations` and the tokens to the phase.
   - Read `~/.gemini/antigravity-cli/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`. A `"code": 429` / `RESOURCE_EXHAUSTED` means a limit: take `quotaResetTimeStamp` (ISO), else `quotaResetDelay` / "reset after 4h53m24s" added to now. Call `ticket.finish({ result: 'limit', blockedUntil })`; the phase is `paused` with `resumeAfter`.
   - Compare the email in the `--log-file` (`parseAgyEmail`) with the one before. If it differs: `blocked`, "account changed during the task".
   - On another error: wait 5 minutes and retry once (through the gate again), then `blocked`.
   - Otherwise `ticket.finish({ result: 'ok' })` and read `logs/<task>.json` as for Claude.
   - Record `account` (the label, or the email when unlabelled) in `tasks.<task>.account`.

**Limits and waiting:** a `paused` phase with `resumeAfter` continues by itself at that time while BridgeClip is open (a timer). On start-up, re-arm the timers. An Images run that makes pictures again sets `remaking` on its phase until it is done: the manifest still calls the old pictures done, so no chapter goes by it meanwhile.

**Run in one go:** after a phase finishes (and is approved, or `autonomous`), queue every phase that is now ready, in table order. A phase waiting for approval stops the chain until the user approves. `setRunMode(id, 'phases')` stops queuing new phases (**Stop after this phase**). `setRunMode(id, 'one-go')` queues what is ready now (**Run the rest in one go**).

**Start-up:** any phase saved as running or stopping becomes `interrupted` (reason "BridgeClip closed while this ran"). Queued phases stay queued. Call `recoverAgyGate()`.

**Quit:** register a `before-quit` handler. If `agyRunActive()`, `preventDefault()` and show a native message box with the buttons "Quit when this agy run finishes", "End the agy run and quit" and "Keep BridgeClip open". The first quits right after the run ends; the second ends the run first (BUG-026). A later quit asks again, and "Keep BridgeClip open" calls off a quit chosen earlier. An agy run still going after three hours is ended. Claude and voice tasks are stopped on `will-quit`; their phases become `interrupted` on the next start.

**Activity:** append an `ActivityEntry` at every queued, started, finished, paused, blocked, interrupted and stopped event, plus one per `agy` run (`task: 'images-run'` for image runs). Send each one on `longform:activity`, and the runner snapshot on `longform:runner` when it changes.

## BridgeClip's tools for Claude tasks (loopback MCP)

Use a separate `LoopbackMcpServer` instance (`src/main/assistant/mcp-server.ts`) for Long-form. Each Claude task gets its own session: `openSession(handler)` when the task starts and `close()` when it ends. The handler knows the video folder, the storage folder and the video id. Server name: `bridgeclip`, so tools appear as `mcp__bridgeclip__<name>`.

| Tool | Input | What the app does |
|---|---|---|
| `make_images` | `{ images: [{ id, prompt, aspect: "16:9" \| "1:1", refs?: string[], out: string }] }`, 2–6 items (1 allowed only when it's the last image left) | The `agy` image run below. `refs` and `out` are paths relative to the video folder; `out` may also be `style/...`. Every path must stay inside the video folder (checked with `isWithinDirectory` after resolving). |
| `find_sounds` | `{ query, minDuration?, maxDuration?, limit? (≤15) }` | Freesound text search, CC0 only. Returns id, name, duration, tags, author, url. |
| `download_sound` | `{ id, query?, kind: "sfx" \| "music" }` | Downloads the `preview-hq-mp3` into `<storage>/library/<kind>/fs-<id>.mp3`, adds the contract § 7 entry to that folder's `index.json` (no duplicates), and returns the path relative to the storage folder. The URL's host must be `freesound.org` or `*.freesound.org`. |

**`make_images` run:**
1. `checkAgy()` for the account.
2. `acquireAgyRun({ videoId, images: n, maxWaitMs: 10 * 60 * 1000 })`. Refused: return `{ status: "paused", resumeAfter, reason }`.
3. Settings allow `generate_image`, `invoke_subagent`, `read_file(<video>/)` and the skill copies.
4. The agy prompt says:
   - make exactly these images, one `generate_image` call each, in order;
   - name each image exactly its id;
   - use the listed reference files;
   - no test images, no extra images, no copying, no `write_file`;
   - on any quota or limit message, stop at once and quote it;
   - finish right after the last image.
5. After the run, look for image files (`.png`, `.jpg`, `.jpeg`, `.webp`) in `brain/<conversation_id>/` and in every sub-agent conversation listed as `brain/<conversation_id>/.system_generated/subagents/<sub id>.json` (the file name is the other conversation's id). agy names files `<name>_<timestamp>.<ext>`. Match an id by normalising both (lowercase, non-alphanumerics to `-`, the trailing `-<digits>` removed); take the newest match.
6. Convert each match with Electron's `nativeImage` (`createFromPath`, check `!isEmpty()`, `toPNG()`), write it to `out` (making folders), and report width and height.
7. Check the transcript for a limit as above. `ticket.finish` gets `images` (how many were made), the conversation id, and `limit` or `ok`.
8. Record the conversation id under the calling task's `agyConversations`, plus an Activity entry.
9. Return `{ status: "done" | "partial" | "paused" | "error", images: [{ id, status: "done" | "missing", path, width, height }], resumeAfter?, reason?, model: "<as reported, or not reported>" }`.

## Deleting a video

`deletePreview(id)` counts the Claude sessions and `agy` conversations recorded for the video. `deleteVideo(id)`:

| Step | What happens |
|---|---|
| Check | Refuse while any phase of the video is running, stopping or queued. |
| Claude ids | `tasks.*.claudeSessions` from `project.json`. |
| Claude: the video's own sessions folder | In `~/.claude/projects/<video folder with every non-alphanumeric turned into ->/` (the naming `claudeProjectFolder` in `src/main/claude-plan/sessions.ts` uses), remove `<id>.jsonl` and `<id>/`. Also remove any other `*.jsonl` there whose first lines' `cwd` is the video folder or inside it (hand runs). Remove the folder if it ends up empty. |
| Claude: other per-session files | In every first-level folder of `~/.claude` except `plugins`, `skills` and `projects`, remove entries whose name contains a recorded session id (seen: `session-env/<id>`, `.caveman-sessions/<id>.mode`). |
| agy ids | `tasks.*.agyConversations` plus `agyRuns[].conversationId` from `logs/*.json`. Add the sub-agent ids found under each conversation's `.system_generated/subagents/`. |
| agy: files | Remove `~/.gemini/antigravity-cli/brain/<id>/` and `~/.gemini/antigravity-cli/conversations/<id>.*`. |
| Video folder | Remove it, only if it is a real folder (not a link) and is a registered video folder. |
| Registry | Remove the entry. |
| Safety | Only well-formed UUIDs. Never follow links, never delete outside those folders, never remove a parent folder. Collect failures into `DeleteResult.failures` and keep going. |

## Not in Phase 2

- The Sources, Script, Storyboard and Final approval screens with content. Phase 2 has a plain **Approve** button and opens the files.
- The app's own Qwen runner (Phase 4).
- The Styles page (Phase 5).
- The Library (Phase 8).
