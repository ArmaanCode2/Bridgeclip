# Architecture and data flow

```mermaid
flowchart LR
  UI[React renderer] -->|typed IPC| Preload[Isolated preload]
  Preload --> Main[Electron main process]
  Main -->|JSON on stdin| Bridge[Python bridge]
  Bridge --> Engine[In-repo clipping engine]
  Engine -->|audio for MAI Transcribe 2| OpenRouter
  Engine -->|transcript or sampled frames| OpenRouter
  Engine -->|transcript, chosen in Settings| Gemini[Gemini or OpenAI-compatible endpoint]
  Engine -->|transcript and frames on stdin, chosen in Settings| ClaudeCode[Claude Code on this computer]
  Engine -->|audio, local Whisper only| LocalWhisper[Whisper on this computer or a local server]
  Engine -->|clips, transcript, plan| Library[Local output folder]
  Main -->|optional account, media and post API| Zernio[Zernio]
```

The renderer is sandboxed and cannot read saved provider keys. Main owns secure storage, validates IPC callers and job options, grants local media access through the native file picker, starts one worker job at a time, and checks the worker's JSON-line messages. A dropped local file opens that picker; its renderer-supplied path alone does not grant access. The bridge runs BridgeClip’s bundled Python engine in local mode and reserves stdout for progress and results. Main sends the job's settings as one line on stdin and keeps stdin open for the job's life: the operating system closes it when the app ends in any way, a crash or End task included, and the bridge then ends itself. On Windows the bridge also joins a kill-on-close job object at start, so its FFmpeg and yt-dlp children end with it; elsewhere it leads its own process group and ends that. A failed write to the protocol stream means the same (contract version 4). Main also bounds what the worker sends: 8 MiB per line, 16 MiB a minute, and 50 progress lines a second with credit for quiet time up to 500, so lines that queued while main was busy are not taken for a flood. FFmpeg renders locally. A link is downloaded using the user's network connection into a temporary job workspace, which the engine removes after normal completion or failure; Electron also removes job work after the worker exits and sweeps stale work at startup. The original local source stays in place; finished clips, transcript, plan and result JSON persist in the output folder. Transcription and planning requests go directly to the providers chosen in Settings: OpenRouter by default, or Google Gemini or an OpenAI-compatible endpoint for planning, and Whisper on this computer for transcription (see [Transcription](transcription.md#local-transcription)). When speech is unavailable, sampled frames replace transcript text for planning where the model can read images. Optional social-account management calls Zernio from main using the user's own Zernio key; browser sign-in returns through a one-time loopback callback. Posting also stays in main: it validates the selected clip and connected accounts, obtains a presigned media URL, uploads the clip, and sends the caption, targets and schedule to Zernio. Local post status, clip paths and titles, account handles, targets, links, and upload retry details are saved in the app data folder. On a Zernio key change, records from the previous workspace are hidden and quarantined on disk; a later cleanup can remove quarantine files after 30 days.

Before a job starts, the YouTube source card requests public metadata through validated main-process IPC. Main canonicalizes the video URL, fetches a bounded YouTube oEmbed summary, and optionally uses metadata-only yt-dlp for duration, views and upload date. These lookups use no provider keys, cookies or media downloads; they have timeouts, bounded concurrency and a short-lived cache. The renderer loads the thumbnail from YouTube and treats metadata failures as optional, leaving clip setup available.

Saved run files are treated as untrusted input when loaded into the Library. The app shows sanitized diagnostics rather than raw provider or subprocess output. The Python bridge blocks private TCP destinations at connection time, including after URL redirects and DNS changes. The only exceptions are the exact host and port of an OpenAI-compatible endpoint or Whisper server the user entered, and only when that address is on the user's own computer or private network; link-local addresses such as the cloud metadata address are never allowed. Native or separate executable network clients need independent review before being added to the local pipeline.

Smart framing analyzes each render window at four frames per second. In addition to color-based shot cuts, sustained changes between a small corner webcam and a large central face split the window into independently classified layout segments. Brief detection gaps keep the current layout; persistent gaps get a fresh classification. With AI vision enabled, each segment can send its own representative image to OpenRouter, so videos with more layout changes can incur additional vision cost. Images and face hints come from the same moment inside that segment, and cached answers distinguish face positions and sizes. Positive evidence of a full-screen speaker can replace a stale webcam crop. Within a screen-and-camera shot, the planner also compares faces with a stable compact presenter observed inside the camera region. A substantial increase in both face height and width, combined with displacement, can switch to a single face-tracked view even when the presenter stays near an edge and the shared background does not change. Three samples spanning 500 ms confirm both the punch-in and the return to split view; boundaries are backdated to the first observation. Brief movements and shared-content faces alongside a visible webcam do not trigger this rule. This check uses existing detections and adds no provider calls. The renderer applies the resulting segment boundaries on the existing edit timeline; it does not change audio timing to switch framing.

When a frame has a face score of at least 0.90, competing detections below 0.85 are excluded from tracking, layout evidence and vision hints. This prevents a large, weak background detection from outranking a confident face solely on size. A sole weaker detection can still be used. Local image analysis also checks for rectangular video content surrounded by matching, low-detail side margins, including black, white and lightly textured padding. Three observations over 500 ms confirm an inset appearing, disappearing or changing geometry, backdated to the first observation. These transitions survive short-shot merging. A stable inset uses median region bounds and fits the entire region into the output over a blurred fill, holding its composition until the view changes. It needs no vision call; diagnostics label the inset region and content boundaries. Fit and landscape modes continue to preserve the source frame: fit fills the output's width, or its height for a source taller than 9:16, such as a phone screen recording. Detailed, asymmetric or moving backgrounds may not qualify as padding and use normal framing instead.

Webcam regions are refined against nearby continuous image edges using up to three existing keyframes per segment, requiring two supported edges and agreement across available frames. The original region is checked before a face-transferred estimate, so a person leaning does not move a stationary camera boundary when the image edges still support it. Uncertain boundaries retain their estimate. Camera crop origins round inward to even source pixels, preventing slivers of the surrounding screen from leaking into the panel. The camera crop always matches the panel's shape and fills the webcam panel edge to edge. A small webcam gets a shorter panel, down to 30% of the frame, and is enlarged past the usual 2.6× cap rather than shown smaller over a blurred fill. Significant horizontal face offsets can tighten the crop toward the face while retaining head-and-shoulders room, but only as far as the panel still fills within that cap. No extra provider calls are made for refinement.

The planned supported release builds are macOS Apple silicon and Intel. Windows source builds are experimental. The Python engine and its assets live in `engine/` in this repository; release builds package that source directly. No separate engine repository is needed.

Framing is reviewed and adjusted in the clip editor, using its retained source and playback preview. The desktop does not expose a framing-capture option or a separate framing inspector. Internal Python trace helpers remain available for engine tests and editorial evidence; existing artifacts in older runs are preserved.

## Transcript planning and coherence review

`JevService` is scoped to a worker job. It sends bounded named text state and
independent typed Noul/Choice/Score questions to `typesafe/jev-1.13` through OpenRouter’s Decisions API, validates
answers against local criteria, and caches successful results by exact
state/questions/model/rule version. Noul means P(yes); Choice/Score confidence
means concentration of the answer distribution. The advisory service permits 64 requests and 180,000 reserved tokens. A separate coherence service permits 256 requests and 1,536,000 reserved tokens so optional scoring cannot consume the acceptance budget. Both use
concurrency two, 15 seconds each, a 120-second accumulated request-time threshold (excluding local rendering), 24 KB input,
128 KB response, and conservative token reservations.
Cancellation propagates. No retries occur. Failures become unavailable judgments.
The trace records the requested model and returned version snapshot separately.
Reported `usage.cost` takes precedence in run totals; when absent, the separately
labeled estimate uses reported input tokens and the documented pricing snapshot.

Reaction candidates come from source transcript gaps, including context across
proposed clip boundaries. Introduction, reference and necessity are independent
questions. Unknown evidence protects the sequence. The renderer unions protected
source intervals into pacing keeps and planner skips after outward frame rounding,
including all render fallbacks. Pause policy considers every overlapping layout.
Before transcription, `SourceContextService` uses Gemini 3.8 Flash through OpenRouter to create a bounded channel/video brief from title, description, channel identity and upload date. It requests web research on every YouTube/Twitch source by default (Exa server tool; at most two searches, four results and 2,000 characters per result). Provider citations are saved and uncited background claims are dropped. Unsupported, timed-out or uncited research gets one metadata-only fallback; cancellation propagates. Local/direct sources are not web-searched. The brief supplies metadata-grounded vocabulary and accompanies discovery, repairs and individual cuts as explicitly untrusted background, never a substitute for transcript/visual evidence. Settings can disable research, and `SOURCE_CONTEXT_MODEL` overrides the dedicated Gemini model independently of planner choice. `source_context.json` is saved before transcription, the edit audit carries the brief, and costs include both research and fallback attempts.

The full source is transcribed. Preferred source ranges and duration targets guide discovery, with actual source bounds as the hard limit. Quality uses GPT-6 Sol for planning and repairs; Economy keeps GLM 5.3 Flash planning and Gemini Flash repairs. Repair prompts include the failed criteria, thresholds and previous proposals. `CoherenceReviewer` permits two repairs using source segment IDs (60s then 180s of surrounding context); repairs cannot invent speech or return arbitrary timestamps. Source faithfulness must reach 0.65; self-contained clarity and title support must each reach 0.70; opening context, complete ending and logical flow must each reach 0.75. The not-sponsored judgment must reach 0.80, and the sufficient-evidence Choice must reach 0.50 before accepting a candidate (`coherence-v8`). These per-check thresholds are saved with each run so historical traces retain their original pass/fail interpretation. Sponsor reads and uncertain promotional segments are rejected without boundary repairs that could hide a disclosure. Product names and prices alone do not imply sponsorship. Opening-context repairs include the referenced example/setup or choose a genuinely independent opening, then require fresh review. Discovery also excludes sponsorship and anchors backward references in their actual setup. Sponsorship and opening checks run as a separate paired request to keep them from influencing the established coherence/evidence questions. Both original provider records are saved; acceptance requires both requests to succeed. The bounded request/token budget accommodates the additional request. No averaging allows a strong check to offset a failed one. The renderer reviews at most 24 actual removals with 0.95 safety/join thresholds and the same 0.50 sufficient-evidence threshold; unreviewed or unknown cuts are restored. It then judges the entire retained sequence, tries natural timing if needed, and omits a clip that still fails. Rendering fallbacks with changed timing are also gated. No minimum count is enforced. The advisory final title-support flag uses the same 0.70 cutoff. Final QA uses the actual retained transcript after the successful
render. Deduplication shortlists at most twelve nonoverlapping pairs from the first
100 clips and records semantic comparisons without removing any clips. Ambiguous
acknowledgments receive contextual text review or conservative local protection.

Optional `EditorialVision` samples before/during/after a gap only with explicit
extra-vision opt-in and insufficient Jev evidence. One denser escalation is allowed,
at most twelve frames per request, eight requests per job, 1,000 output tokens per
request, 25-second call/sampling timeouts, and a 90-second request-start window.
Further requests stop after reported cost reaches $0.10; this is not a guaranteed
billing cap because one request can exceed it and providers may omit cost. Visual
descriptions are labeled model inferences about sampled instants, never evidence
of unseen motion. Jev only receives the descriptions. Caches and temporary frames
are job-local; frames are deleted when observation finishes.

Jev reuses the existing OpenRouter key in main-process OS safeStorage and private
worker configuration. No TypeSafe key is stored or sent. Settings migration drops
the obsolete separate key without decrypting it and preserves the visual opt-in.
The renderer receives `openrouterConfigured` and review/vision toggles only. Review
defaults on for new runs; disabling it means no new clip can be approved. Extra vision defaults off.
Saved version-1 editorial trace fields use a bounded allowlist at the main/renderer
boundary. They include exact evidence/question histories, distributions, model and
rule versions, cache IDs, usage/latency/cost, protected intervals and prevented cuts.
The transcript/edits review and local ranking weights consume only those records. Editorial
sidecars are saved for enabled Jev jobs even without source-preview capture.
See [Jev implementation and evaluation](JEV_IMPLEMENTATION.md) for verification and
policy limits and the proposed labeled evaluation.

The local pipeline atomically checkpoints `edit_audit.json` after transcription, each candidate review, and rendering. Rejected candidates and zero-output runs retain their audit. It contains the full timestamped transcript, planner text messages/parameters/responses, boundary repairs, exact Jev state/questions/results, final retained intervals and output clip mapping. Images and credentials are excluded. `edits:inspect` only reads fixed files inside the configured library, rejects symlinks/nonregular/oversized files, and copies bounded allowlisted fields. Its dialog opens on Jev questions and results for recorded runs, with an evaluation selector covering coherence, separate policy calls, cuts, reaction/context retries, fillers, final QA and duplicate comparisons. Exact question text, answer probabilities and saved coherence thresholds are readable without JSON; missing answers remain explicitly unavailable. Choice/score confidence is labeled as distribution concentration, and evidence checks use the probability of the sufficient option rather than that confidence value. Input evidence, criteria and full request/result metadata remain expandable. Transcript search, repairs and other edit details have a separate view; opening either view runs no inference. Legacy runs fall back to `transcript.json`.

The deterministic fixture `engine/tests/test_edit_audit.py` generates `tests/fixtures/editorial/edit-audit.json` through the real policy with mocked providers. `tests/fixtures/editorial/build-edit-preview.cjs` bundles the actual dialog for manual browser checks without paid requests.


### Narrative evidence and bounded rediscovery

Planner transcript lines have stable source segment IDs and original chunk-local
speaker labels. Each proposed moment includes inferred topic boundaries and explicit
setup/payoff IDs, resolved to real source rows before review; invalid anchors are
discarded and boundaries expand to include both anchors. Overlapping alternatives
survive discovery and are resolved after coherence approval, with a 5-second
maximum overlap and the original selection limit. Exact duplicate boundaries are
collapsed before review.

The reviewer preserves speaker turns, exposes the proposed topic and anchors, and
instructs the judge to distinguish separate voices, quoted footage and new topics.
A failed evidence check (or a proposed visual requirement) can request observations
of the entire candidate interval, independent of silent-gap detection. This still
requires the existing additional-visual-context setting. Only observations inside
retained source intervals reach the judge; changed boundaries can receive a new
bounded observation. Evidence-only failures stop instead of buying textual repairs.
Repair proposals cite a failed check, real source segment ID, exact quote and short
explanation; malformed or invented citations cannot change boundaries. These are
model-provided editorial explanations, not hidden reasoning or proof of correctness.

After the first review, if candidates were rejected and selection/review capacity
remains, one optional second discovery request searches at most six unproposed
source gaps of at least 30 seconds. It can propose at most eight new candidates,
uses the existing full transcript, has one attempt, and excludes previously proposed
and approved footage. It shares the job's review/repair budgets. Failure preserves
approved clips. All new candidates undergo the same mandatory final review;
rediscovery never lowers thresholds or imposes a minimum clip count. Inspector
records include the search intervals/status, discovery pass, anchors, speaker labels,
repair citations and visual attempts; old traces remain readable.

Visual observation time is budgeted across active sampling/request work; waiting for other candidates or repairs does not exhaust the 90-second visual-work allowance.

### The Claude plan provider

The Claude plan is a provider like the others from the engine's side. `ai_client.get_ai_client` returns an httpx client whose transport (`services/claude_plan.py`) starts one hidden Claude Code run per request instead of opening a connection, turns the OpenAI-style payload into a stream-json user message (image parts become image blocks), and returns an OpenAI-style reply, so the planner, judges, reviews and framing checks send their requests as they do to any provider.

Main owns how a run starts: `src/main/claude-plan/runner.ts` resolves the program and passes the engine one JSON setting holding the command, an allowlisted environment, an empty working folder and the job's session list. The engine never falls back to its own environment, which holds keys. Runs have no tools, read no Claude Code settings (`--setting-sources ""`), are told to save no session and are tied to the engine by a Windows job object, so an engine crash ends them when Windows allows the tie. At most two run at once per job. A run that reports an API key as its source stops the job, as does one that reports paid overflow.

Some steps can be skipped when a request fails, which suits a passing failure but would hide a plan that has run out. So a failure every later request would hit is remembered for the job: later requests fail without starting a run, and the pipeline and the review call `raise_if_stopped` before moving on. In an Automatic job framing runs after that last check and falls back to face tracking; in Review & edit it runs before each candidate's review, which then stops the job.

Test connection and metadata writing ask from main (`src/main/claude-plan/chat.ts`) with the same restrictions. Each engine run's id goes into `claude-sessions.txt` in the job's folder before it starts. Deleting the job removes those ids from the one folder Claude Code keeps for BridgeClip's workspace (`src/main/claude-plan/sessions.ts`), which must be a real folder, not a link. It normally finds nothing, since no session is saved, and it copies Claude Code's folder naming, so a change there makes it find nothing rather than the wrong thing. Runs from main are not listed.

### The Google plan provider

The Google plan (`agy-plan`) works like the Claude plan with the Antigravity CLI (`agy`) in place of Claude Code. `ai_client.get_ai_client` returns an httpx client whose transport (`services/agy_plan.py`) starts one hidden agy run per request: `agy -p= --input-format stream-json --output-format stream-json --model <id> --disable-slash-commands`, with every tool soft-denied by `--settings`, a `--json-schema` file when the request asks for JSON, and its log, all in one folder per run that is removed when the run ends. The request goes in as one `{"event":"user","message":{"role":"user","content":...}}` line on stdin, so a long transcript is not limited by the command line. agy's print mode takes text only, so this provider never reads images: framing uses face tracking and a video with no speech cannot be planned. The reply's `result` event holds the answer (`response`) or the failure (`error`, `finished_reason`), and the structured `AGY_ERROR` line on stderr classifies it: a usage limit, a signed-out agy, an unknown model or a missing agy stops the job, as on the Claude plan.

Main owns how a run starts: `src/main/agy-plan/runner.ts` passes the engine `AGY_PLAN_RUNNER` (the command, an allowlisted environment without `GEMINI_API_KEY`, the empty folder `<userData>/agy-plan/workspace` and the job's session list). Models come from `agy models` (Long-form's `checkAgy`), so Settings lists every model the signed-in account offers. agy's ids carry their thinking level (`gemini-4-hydrogen-xhigh`) and agy refuses a separate `--effort` that disagrees, so the one saved value is the listed id, sent with no `--effort`; Settings splits agy's list into a Model picker and an Effort picker of the levels agy offers for that model (`agyModelGroups` in `src/shared/providers.ts`). A job and a Review & edit review check first that agy is installed and signed in (`agy-plan/status.ts`). Clips' agy runs do not go through Long-form's pacing gate: the person chose to run the Google plan like the Claude plan.

The first `init` event names each run's conversation, and the engine writes that id into `agy-sessions.txt` in the job's folder at once, so a run that is stopped is still listed. Deleting the job from the Library (`library-management.ts`, also when an interrupted deletion is finished) runs `agy conversations clean --yes <ids>`, then removes whatever is left of those ids (`brain/<id>/`, `conversations/<id>.*`, `presence/<id>.*`) from agy's real data folder, never through a link (`agy-plan/sessions.ts`). Long-form's count of agy runs started outside its gate leaves out the conversations a Clips job listed. Test connection, titles and captions ask from main (`agy-plan/chat.ts`) with the same restrictions; those belong to no job, so each run's conversation is deleted as soon as it answers.

### Length repair and the final set check

Automatic planning (no Jev, not longform) checks each searched part's picks against the clip lengths the person chose. Picks more than half a second outside them get one follow-up request per part (`length_repair.py`): the model sees those picks with the transcript from a minute before to a minute after each, inside the part, and returns each moment at an allowed length or leaves it out. Valid answers replace the times; emphasis words not spoken in the new span are dropped. A failed or unusable answer keeps the original picks, which then get the usual padding and trimming; a clip that boundary snapping leaves less than a second short is padded rather than dropped. After all parts (and the clip judge, when it runs), one request over the whole candidate set (`final_check.py`, skipped for a clip request, Jev, longform or fewer than four candidates) names clips that repeat an incident and titles that repeat another title's wording. A repeat is left out only when the clip kept scores at least as high, and at most a quarter of the set; renamed titles must be 2-7 words. Both requests are recorded in the edit trace with a `kind` of `repair` or `final_check`, count toward planning cost, and never fail a plan.

### Screen content in split views

The screen panel preserves the complete semantic focus region (paragraph, code example, or chart with labels) and fits it without stretching, with dark padding when its aspect ratio differs. It no longer cuts the sides away to fill a tall panel. Tiny vision boxes retain surrounding context and enlargement stays within the existing upscale limit; absent focus uses the largest unobscured screen region. Camera avoidance cannot discard any part of a known focus. Rendering, face placement and Inspect Framing use the same fitted destination geometry. Vision is prompted to identify complete content blocks rather than isolated words or cursors. Existing clips retain their recorded rendering; these rules apply to new renders.

## Long-form mode

Long-form makes 5–10 minute explainer videos with the `armaan-longform` skill (`~/.claude/skills/armaan-longform`). It is a separate mode, switched at the top of the sidebar, with its own pages and settings. The plan and its phases are in [LONGFORM_PLAN.md](LONGFORM_PLAN.md).

Its main-process code lives in `src/main/longform/`, and its IPC channels all start with `longform:`. They go through the same trusted-sender check as every other channel.

- **Settings** (`settings.ts`): saved in `<userData>/longform/settings.json`, apart from Clips' `settings.json`. The Freesound key is encrypted with the same safeStorage helpers as Clips' keys, goes in through `longform:setFreesoundKey`, and never comes back to the renderer. Folders change only through the native picker in main.
- **Skill** (`skill.ts`): reads the skill's `VERSION` and the two copies `agy` reads in `~/.gemini`. Check skills runs the skill's read-only `scripts/preflight.py` with the Long-form folders. It never passes the Freesound key.
- **agy** (`agy.ts`): found by the shared CLI finder (`resolveCli('agy')`, including `%LOCALAPPDATA%\agy\bin`) and run with the allowlisted environment, so no `GEMINI_API_KEY` reaches it. `agy --log-file <file> models` gives the model list and the signed-in account. Only one `agy` command runs at a time. **Log out** and **Sign in** run only on a click: Log out removes the Windows credential `gemini:antigravity`, and Sign in runs `agy acp --login`. The app never signs in, signs out or switches accounts by itself.
- **Claude Code**: the status comes from `checkProvider('claude')`, and sign-in uses the assistant's sign-in flow. Long-form never signs Claude Code out.

### Long-form videos, phases and the runner

Phase 2 adds videos and the task runner (details in [LONGFORM_PHASE2.md](LONGFORM_PHASE2.md)).

- **Videos** (`videos.ts`, `phases.ts`): each video is a folder `<storage>/projects/<slug>/` with the skill's `project.json` (schema 2). Only the app writes `project.json`, atomically, flushed to the disk, with a good copy beside it (`durable-file.ts`, BUG-203), and one write at a time per video. `<userData>/longform/videos.json` remembers every video's folder. The phase list and its rules (what each phase needs, approvals, chapters from the script, rewrite rounds, out of date after a redo) are pure functions.
- **Runner** (`runner.ts`): one phase per slot across all videos, with slots `claude`, `agy`, `images` and `voice`, plus a FIFO queue saved in `runner.json`.
  - Run in one go chains ready phases and stops at approvals.
  - A phase paused by a limit continues at its reset time while BridgeClip is open.
  - On start-up, phases cut short show as interrupted.
  - A blocked, interrupted or paused phase offers Continue and Start over (a new run from its first step; chapters are redone from their Chapter view). Start over, like a redo, marks the finished phases that used it out of date. If Claude Code no longer has the session Continue would resume, the task runs once more in a new session that picks up from the files (BUG-021).
  - Nothing starts, continues or is approved while a phase it is made from is out of date: the person redoes that phase or keeps it as it is, so old work never goes on unseen (BUG-201).
  - No approval is given while a phase it was made from is queued, running or unfinished, and the final video is refused while Review is out of date (BUG-024).
- **Claude tasks** (`claude-task.ts`) start Claude Code in the video folder with `--permission-mode acceptEdits --add-dir <storage>`, so the Write and Edit tools stay inside the video and storage folders. Bash is allowed and can't be fenced: a task can run any command as the person, including writes anywhere and network calls, so a task that follows instructions planted in a page or note it reads could do harm. No task can do without it: every task first runs the skill's `scripts/preflight.py` through Bash, the script task fetches raw page text through Bash to copy quotes, and the others run `npx hyperframes`, `ffmpeg` and the skill's Python scripts. A list of allowed command prefixes would narrow little (Python and `curl` can do almost anything) and would block a phase whose step uses another command. Only research and fact-check get WebSearch and WebFetch. `--disallowedTools "Bash(agy:*)"` only stops a command that starts with `agy`; a full path, a shell or a script gets past it, so after each task any `agy` conversation that no gate run started is counted against the pacing limits and shown in Activity (BUG-019). They also get `--setting-sources user` for the user's skills and plugins, and `--strict-mcp-config` with BridgeClip's own MCP server. Its token is in a config file Claude Code reads at start-up, removed once Claude Code is up and again when the task ends, never on the command line or in the environment that the task's Bash commands inherit (BUG-019). While the file exists, a program running as the same Windows user could still read it. The Style chat (`style-chat.ts`) does the same. TEMP and the Python cache point into the video's `.work/`, and the npm cache into `<storage>/.cache`. The session id is saved to `project.json` as soon as the run reports it.
- **agy tasks** (`agy-task.ts`) and **image runs** (`agy-images.ts`) go through the pacing gate (`agy-gate.ts`): one run at a time, a gap after each run, hourly, daily and image caps, and a block until a limit's reset. The gate's record lives in `agy-runs.json`. After each run the app reads agy's transcript for a hidden 429 (`agy-transcript.ts`) and checks that the Google account didn't change. A 429 there pauses the phase only when the run didn't write its log as done, since agy can get past one inside a run, and a reset time already past is no reason to wait (BUG-022). Stop waits for an agy run to finish, and quitting while one runs asks first. A run still going after three hours is ended and recorded as an error (a task's phase is blocked, not retried), and the quit dialog can end the run going now (BUG-026). The other quit handlers do nothing while that quit is held.
- **Tools for Claude tasks** (`mcp-tools.ts`): a separate loopback MCP server with `make_images` (the app runs agy, finds the images in agy's conversation and sub-agent folders, and saves real PNGs through `nativeImage`), `find_sounds` and `download_sound` (Freesound, CC0 only, key from main). Tasks never see the key.
- **Delete video** (`delete-video.ts`) removes the video folder, the recorded Claude sessions (in the video's Claude project folder and any other `~/.claude` entry named after the session id, plus hand-run sessions whose own log points at the video folder) and the recorded agy conversations (`brain/<id>/`, `conversations/<id>.*`, and their sub-agents). It only touches well-formed ids, never follows links, and reports what it couldn't remove.

### Long-form research, script and voice

Phases 3 and 4 add the screens and code that work inside a video.

- **Research** (`research.ts`, `quote-check.ts`): reads `research/sources.json`, `notes.md` and `angles.md`. **Attach report** copies a file the user picks into `research/imported/` (never a link). Choosing an angle writes `project.json` `angle`. **Check quotes** fetches each source page and looks for each quote word for word, writing `research/quote-check.json`: every hop is checked as a public address, with a time and size cap, and PDFs are reported as unreadable. `sources.json` is never changed. Each saved result carries a hash of its source's address and its quote, so after `sources.json` changes a result is shown only for a quote that is still the same (BUG-025).
- **Script** (`script.ts`): parses `script/script.md` into chapters and paragraphs and merges `claims.json` with `factcheck.json`. A save rewrites only the edited paragraphs' lines, keeping every other byte. It refuses a stale revision or a busy video. If the script was approved, saving clears the approval and marks later phases out of date. **Run fact-check again** continues the Script phase at its fact-check with the rewrite rounds used up, so no automatic rewrite replaces the user's edits. The Script phase refuses to start when the fact-checker and the writer use the same model.
- **Voice** (`voice/`, `engine/longform/voice_tools.py`): the app's own runner, following the skill's `tasks/voice.md`.
  - It designs the narrator once with VoiceDesign when the style has no reference clip, then clones every paragraph with the Base model through Qwen's `speak.py` on the CPU. A paragraph over 80 words is spoken in pieces cut where a sentence ends and sliced from its own text, so "3.5", "U.S." and web addresses reach Qwen whole (BUG-023).
  - Every take is checked for pace, clipping, long pauses, and garbled words (faster-whisper in the engine's Python).
  - It keeps `audio/narration/manifest.json`, so a stopped run continues at the next unfinished paragraph.
  - Then it joins and levels the paragraphs, aligns Whisper's timings to the script's own words, and writes `paragraphs.json`, `words.json` and frame-exact `video/chapters.json`. Progress goes to the phase row.
- **Audio playback:** `authorizeAudio` (`security.ts`) lets the `local-file` protocol serve a `.wav` or `.mp3` only when main authorized that exact file. Clips' job inputs still refuse audio.

### Long-form look and sound

Phases 5 and 6 add read-mostly views of what the Style, Storyboard, Images and Sound tasks wrote, plus the shared libraries.

- **Styles** (`styles.ts`): lists every `<storage>/styles/<name>/` with its palette, fonts, sample image, characters' sheets and cut-out poses, and reference voice. **Delete style** removes only the library copy, refused while a Style phase runs or queues, or while a video using it is busy; every video keeps the copy it took when it started.
- **Storyboard and images** (`storyboard.ts`, `images-view.ts`): parse `storyboard.json`, `assets.json` and `assets/manifest.json` tolerantly, since AI tasks write them, and resolve every image inside the video folder. The Images view shows the app's agy pacing, so the user can see when the image step continues after a limit.
- **Sound library and music** (`sound-library.ts`): `<storage>/library/sfx` and `library/music` with their `index.json` files (unknown fields kept; a damaged index is never overwritten). The user can search Freesound (CC0 only, the key stays in main), add tracks to the music folder (copied, with the duration from ffprobe), edit their credits and remove sounds while no Sound phase runs.
- **Changing a video's music** (`change-music.ts`, `music-swap.ts`, `engine/longform/change_music.py`): the new track is mixed with the voice and effects Review kept (`.work/review/voice.wav`, `sfx.wav`) and put on the finished picture without encoding it again. That those tracks are the ones in the video is proved by `.work/review/kept.json` (written by the skill's `scripts/keep_tracks.py` and after each change), or else by listening: how much of each is in every half second, with the old music known (`same_voice`). `.work/music/swap.json` holds what a change replaces until it is done, so one that is cut short is undone or finished at the next start; `project.json`'s `musicSwap` says that a change of the plan alone was carried out. The way back is complete in `.work/music/back-next` before the video is replaced, and moves to `back` afterwards.
- **A video's sound** (`video-sound.ts`): `audio/cues.json` and `credits.json`, with each cue placed in its chapter from `video/chapters.json`.
- **Viewing files:** images and audio shown on these pages are authorized one by one with `authorizeImage` and `authorizeAudio` (`security.ts`), each limited to its style, library or video folder. The `local-file` handler serves them from that separate list. Clips' media goes through its own check exactly as before.

### Long-form voices

Phase 9 adds saved narrator voices (docs/LONGFORM_PLAN.md § 12).

- **The list** (`voices.ts`): `<storage>/voices/<name>/` holds `ref.wav`, `ref.txt`, `voice.json` and an optional `preview.wav`. A new voice is written in a hidden `.saving-*` folder and renamed into place, so it is whole or not there. Rename changes only the title. Delete first renames the folder to `.trash-*` in one step, then removes it, so a clip held open by a player leaves either the whole voice or none of it. A voice is copied wherever it is used, so neither changes a style or a video.
- **The voice lab** (`voice-lab.ts`): one voice at a time in `<storage>/voices/.draft/`. **Design** runs Qwen's `speak.py` with the VoiceDesign model and checks the words with `voice_tools.py check`. **Copy from a file** picks the file in main, decodes up to 20 minutes with ffmpeg to mono 24 kHz for playback, cuts the chosen 3–20 s, levels it to −20 LUFS, and gets Whisper's words from `check` with an empty text (medium.en, then small.en). **Test** has the Base model say a sentence from the clip and its words. Jobs run in the background and report through `longform:voiceLab`. Whatever an earlier session left in `.draft`, `.saving-*` and `.trash-*` is removed when the channels are registered.
- **Turns and locks** (`qwen-turn.ts`): one Qwen job at a time. A lab job that runs Qwen or Whisper refuses while a Voice phase runs, and the runner keeps a queued Voice phase waiting while the lab works, then starts it when the lab finishes. While a video's or a style's voice files are being swapped, that video or style is locked: the runner starts none of the video's phases, and New video refuses the style.
- **Using a voice** (`voice-use.ts`, `videos.ts`): **Use a saved voice** on a style replaces `voice/ref.wav` first and then `voice/ref.txt` (each through a temp file; if the words fail, the old clip is put back) and records `voice.preset` in `style.json`, refused while the style may be in use. **Save to Voices** copies a style's voice into the list. New video's **Voice** copies a saved voice into `<video>/voice/` (clip, then words, then `voice.json` with a hash of both, so a copy that stops halfway is seen as unfinished) and records `project.json` `voice.preset`. The Narration view changes it later, refused while the video is busy; a finished Voice phase and its downstream phases become out of date.
- **The Voice phase** (`voice/task.ts`): when `<video>/voice/ref.wav` exists, it clones that clip with its own `ref.txt` instead of `style/voice/`, never designs a voice and never copies one back to the style. It blocks with a clear reason when the clip and words don't match `voice.json`'s hashes. Its takes record a hash of the clip and words, so a changed voice speaks every paragraph again.

### Long-form chapters, review and Library

Phases 7 and 8 finish the mode.

- **Chapter scan** (`chapter-render.ts`): after a chapter phase's animate task reports done, the runner runs the skill's `scripts/frame_scan.py` on `renders/chapters/<id>.mp4` with the engine's Python. It decodes every frame and looks for single-frame and periodic glitches, which happen when a render silently loses an image on one worker. The result is saved in `project.json` `phases.<id>.scan`. A glitch, or a scan that can't run, blocks the phase with the reason instead of calling it done, and **Scan again** runs it by hand.
- **Review** (`review-view.ts`): the final video's numbers from `logs/review.json` (length, frames, resolution, integrated loudness, true peak), the review's blocking items and calls for the user, the chapters it asks to fix (a fix round is a redo of that chapter, after which Review runs again), the contact sheets, and **Approve final video**.
- **Library** (`library.ts`): every video with `renders/final.mp4`, newest first, with a thumbnail (`upload/thumbnail.png`, else a review sheet, else a frame taken once with ffmpeg into `.work/`).
- **YouTube files** (`youtube-view.ts`): reads `upload/` (titles, description, chapters, tags, caption count, thumbnails, pinned comment, checklist) and flags lengths and sizes YouTube refuses. Turning the files on or off writes `project.json` `youtube.enabled`; when the Ending phase already ran, it is marked out of date so it can be run again.
- **Video playback:** chapter renders and the final video are authorized one by one with `authorizeVideo`, limited to the video folder, like Long-form images and audio.
