import { useState } from 'react'
import { FolderOpen, HardDrive } from 'lucide-react'
import { getApi } from '../lib/ipc'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { IconTile } from '../components/ui/IconTile'
import { Button } from '../components/ui/Button'
import { useLongformStore } from './use-longform-store'

/** Where every new video gets its own folder. Picked with the folder picker only. */
export function StorageSection(): React.JSX.Element {
  const folder = useLongformStore((s) => s.settings?.storageFolder ?? '')
  const [choosing, setChoosing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const choose = async (): Promise<void> => {
    setChoosing(true)
    const failure = await useLongformStore.getState().commit(() => getApi().longform.chooseFolder('storage'))
    setError(failure)
    setChoosing(false)
  }

  return (
    <Panel>
      <PanelHeader
        icon={<IconTile><HardDrive /></IconTile>}
        title="Storage folder"
        description="Every new video gets its own folder inside it. Tasks start there and keep their temp files there."
        action={
          <Button size="sm" icon={<FolderOpen className="h-3.5 w-3.5" />} loading={choosing} onClick={() => void choose()}>
            Choose folder…
          </Button>
        }
      />
      <div className="glass-well mt-3 rounded-xl px-3 py-2">
        {folder
          ? <p className="break-all font-mono text-xs text-ink" data-selectable>{folder}</p>
          : <p className="text-xs text-ink-subtle">Not chosen</p>}
      </div>
      {error && <p role="alert" className="mt-2 text-xs text-danger">{error}</p>}
    </Panel>
  )
}
