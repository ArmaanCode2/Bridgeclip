# AI, costs and privacy

[Overview](../README.md) · [User guide](usage.md) · [Editor](editor.md)

BridgeClip renders on your computer and calls providers directly with your keys. It has no BridgeMind account or backend. By default, AI transcription, planning and optional review use paid OpenRouter services; social publishing uses Zernio. You can instead plan clips with your own Google Gemini key, any OpenAI-compatible endpoint or your Claude plan, and transcribe on your own computer with Whisper. Provider accounts, charges, retention and data policies are governed by those services.

## What leaves your computer

| Action | Data sent | Destination |
| --- | --- | --- |
| Transcription and planning (default) | Source audio and transcript text | OpenRouter |
| Planning, when the model reads images | Small pictures sampled from the whole video, together with the transcript. Each request holds up to 12 pictures of up to 9 frames each. This is separate from the AI framing checks and has no switch of its own | The provider that plans your clips (never with the Google plan, which reads no images) |
| Planning with Gemini or an OpenAI-compatible endpoint | Transcript text, plus sampled frames as above, for visual-only planning and for AI framing checks when the model can read images | Google Gemini, or the endpoint you entered |
| Planning with the Google plan | Transcript text only (agy reads no images) | Google, through the Antigravity CLI on your computer and under your Google plan's terms |
| Planning with the Claude plan | Transcript text, plus sampled frames for planning, AI framing checks and the review when **Read images** is on | Anthropic, through Claude Code on your computer and under your plan's terms |
| Speech to text with **Gemini** or **Your endpoint** | Source audio, and your custom vocabulary | Google Gemini, or the server you entered |
| Local transcription | Nothing. Whisper runs on your computer. Installing a model in Settings downloads it (Hugging Face for faster-whisper, OpenAI's model host for openai-whisper) | None. With a Whisper server, audio goes only to the server URL you entered |
| Visual-only planning or enabled AI framing checks | Sampled source frames | OpenRouter |
| A Twitch chat file, if you add one | When chat reacted, how many people did, and a few short messages, without usernames, for each big reaction (three with every planning request, up to eight when a single reaction is looked at) | The provider that plans your clips |
| Review by Gemini Decision, if turned on | The clip’s transcript excerpts, title and diagnostic text, for each clip checked | Google Gemini |
| Jev review | Bounded transcript excerpts, titles and diagnostic text | TypeSafe Jev through OpenRouter, or your Gemini, OpenAI-compatible or Claude plan model |
| Optional source research | Public video title, description and channel | OpenRouter web search and brief generation |
| **Chat** (the Assistant) | Your messages, and what its tools read for you: clip titles, transcripts, run details and account names. See [the Assistant](assistant.md) | The assistant you chose: Claude Code, Codex or a model on OpenRouter |
| Social publishing | Selected clip, caption, accounts and publishing options | Zernio and the selected platforms |

For a link, the app downloads the source using your network connection. Audio for MAI Transcribe 2 (Quality), Whisper Turbo (Economy), or your selected transcription model (Advanced) goes to OpenRouter. Quality and Economy retry temporary transcription failures and use fallback models when needed; Economy tries Whisper Large V3 before MAI. Advanced retries only your chosen model. Transcript text for clip planning also goes to OpenRouter.

For a video with speech, planning also gets pictures of the video when the model reads images: with OpenRouter and Gemini, with an OpenAI-compatible model marked as reading images, and with the Claude plan when **Read images** is on. To plan from the transcript alone, use the Google plan or Claude plan with **Read images** off, or a saved model marked as not reading images. **Listen for reactions** runs on your computer and sends no sound.

If the video has no audio or no speech, BridgeClip samples video frames and sends those images to your AI provider for visual-only planning. In Advanced, the selected planner must support image input for this fallback.

Clips made through that fallback have no speech captions. Economy skips optional AI layout checks. If you connect social accounts, BridgeClip sends your Zernio API key to Zernio and receives account/profile metadata; platform sign-in occurs in your browser. When you choose **Post** or **Schedule**, BridgeClip uploads that clip to Zernio's media storage and sends its caption, selected accounts and publishing options to Zernio. Zernio then publishes to those platforms. Provider accounts, charges, retention and data policies are governed by those services.

## Choosing your AI provider and transcription

Under **Settings** you pick where clips are planned and where speech is transcribed. They are independent: for example, local Whisper for the transcript and Gemini for planning, with no OpenRouter account at all.

- **AI provider.** OpenRouter (default), **Claude plan** (your Claude Pro or Max plan, through Claude Code on your computer), **Google Gemini** (your key from Google AI Studio) or **OpenAI-compatible** (a base URL, an optional key and a model name; works with OpenAI, Ollama, LM Studio, vLLM and similar). The transcript goes only to the provider you choose.
- **Transcription.** **Cloud** sends audio to OpenRouter as before. **Your endpoint** sends it to the OpenAI-compatible transcription service you enter, and **Gemini** to Google with your key. **Local Whisper** keeps the audio on your computer: **Built-in** runs Whisper inside BridgeClip's engine (it needs `faster-whisper` or `openai-whisper` installed for the Python that runs the engine), and **Server** sends audio to an OpenAI-compatible Whisper server whose URL you enter. See [Transcription](transcription.md#local-transcription) and [other AI providers](transcription.md#other-ai-providers).
- **Claude plan.** Each request is one hidden Claude Code run with no tools, in an empty folder of BridgeClip's own, with none of your Claude Code settings and an environment that leaves out API keys. BridgeClip never sees your Claude password or token; it only reads which plan you are on. BridgeClip tells Claude Code not to save a session for these runs. As a safety net in case an update changes that, each clip job lists its run ids in `claude-sessions.txt` in its folder, and deleting the job from the Library removes the session file and folder with those ids from the one folder Claude Code keeps for BridgeClip's workspace. Nothing else under Claude Code's folder is touched. Test connection, titles and captions are not listed, and only finished runs can be deleted from the Library, so a failed or stopped run keeps its list. Requests count against your plan's limits, shared with Claude and Claude Code, and long videos or **Read images** use more of them. If your plan runs out during planning or review, the job stops, and **Continue** in Jobs picks up from the saved transcript, also after BridgeClip restarts for a video from a link or the Library. In an Automatic job, if it runs out during framing, framing falls back to face tracking and the job finishes; in Review & edit the job stops. Using a plan from an app like this is your own use under your Claude terms; check those terms before sharing BridgeClip with anyone.
- **Keys.** Gemini and OpenAI-compatible keys are encrypted with your operating system's secure storage like the OpenRouter key and are never shown in the app after saving. Endpoint URLs are saved as plain settings, must be `http(s)`, and cannot contain a password or query string. Plain `http` is accepted only for your own computer or private network.
- **Google plan.** Each request is one hidden agy run in print mode, with every tool denied, in an empty folder of BridgeClip's own and an environment that leaves out API keys such as `GEMINI_API_KEY`. BridgeClip never sees your Google password or token. agy keeps each run as a conversation in its own folder (`~/.gemini/antigravity-cli`). Each clip job lists its conversations in `agy-sessions.txt` in its folder as soon as agy names them, and deleting the job from the Library deletes those conversations with `agy conversations clean`, then removes any of their files agy left. Nothing else of agy's is touched. Test connection, titles and captions belong to no job, so their conversations are deleted as soon as they answer. Requests count against your Google plan's limits; if they run out, the job stops and **Continue** picks up from the saved transcript. Antigravity's FAQ says wrapping `agy` in an app is not supported on consumer plans; using it this way is your own choice under Google's terms.
- **What runs on your provider.** With Gemini, an OpenAI-compatible endpoint or the Claude plan, your model answers the review questions TypeSafe Jev answers on OpenRouter (for **Review & edit**, the optional review of automatic clips and the clip editor's **Review**), proposes clip repairs, describes frames for visual context when it can read images, and writes titles and captions. Clips are transcribed for titles and captions the way **Speech to text** is set. A model's answers are less calibrated than Jev's, which BridgeClip's review thresholds were tuned for.
- **What stays OpenRouter-only.** Source web research and the web research option of metadata writing use OpenRouter's web search. They are off, and say so, when another provider is selected; writing continues from the transcript and source context.
- **Local network access.** BridgeClip's engine normally refuses to connect to your local network. When you choose an OpenAI-compatible endpoint or a Whisper server, it allows exactly that host and port, and only if the address is on your own computer or private network. Link-local addresses such as `169.254.169.254` are never allowed, and redirects are never followed.
- **Costs.** Gemini and OpenAI-compatible providers do not report a price per request, so the run details show token counts and "not tracked" instead of a guessed cost. On the Claude plan, Run stats show the picks as included in your plan, and any real charge, such as cloud transcription, as what it is. Local transcription is recorded as free.

## Jev editorial review

**Jev editorial review (beta)** is off by default. Turn it on under **Settings → TypeSafe Jev**. It uses your existing OpenRouter key and extra OpenRouter credit; no separate TypeSafe key or account is required. When it is on, clip text (bounded transcript excerpts, titles and diagnostic text) goes through OpenRouter to TypeSafe Jev, and automatic clips need a successful review. Jev receives no audio, video, images, source description or web research.

**Review & edit always uses Jev** to evaluate candidates, even when this setting is off. With review off, automatic clipping uses the planner’s proposed clips and cuts without Jev checks, repairs or editorial model calls. A provider failure while review is on does not bypass review: the run stops, and says so when Jev was unavailable or out of credit. After four failed review requests in a row, review requests stop for a minute, then go out again. A candidate turned down only because Jev couldn't be reached gets one more review at the end of the review step, after that minute if it hasn't passed; if Jev still doesn't answer, it stays turned down. Turn review off and re-run to clip without it. One review request holds up to 64,000 bytes of text, roughly 50 minutes of English speech and less in scripts such as Hindi or Russian that take more bytes per letter. A candidate too long for that, or with no speech, is not reviewed, and the run says so instead of reporting that its clips failed review.

**Additional visual context** is a separate opt-in: sampled source frames go to OpenRouter and their descriptions can go to Jev. It adds provider cost, with at most eight context-vision requests per job and twelve frames per request. These limits are independent of ordinary framing vision. Once the eight are used, a later candidate the planner marked as needing visuals is judged on its transcript, as with the option off; the saved edit trace (`edit_audit.json`) records why, and the run's saved usage (`job_output.json`) records that the visual budget ran out.

### Automatic review rules

With Jev review turned on, the automatic workflow reviews each clip independently. Default minimum probabilities are:

| Check | Minimum |
| --- | --- |
| Standalone meaning and title support | 70% each |
| Faithfulness to the source | 65% |
| Opening context, ending and logical flow | 75% each |
| Not a sponsored segment | 80% |
| Sufficient evidence | 50% |
| Safety and logical join for an internal removal | 95% each |

Uncertain removals are restored, then the complete edited sequence is checked again before rendering.

Changed timing in a rendering fallback requires approval too. Discovery records a topic and source-anchored setup/payoff for each candidate and preserves speaker turns through review. Rejected candidates may trigger one additional search of underexplored sections (up to eight new candidates); overlapping alternatives are selected after approval. Repairs must cite an actual source passage to explain the proposed change. There are at most two boundary repairs per candidate and eight per run; unavailable or inconclusive review omits the candidate.

The second search stays inside your preferred range. Temporary provider errors are retried up to twice. A run may produce fewer clips or none. These thresholds can be adjusted under **Settings → TypeSafe Jev** and are saved with each review. They are acceptance rules over probabilistic model judgments, not a guarantee of semantic correctness. With Jev enabled, clips without a usable speech transcript cannot pass.

When Jev is off for automatic clipping, review is marked as skipped in the run details; the final retained source intervals are still recorded. Saved thresholds also apply to Review & edit, which always uses Jev.

## Source web research

**Source web research (beta)** is off by default. Enable **Research the source before clipping** in Settings to send a YouTube or Twitch video's title, description and channel to OpenRouter's web search before transcription. Gemini 3.8 Flash builds a brief using that metadata, the upload date and up to two searches with four cited sources. This adds provider time and cost.

The brief separates a channel overview from the likely format of this video (reaction, interview, tutorial, etc.), suggests what to look for, and records uncertainties. Research failures fall back to metadata; they never fabricate citations or block transcription. Local files are not searched. With research off, no brief is made and no source-context request is sent.

The brief accompanies discovery and boundary repairs; Jev never receives it. The planner must confirm or revise its assumptions against the transcript; background research cannot supply missing speech, setup or payoff. Only terms already present in the metadata can become transcription hints, and your custom vocabulary takes priority. This stage researches public metadata and web sources; it does not claim to watch an entire YouTube video through Gemini.

## Planning and provider costs

With Jev review on, and always in **Review & edit**, the pipeline transcribes the **entire source**, even when you select a preferred range. That range and the selected clip durations then guide discovery; they are not hard cut boundaries. An automatic job without Jev transcribes only the range, and makes clips only from it. The planner proposes complete ideas, and editorial repairs can extend boundaries to include setup, qualifications and payoff when Jev review is enabled. Model presets and fallback behavior are documented in the [transcription guide](transcription.md). Transcribing the whole source costs more than transcribing only a selected range.

OpenRouter billing is authoritative. In-app totals can be partial when providers omit usage or a request times out. See [model selection and transcription](transcription.md) for current presets, compatibility, retries and fallbacks, and [job diagnostics](usage.md#progress-and-cost) for per-stage usage.

## Local storage and cleanup

### Output and working files

Downloads and intermediate media are held in a private `work/` directory under BridgeClip’s per-user application data folder. BridgeClip removes job work on completion, failure, and cancellation, and clears stale work when it next starts after a forced shutdown. A local video you selected stays where it was. Rendered clips, the transcript, plan and `job_output.json` remain in a run folder under your chosen **Output folder** (by default, `~/BridgeClip`). That JSON includes the source URL or local path and video title.

A run also keeps the picks of each finished planning request in `plan_parts.json`, so **Continue** asks only for the parts that are missing. New runs also save `source_context.json` (the source metadata, including its description, plus any research brief and citations) and `edit_audit.json` (the full transcript, planner and repair prompts and responses, and Jev judgments, probabilities and usage). **Review & edit** runs keep a copy of the source video, a playback preview and the project file there too. Review these files before sharing a run folder, and delete the run folder to remove those local outputs.

### Settings, accounts and logs

Settings, the last synced list of connected accounts (platforms, handles and Zernio IDs), local posting history, and upload retry records live in Electron's per-user application data folder. Posting history can include clip paths and titles, account handles, targets, status and links; retry records can include a clip path and an uploaded media URL. Changing or removing the Zernio key switches to a separate local post history and quarantines the old account and upload retry caches.

Returning to the same key restores its saved post history; a newly rotated key has separate history. Quarantined copies remain on disk until a later cleanup after 30 days; to erase them immediately, quit the app and delete the `zernio-*.quarantine-*` files from its application data folder. Key changes do not delete media or posts already held by Zernio or a social platform. Diagnostic logs live in the per-user logs folder.

Remove provider keys in Settings to clear their encrypted saved copies, and review logs before sharing them in an issue.

Keys are encrypted with your operating system's secure storage. If secure storage is unavailable, BridgeClip asks you to configure or unlock it before saving keys.

## Inspect saved reviews

Use **Inspect transcript & edits** in a clip list, or **Details** in a Jobs row’s three-dot menu. The compact Details popup keeps its header and navigation visible while you browse:

- **Jev review:** actual questions, probabilities and per-check thresholds for each saved evaluation, with expandable criteria and input evidence.
- **Transcript:** searchable passages, original and repaired boundaries, retained/omitted speech and repair decisions.
- **Run details:** source context and planner requests.

Saved JSON throughout the review screens uses a color-coded, expandable viewer that also formats JSON stored inside strings. Long responses load more text or entries on demand; **Original** preserves the saved values and offers **Select all** for copying. Reopening makes no AI calls. New runs show a **Source context** section with the channel overview, likely format, research sources and uncertainties. They save `source_context.json` before transcription and include it in `edit_audit.json`; older runs can show their transcript but cannot reconstruct missing decisions.

These files contain source text: review them before sharing. Editorial scores and semantic duplicate comparisons remain advisory; **Editorial** sorting reweights saved scores locally.
