import { join } from 'path'
import { cliEnvironment, resolveCliNow, type ResolvedCli } from '../assistant/cli-process'
import type { AiProvider } from '../../shared/providers'
import { trackAgyRunFolder } from './sessions'
import { agyPlanWorkspace } from './workspace'

export { agyPlanWorkspace, agyPlanWorkspacePath } from './workspace'

/** The file in a job's folder listing the agy conversations it started, one id per line. The engine adds to it. */
export const AGY_SESSIONS_FILE = 'agy-sessions.txt'

/** What the engine needs to start agy (engine/clip_engine/services/agy_plan.py reads this). Same shape as the Claude plan's. */
export interface AgyPlanRunner {
  command: string[]
  env: Record<string, string>
  cwd: string
  /** Where the engine lists each conversation, so deleting the job can clean up after it. */
  sessions?: string
}

/** The environment comes from an allowlist, so a GEMINI_API_KEY on this computer cannot move a run off the plan. */
export function agyPlanRunner(cli: ResolvedCli, cwd: string): AgyPlanRunner {
  return { command: [cli.command, ...cli.prefixArgs], env: cliEnvironment(cli.pathValue), cwd }
}

/** What a job or editor run adds to the engine's environment. Nothing unless it runs on the Google plan. */
export function agyPlanEnvironment(
  aiProvider: AiProvider, deps: { find?: () => ResolvedCli | null; root?: string; runFolder?: string } = {}
): Record<string, string> {
  if (aiProvider !== 'agy-plan') return {}
  const cli = (deps.find ?? (() => resolveCliNow('agy')))()
  if (!cli) return {}
  const runner = agyPlanRunner(cli, agyPlanWorkspace(deps.root))
  if (!deps.runFolder) return { AGY_PLAN_RUNNER: JSON.stringify(runner) }
  trackAgyRunFolder(deps.runFolder)
  return { AGY_PLAN_RUNNER: JSON.stringify({ ...runner, sessions: join(deps.runFolder, AGY_SESSIONS_FILE) }) }
}
