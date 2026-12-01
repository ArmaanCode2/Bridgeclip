import { UsersRound } from 'lucide-react'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { IconTile } from '../components/ui/IconTile'
import { ClaudeCard } from './ClaudeCard'
import { AgyCard } from './AgyCard'

/** The two sign-ins Long-form uses: Claude Code (never signed out here) and the Google account behind agy. */
export function AccountsSection(): React.JSX.Element {
  return (
    <Panel>
      <PanelHeader
        icon={<IconTile><UsersRound /></IconTile>}
        title="Accounts"
        description="Long-form runs Claude Code and agy on this computer, with your own sign-ins. BridgeClip only signs in or out when you click."
      />
      <div className="mt-3 space-y-2">
        <ClaudeCard />
        <AgyCard />
      </div>
    </Panel>
  )
}
