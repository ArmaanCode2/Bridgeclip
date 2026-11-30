import { mkdirSync } from 'fs'
import { join } from 'path'
import { app } from 'electron'

/** The empty folder every Google plan run starts in, so no project's files are in agy's workspace. */
export function agyPlanWorkspacePath(root = app.getPath('userData')): string {
  return join(root, 'agy-plan', 'workspace')
}

export function agyPlanWorkspace(root?: string): string {
  const folder = agyPlanWorkspacePath(root)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  return folder
}
