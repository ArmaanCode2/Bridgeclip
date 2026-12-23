# Changelog

What's new in each version of BridgeClip, newest first. You can also read this in the app under **Settings → About → Changelog** or **Help → Changelog**. Downloads for every version are on [GitHub Releases](https://github.com/bridge-mind/bridgeclip/releases).

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Maintainers: see [Changelog](CONTRIBUTING.md#changelog) in the contributing guide before editing.

## [Unreleased]

### Added

- **Long-form mode**: switch between **Clips** and **Long-form** at the top of the sidebar. Long-form has its own pages and Settings: the storage folder, a model and effort for each task of the armaan-longform skill (medium by default), Check skills, the Claude Code and Google (agy) accounts with Log out and Sign in for agy, the Qwen3-TTS voice folder and your Freesound key. **New video** creates a video folder and its phases (research, script, storyboard, voice, images, sound, one per chapter, review); choose **Run in one go** or **Divide in phases** and start each phase yourself. **Projects** shows each phase with Start, Stop, Continue, Approve and Redo, and **Activity** shows what is running and every agy run against the pacing limits. Deleting a video also removes its Claude and agy session files. **Sources** shows what the research found, lets you attach your own report, pick the angle and check every quote against its page; the **Script** editor shows each claim's fact-check and lets you edit and re-check; **Voice** reads the script on this PC with Qwen3-TTS (one paragraph at a time, picking up where it stopped) and **Narration** lets you listen to it. **Styles** shows each channel look (palette, fonts, characters and their poses, the narrator's voice) with a **Voices** tab, where you design a narrator from a description or copy a voice from your own recording, hear a test sentence and save it, and a **Sounds & music** tab for the sound library, Freesound search and your music folder; a saved voice can be given to a style, picked on **New video**, or changed on one video from **Narration**; inside a video, **Storyboard** (approve it there), **Images** and **Sound** show every shot, picture and cue. Each chapter's render is checked frame by frame for glitches before the chapter counts as done; **Review** shows the final video, what the review found and the chapters to fix, and lets you approve it; the **Library** lists every finished video, with its YouTube files (titles, description, chapters, tags, thumbnails) ready to copy when you turn them on.
- **Change a video's music**: on a Long-form video's **Sound** page, pick another track from your music library, listen to it under the voice, choose quieter, normal or louder, and use it. A finished video keeps its picture and no AI runs, so a short takes seconds and a long video several minutes. **Go back** returns to the music before.
- **Find background music** in Styles → Sounds & music: pick a mood, listen to free music from Freesound and keep what you like, or let **Add a starter set** fetch two popular tracks for each mood. It uses your own Freesound key.
- **Several Long-form videos at once**: Claude can work on up to five steps at the same time, across your videos; choose how many in Settings, under **Claude runs at once**. At most two of them are animated or put together at the same time, because that fills the computer, and their renders take turns. Sound and new styles are still made for one video at a time. A queued phase says what it is waiting for. More runs at once use up your Claude plan faster. After a plan limit, the waiting steps say when BridgeClip tries again, and **Try now** starts one sooner; the others follow once Claude answers; in **Run in one go**, a step the limit stopped continues by itself.
- **Go easy on this PC** in Long-form Settings: everything Long-form runs shares half of the processor, work that is already running too, one video is made at a time, and the work slows down while the PC is hot.
- A chapter render that is cut short, because the PC switched off or you stopped it, goes on after its last finished ten seconds when you render again.
- When a Long-form step is blocked by a problem in another step, such as Review waiting for a fix in Voice, a **Redo** button for that step appears beside the reason, and on the Review page.
- **Keep or skip** on a run’s clips: watch them one by one with sound and keep (→) or skip (←) each. The kept ones are then selected, ready to post or export, and the skipped ones can be deleted in one go. Sorting goes on where you stopped.
- **Claude plan** in Settings → AI & transcription: pick clips with your own Claude plan through Claude Code on your computer, with no API key. Choose the model and effort, and turn on **Read images** to let Claude check framing. Run stats show picks as included in your plan. BridgeClip tells Claude Code not to save sessions for these runs, and deleting a finished job from the Library removes any session it left anyway.
- **Continue from transcript**: a job that failed or was stopped after transcribing keeps its transcript, so until you close BridgeClip you can change your model or key and carry on without transcribing again.
- **Saved model cards**: save each OpenAI-compatible endpoint with its model and key as a card, then click a card to use it.
- Clip planning now fixes picks that miss your chosen length, and drops clips that repeat the same moment.
- **What to clip** in Create → Clips: describe the moments you want, such as "every time they talk about pricing". Leave it blank to get the strongest moments as before.
- **Show title at the top** in Create → Captions turns off the title card on Automatic clips.
- **Review & edit** workflow: look over clip candidates before exporting. Trim, split and extend cuts, change layouts and camera changes, fix and place captions, then bake one clip or every ready clip with **Bake all**. You can also swap in a higher-quality copy of the source video.
- Jobs show progress for each stage on a timeline, a **Job Breakdown** of where the time went, and **Details** with reviews, the transcript and source research.
- The Library shows how many clips in each run are posted, lets you bookmark runs, and deletes whole runs or single clips.
- Settings → About shows how much disk space your output folder uses.
- YouTube links show a preview in Create.
- Automations have **Submitted** and **Needs attention** sections, drag to reorder, **View in Library**, reviewable title and caption drafts, **Refresh post status** and **Return to queue**.
- **TypeSafe Jev review** and **Research the source before clipping**, both in beta and off by default. Turn them on in Settings. Both use extra OpenRouter credit.
- **Free editor media** removes an editor project's source copy and preview once you're done with it.
- BridgeClip asks whether to save or discard unsaved edits before quitting, and offers **Reload project** when a project was changed elsewhere.
- This changelog, in Settings → About and the Help menu.
- **Chat**: run BridgeClip in plain words. It uses your Claude (Pro or Max, through Claude Code) or ChatGPT (through Codex) subscription, or any OpenRouter model with your OpenRouter key; connect them in **Settings → Assistant**. The assistant can start clipping jobs, manage the Library and automations, and post or schedule clips. Anything that publishes, deletes or spends OpenRouter credit on clipping asks you first.
- Chat's model menu has a tab each for Claude, OpenAI and OpenRouter (search every OpenRouter model that can use tools, with prices), and each reply shows the logo and model that wrote it. Recent chats are listed beside the conversation, with search.
- Chat can find YouTube videos by channel or search, so "clip the latest BridgeMind video" works without a link, and can search the web and read web pages.
- **Gemini and OpenAI-compatible providers** in Settings → AI & transcription: plan clips with your own Google Gemini key, or any OpenAI-compatible endpoint such as OpenAI, Ollama or LM Studio, instead of OpenRouter. **Test connection** checks the key and lists the models you can use. Review & edit, the AI review of automatic clips, the clip editor's Review, visual context, and Library and Automations titles and captions all run on your model too; only web research still needs OpenRouter.
- **Local Whisper transcription** in Settings → AI & transcription: transcribe on your own computer with the built-in Whisper (`faster-whisper` or `openai-whisper`) or your own Whisper server. Audio stays on your machine, there is no per-minute cost, and no OpenRouter key is needed for this step. Captions and cuts use the same word timing as the cloud models.
- **Local Whisper models** panel in Settings → AI & transcription: see which Whisper models are installed and how much disk space and memory each needs, get a warning when a model will not fit your video memory or RAM, delete models you no longer use, and choose **Auto**, **CPU** or **GPU** for transcription. **GPU** reports a clear error instead of quietly using the CPU.
- Install a Whisper model with one click, with a progress bar and **Cancel**, and turn on the GPU with **Enable GPU** on Windows with an NVIDIA card. A job waits for its model to be installed instead of stalling on a silent download. Choose the **Spoken language**, or let Whisper detect it from real speech rather than a music intro.
- Runs that use Gemini or a custom endpoint show **Not tracked** for the cost instead of a guessed price, and failures now say what went wrong (key rejected, model not found, rate limit reached, server unreachable).
- Gemini and custom endpoints are more dependable: servers that ignore JSON mode, models that think out loud first and models that refuse a temperature now work. A Gemini rate limit waits as long as Google asks. A URL missing `/v1` says so. Choose how long to wait for a slow local model, and see a warning when Ollama would cut off a long transcript. One rejected frame no longer turns off framing checks for the whole job, and a Gemini daily quota or a model too slow to answer stops them instead of stalling the job. Gemini 3 models keep their default temperature, as Google recommends. Choosing Gemini or a custom endpoint without an OpenRouter key switches transcription to Local Whisper.
- **Test connection** for Gemini and custom endpoints now tries your model with a request shaped like a clip job's and shows each check on its own line: server, key, model, JSON answers and images. A stopped local server is named by address and port. For a custom endpoint, a two-colour image that changes every run shows whether the model really reads images, and Settings offers to switch **This model can read images** to match.
- **Second opinion** in Settings → Clip picking, on by default: for Automatic clips the AI offers up to three times as many candidates, separate requests score each one without seeing its first scores, and the best are kept. Turn it off to save the extra AI requests.
- **Webcam in your videos** in Settings → Framing: tell BridgeClip where your webcam sits (a corner or the bottom centre) so faces elsewhere in your games are not taken for it. Auto stays the default.
- **Use in all clips** in Review & edit: copy a fixed Split crop, such as the webcam panel, to every clip not yet baked. Splits of two people are left alone.
- **Video encoder** in Settings → Output (Windows and Linux): **NVIDIA (faster)** encodes clips on an NVIDIA graphics card, several times quicker, and falls back to the CPU when the card's encoder is missing or fails.
- **Framing** in Settings: put the webcam above or below the screen in screen + webcam clips (above by default), and choose whether a screen with no webcam fills the whole frame (the default) or shows whole over a blurred copy. A filled screen is cropped around the area your AI marks as important when it can read images, otherwise around the centre. Screens below 720p, small screen areas and shots with people on camera still show whole.

