import { editorOperationsRunning } from './clip-editor'
import { liveJobIds } from './job-manager'
import { agyRunActive } from './longform/agy-gate'
import { longformTasksRunning } from './longform/runner'
import { anyStyleChatRunning } from './longform/style-busy'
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

/**
 * Work a restart stops, in words, for the person to confirm first. `assistantReplies`: the Assistant's
 * replies in progress (its runtime lives in index.ts).
 */
export function restartStops(assistantReplies = 0): string[] {
  return [
    count(liveJobIds().size, 'a clipping job', 'clipping jobs'),
    count(longformTasksRunning(), 'a Long-form task', 'Long-form tasks'),
    anyStyleChatRunning() ? 'a style chat' : null,
    count(uploadsRunning(), 'an upload', 'uploads'),
    count(editorOperationsRunning(), 'an editor task', 'editor tasks'),
    whisperSetupRunning() ? 'a Whisper download' : null,
    count(localTranscriptionsRunning(), 'a Whisper transcription', 'Whisper transcriptions'),
    count(assistantReplies, 'an Assistant reply', 'Assistant replies')
  ].filter((item): item is string => item !== null)
}
