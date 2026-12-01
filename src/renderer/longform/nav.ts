import { Clapperboard, FolderKanban, Library, Palette, Radio, Settings, type LucideIcon } from 'lucide-react'

export type LongformPage = 'lf-new' | 'lf-projects' | 'lf-activity' | 'lf-styles' | 'lf-library' | 'lf-settings'

export interface LongformNavItem {
  id: LongformPage
  label: string
  icon: LucideIcon
  shortcut: string
}

/** One group, Settings last. */
export const LONGFORM_NAV_ITEMS: readonly LongformNavItem[] = [
  { id: 'lf-new', label: 'New video', icon: Clapperboard, shortcut: '1' },
  { id: 'lf-projects', label: 'Projects', icon: FolderKanban, shortcut: '2' },
  { id: 'lf-activity', label: 'Activity', icon: Radio, shortcut: '3' },
  { id: 'lf-styles', label: 'Styles', icon: Palette, shortcut: '4' },
  { id: 'lf-library', label: 'Library', icon: Library, shortcut: '5' },
  { id: 'lf-settings', label: 'Settings', icon: Settings, shortcut: ',' }
]

/** The first time Long-form opens it lands on Settings, where setup happens. */
export const LONGFORM_FIRST_PAGE: LongformPage = 'lf-settings'