### Changed

- Windows builds not signed by BridgeMind (one you package yourself) no longer update themselves from official releases, which would have replaced them.
- Smart framing finds webcams it used to miss: at the bottom centre, at the middle of a side, and small ones, which get a second look in sharper frames. The webcam's box comes from edges that stay still while the game moves, and a face roaming the game next to your webcam is no longer taken for it.
- Vertical clips keep the source's frame rate up to 60 fps instead of always 30.
- Sharper encoding: x264's `medium` preset at CRF 18 when FFmpeg has x264 and not OpenH264.
- Every clip's volume is levelled with one gain for the whole clip, measured first, so it no longer rides up and down; a limiter catches the peaks.
- The number of clips is now a limit, not a quota: the AI returns fewer clips rather than pad with filler, and clips scoring below 60/100 are left out (the best two are kept if none reach it). Requests in **What to clip** and reviewed runs are not filtered by score.
- Videos longer than 35 minutes are searched in 25-minute parts and every candidate is ranked together, so the middle of a long stream is no longer skimmed and local models with smaller context windows can plan long videos. 16:9 longform episodes and Review & edit with a time range still use one request.
- Gaming streams and livestreams are recognised as their own kind of video, so plays and reactions score as strong moments.
- Clips start at the beginning of a sentence more often, including in live commentary transcribed without punctuation.
- Captions start a new line after a pause, so a line no longer stays on screen through a silence with the first words of the next sentence in it.
- Built-in Whisper uses your custom vocabulary for the whole recording, not only its first 30 seconds.
- Smart framing ignores weak background faces, stays on a speaker who briefly looks away, follows talking heads inside 4:3 video, and analyzes footage faster.
- Screen + webcam clips fill the top panel again.
- Editor previews use much less disk space, and downloaded sources are moved into the project instead of copied.

