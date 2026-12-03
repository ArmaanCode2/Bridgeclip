import { shell } from 'electron'
import type { LongformLink } from '../../shared/longform-look'
import { isWebUrl } from '../security'
import { isFreesoundHost } from './freesound'
import { researchSourceUrl } from './research'
import { soundLibraryView } from './sound-library'
import { videoSoundView } from './video-sound'

/**
 * Long-form's links (BUG-020): research sources, sound credits, library sounds and music, and Freesound
 * search results. The general shell:openPath channel opens only a fixed list of BridgeClip's own links,
 * so these never opened. Here the page names the item and main looks its address up in the files it
 * owns, so a page can't make BridgeClip open an address of its choosing.
 */

const text = (value: unknown, max: number): string | null => typeof value === 'string' && value.length <= max ? value : null

function freesoundPage(value: unknown): string | null {
  const url = text(value, 2000)
  if (!url) return null
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && isFreesoundHost(parsed.hostname) ? parsed.href : null
  } catch { return null }
}

/** The web address a Long-form link names, or null when there is none to open. */
export function longformLinkUrl(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null
  // Every field is checked here: the page's word for it is not trusted.
  const link = raw as Record<string, unknown> & { kind?: LongformLink['kind'] }
  let url: string | null = null
  switch (link.kind) {
    case 'source': {
      const videoId = text(link.videoId, 200)
      const sourceId = text(link.sourceId, 40)
      url = videoId && sourceId ? researchSourceUrl(videoId, sourceId) : null
      break
    }
    case 'credit': {
      const videoId = text(link.videoId, 200)
      const [kind, id, file] = [text(link.creditKind, 20), text(link.creditId, 60), text(link.file, 300)]
      if (!videoId || kind === null || id === null || !file) return null
      url = videoSoundView(videoId).credits.find((credit) => credit.kind === kind && credit.id === id && credit.file === file)?.source ?? null
      break
    }
    case 'library-sound': {
      const soundId = text(link.soundId, 200)
      const file = text(link.file, 4096)
      // A sound with no file is named by an empty one.
      url = soundId && file !== null ? soundLibraryView().sfx.find((sound) => sound.id === soundId && (sound.file ?? '') === file)?.source ?? null : null
      break
    }
    case 'music': {
      const name = text(link.name, 300)
      url = name ? soundLibraryView().music.find((track) => track.name === name)?.source ?? null : null
      break
    }
    case 'freesound':
      return freesoundPage(link.url)
    default:
      return null
  }
  // Web pages only: never a file path, a script or an address with a password in it.
  return url && isWebUrl(url) ? url : null
}

export async function openLongformLink(raw: unknown): Promise<boolean> {
  const url = longformLinkUrl(raw)
  if (!url) throw new Error('That link isn’t one BridgeClip has saved, so it was not opened.')
  await shell.openExternal(url)
  return true
}
