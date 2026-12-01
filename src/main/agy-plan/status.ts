import { agyPlanBlock } from '../../shared/providers'
import { checkAgy, lastAgyStatus } from '../longform/agy'
import { agyRunActive } from '../longform/agy-gate'

/** A signed-in check this recent is reused: `agy models` takes a few seconds each time. */
const FRESH_MS = 10 * 60 * 1000

/**
 * Why a Clips job or review cannot start on the Google plan, or null. Long-form's check lists the
 * models and reads the signed-in account (`agy --log-file <file> models`). While a Long-form agy run
 * is going that check only returns its last result; with none yet, the job starts. A check that
 * fails outright does not stop a job either: the job itself reports a signed-out agy.
 */
export async function agyPlanStartBlock(deps: {
  check?: typeof checkAgy; last?: typeof lastAgyStatus; busy?: () => boolean; now?: () => number
} = {}): Promise<string | null> {
  const recent = (deps.last ?? lastAgyStatus)()
  if (recent?.installed && recent.signedIn === true && (deps.now ?? Date.now)() - Date.parse(recent.checkedAt) < FRESH_MS) return null
  let status
  try {
    status = await (deps.check ?? checkAgy)()
  } catch {
    return null
  }
  if ((deps.busy ?? agyRunActive)() && status.installed && status.signedIn === null) return null
  return agyPlanBlock(status)
}