### Fixed

- **Run again** and **Continue** work after you move or rename the output folder, and Jobs also lists what this session made in another output folder. When the output folder can’t be found, **Generate** says so instead of making an empty one in its place.
- **Continue** keeps every finished part of the search, also when the continued job stops early or uses another AI provider in between, and with local Whisper it uses the language you chose. A usage limit that lasts longer than a job waits stops the job with its finished parts, instead of leaving out the rest of the video.
- **Review & edit** checks before anything is paid for that your video fits on the output drive.
- Closing BridgeClip asks first when a voice in the Voice Lab isn’t saved yet or clips are still being exported to a folder.
- A busy PC no longer makes BridgeClip say at its start that tools are missing.
- Escape closes only the message in front, and **New layout here** works right after a jump in the video.
- Leaving **Review & edit** always waits for the save, so a save that fails keeps you in the editor with your edits.
- Long-form: switching off **Go on with paid extra usage** also stops a step that is already paying. **Run fact-check again** no longer takes back **Keep as it is**, and a Voice **Redo** that stops before it speaks still counts when you continue it.
- A page that runs into a problem no longer leaves the whole window blank: it says what went wrong and offers **Reload**, and the sidebar keeps working. When the window itself crashes, BridgeClip offers to load it again; running jobs go on.
- **Cancel** stops a clipping job at once on Windows, instead of up to five seconds later. A run can be deleted only once its job has really ended, so no empty row that can’t be deleted stays behind.
- Deleting clips that was cut off by a crash or a power cut is finished or undone the next time BridgeClip starts.
- An export or review in **Review & edit** ends when BridgeClip does, and never saves over newer edits.
- When smart framing couldn’t analyze a clip, the run says so, and **Review & edit** shows it under **Framing**. It looked like a framing that had been chosen.
- **Continue from transcript** no longer doubles or drops a word where a stopped transcription goes on. A job that had already listened for reactions in the sound isn’t made to listen again.
- A run says why and after how many chat moments it stopped looking at them.
- An AI model that scores clips out of 100 instead of 10 no longer gives every clip full marks: its scores are converted, and an answer without a list of clips is asked for again instead of counting as “no clips found”.
- With Gemini as **Speech to text**, a silent part of a clip no longer makes writing its title and caption fail.
- A video link with a port number that can’t be downloaded from is refused before the job starts, with the reason.
- A key for **Your endpoint** that this PC can’t read stays with its server, and is dropped when you enter another server’s address or clear it.
- The **Keep or skip** keys no longer act on clips behind another message.
- Log entries about a failed export hide keys and paths more thoroughly, and looking up YouTube videos never runs yt-dlp plugins.
- Long-form: an agy that can’t be reached is tried once more, and the step then says what was found instead of “not signed in”. A run made while the PC’s clock was ahead no longer holds agy back until that date.
- Long-form voice: the **Speed** box is gone, because Qwen3-TTS has no speed setting and it did nothing. The voice log counts the words found in the transcript apart from those whose time came from the sound.
- **Sounds & music** says when a sound can’t be saved because the disk is full or the file is open, instead of blaming the internet. **BPM** takes 20 to 300, the same as what can be saved.
- Long-form: a step made from something that changed since, such as narration of an older script, no longer counts as finished. The steps after it wait, and you choose **Redo** or **Keep as it is**. This also holds after a second change to the script, and in videos that don’t stop for approvals.
- Long-form: Review counts as done only when it made a new final video, and **YouTube files** say when they belong to an earlier version of the video.
- Long-form: a step that waits for a limit has a **Stop** button, the other suggested fixes stay after the first one is redone, and **Apply changes** no longer uses a Claude run on a chapter that can’t be rendered afterwards.
- A power cut no longer leaves a video, the video list, a style’s versions or an editor project unreadable: files are written to the disk completely first, and the most important ones have a good copy to go back to. A video whose files can’t be read can be deleted from **Projects**, and a style with a damaged list of versions keeps its versions.
- After a crash, AI programs that were left running are ended again.
- Captions no longer lose words that Whisper put at the same moment, and one odd word no longer makes a whole transcription fail.
- Speech without full stops, and Hindi or Urdu, is split where the speaker pauses, so clips no longer end in the middle of a word or grow to minutes.
- **Cut dead air and filler words** leaves real words alone, such as the German “um” or “50 mm”.
- Long-form waits when your Claude plan reaches its limit. It used to go on with paid extra usage without a word; a new switch in Long-form Settings, **Go on with paid extra usage**, allows that, and the step then says so.
- Picking clips: a pick outside the part you chose is dropped instead of moved into it, one refused picture no longer stops the whole job, lines Whisper made up over quiet audio are left out, and when the output drive fills up only the clips that didn’t fit are lost.
- The camera follows a speaker through long uncut shots, and **Review & edit** keeps the framing of up to 240 shots in a clip.
- Camcorder, DVD and TV recordings keep their shape and lose their comb lines, and phone and screen recordings with an uneven frame rate give smooth edited clips.
- Clips are found again after you move or rename the output folder. A missing output folder is named, with a way to choose another, instead of looking like an empty Library.
- A crash after the clips were saved no longer marks the job as failed, and a slow engine check says that the PC is busy.
- Clip editor: a held arrow key is one undo step, undo shows the clip it changes, the start and end keys (**I** and **O**) no longer leave a flash of another cut, crop boxes line up with the picture for every video shape, and a save error goes away once the save works.
- Quitting asks about all work it would stop, such as a Long-form step, a download or a render, not only clip jobs. Starting BridgeClip again while it waits to quit opens its window and calls the quit off. **Check for Updates** no longer skips the question about unsaved changes.
- **Go easy on this PC** starts its helper again when that ends, says when it isn’t active, and gives a running render more time.
- Settings: an older BridgeClip no longer rewrites the settings of a newer one, an emptied Gemini transcription model means the usual one, and a **Test connection** result goes away when its key is replaced or removed. The privacy page now also says when pictures, chat samples and excerpts are sent.
- Assistant: it asks before it opens a web address that came neither from you nor from a search. Its question before a clip job shows the chosen part of the video. Adding a word to your vocabulary keeps the others, time spent waiting for a tool no longer ends a reply, and a finished reply that couldn’t be saved at once is saved again. With ChatGPT (Codex) web search uses saved copies of pages, and opening a page a search found asks too, since Codex doesn’t tell BridgeClip what it found.
- Long-form voice: **Voice Lab** keeps the voice you have until a new take is ready, and the words you corrected. A voice made again under its name can be put on videos that used the old one with **Update to the new version**. A stray sound no longer counts as a pause, and a first word Whisper doesn’t know is no longer cut off.
- Long-form script: **[NEEDS SOURCE]** is never read aloud. Voice waits while one is left and says in which paragraph. Captions keep the sign of a number, as in 96% and $5. An edit you undid by hand no longer brings old text back over a newer script, and **Check quotes** no longer finds “5 million” in “25 million”.
- Long-form steps: a step no longer stays on “Stopping”, one that finished as the plan’s limit was reached counts as finished, and **Continue** says which earlier step is still needed.
- Long-form review: a problem in Voice or Sound no longer asks for a whole chapter again, a blocked review no longer shows “found nothing that blocks this video”, notes can be saved while a **Quick render** runs, and pages show the new narration, sheets and pictures when they are made again.
- Long-form music: when a description still names the old track, or not the new one, the **YouTube files** page says so.
- Styles: **Go back** gives the version you chose, also when the list is full. Before a video’s motion kit replaces the style’s, BridgeClip names the pieces that change. Pictures for the reference board are all checked before the first is added, and the chat sees every reference. Skills can be saved when one is no longer installed, and the chat shows a model name you set yourself.
- Titles in Hindi, Arabic, Japanese and other scripts are drawn properly instead of as boxes, and a long title stays inside the picture.
- Correcting a caption works for long lines too.
- Picking clips: when one part of a long video times out or your plan’s limit is reached, the finished parts are kept and **Continue** asks only for the rest. A short rate limit is waited out, a daily limit stops the job, and a request that took too long isn’t paid for again and again.
- The clips page says which minutes of the video weren’t searched, how many clips couldn’t be made and why, and how many picks were turned down.
- Long-form voice: **Redo** speaks the paragraphs that failed their checks again, and only those.
- A louder or quieter track in a Long-form video keeps its music credit in the description.
- **Apply to this video** on a style’s page always changes the video named in the warning.
- **New video** no longer offers a style that another video is still making.
- A second click on **Generate clips**, **Run again** or **Continue** no longer starts the same job twice, and the reason a job couldn’t start is still there when you come back to the page.
- The Assistant stays with the one you chose. It no longer moves to a paid OpenRouter model when Claude or Codex can’t be reached; it says what is wrong instead.
- Closing BridgeClip asks about changes to a script that aren’t saved. What you fill in on **New video**, and the notes and style messages you are writing, are still there after another page, a restart or a crash.
- Dialogs no longer take the cursor out of the box you are typing in when the page behind them updates.
- **Render chapter** in Long-form renders only the shots that changed since the last render and joins them into it, frame by frame, so a small fix takes minutes instead of a whole render. If a part doesn’t fit exactly, the whole chapter is rendered as before.
- A Long-form video whose step was stopped says **Stopped**, not “Needs approval”. A finished video’s page starts with the video, with its steps folded below it. **Images** finishes at once, without Claude, when the storyboard asks for no images. The token hints are measured numbers.
- A Long-form step whose work was finished before it was cut short is done when you press **Continue**; it no longer stops with “The task ended without writing its log”.
- Long-form narration: a stray sound or a hiss before the first word is cut, so a video starts with its first word. Numbers such as “seven hundred and fifty billion” now get the right time for each word, so captions and pictures land on them.
- A narrator voice copied from a file is cut where the voice pauses, and BridgeClip says when a voice clip stops mid-word or has noise behind it, on **Voices**, on a style’s page and in **New video**.
- Gaming clips no longer take a game character's still portrait for your webcam when your real webcam is in another corner: the webcam is now the face that looks most like one (inside a found border, there through the whole clip, moving like a person), not the steadiest one. Following the webcam through a shot no longer jumps to another face when its face is missed for a moment.
- Smooth camera movement in the editor works in installed apps.
- **Bake all** keeps going when one clip fails, and says what went wrong.
- Titles with emoji at the length limit no longer break editor projects.
- Automations: submitted and held clips can be removed, posted clips no longer count toward the 500-clip limit, a post deleted in Zernio no longer leaves its clip stuck, slots that come due during an enhancement are kept, and one pending draft no longer blocks the rest of the queue.
- Unattended posts no longer use text from the source video's description, and refuse web addresses or @handles that aren't said in the video.
- Deleting a clip also removes its caption and YouTube text files.
- A missing transcript shows a clear message, and research citations can be selected and copied.
- Screen + webcam clips fill the bottom panel with the webcam, instead of showing a small webcam over a blurred copy of itself when the webcam in the source video is small.

