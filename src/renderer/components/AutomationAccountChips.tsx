import { Check } from 'lucide-react'
import type { AutomationAccount, AutomationUpdate } from '../../shared/automations'
import { isPostableAccount, type ZernioAccount } from '../../shared/zernio'
import { cn } from '../lib/utils'
import { PlatformIcon, platformName } from './PlatformIcon'

const CHIP = 'group/chip inline-flex h-7 max-w-[220px] items-center gap-1.5 rounded-full border pl-0.5 pr-2.5 text-xs transition-colors duration-150'
const CHECKED = 'border-accent/60 bg-accent/[0.14] text-ink'
const UNCHECKED = 'border-white/[0.08] bg-white/[0.03] text-ink-muted hover:border-white/[0.14] hover:text-ink'
const REMOVE = 'Click, then Save changes, to take it out of this automation.'

/** Why an account can't post, in a word or two (isPostableAccount's four reasons). */
function problem(account: ZernioAccount): string {
  if (account.needsReconnect) return 'Reconnect'
  if (account.overLimit) return 'Over limit'
  if (!account.isActive) return 'Inactive'
  return 'Can’t post'
}

/**
 * An automation's account picker. A selected account that can't post, or is no longer in the
 * profile, stays visible and clickable so it can be taken out of the automation (BUG-018). An account
 * that can't post can't be added.
 */
export function AutomationAccountChips({ connected, selected, accountsLoaded, accountsError, onChange }: {
  /** The profile's accounts on the platforms automations post to, as Zernio last listed them. */
  connected: readonly ZernioAccount[]
  selected: readonly AutomationAccount[]
  /** Zernio's account list has loaded at least once. */
  accountsLoaded: boolean
  /** The last refresh of that list failed, so a selected account missing from it may still exist. */
  accountsError: boolean
  onChange: (accounts: AutomationAccount[]) => void
}): React.JSX.Element {
  const missing = accountsLoaded ? selected.filter((item) => !connected.some((account) => account.id === item.accountId)) : []
  const remove = (accountId: string): void => onChange(selected.filter((item) => item.accountId !== accountId))
  return (
    <>
      {connected.length === 0 && missing.length === 0 && <p className="mr-1 text-2xs text-ink-muted">No supported accounts in this profile yet.</p>}
      {connected.map((account) => {
        const available = isPostableAccount(account)
        const checked = selected.some((item) => item.accountId === account.id)
        const handle = account.username ? `@${account.username}` : account.displayName || 'Connected account'
        const why = available ? null : problem(account)
        const detail = account.issue ? ` (${account.issue})` : ''
        return (
          <button
            key={account.id}
            type="button"
            role="checkbox"
            aria-checked={checked}
            aria-label={`${handle} on ${platformName(account.platform)}${why ? `, ${why.toLowerCase()}` : ''}`}
            title={available ? platformName(account.platform)
              : checked ? `${platformName(account.platform)}: ${why}${detail}. ${REMOVE}`
                : `${platformName(account.platform)}: ${why}${detail}. Fix it in Accounts first.`}
            disabled={!available && !checked}
            onClick={() => checked
              ? remove(account.id)
              : onChange([...selected, { accountId: account.id, platform: account.platform as AutomationUpdate['accounts'][number]['platform'] }])}
            className={cn(CHIP, checked ? CHECKED : UNCHECKED,
              !available && !checked && 'cursor-not-allowed opacity-50 hover:border-white/[0.08] hover:text-ink-muted',
              !available && checked && 'border-warning/60')}
          >
            <PlatformIcon
              platform={account.platform}
              className={cn('h-[22px] w-[22px] rounded-full transition-[filter,opacity] duration-150 [&_svg]:h-3 [&_svg]:w-3', !checked && 'opacity-70 grayscale group-hover/chip:opacity-100 group-hover/chip:grayscale-0')}
            />
            <span className="truncate">{handle}</span>
            {why && checked && <span className="shrink-0 text-2xs text-warning">{why}</span>}
            {checked && <Check aria-hidden className="-mr-0.5 h-3 w-3 shrink-0 text-accent" strokeWidth={3} />}
          </button>
        )
      })}
      {missing.map((item) => {
        const status = accountsError ? 'Status unknown' : 'Not connected'
        return (
          <button
            key={item.accountId}
            type="button"
            role="checkbox"
            aria-checked
            aria-label={`A ${platformName(item.platform)} account, ${accountsError ? 'status unknown' : 'no longer in this profile'}`}
            title={accountsError
              ? `${platformName(item.platform)}: Zernio's accounts couldn't be loaded, so this account's state is unknown. ${REMOVE}`
              : `${platformName(item.platform)}: no longer in this Zernio profile. ${REMOVE}`}
            onClick={() => remove(item.accountId)}
            className={cn(CHIP, CHECKED, 'border-warning/60')}
          >
            <PlatformIcon platform={item.platform} className="h-[22px] w-[22px] rounded-full [&_svg]:h-3 [&_svg]:w-3" />
            <span className="truncate">{platformName(item.platform)} account</span>
            <span className="shrink-0 text-2xs text-warning">{status}</span>
            <Check aria-hidden className="-mr-0.5 h-3 w-3 shrink-0 text-accent" strokeWidth={3} />
          </button>
        )
      })}
    </>
  )
}
