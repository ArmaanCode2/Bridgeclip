# Long-form: vertical shorts plan (hand-off)

Written 2026-12-16. This plan adds three things to Long-form, in this order:

1. Skill zips that today are refused for a SKILL.md problem are accepted.
2. Vertical (9:16) shorts of 30 seconds to 2 minutes, made with the same styles and the same phases.
3. A Captions on/off choice for shorts.

Nothing is built yet. Read it whole before touching code. Rules in `docs/LONGFORM_NEXT_PLAN.md` § 0, § 3 and § 4 still apply (explain first, one phase at a time, ask before committing, never test on the real videos).

---

## 0. The one rule above all: the started video must not break

| Fact | Why it matters |
|---|---|
| The video `E:\antigravity\longform\projects\a-fictinal-story-about-a-girl-who-was-rich-but-ulgy-but-a-ma` is half made. It is 16:9, 5 minutes, style `riks-clips`, skill 1.8.0. Research to Sound are done. It has six chapters (`video/chapters.json`: ch00–ch05, ch05 carries the 2 s tail). ch00 and ch01 are rendered; **ch02, ch03, ch04, ch05, Review and Ending** are still to run. | Its next runs read whatever skill is installed at that moment, and each finished chapter syncs new kit pieces into the riks-clips style (`style-kit.ts`, `syncKitAfterChapter`). |
| The skill `~\.claude\skills\armaan-longform` is not in git. agy reads two copies of it in `~\.gemini\skills\` and `~\.gemini\antigravity\skills\` (both 1.8.0). | A skill edit takes effect at once, for every video, with no undo except a backup. |
| `E:\antigravity\bridgeclip\skill-backups\` holds 1.0.0 to 1.7.0, not 1.8.0. | Back up 1.8.0 before the first skill edit. |
| The kit fingerprint covers `kit.js` and `kit.md` together (`style-kit.ts:68-77`). The started video's sync marker matches the style's current fingerprint. | Editing riks-clips' `kit.js` or `kit.md` before ch05 is done makes the started video's next kit pieces wait in the Style workspace instead of syncing (`style-kit.ts:366`). |
| App changes reach the user only after a new installer. | The app part can be built and tested first, safely. |

How this plan keeps the started video safe:

- A video's `project.json` gets a new field `format`. **No `format` means 16:9, exactly as today.** Every app and skill change only acts when `format` is `"vertical"`.
- In the skill, the 16:9 text stays as it is. Vertical rules go in their own sections that start with "Only when `project.json` `format` is `vertical`". Scripts that make files (`make_index.py` with the template, `three-kit.js`) must produce **byte-identical** output for a 16:9 project (checked in § 5).
- **Recommended order: finish the started video on skill 1.8.0 first** (ch02–ch05, Review, Ending). Then close BridgeClip and update the skill and the riks-clips style. `runner.json` alone is not enough to know nothing runs: it misses style chats and phases waiting out a limit.
- The started video's `style\` copy is never touched, and Apply style is never run on it.

---

## 1. What exists today (checked 2026-12-16)

| Area | Today | Where |
|---|---|---|
| Frame | Every project is written with `output: { width: 1920, height: 1080, fps: 30 }`. No app code reads `output`; the skill hard-codes 16:9. | `src/main/longform/videos.ts:535` |
| Length | Form offers 5–10 minutes; main refuses anything else (whole numbers only). | `NewVideoPage.tsx:25`, `videos.ts:426` |
| Length readers | `targetMinutes` is read in 11 app files and in the skill (`script.md` words = minutes × 150, voice and review ±10 %, `preflight.py`). The cloned voice really reads about 167 words a minute (`script.md:17`). | `grep targetMinutes src` |
| Silent tail | The voice step adds 2 s of silent picture after the last word; its note text also says "2 s". | `src/main/longform/voice/chapters.ts:9,90,116,133` |
| Chapters | Chapters come from the script's `##` headings. One chapter works in the app (`chaptersFromScript`, `chaptersFromJson`). | `src/main/longform/phases.ts:194-217` |
| Skill frame | `animate.md:51` sets up chapters with `--resolution landscape`; `index.template.html`, `make_index.py`, `three-kit.js` are fixed at 1920×1080; `review.md:44` exports 1920×1080. `make_index.py:96` reads the chapter's own copy of the template (`video/chNN/tools/`). | skill folder |
| Frame scan | `frame_scan.py` decodes at 240×135 by default; the app's own scan uses the default. | `scripts/frame_scan.py:67`, `chapter-render.ts:179-192` |
| Images | agy is only asked for 16:9 (1376×768) or 1:1 (1024×1024). | `agy-images.ts:129`, `tasks/images.md:20` |
| Style 3D | riks-clips' 3D engine is fixed at 1920×1080 (`export const W = 1920, H = 1080`, used for renderer, camera, render targets) with a vertical lens of 26°. `K.histFrame` is fixed at 1868×1028. `frame.md` is written for 16:9 and is each chapter's design spec. | `styles\riks-clips\kit\ricks3d\world.js:14,51,56,127-132,174`, `kit\kit.js:471`, `kit.md:108`, `frame.md:106,139` |
| The imported skill | `ricksclips-style` (in `E:\antigravity\longform\skills\`) is natively 1080×1920: its engine uses a 40° lens at 1080×1920, and its `tools/captions.py` puts one word at a time at y = 1250. riks-clips was adapted from it to 16:9. | `skills\ricksclips-style\engine\web\main_template.js`, `tools\captions.py:1-9` |
| Kit sync | After each chapter, new kit pieces go from the video into the style's shared kit. | `style-kit.ts` (`syncKitAfterChapter`) |
| Director review | The player box is `aspect-video w-full`. Clicks map from the player's iframe rect to the composition size the player reports. Note boxes are checked against 1920×1080 with ×2 slack, so 1080×1920 boxes already pass. | `ReviewPanel.tsx:251`, `review-preview.ts:450-468`, `review-notes.ts:41,72-75` |
| YouTube files | The Ending check wants `chapters.txt` with at least 3 lines and a thumbnail. | `youtube-view.ts:30,137-140,166-171`, `src/shared/longform-final.ts:122`, `YouTubeFilesView.tsx:116` |
| Version gate | Only Apply changes checks the skill version, and only the `~\.claude` copy. | `runner.ts:1128,1179`, `skill.ts:39-51` |
| HyperFrames | `init --resolution portrait` makes a 1080×1920 project. `render` uses the composition's own size. | hyperframes-cli `references/init-and-scaffold.md:25` |
| ffmpeg | The `ffmpeg` on PATH (the one the review task runs) has the `ass` and `subtitles` filters. | `ffmpeg -filters`, checked 2026-12-16 |
| YouTube | A square or vertical video up to 3 minutes counts as a Short. | support.google.com/youtube/answer/15424877 |

---

## 2. Decisions (recommended defaults; the user confirms before building)

| # | Decision | Recommended | Why |
|---|---|---|---|
| D1 | Short lengths | 30 s, 45 s, 1 min, 1.5 min, 2 min, saved as `targetMinutes` 0.5, 0.75, 1, 1.5, 2. Shorts' scripts use **165 words a minute** (30 s ≈ 82 words). | Every reader already multiplies `targetMinutes`. At 150 a minute a 30-second short comes out about 27 s and fails the ±10 % check. With ±10 %, "2 min" can land at 2:12, still under YouTube's 3-minute limit. |
| D2 | Silent tail for shorts | 0.5 s (16:9 stays 2 s) | Shorts loop; 2 s of silence at the end hurts. |
| D3 | 3D shots in vertical (riks-clips) | `world.js` takes its size from the canvas's `width`/`height` attributes (no attributes → 1920×1080, never the browser's 300×150 default). The lens comes from the frame: 26° in 16:9 as today, 40° in 9:16 (the imported skill's own value). `K.histFrame` becomes frame-relative. `frame.md` gets a "Vertical (9:16)" section. | Small edits; a 16:9 canvas gives the same numbers as today. Building vertical shots in 2D only would lose the style's main look. |
| D4 | Images for vertical | Square (1:1) only; full-frame backgrounds are square images scaled to cover (about 1.9×) or code-built / 3D | Nobody has tried asking agy for 9:16. A square image needs the least scaling. riks-clips is mostly 3D. |
| D5 | Captions | Burned in at the final export, from `audio/words.json`. Each style can describe its captions in `style.json` (`captions`: font, size, words at a time, y, outline); without one, a plain default. riks-clips takes the imported skill's look (one word at a time, centred at y = 1250, white with a dark outline) in its own font, Erica One. Default **on** for shorts; can be changed until Review starts. 16:9 unchanged. | One place, after everything else; chapters, Director review and fix runs stay as they are. |
| D6 | Zip with no SKILL.md | BridgeClip writes a SKILL.md for it (flagged "written by BridgeClip" in the review) that points at `README.md` when there is one (its first plain line becomes the description), else lists the skill's files (up to 100). | The chat always has one file to read first. |
| D7 | Zip with several skills at the same depth | Installed as one skill. BridgeClip writes a top SKILL.md that lists each inner skill's folder, name and description. | No new screen. Alternative: a "pick one" step in the review (more UI). |
| D8 | When to update the skill and the style | After the started video is finished, with BridgeClip closed | Zero risk to it. |
| D9 | Kit sync for vertical videos | Off: a vertical video's new kit pieces stay in the video | Pieces sized for a 1080-wide frame would land in the shared kit that 16:9 videos read. |

---

## 3. Phase 1: accept skill zips with SKILL.md problems

**Goal:** a zip that today is refused only because of its SKILL.md installs, and the review says what BridgeClip did. Every safety check stays.

### What changes from refused to accepted

| Today refused | After |
|---|---|
| No SKILL.md at the top or in the one top folder | The shallowest SKILL.md wins and its folder becomes the skill's root; SKILL.md files deeper inside it are ordinary files (as today). Files outside the chosen root are left out and each is listed in the review. None at all: D6. |
| SKILL.md in several folders at the same depth | D7. |
| Top file not named exactly `SKILL.md` (`skill.md`, `Skill.md`) | Accepted; unpacked as `SKILL.md`. |
| `name` missing or not 1–64 lowercase letters, digits, dashes | BridgeClip makes a folder name: lowercase, spaces, `_` and `.` become `-`, other characters dropped, dashes trimmed, at most 64, a letter or digit first. Empty → from the skill's folder → the zip's file name → `skill` (for several skills, the zip's name comes before their shared folder). A Windows device name (`nul`, `con`, `com1` …) gets `-skill` added. The Claude Code name-conflict message says what to rename, by where the name came from (`nameSource`). |
| No `description` | Accepted; the list shows "No description". |
| Main reads a different name than the checker | Gone: the checker's folder name is the skill's name; main re-checks only that it is a safe name. |

### What stays refused (unchanged)

Not a zip; damaged or unreadable entries; encrypted entries; links; absolute, `\`, `..`, `:`, `? * " < > |`, control characters, Windows device names, a part ending in a dot or space, two files that are one file on Windows, anything landing outside the skill; programs (`.exe .dll .msi .so .dylib .com .scr .sys .cpl`); over 80 MB zipped, 500 files, 200 MB unpacked; SKILL.md over 256 KB; a name Claude Code already has (`claudeSkillNames`) or `armaan-longform`; installing while a style chat reply runs; a SKILL.md changed after the review (`skillMdSha`).

### Files

| File | Change |
|---|---|
| `engine/longform/skill_zip.py` | Find the skill root as above. Make the safe name. Write the SKILL.md for D6 / D7 into the staging folder (so the review and the `skillMdSha` check cover it). Return `name` (safe), `originalName`, `description`, `generatedSkillMd: true/false`, `fixes: [...]` (plain sentences, e.g. "SKILL.md had no name; it is installed as `my-skill`", "2 files outside the skill's folder were left out: …"). Keep every check in the "stays refused" list and its message. |
| `src/main/longform/skill-import.ts` | `stageSkillZip`: accept the checker's `name` when it passes `NAME`; stop requiring `meta.name === result.name` (line 161). Pass `fixes` and `generatedSkillMd` to the review. `SkillRecord`/`readRecord`/`installSkillImport`: keep `name` and `originalName` in `skill.json`, including when Allow scripts rewrites it (lines 55-64, 262-263). `importedSkills()`: a folder counts when its name passes `NAME` and it has a SKILL.md; stop requiring the SKILL.md's `name` to equal the folder (line 80), so old and new installs both list. The Claude-name refusal (line 209) says "rename the zip file or give its SKILL.md a different name" when the name came from the file name. |
| `src/shared/longform-style-chat.ts` | `SkillImportReview` gets `fixes: string[]` and `generatedSkillMd: boolean`. |
| `src/renderer/longform/StyleWorkspace.tsx` | The import review shows `fixes` above the SKILL.md, and labels a SKILL.md written by BridgeClip. |
| `tests/main/longform-extras.test.cjs` | Tests at lines 127 and 157 refuse "two skills" and "a bad name": change only those cases to the new results; keep every path, link and program case. Add: no SKILL.md (with and without README), `skill.md` in lower case, a nested SKILL.md with files outside it, a root SKILL.md with nested ones (not D7), missing name, missing description, a name that slugs onto a Claude Code skill (still refused, new message), Allow scripts keeping `originalName`, and an install made before this change still listed. |

**Checks:** `npm run typecheck`, `npx eslint` on the changed files, `node --test tests/main/longform-extras.test.cjs`, then `npm run test:main` (5 known Windows failures, `LONGFORM_NEXT_PLAN.md` § 4).

---

## 4. Phase 2: vertical shorts, 30 seconds to 2 minutes

**Goal:** New video → Format **Vertical short** → a 1080×1920 video of the chosen length, in any style, through the same phases. A 16:9 video behaves exactly as today. This phase can't be split smaller: half of it gives nothing you can post as a Short.

### Data in `project.json`

| Field | 16:9 (today, unchanged) | Vertical short |
|---|---|---|
| `format` | absent (read as `"landscape"`) | `"vertical"` |
| `targetMinutes` | 5–10, whole | 0.5, 0.75, 1, 1.5 or 2 |
| `output` | `{ 1920, 1080, 30 }` | `{ 1080, 1920, 30 }` |
| `captions` | absent | Phase 3 |

### Step order

| Step | What | Safe because |
|---|---|---|
| 2.1 | App changes (table below). Vertical is refused until the skill and both `.gemini` copies are 1.9.0 or newer. | The installed skill is 1.8.0, so nothing vertical can start early. |
| 2.2 | With BridgeClip closed: back up the skill 1.8.0 to `skill-backups\armaan-longform-1.8.0\`, edit it to 1.9.0, run the identity checks (§ 5), then copy it to both `.gemini` copies. | D8. |
| 2.3 | With BridgeClip closed: back up `styles\riks-clips\` (without `refs\inputs`) to `E:\antigravity\bridgeclip\style-backups\riks-clips-<date>\`, then make D3's edits by hand (exact, small; a style chat would cost a run and could drift). Diff against the backup. | After the started video's last chapter (D8), so its kit sync is not disturbed. A new video records its kit marker from its own style copy when it starts (`style-kit.ts:111-112`), so no stale state is left. |
| 2.4 | Acceptance: a 30-second vertical short on a test topic in riks-clips. | Uses Claude runs and agy image quota: ask the user first. |

### 2.1 App files

| File | Change |
|---|---|
| `src/shared/longform-videos.ts`, `src/shared/longform-content.ts` | `format: 'landscape' \| 'vertical'` on the request, the entry and the detail. A `lengthLabel(minutes)` helper: 0.5 → "30 s", 0.75 → "45 s", 1 → "1 min", 1.5 → "1.5 min", 7 → "7 min". |
| `src/main/longform/videos.ts` | `checkedRequest`: `format` must be `landscape` or `vertical` (missing → landscape). Landscape keeps today's 5–10 whole-number rule and message. Vertical takes only 0.5, 0.75, 1, 1.5, 2. `briefText` writes `Format:` and the length with `lengthLabel`. `projectFor` writes `format` and `output` by format. Readers treat a missing `format` as landscape. |
| `src/main/longform/skill.ts` + a shared `shortsSkillProblem()` | Vertical needs the skill at 1.9.0 or newer **and** both `.gemini` copies at the same version (agy reads those). Returns a plain message naming what is wrong. |
| `src/main/longform/runner.ts` | Before any task of a vertical video starts, call `shortsSkillProblem()` and refuse with its message (same shape as `FIX_SKILL_VERSION`, line 1128). Landscape videos are never checked. |
| `src/renderer/longform/NewVideoPage.tsx` | A Format choice (16:9 video · Vertical short). The Length options switch with it (5–10 min, or 30 s to 2 min); switching resets Length to the format's default (7 min, or 1 min). Vertical shows the skill problem, if any, before Create. |
| `ProjectsPage.tsx`, `VideoDetailView.tsx`, `ScriptEditorView.tsx`, `use-videos-store.ts` | Show `lengthLabel` and a "Short" tag for vertical; the script target stays minutes × 60 seconds. |
| `src/main/longform/voice/chapters.ts`, `voice/task.ts` | The tail is a parameter: 2 s for landscape, 0.5 s for vertical, from `project.json`. The note text uses the real value. |
| `src/main/longform/style-kit.ts` | D9: no kit sync after a vertical video's chapter (logged). |
| `src/main/longform/chapter-render.ts` | Vertical: `frame_scan.py --size 135x240`. |
| `src/main/longform/review-preview.ts` | **Vertical only:** click mapping accounts for the picture being letterboxed inside the player's iframe: scale = min(iframe width / composition width, iframe height / composition height), offsets centre it. Landscape keeps today's code path untouched (separate x and y scales), so the started video's Director review is unchanged even if the new app is installed before it is finished. |
| `ReviewPanel.tsx`, `ChapterView.tsx`, `FinalReviewView.tsx`, `final-shared.tsx` | Vertical: boxes are `h-[70vh] w-auto aspect-[9/16] mx-auto` (a width-first box would ignore the 9:16 ratio). Landscape: unchanged classes. |
| `src/main/longform/youtube-view.ts`, `src/shared/longform-final.ts`, `YouTubeFilesView.tsx` | Vertical: `chapters.txt` and thumbnails are not required; `cover.png` is read and shown when it exists. Landscape: unchanged. |
| Tests (`tests/main/longform-*.test.cjs`) | See § 5. |

Not changed: `agy-images.ts` and `mcp-tools.ts` (sizes stay 16:9 and 1:1), `style-extras.ts` (style samples stay 16:9), `style-3d.ts` (the Style workspace 3D test stays 16:9), `review-notes.ts` (1080×1920 boxes already pass its bounds).

### 2.2 Skill files (1.8.0 → 1.9.0)

Every vertical rule goes in a section headed "Only when `project.json` `format` is `vertical`". The 16:9 text is not reworded.

| File | Vertical rule |
|---|---|
| `VERSION` | 1.9.0 |
| `SKILL.md` | Description and Brief mention vertical shorts of 30 s to 2 min; Size rule: 1080×1920 at 30 fps for vertical. |
| `references/project-contract.md` | `format`, `output` by format, `targetMinutes` 0.5–2 for vertical, tail 0.5 s, the Shorts files in `upload/` (no `chapters.txt`, no thumbnails, optional `cover.png` 1080×1920). |
| `references/visual-language.md` | New section "Vertical shorts": hook in the first 2 seconds, one idea, a payoff, a last frame that loops into the first; layout for a 1080-wide frame (key text and faces inside x 60–960, y 220–1500, which keeps them off the right-hand button rail and the bottom title strip; a starting point, checked on a phone); type sizes relative to the 1080-px short side, as in 16:9; when captions are on, the caption band (Phase 3) is kept clear too. |
| `tasks/research.md` | Shorts: 3–8 sources, one angle. |
| `tasks/script.md` | Shorts: 165 words a minute (D1); 1 min or less → one `##` heading (Cold open only); 1.5–2 min → two. The first sentence is the hook. |
| `tasks/storyboard.md`, `tasks/images.md` | Vertical: images are `square` only; a full-frame background is a square image scaled to cover the frame or code-built / 3D; plan 2–6 new images; a one-chapter short's ch00 has `kind` `cold-open` and is also the last chapter (it carries the tail; `make_index.py` already writes no opening wipe for the first chapter and no closing dip for the last, so both apply to it). Read the style's `frame.md` vertical section when it has one. |
| `tasks/animate.md` | `init --resolution portrait` for vertical; `BRIEF.md` says 9:16, 1080×1920; 3D canvases are `width="1080" height="1920"`; run `check --caption-zone` over the bottom strip and the button rail; probe expects 1080×1920; `frame_scan.py --size 135x240`. |
| `templates/chapter/make_index.py`, `index.template.html`, `README.md` | Read `output` and `format` from `project.json` (missing → 1920×1080, landscape). Width, height, `data-resolution`, the wipe distance, the dip layer and the image-world size (vertical: 1024×1024) come from them. Landscape output byte-identical to 1.8.0. README says what each script reads. |
| `templates/chapter/three-kit.js` | Renderer size and camera aspect come from the canvas's `width`/`height` attributes (no attributes → 1920×1080). |
| `tasks/sound.md`, `tasks/voice.md` | The tail is 0.5 s for vertical (the app writes it). |
| `tasks/review.md` | Export at `output`'s size. Duration check against the target as today. Platform check: YouTube Shorts for vertical. |
| `tasks/youtube.md` | Vertical: Shorts package (titles, description without a chapter list, tags, `captions.srt`, pinned comment, checklist, optional `cover.png` from a frame of `renders/final.mp4`, no image quota); no `chapters.txt`, no thumbnails. |
| `scripts/preflight.py` | Prints the format and length label for vertical projects only; landscape lines unchanged. |

### 2.3 Style: riks-clips for vertical (D3)

| File in `styles\riks-clips\` | Change |
|---|---|
| `kit\ricks3d\world.js` | Inside `ricksShot`: `W`/`H` from the canvas's `width`/`height` attributes, else 1920×1080; the default lens is 26° when the frame is wider than tall and 40° when taller. The exported constants stay for anything that imports them. |
| `kit\kit.js` | `K.histFrame` insets 26 px from the frame's edges using the frame's size instead of a fixed 1868×1028 (same result at 1920×1080). |
| `kit\kit.md` | Line 108: the canvas is the chapter's size. |
| `frame.md` | New section "Vertical (9:16)": 40° lens, framing closer, the caption look from D5, layout from `visual-language.md`. |
| `CHANGES.md` | One line saying what changed and why. |

Checked every style for fixed frame-sized values (2026-12-16): riks-clips has only the ones above (`CW, CH = 1200, 2000` in `world.js:39` are character-card canvases, not the frame). `first` has no kit, no 3D and no fixed frame sizes: nothing to change. A style made later with its own fixed-size code needs the same kind of change.

---

## 5. Checks that prove nothing broke

| Check | How | Pass |
|---|---|---|
| App types and lint | `npm run typecheck`, `npx eslint <changed files>` | clean |
| App tests | `npm run test:main` | only the 5 known Windows failures |
| Old project, unchanged | New tests: a `project.json` without `format` gives today's validation (5–10 whole minutes), `output` 1920×1080, a 2 s tail and "2 s" note, the same phases, kit sync on, `frame_scan` at its default size, and the YouTube check still wants 3 chapters and a thumbnail | pass |
| Vertical rules | New tests: only the 5 short lengths pass; `output` 1080×1920; 0.5 s tail; a one-chapter script gives phases ch00, Review, Ending; no kit sync; the YouTube check skips chapters and thumbnails and shows `cover.png`; a vertical request and a vertical task are refused on skill 1.8.0, refused when a `.gemini` copy is older, allowed when all are 1.9.0 | pass |
| Click mapping | Unit test: a landscape video with a slightly-off-16:9 iframe rect gives exactly today's numbers; a vertical 9:16 picture letterboxed in a wider rect maps a click on its centre to (540, 960) | pass |
| One-chapter short | In a scratch folder: a `chapters.json` with a single ch00 carrying `tailSilence`, run through 1.9.0's `make_index.py` with a vertical `project.json` | a valid `index.html` at 1080×1920, no `wipe-in`, the "write the ending by hand" line |
| Skill identity | In a scratch **copy** of the started video: copy 1.8.0's `make_index.py` and template fresh from the backup into ch01's `tools\`, run it, save `index.html`; do the same with 1.9.0's; compare. Repeat with ch01 marked as the last chapter in the copy's `chapters.json` (the `tailSilence` branch ch05 will take). | byte-identical, both times |
| Skill preflight | `python scripts/preflight.py --project <the copy>` with 1.8.0 and with 1.9.0 | same Project lines |
| 3D identity | HyperFrames `snapshot` of a K.ricks test shot at 1920×1080 with the old and the new `world.js` and `kit.js`; and one with a canvas that has no size attributes | same image hash; the no-attribute one renders at 1920×1080 |
| 3D vertical | The same test shot at 1080×1920 | not stretched, lens 40°; opened and looked at |
| Director review, vertical | In the vertical test video, pin a note on a known element | the stored box matches the element |
| Acceptance (asks first: Claude runs and agy quota) | A 30-second vertical short in riks-clips, every phase | `renders/final.mp4` is 1080×1920, 30 fps, within ±10 % of 30 s, passes the review task's checks |

---

## 6. Phase 3: Captions on or off (vertical shorts)

| File | Change |
|---|---|
| Skill `VERSION` | 1.10.0. The app's vertical check (§ 4, `shortsSkillProblem`) asks for 1.10.0 when `captions.burn` is true, so an older skill never ignores the choice silently. Both version compares in the app are numeric (`runner.ts` `versionBelow`, `ChapterNotePanel.tsx:35` `skillOlderThan`), so 1.10.0 counts as newer than 1.9.0. |
| `src/shared/longform-videos.ts`, `videos.ts` | `captions: boolean` on the request (vertical only; default on). `project.json` gets `captions: { burn: true \| false }` for vertical; landscape never has it. |
| `NewVideoPage.tsx`, `VideoDetailView.tsx` | A Captions switch, shown only for Vertical short. In the video's page it can be changed until Review starts (through `updateProject`; refused while the video is busy). |
| Style `style.json` (optional `captions` block) and skill `references/project-contract.md` § 6 | `captions`: `font` (one of the style's fonts), `size`, `words` (at a time), `y`, `outline`. riks-clips gets the imported skill's look in Erica One (D5). |
| Skill `scripts/captions_ass.py` (new, standard library only) | Reads `audio/words.json`, `project.json` and the style's `captions` block (or the default); writes `.work/review/captions.ass` at `output`'s size. |
| Skill `tasks/review.md` | When `captions.burn` is true: run the script, copy the style's fonts into `.work/review/fonts/`, add `-vf "ass=captions.ass:fontsdir=fonts"` to the export, run from `.work/review/` with relative paths (a Windows drive letter's `:` breaks the filter). The export already re-encodes, so no extra pass. Open a contact sheet to check the captions. |
| Skill `tasks/storyboard.md`, `tasks/animate.md` | With captions on, keep key text out of the caption band and add the band to `check --caption-zone`. |
| Skill `tasks/youtube.md` | With burned captions, the checklist says not to upload `captions.srt` (captions would show twice). |
| Tests | Python test for `captions_ass.py` (times match `words.json`, words per event as set, the size from `output`, the style's font); app tests for the request, `project.json`, the switch being refused once Review has started, and the 1.10.0 check. |

---

## 7. Risky assumptions and fallbacks

| Assumption | If it fails |
|---|---|
| Claude follows the "only when vertical" sections and leaves 16:9 work as before. Prose can't be diffed, only scripts can. | Restore the 1.8.0 backup into the skill folder and both `.gemini` copies; the app refuses vertical again. |
| Square images scaled about 1.9× look good enough as full-frame backgrounds. | Lean on code-built and 3D backgrounds, or try asking agy for 9:16 once (uses quota). |
| The 40° lens and closer framing make riks-clips 3D shots read well at 9:16. | Tune the lens in `frame.md`'s vertical section after the test short. |
| The Shorts layout numbers in `visual-language.md` and the caption band keep text clear of YouTube's buttons. | Adjust after looking at the test short on a phone. |

## 8. Rollback

| Part | How |
|---|---|
| App | Revert the phase's commit and build the installer again. |
| Skill | Copy `skill-backups\armaan-longform-1.8.0\` back over the skill folder and both `.gemini` copies. Vertical videos made meanwhile can't run on 1.8.0 (the app refuses); delete them. |
| riks-clips | Undo only the lines D3 changed in `world.js`, `kit.js`, `kit.md` and `frame.md`, using the backup to see the old lines (the kit may have gained pieces since; copying the old files back whole would drop them). |

## 9. Not doing

- Asking agy for 9:16 images (untested; costs quota to find out).
- Vertical videos longer than 2 minutes, or 16:9 videos shorter than 5.
- Turning a 16:9 video into a vertical one.
- A portrait Style workspace 3D test.
- Letting video tasks read imported skills directly. A skill still shapes a style through the Style chat, and the style goes into every video.
- Kit sync from vertical videos into the shared kit (D9).
- 60 fps or 4K.
- Fixing the Library's 16:9 tiles cropping a vertical video's thumbnail (looks only).
- Changing the started video's `style\` copy.

## 10. Build status (2026-12-16)

| Part | State |
|---|---|
| Phase 1 (zip import) | Built, tested, committed (`12c6b99`). |
| Phase 2.1 (app) | Built, tested (`tests/main/longform-shorts.test.cjs`, a D9 test in `longform-kit.test.cjs`), committed (`9f3a590`). A 16:9 project takes the same code paths as before. |
| Phase 2.2 + 3 (skill) | Built as one skill, 1.10.0 (vertical shorts and their captions), in `E:\antigravity\bridgeclip\staging\armaan-longform-1.10.0`. **Not installed.** 1.8.0 is backed up in `skill-backups\armaan-longform-1.8.0`, the staged 1.9.0 in `skill-backups\armaan-longform-1.9.0`. |
| Phase 2.3 + 3 (riks-clips) | Built in `E:\antigravity\bridgeclip\staging\riks-clips-vertical` (6 files, with the `style.json` `captions` block). **Not installed.** |
| Phase 3 (app) | Built, tested (`longform-shorts.test.cjs`). Not committed. |
| Phase 2.4 (test short) | Waits for a yes: it uses Claude runs and agy image quota. It can run only after the install. |

Two places the build differs from § 4:

- **Layout check:** HyperFrames 0.10.29 has `check --safe-zone shorts` (text leaving the Shorts safe area on 9:16), so `tasks/animate.md` uses that instead of a hand-made `--caption-zone`.
- **Captions lock:** the switch locks once the Review phase has a start time (`phases.review.startedAt`), not on any status other than `pending`. A Review refused at pickup (an old skill, say) or stopped while it waited in Run in one go never started, so the captions can still change; Start over clears the time and opens the switch again.
- **Caption band:** `captions_ass.py` prints the band (`y0`/`y1`), and `tasks/animate.md` adds it as `--caption-zone` next to `--safe-zone shorts`.
- **Click mapping:** HyperFrames' player sizes the composition iframe to the picture and scales it (read in its source), so a tall picture is not letterboxed inside the iframe. The vertical mapping uses one scale with the picture centred anyway: it gives the same numbers when the iframe is the picture, and stays right if a player version letterboxes. 16:9 keeps its old formula.

**Checks run on the staged files (2026-12-16, all on scratch copies):**

- `make_index.py` + template: 1.8.0 and 1.9.0 give byte-identical `index.html` for the started video's ch01, as a middle chapter and as the last chapter. A one-chapter vertical short builds at 1080×1920 (`portrait`, 1024 image world, no wipe, the 0.5 s "write the ending by hand" line). A `project.json` with a byte-order mark still reads as vertical; an unreadable one prints a note.
- `preflight.py --project`: the 16:9 Project block is identical with 1.8.0 and 1.9.0.
- 3D: HyperFrames 0.10.29 `snapshot` of the started video's ch00 (riks-clips 3D shots at 2 s and 4.5 s): repeatable run to run, and byte-identical PNGs with the old and the new `world.js`, also with the canvas size attributes removed. The same shots at 1080×1920 with the 40° default: not stretched (looked at).
- The skill's `three-kit.js` (the three.js path for every other style): the Style workspace's 3D test shot, snapshotted with 1.8.0's and 1.9.0's kit, and with 1.9.0's and no canvas size attributes: byte-identical PNGs, 1920×1080. At 1080×1920 with `fov: 40`: not stretched (looked at).
- `K.histFrame`: the CSS and the plate are the same strings as before at 1920×1080; in a 1080×1920 frame each plate is 1028×1868, also when its mount isn't attached yet.
- Captions: `scripts/test_captions_ass.py` (6 tests: grouping, timing, no two captions at once, escaping, bad settings and bad times, off for 16:9). A real burn with ffmpeg on a 1080×1920 clip with riks-clips' look: libass picked `EricaOne-Regular` from `fonts/`, and the frame shows the word at y 1250, white with the dark outline (looked at). The 16:9 preflight Project block is still identical to 1.8.0's.

**Install, after the started video's Review and Ending are done, with BridgeClip closed (D8):** `python E:\antigravity\bridgeclip\staging\install_shorts.py` checks and changes nothing; `--apply` installs; `--undo` takes it out.

- Skill: the three copies must be exactly 1.8.0 (the backup); they become exactly the staged 1.10.0. Each copy is built in a work folder beside its skills folder (never inside it, so no tool loads a half copy), checked, then swapped in by renames, so a copy is never half one version. If a copy is locked (agy open, say), the run stops with a message and running it again finishes the rest; copies already done are left alone. It refuses while BridgeClip, agy or Antigravity is running.
- Style: never whole files, because BridgeClip copies each finished chapter's new kit pieces into riks-clips' `kit.js` and `kit.md`. Only the changed lines (between `staging\riks-clips-original` and `staging\riks-clips-vertical`) are placed, each by its exact text; if one can't be placed exactly once, nothing is written. The six files are backed up to `style-backups\riks-clips-<date-time>\` first (undo backs them up too). Each file is written whole by a rename. A file whose changes are all in already is left alone; one with only some of them stops the run before any write. Undo changes the same lines back, so pieces added later stay.
- Tested on scratch copies: install gives exactly the staged files, undo exactly the originals, and both are safe to run twice; a kit piece synced in before the install survives both; an edited skill copy stops everything before any write; a locked copy is finished by a second run; a run stopped between its two renames is put right by the next; read-only files are handled. A dry run on the real folders passes today.