## [0.1.19] - 2026-09-27

One release for macOS, Windows and Linux.

### Added

- Linux installers for x64: an AppImage and a DEB package.

### Changed

- YouTube downloads that fail for a temporary reason retry automatically with a fresh link.
- Playlists and live or upcoming streams are turned away before downloading. Paste a link to a single, finished video.

### Fixed

- An automation keeps posting the rest of its queue when one clip's details can't be verified.
- Generated post captions that quote the video are accepted when the speaker stutters, and captions can no longer contain web links.
- Hardened how BridgeClip handles captions, file paths, titles, downloads and its bundled Python, so unusual input can't change video processing commands or load unexpected code.

## [0.1.18] - 2026-09-25

### Added

- A signed installer for Windows x64. This version shipped for Windows only and has no other changes from 0.1.17.

## [0.1.17] - 2026-09-25

The first version with downloadable installers, starting with macOS.

### Added

- macOS apps for Apple silicon and Intel, signed with BridgeMind's Developer ID and notarized by Apple.
- Automatic updates. BridgeClip checks shortly after launch and every four hours, downloads in the background, and installs when you choose **Restart to update** or the next time you quit. Settings → About shows the status and has **Check for updates**.
- Clip public, finished Twitch VODs by pasting their link.
- **Video speed** in Create → Format speeds up every clip in a job, from 1.1× to 2×. Voices keep their pitch and captions stay in sync.
- TikTok accounts in automations. Each clip gets a review of its caption, audience, interactions and disclosures before it can post.
- **Economy** clipping mode, which uses lower-cost models and skips AI vision checks.
- **Advanced** clipping mode, for choosing your own transcription and planning models from OpenRouter.
- A **Posts** page with your posting history.
- Run stats that compare time and cost with OpusClip when there's enough information for a fair comparison.
- New app icons.

