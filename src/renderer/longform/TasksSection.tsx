import { ListTodo, RefreshCw } from 'lucide-react'
import { LONGFORM_TASK_INFO, type LongformSettingsUpdate, type LongformTaskChoice, type LongformTaskId } from '../../shared/longform'
import { getApi } from '../lib/ipc'
import { cn } from '../lib/utils'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { IconTile } from '../components/ui/IconTile'
import { Button } from '../components/ui/Button'
import { SettingRow } from '../components/ui/SettingRow'
import { TaskChoiceEditor } from './TaskChoiceEditor'
import { useLongformStore } from './use-longform-store'

/** One entry in `tasks`; main merges it into the rest. The shared type asks for every task, so it is cast here. */
function taskUpdate(task: LongformTaskId, choice: LongformTaskChoice): LongformSettingsUpdate {
  return { tasks: { [task]: choice } }
}

/** One row per task: provider (when there is a choice), model, effort and what it costs. */
export function TasksSection(): React.JSX.Element {
  const settings = useLongformStore((s) => s.settings)
  const claude = useLongformStore((s) => s.claude)
  const agy = useLongformStore((s) => s.agy)
  const checkingAgy = useLongformStore((s) => s.checkingAgy)
  const models = agy?.models ?? []

  return (
    <Panel>
      <PanelHeader
        icon={<IconTile><ListTodo /></IconTile>}
        title="Tasks"
        description="Effort defaults to medium. Claude's short names always use the newest model of that family; Other… takes any full model id. agy's list is read from agy. A Claude task can run any command on this computer as you (Bash can't be kept to the video folder), and only research and fact-check can search the web."
        action={
          <Button
            size="sm"
            icon={<RefreshCw className={cn('h-3.5 w-3.5', checkingAgy && 'animate-spin')} />}
            disabled={checkingAgy}
            tooltip="Read agy's model list again. This also checks agy's sign-in and can take up to a minute."
            onClick={() => void useLongformStore.getState().loadAgy(true)}
          >
            Refresh models
          </Button>
        }
      />
      <div className="mt-3 space-y-2">
        {LONGFORM_TASK_INFO.map((info) => {
          const choice = settings?.tasks[info.id]
          if (!choice) return null
          const factcheckClash = info.id === 'factcheck' && settings.tasks.script.provider === choice.provider && settings.tasks.script.model === choice.model
          return (
            <TaskChoiceEditor
              key={info.id}
              info={info}
              choice={choice}
              models={models}
              claude={claude}
              agy={agy}
              factcheckClash={factcheckClash}
              showSkillFile
              onSave={(next) => useLongformStore.getState().commit(() => getApi().longform.updateSettings(taskUpdate(info.id, next)))}
            />
          )
        })}
        <SettingRow title="Voice" control={<span className="text-xs text-ink-muted">Qwen3-TTS on this PC&apos;s CPU, set below</span>} />
        <SettingRow title="Output" control={<span className="font-mono text-xs text-ink-muted">1080p · 30 fps</span>} />
      </div>
    </Panel>
  )
}
