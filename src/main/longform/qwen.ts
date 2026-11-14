import { existsSync, statSync } from 'fs'
import { join } from 'path'
import type { LongformQwenSettings, QwenCheck } from '../../shared/longform'

/** The Qwen3-TTS folder's own Python: the saved one, or the venv inside the folder. */
export function qwenPython(qwen: LongformQwenSettings): string | null {
  const candidates = qwen.python
    ? [qwen.python]
    : qwen.dir ? [join(qwen.dir, 'venv', 'Scripts', 'python.exe'), join(qwen.dir, 'venv', 'bin', 'python')] : []
  return candidates.find((file) => {
    try { return statSync(file).isFile() } catch { return false }
  }) ?? null
}

/** Whether the voice task could start: the folder, speak.py and its Python. Nothing is run. */
export function checkQwen(qwen: LongformQwenSettings): QwenCheck {
  if (!qwen.dir) return { ok: false, dir: '', python: null, speakScript: false, detail: 'Choose the Qwen3-TTS folder (the one holding speak.py).' }
  if (!existsSync(qwen.dir)) return { ok: false, dir: qwen.dir, python: null, speakScript: false, detail: 'That folder no longer exists.' }
  const speakScript = existsSync(join(qwen.dir, 'speak.py'))
  const python = qwenPython(qwen)
  if (!speakScript) return { ok: false, dir: qwen.dir, python, speakScript, detail: 'speak.py is not in this folder.' }
  if (!python) return { ok: false, dir: qwen.dir, python, speakScript, detail: 'No Python found in venv inside this folder.' }
  return { ok: true, dir: qwen.dir, python, speakScript, detail: 'speak.py and its Python were found.' }
}
