import { editorOperationsRunning } from './clip-editor'
import { liveJobIds } from './job-manager'
import { libraryExportsRunning } from './library-exports'
import { agyRunActive } from './longform/agy-gate'
import { longformTasksRunning } from './longform/runner'
import { anyStyleChatRunning } from './longform/style-busy'
import { voiceLabWork } from './longform/voice-lab'
import { localTranscriptionsRunning, whisperSetupRunning } from './whisper-setup'
import { uploadsRunning } from './zernio/posts'

/**
 * What Restart to update would cut short (BUG-050). The update's installer closes BridgeClip about a
 * second after it starts, whatever a quit prompt answers, so these are checked before it starts.
 */

export const AGY_BLOCKS_RESTART = 'An agy run is going. BridgeClip never cuts one short, and the update would close BridgeClip within seconds. Choose Restart to update again when the run finishes; the update also installs the next time you quit BridgeClip.'

/** Work that must not be cut short at all: Restart to update is refused while it runs. */
export function restartBlocker(): string | null {
  return agyRunActive() ? AGY_BLOCKS_RESTART : null
}

function count(n: number, one: string, many: string): string | null {
  return n <= 0 ? null : n === 1 ? one : `${n} ${many}`
}

/** One kind of work that is going on, and how much of it, in words. */
export interface RunningWork { kind: 'clips' | 'longform' | 'voice' | 'uploads' | 'editor' | 'exports' | 'other'; text: string }

/**
 * Work that closing BridgeClip stops: named before Restart to update, and before an ordinary quit (BUG-236).
 * `assistantReplies`: the Assistant's replies in progress (its runtime lives in index.ts).
 */
export function runningWork(assistantReplies = 0): RunningWork[] {
  const work: [RunningWork['kind'], string | null][] = [
    ['clips', count(liveJobIds().size, 'a clipping job', 'clipping jobs')],
    ['longform', count(longformTasksRunning(), 'a Long-form task', 'Long-form tasks')],
    ['voice', voiceLabWork()],
    ['other', anyStyleChatRunning() ? 'a style chat' : null],
    ['uploads', count(uploadsRunning(), 'an upload', 'uploads')],
    ['editor', count(editorOperationsRunning(), 'an editor task', 'editor tasks')],
    ['exports', count(libraryExportsRunning(), 'a clip export', 'clip exports')],
    ['other', whisperSetupRunning() ? 'a Whisper download' : null],
    ['other', count(localTranscriptionsRunning(), 'a Whisper transcription', 'Whisper transcriptions')],
    ['other', count(assistantReplies, 'an Assistant reply', 'Assistant replies')]
  ]
  return work.flatMap(([kind, text]) => text === null ? [] : [{ kind, text }])
}

/** The same in words only, for Restart to update to have confirmed first. */
export const restartStops = (assistantReplies = 0): string[] => runningWork(assistantReplies).map((work) => work.text)
