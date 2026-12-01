import { useState } from 'react'
import { BookOpen, FolderOpen, ListChecks } from 'lucide-react'
import { LONGFORM_TASK_INFO, type LongformTaskId } from '../../shared/longform'
import { getApi } from '../lib/ipc'
import { errorMessage } from '../lib/utils'
import { Panel, PanelHeader } from '../components/ui/Panel'
import { IconTile } from '../components/ui/IconTile'
import { Button } from '../components/ui/Button'
import { Select } from '../components/ui/Select'
import { Badge, type Tone } from '../components/ui/Badge'
import { Callout } from '../components/ui/Callout'
import { tildePath } from './format'
import { useLongformStore } from './use-longform-store'

const LEVEL_TONE: Record<'READY' | 'LIMITED' | 'BLOCKED', Tone> = { READY: 'success', LIMITED: 'warning', BLOCKED: 'danger' }

const TASK_OPTIONS = LONGFORM_TASK_INFO.map((task) => ({ value: task.id, label: task.label, detail: task.skillFile }))

/** The skill every task follows: where it is, its version, its instruction files and a health check. */
export function SkillSection(): React.JSX.Element {
  const skill = useLongformStore((s) => s.skill)
  const check = useLongformStore((s) => s.skillCheck)
  const checking = useLongformStore((s) => s.checkingSkills)
  const [error, setError] = useState<string | null>(null)
  const [opening, setOpening] = useState(false)

  const found = skill?.found !== false
  const dir = skill ? tildePath(skill.dir) : '~/.claude/skills/armaan-longform'

  const openFolder = async (): Promise<void> => {
    setOpening(true)
    try {
      if (!(await getApi().longform.openSkillFolder())) setError('Could not open the skill folder.')
      else setError(null)
    } catch (err) {
      setError(errorMessage(err, 'Could not open the skill folder.'))
    } finally {
      setOpening(false)
    }
  }

  const editTask = async (task: LongformTaskId): Promise<void> => {
    const info = LONGFORM_TASK_INFO.find((entry) => entry.id === task)
    try {
      if (!(await getApi().longform.openTaskFile(task))) setError(`Could not open ${info?.skillFile ?? 'that file'}.`)
      else setError(null)
    } catch (err) {
      setError(errorMessage(err, `Could not open ${info?.skillFile ?? 'that file'}.`))
    }
  }

  const copies = skill?.copies ?? []
  const copiesAllMatch = copies.length > 0 && copies.every((copy) => copy.matches)

  return (
    <Panel>
      <PanelHeader
        icon={<IconTile><BookOpen /></IconTile>}
        title="Skill"
      />
      <div className="mt-3 space-y-1.5">
        <p className="text-sm text-ink" data-selectable>
          <strong className="font-semibold">Skill used: armaan-longform</strong>
          <span className="text-ink-muted"> · {skill?.version ? `v${skill.version}` : 'version unknown'} · </span>
          <span className="font-mono text-xs text-ink-muted">{dir}</span>
        </p>
        <p className="text-xs text-ink-muted">Each task below follows its own file in this skill.</p>
        <p className="text-xs text-ink-muted">
          The skill also loads other installed skills for each task (HyperFrames, GSAP, UI UX Pro Max, Impeccable, frontend-design, no-ai-slop, ffmpeg-skill, deep-research and armaan-motion&apos;s motion rules).
        </p>
      </div>

      {!found && (
        <Callout tone="danger" className="mt-3" title="armaan-longform skill not found">
          BridgeClip looked in <span className="font-mono text-xs">{dir}</span>. Put the skill there, then choose Check skills.
        </Callout>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button size="sm" icon={<FolderOpen className="h-3.5 w-3.5" />} loading={opening} disabled={!found} onClick={() => void openFolder()}>
          Open skill folder
        </Button>
        <Select
          size="sm"
          aria-label="Edit instructions for a task"
          className="w-[210px]"
          value=""
          placeholder="Edit instructions…"
          options={TASK_OPTIONS}
          disabled={!found}
          onChange={(task) => void editTask(task as LongformTaskId)}
        />
        <Button size="sm" icon={<ListChecks className="h-3.5 w-3.5" />} loading={checking} onClick={() => void useLongformStore.getState().checkSkills()}>
          Check skills
        </Button>
      </div>

      {error && <p role="alert" className="mt-2 text-xs text-danger">{error}</p>}

      {check && (
        <div className="mt-3 space-y-1.5" aria-live="polite">
          {check.error && <Callout tone={check.ran ? 'warning' : 'danger'}>{check.error}</Callout>}
          {check.lines.length > 0 && (
            <ul className="glass-well divide-y divide-white/[0.06] rounded-xl">
              {check.lines.map((line, index) => (
                <li key={index} className="flex items-start gap-2.5 px-3 py-1.5">
                  <Badge tone={LEVEL_TONE[line.level]} className="mt-px w-[62px] justify-center">{line.level}</Badge>
                  <span className="min-w-0 flex-1 text-xs text-ink-muted" data-selectable>{line.text}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {skill?.found && (
        <div className="mt-3 space-y-1.5">
          <p className="text-xs font-medium text-ink">
            {copies.length === 0
              ? 'agy copies: none found'
              : copiesAllMatch ? 'The two agy copies match' : 'The agy copies do not match'}
          </p>
          {copies.length === 0 ? (
            <p className="text-2xs text-warning">agy reads the skill from ~/.gemini/skills and ~/.gemini/antigravity/skills. Neither copy was found.</p>
          ) : (
            <ul className="space-y-1">
              {copies.map((copy) => (
                <li key={copy.dir} className="flex items-center gap-2">
                  <Badge tone={copy.matches ? 'success' : 'warning'}>{copy.matches ? 'Matches' : 'Differs'}</Badge>
                  <span className="min-w-0 truncate font-mono text-2xs text-ink-subtle" title={copy.dir}>{tildePath(copy.dir)}</span>
                  <span className="shrink-0 font-mono text-2xs text-ink-subtle">{copy.version ? `v${copy.version}` : 'no version'}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Panel>
  )
}
