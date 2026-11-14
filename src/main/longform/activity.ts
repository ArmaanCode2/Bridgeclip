import { join } from 'path'
import { randomUUID } from 'crypto'
import { readJson, writeJsonAtomic } from './json-file'
import { longformDataFolder } from './settings'
import { sendToWindow } from './events'
import { logger } from '../logger'
import type { ActivityEntry } from '../../shared/longform-videos'

/** The Activity page's record: the last 500 entries in `<userData>/longform/activity.json`. */

const KEEP = 500

let entries: ActivityEntry[] | null = null

function activityPath(): string {
  return join(longformDataFolder(), 'activity.json')
}

function load(): ActivityEntry[] {
  if (entries) return entries
  const raw = readJson(activityPath(), 8 * 1024 * 1024)
  entries = Array.isArray(raw)
    ? raw.filter((entry): entry is ActivityEntry => !!entry && typeof entry === 'object' && typeof entry.id === 'string' && typeof entry.at === 'string').slice(-KEEP)
    : []
  return entries
}

/** Newest first. */
export function activityEntries(): ActivityEntry[] {
  return [...load()].reverse()
}

export function addActivity(entry: Omit<ActivityEntry, 'id' | 'at'> & { at?: string }): ActivityEntry {
  const full: ActivityEntry = { ...entry, id: randomUUID(), at: entry.at ?? new Date().toISOString() }
  const list = load()
  list.push(full)
  if (list.length > KEEP) list.splice(0, list.length - KEEP)
  try {
    writeJsonAtomic(activityPath(), list)
  } catch {
    logger.warn('longform.activity.not_saved', {})
  }
  sendToWindow('longform:activity', full)
  return full
}
