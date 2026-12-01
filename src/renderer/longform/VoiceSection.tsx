import { useId, useState } from 'react'
import { FolderOpen, Loader2, Mic } from 'lucide-react'
import type { LongformQwenSettings } from '../../shared/longform'
import { getApi } from '../lib/ipc'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { IconTile } from '../components/ui/IconTile'
import { Button } from '../components/ui/Button'
import { Field } from '../components/ui/Field'
import { StatusDot } from '../components/ui/Badge'
import { CommitInput } from './CommitInput'
import { useLongformStore } from './use-longform-store'

const MIN_SPEED = 0.5
const MAX_SPEED = 2

function validateSpeed(draft: string): string | null {
  const speed = Number(draft)
  return Number.isFinite(speed) && speed >= MIN_SPEED && speed <= MAX_SPEED ? null : `Speed is a number from ${MIN_SPEED} to ${MAX_SPEED}.`
}

/** Qwen3-TTS: where it lives, whether it works, which models speak and how fast. */
export function VoiceSection(): React.JSX.Element {
  const qwen = useLongformStore((s) => s.settings?.qwen)
  const check = useLongformStore((s) => s.qwen)
  const checking = useLongformStore((s) => s.checkingQwen)
  const [choosing, setChoosing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ids = { design: useId(), base: useId(), speed: useId() }

  const choose = async (): Promise<void> => {
    setChoosing(true)
    const failure = await useLongformStore.getState().commit(() => getApi().longform.chooseFolder('qwen'))
    setError(failure)
    setChoosing(false)
    if (!failure) void useLongformStore.getState().loadQwen()
  }

  const saveQwen = (patch: Partial<LongformQwenSettings>): Promise<string | null> =>
    useLongformStore.getState().commit(() => getApi().longform.updateSettings({ qwen: patch }))

  if (!qwen) return <Panel />

  return (
    <Panel>
      <PanelHeader
        icon={<IconTile><Mic /></IconTile>}
        title="Voice (Qwen3-TTS)"
        description="The Voice task speaks the script with Qwen3-TTS on this computer's CPU."
        action={
          <Button size="sm" icon={<FolderOpen className="h-3.5 w-3.5" />} loading={choosing} onClick={() => void choose()}>
            Choose folder…
          </Button>
        }
      />

      <div className="glass-well mt-3 rounded-xl px-3 py-2">
        {qwen.dir
          ? <p className="break-all font-mono text-xs text-ink" data-selectable>{qwen.dir}</p>
          : <p className="text-xs text-ink-subtle">Not chosen. Pick the folder that holds speak.py.</p>}
      </div>
      {error && <p role="alert" className="mt-2 text-xs text-danger" data-selectable>{error}</p>}

      <div className="mt-2 flex items-start gap-2 text-xs" role="status">
        {checking ? (
          <>
            <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-ink-subtle" aria-hidden />
            <span className="text-ink-muted">Checking Qwen3-TTS…</span>
          </>
        ) : check ? (
          <>
            <StatusDot tone={check.ok ? 'success' : 'warning'} className="mt-1" />
            <span className="min-w-0 text-ink-muted" data-selectable>{check.detail}</span>
          </>
        ) : null}
      </div>

      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <Field label="VoiceDesign model" htmlFor={ids.design}>
          <CommitInput id={ids.design} label="VoiceDesign model" value={qwen.designModel} onCommit={(designModel) => saveQwen({ designModel })} />
        </Field>
        <Field label="Base model" htmlFor={ids.base}>
          <CommitInput id={ids.base} label="Base model" value={qwen.baseModel} onCommit={(baseModel) => saveQwen({ baseModel })} />
        </Field>
        <Field label="Speed" htmlFor={ids.speed} hint={`${MIN_SPEED} to ${MAX_SPEED}, 1 is normal.`}>
          <CommitInput
            id={ids.speed}
            label="Speed"
            type="number"
            min={MIN_SPEED}
            max={MAX_SPEED}
            step={0.05}
            value={String(qwen.speed)}
            validate={validateSpeed}
            onCommit={(speed) => saveQwen({ speed: Math.round(Number(speed) * 100) / 100 })}
            className="max-w-[140px]"
          />
        </Field>
      </div>

      <p className="mt-3 text-2xs text-ink-subtle">About 12–14× slower than real time on the CPU: a 7-minute narration takes about 1.5 hours.</p>
    </Panel>
  )
}
