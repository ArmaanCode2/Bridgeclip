import { LONGFORM_TASK_INFO } from '../../shared/longform'

const HOME_PREFIX = /^(?:[A-Za-z]:)?[\\/](?:Users|home)[\\/][^\\/]+|^\/root(?=[\\/]|$)/

/** Shows the home folder as ~ and uses forward slashes, as the plan writes the skill path. */
export function tildePath(path: string): string {
  if (!HOME_PREFIX.test(path)) return path
  return path.replace(HOME_PREFIX, '~').replace(/\\/g, '/')
}

const startOfDay = (date: Date): number => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()

/** "4:30 pm". */
export function clockTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/\s?(AM|PM)$/, (_match, half: string) => ` ${half.toLowerCase()}`)
}

/** "4:30 pm" today, "Nov 14, 4:30 pm" on another day. */
export function clockWithDate(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  if (startOfDay(date) === startOfDay(new Date())) return clockTime(iso)
  const day = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(date.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) })
  return `${day}, ${clockTime(iso)}`
}

/** "Nov 13" or "Nov 13, 2025". */
export function shortDate(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(date.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) })
}

/** "45s", "4m 05s", "1h 12m". */
export function elapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`
  return `${s}s`
}

/** "1,240", "12.3k", "0.37 M". */
export function tokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)} M`
  if (tokens >= 10_000) return `${(tokens / 1000).toFixed(1)}k`
  return tokens.toLocaleString('en-US')
}

/** A phase id in plain words: "Cold open", "Chapter 3", "Research". */
export function phaseName(phaseId: string): string {
  const chapter = /^ch(\d{2,})$/.exec(phaseId)
  if (chapter) return Number(chapter[1]) === 0 ? 'Cold open' : `Chapter ${Number(chapter[1])}`
  return phaseId.charAt(0).toUpperCase() + phaseId.slice(1)
}

/** A task name in plain words; image runs are the app's own agy image calls. */
export function taskName(task: string | null): string {
  if (!task) return ''
  if (task === 'images-run') return 'Image run'
  if (task === 'voice') return 'Voice'
  return LONGFORM_TASK_INFO.find((info) => info.id === task)?.label ?? task
}