### Changed

- Captions are placed more carefully around faces.
- Jobs with a start and end time only transcribe that part of the video, which is faster and cheaper.
- Accounts, Automations and Jobs are more compact, and menus and confirmation dialogs work with the keyboard.
- Clip cost details name both transcription models when a job switches models partway through.
- Setting up a Zernio profile, and recovering from access problems, is clearer in Accounts.

### Fixed

- Automations could post the same clip twice after a slow or failed response.
- A clip you return to the automation queue after checking it by hand can post again.
- A scheduled slot stays free when a changed clip's TikTok approval is withdrawn, so you can review it and still post on time.
- Automation retries no longer stop at transcription with an HTTP 400 error.
- Page shortcuts no longer close a post dialog while it's uploading.
- Starting a job no longer fails on some IPv6 networks.
- Windows: Python is found reliably, edits with many cuts work, and saved results are opened safely.
- Exports whose audio drifts out of sync are caught before they're saved.

## [0.1.16] - 2026-09-24

### Added

- BridgeClip's source code is public under the MIT license. Installers start with 0.1.17.

[Unreleased]: https://github.com/bridge-mind/bridgeclip/compare/v0.1.19...HEAD
[0.1.19]: https://github.com/bridge-mind/bridgeclip/releases/tag/v0.1.19
[0.1.18]: https://github.com/bridge-mind/bridgeclip/releases/tag/v0.1.18
[0.1.17]: https://github.com/bridge-mind/bridgeclip/releases/tag/v0.1.17
[0.1.16]: https://github.com/bridge-mind/bridgeclip/tree/7107574215cc7f1d4059d10d62bd82014a3ba46f
