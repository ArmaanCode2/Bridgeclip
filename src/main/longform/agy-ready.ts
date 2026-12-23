import { checkAgy, lastAgyStatus } from './agy'
import { sleep } from './agy-gate'
import type { AgyStatus } from '../../shared/longform'

/**
 * agy can't be asked whether it is signed in: signed out and offline look the same, because it lists no models in
 * either. So a step never says "not signed in" (BUG-319). It tries once more first, as the internet is often back in a
 * moment. Not more often: a signed-out agy may open its sign-in page at each check.
 */
export const AGY_CHECK_WAITS_MS: readonly number[] = [20_000]

/** Another agy run is going: its result comes, and a check now can't say more. */
export function agyIsBusy(status: AgyStatus): boolean {
  return status.installed && status.detail?.includes('busy') === true
}

/** The account check before an agy run. It ends early when Stop is pressed. */
export async function agyReady(signal?: AbortSignal, waits: readonly number[] = AGY_CHECK_WAITS_MS): Promise<AgyStatus> {
  // After Log out BridgeClip knows it already.
  const loggedOut = lastAgyStatus()?.signedIn === false
  let status = await checkAgy()
  for (const ms of loggedOut ? [] : waits) {
    if (status.email || !status.installed || agyIsBusy(status) || !(await sleep(ms, signal))) break
    status = await checkAgy()
  }
  return status
}

/** What the check really found when it gave no account. */
export function agyNotReady(status: AgyStatus): string {
  if (!status.installed) return 'The Antigravity CLI (agy) is not installed.'
  if (status.signedIn) return 'agy answered, but did not say which account it is signed in with, so its limits can’t be checked.'
  return status.detail ?? 'agy’s sign-in could not be read. It may be signed out or offline.'
}
