/**
 * What every yt-dlp BridgeClip starts gets: `base`, with plugins off. `--ignore-config` doesn't cover them: yt-dlp
 * also loads code from plugin folders of the person's own yt-dlp and Python, which could change or break what
 * BridgeClip asks for. The clipping engine turns them off the same way (BUG-309).
 */
export function ytDlpEnvironment<T extends Record<string, string | undefined>>(base: T = process.env as T): T & { YTDLP_NO_PLUGINS: string } {
  return { ...base, YTDLP_NO_PLUGINS: '1' }
}
