import { lstatSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { readJson, readPlainText, writeJsonAtomic } from '../json-file'
import { landsInside } from '../style-versions'
import type { ChaptersFile } from './chapters'
import type { ManifestEntry } from './manifest'
import type { VoiceParagraph } from './script-text'

/** logs/voice.json (project-contract.md § 2) and logs/voice.md, for people. */

const MAX_LOG_BYTES = 4 * 1024 * 1024

export interface VoiceRunReport {
  startedAt: string
  status: 'done' | 'blocked'
  reason: string | null
  setup: {
    narrator: string
    baseModel: string | null
    designModel: string | null
    designOnly: boolean
    language: string
    speed: number
    whisper: string
    whisperDoubt: string
    python: string
    /** The reference clip, relative to the video: `style/voice/ref.wav`, or `voice/ref.wav` for a saved voice. */
    reference: string
  } | null
  refNote: { seconds: number; wps: number; band: [number, number] } | null
  designed: { seconds: number; seed: number; match: number | null; copiedTo: string | null; description: string } | null
  notes: string[]
  paragraphs: { paragraph: VoiceParagraph; entry: ManifestEntry }[]
  /** Stray sound or hiss cut from around a paragraph's words. */
  strays: { id: string; seconds: number }[]
  join: { seconds: number; lufs: number; truePeak: number; gapInChapter: number; gapBetweenChapters: number; lead: number; tail: number } | null
  words: {
    total: number
    exact: number | null
    fuzzy: number | null
    unmatched: number | null
    unmatchedShare: number
    fuzzyWords: string[][]
    missed: string[][]
    lastWordEnd: number | null
    /** Words that are not in the transcript as written ("$750 billion", or not heard); the sound gave their times. */
    placed: number
    /** Paragraphs whose times come from the transcript, because the words could not be lined up with the sound. */
    byTranscript: string[]
  } | null
  chapters: ChaptersFile | null
  targetSeconds: number | null
  rtf: number | null
  outputs: string[]
}

const NOT_LISTENED = 'Nobody has listened to the narration. Every check is a transcript comparison, a level reading or a silence scan.'

/** A length as m:ss. The whole length is rounded first, so 299.6 s reads 5:00, never 4:60 (BUG-121). Exported for tests. */
export function duration(seconds: number): string {
  const whole = Math.round(seconds)
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

function percent(value: number | null): string {
  return value === null ? '—' : `${Math.round(value * 100)}%`
}

function takeLine(take: ManifestEntry['takes'][number], index: number): string {
  const which = index === 0 ? 'first take' : `retry ${index}`
  const match = take.match === null ? 'not checked' : `${percent(take.match)} (${take.matchModel})`
  const problems = take.problems.length ? `; retry because ${take.problems.join(', ')}` : ''
  const notes = take.notes.length ? `; ${take.notes.join(', ')}` : ''
  return `${which}, seed ${take.seed}: ${take.wps} words/s, longest pause ${take.longestPause} s, peak ${take.peakDbfs} dBFS, heard ${match}, ${take.tookSeconds} s to make ${take.audioSeconds} s${problems}${notes}`
}

export function writeVoiceLogs(folder: string, report: VoiceRunReport): void {
  if (!landsInside(join(folder, 'logs', 'voice.md'), folder)) throw new Error('The logs folder is a link.')
  const finishedAt = new Date().toISOString()
  const setup = report.setup
  const retries = report.paragraphs.reduce((sum, { entry }) => sum + Math.max(0, entry.takes.length - 1), 0)
  const failed = report.paragraphs.filter(({ entry }) => entry.status === 'failed')
  const noted = report.paragraphs.filter(({ entry }) => entry.status === 'noted')
  const narrationSeconds = report.join?.seconds ?? null
  const notVerified = [
    NOT_LISTENED,
    'Names and unusual words were judged only by how the transcript spelled them.',
    'Word times come from lining the script’s own words up with the sound: usually within 0.05 s, and up to about 0.2 s off after a pause.',
    ...(report.words?.byTranscript.length ? [`The word times of ${report.words.byTranscript.join(', ')} come from Whisper’s transcript instead: good to about 0.1 s, and a number’s words can sit too close together.`] : []),
    ...failed.map(({ paragraph, entry }) => `${paragraph.id} still fails a check after ${entry.takes.length} takes (${entry.note ?? ''}). Listen to it.`)
  ]

  // Only the words found in the transcript: not those the sound placed, nor signs such as a dash, which nobody says (BUG-320).
  const words = report.words
  const found = words ? (words.exact !== null && words.fuzzy !== null ? words.exact + words.fuzzy : words.total - (words.unmatched ?? 0) - words.placed) : 0
  const matched = words ? `${found} of ${words.total} script words matched the transcript${words.placed ? `; ${words.placed} more are not in it as written and got their time from the sound` : ''}.` : ''
  const summary = report.status === 'done'
    ? `${report.paragraphs.length} paragraphs narrated${setup?.designOnly ? ' with VoiceDesign' : ' with the cloned voice'}. narration.wav is ${narrationSeconds ?? '?'} s${report.targetSeconds ? ` against a ${duration(report.targetSeconds)} target` : ''}, ${report.join?.lufs ?? '?'} LUFS, ${report.join?.truePeak ?? '?'} dBTP. ${matched}${failed.length ? ` ${failed.length} paragraph(s) still fail a check.` : ''}`
    : `Stopped: ${report.reason ?? 'blocked'}`

  const json = {
    task: 'voice',
    status: report.status,
    startedAt: report.startedAt,
    finishedAt,
    ranOn: {
      provider: 'local',
      engine: 'Qwen3-TTS through speak.py (BridgeClip voice runner)',
      model: setup?.narrator ?? null,
      designModel: setup?.designModel ?? null,
      device: 'CPU',
      voice: setup?.designOnly ? 'VoiceDesign from the description, every paragraph' : `cloned from ${setup?.reference ?? 'style/voice/ref.wav'}`,
      seed: 7,
      language: setup?.language ?? null,
      transcriber: setup ? `faster-whisper ${setup.whisper} (int8, CPU, local files only); ${setup.whisperDoubt} to settle a doubt` : null
    },
    outputs: report.status === 'done' ? report.outputs : [],
    summary,
    ...(report.reason ? { reason: report.reason } : {}),
    ...(report.join ? {
      narration: {
        file: 'audio/narration.wav',
        seconds: report.join.seconds,
        sampleRate: 48000,
        channels: 1,
        lufsIntegrated: report.join.lufs,
        truePeakDbtp: report.join.truePeak,
        targetSeconds: report.targetSeconds,
        vsTargetPercent: report.targetSeconds ? Math.round(((report.join.seconds - report.targetSeconds) / report.targetSeconds) * 1000) / 10 : null,
        lastWordEnd: report.words?.lastWordEnd ?? null,
        lastWordToFileEndSeconds: report.words?.lastWordEnd !== null && report.words?.lastWordEnd !== undefined ? Math.round((report.join.seconds - report.words.lastWordEnd) * 100) / 100 : null
      },
      gaps: { betweenParagraphsInChapterSeconds: report.join.gapInChapter, betweenChaptersSeconds: report.join.gapBetweenChapters, leadPadSeconds: report.join.lead, tailPadSeconds: report.join.tail }
    } : {}),
    ...(report.words ? { wordMatch: { scriptWords: report.words.total, exact: report.words.exact, fuzzy: report.words.fuzzy, unmatched: report.words.unmatched, unmatchedShare: report.words.unmatchedShare, placed: report.words.placed, byTranscript: report.words.byTranscript, fuzzyWords: report.words.fuzzyWords, missed: report.words.missed } } : {}),
    ...(report.refNote ? { reference: { file: setup?.reference ?? 'style/voice/ref.wav', seconds: report.refNote.seconds, wordsPerSecond: report.refNote.wps, paceBand: report.refNote.band } } : {}),
    ...(report.designed ? { designedReference: report.designed } : {}),
    paragraphs: report.paragraphs.map(({ paragraph, entry }) => ({
      id: paragraph.id,
      status: entry.status,
      words: paragraph.words.length,
      pieces: paragraph.pieces.length,
      seed: entry.seed,
      tries: entry.tries,
      seconds: entry.seconds,
      wordsPerSecond: entry.wps,
      match: entry.match,
      note: entry.note,
      takes: entry.takes.map((take) => ({ seed: take.seed, wps: take.wps, match: take.match, matchModel: take.matchModel, longestPause: take.longestPause, peakDbfs: take.peakDbfs, clipped: take.clipped, tookSeconds: take.tookSeconds, audioSeconds: take.audioSeconds, problems: take.problems, notes: take.notes }))
    })),
    strays: report.strays,
    retries: { total: retries },
    generation: { realtimeFactor: report.rtf, note: 'Seed 7 for every first take; retry n uses seed 7 + n, because speak.py resets the seed before every item.' },
    ...(report.chapters ? { chapters: report.chapters.chapters.map((chapter) => ({ id: chapter.id, start: chapter.start, end: chapter.end, frames: chapter.frames })) } : {}),
    notes: report.notes,
    needsFixingUpstream: [],
    notVerified
  }
  writeJsonAtomic(join(folder, 'logs', 'voice.json'), json)

  // ---- logs/voice.md ----
  const lines: string[] = ['# Voice task log', '']
  lines.push(report.status === 'done'
    ? 'Status: done. Ran locally by BridgeClip’s voice runner. No Claude, Gemini or network calls.'
    : `Status: blocked. ${report.reason ?? ''}`)
  lines.push('')
  if (setup) {
    lines.push('## Engine and settings', '')
    lines.push(`- Engine: Qwen3-TTS, run with \`speak.py --jobs\` from \`${setup.python}\`.`)
    lines.push(`- Narration model: \`${setup.narrator}\`${setup.designOnly ? ' (VoiceDesign for every paragraph, because no Base model is installed; the voice can drift)' : `, cloning \`${setup.reference}\` with its exact words from \`${setup.reference.replace(/\.wav$/, '.txt')}\``}.`)
    lines.push(`- Voice design model: ${setup.designModel ? `\`${setup.designModel}\`` : 'not installed'}${report.designed ? `; used once to make the reference clip (${report.designed.seconds} s, seed ${report.designed.seed}, Whisper heard ${percent(report.designed.match)} of its words)` : '; not used in this run'}.`)
    if (report.designed) {
      lines.push(`- Voice description: ${report.designed.description}`)
      lines.push(report.designed.copiedTo ? `- The new reference clip and its words were copied to \`${report.designed.copiedTo}\` so later videos in this style reuse the voice.` : '- The style library already had a reference clip (or the style folder is missing), so nothing was copied back.')
    }
    lines.push(`- Device: CPU. Language ${setup.language}. Speed ${setup.speed}${setup.speed !== 1 ? ' requested; speak.py has no speed setting, so Qwen’s natural pace (1.0) was used' : ''}.`)
    lines.push('- Seed 7 for every first take; retry n uses seed 7 + n (speak.py resets the seed before every item, so the same seed and text give the same take).')
    lines.push(`- Checks: faster-whisper ${setup.whisper} (CPU, int8, local files only), ${setup.whisperDoubt} to settle a doubt; more than 8% of words different means a retry, at most two per paragraph in each run.`)
    if (report.refNote) lines.push(`- Pace band: 0.85–1.35× the reference clip's ${report.refNote.wps} words/s, so ${report.refNote.band[0]}–${report.refNote.band[1]}. Outside it is a note, never a retry.`)
    if (report.rtf) lines.push(`- Real speed: ${report.rtf}× slower than real time (all takes, model loading not counted).`)
    lines.push('')
  }
  if (report.paragraphs.length) {
    lines.push('## Paragraphs', '')
    lines.push('| Para | Words | Status | Kept | Seconds | Pace | Heard right | Note |', '|---|---|---|---|---|---|---|---|')
    for (const { paragraph, entry } of report.paragraphs) {
      lines.push(`| ${paragraph.id} | ${paragraph.words.length} | ${entry.status} | ${entry.seed === null ? '—' : `seed ${entry.seed}`} | ${entry.seconds ?? '—'} | ${entry.wps ?? '—'} | ${percent(entry.match)} | ${(entry.note ?? '').replace(/\|/g, '/')} |`)
    }
    lines.push('', '### Every take', '')
    for (const { paragraph, entry } of report.paragraphs) {
      entry.takes.forEach((take, index) => lines.push(`- ${paragraph.id} ${takeLine(take, index)}`))
    }
    if (noted.length) lines.push('', `Pace notes on ${noted.map(({ paragraph }) => paragraph.id).join(', ')}: a new seed moves the pace by only about 0.1, so these were not retried.`)
    lines.push('')
  }
  if (report.join) {
    lines.push('## Join and level', '')
    lines.push(`- Each paragraph trimmed to its speech with ${report.join.lead} s kept before and ${report.join.tail} s after, 12 ms fades.`)
    if (report.strays.length) lines.push(`- Cut a stray sound or hiss from around the words: ${report.strays.map(({ id, seconds }) => `${id} ${seconds} s`).join(', ')}.`)
    lines.push(`- Gaps: ${report.join.gapInChapter} s between paragraphs in a chapter, ${report.join.gapBetweenChapters} s between chapters.`)
    lines.push(`- Two-pass loudnorm to −16 LUFS with a −1.5 dBTP ceiling: measured ${report.join.lufs} LUFS, ${report.join.truePeak} dBTP.`)
    lines.push(`- \`audio/narration.wav\`: ${report.join.seconds} s (${duration(report.join.seconds)}), mono 48 kHz.`, '')
  }
  if (report.words) {
    lines.push('## Word timings', '')
    lines.push(`- Lined the script's own words up with \`narration.wav\` (faster-whisper ${setup?.whisper ?? ''}), paragraph by paragraph, and moved each word's start to where its sound begins after a pause. Whisper's transcript was the check that the right words were said.`)
    if (report.words.byTranscript.length) lines.push(`- From the transcript's times instead: ${report.words.byTranscript.join(', ')}.`)
    lines.push(`- ${report.words.total} words: ${report.words.exact ?? '?'} exact, ${report.words.fuzzy ?? '?'} near, ${report.words.placed} not in the transcript as written (a number, a symbol, or a word Whisper didn't hear) and placed by the sound, ${report.words.unmatched ?? '?'} unmatched (${Math.round(report.words.unmatchedShare * 1000) / 10}%), whose times were shared out between their neighbours.`)
    if (report.words.missed.length) lines.push(`- Unmatched: ${report.words.missed.map(([word, id]) => `“${word}” (${id})`).join(', ')}.`)
    lines.push('- Checked: every script word once, in order, inside its paragraph, with no overlaps.', '')
  }
  if (report.chapters) {
    lines.push('## Chapter cuts', '')
    lines.push('| Chapter | Paragraphs | Start | End | Frames |', '|---|---|---|---|---|')
    for (const chapter of report.chapters.chapters) lines.push(`| ${chapter.id} ${chapter.title} | ${chapter.paragraphs.join(', ')} | ${chapter.start.toFixed(3)} | ${chapter.end.toFixed(3)} | ${chapter.frames} |`)
    const tail = report.chapters.chapters.at(-1)?.tailSilence
    lines.push('', `Frames add up to the narration plus its ${tail === undefined ? 'silent' : `${tail} s`} tail, and every word lies inside its chapter.`, '')
  }
  if (report.notes.length) {
    lines.push('## Notes', '')
    for (const note of report.notes) lines.push(`- ${note}`)
    lines.push('')
  }
  lines.push('## Not verified', '')
  for (const item of notVerified) lines.push(`- ${item}`)
  lines.push('')
  const file = join(folder, 'logs', 'voice.md')
  // A second link to a file somewhere else is taken away, not written into (BUG-059). Otherwise written in place:
  // a program that has the log open may keep it from being replaced, and the finished voice would count as failed.
  if ((lstatSync(file, { throwIfNoEntry: false })?.nlink ?? 1) > 1) unlinkSync(file)
  writeFileSync(file, lines.join('\n'), 'utf8')
}

/** logs/voice.md and the narration's loudness from logs/voice.json, for the narration view. */
export function readVoiceLog(folder: string): { markdown: string | null; lufs: number | null } {
  const markdown = readPlainText(join(folder, 'logs', 'voice.md'), MAX_LOG_BYTES, folder)?.slice(0, 512 * 1024) ?? null
  const json = readJson(join(folder, 'logs', 'voice.json'), undefined, folder)
  const narration = json && typeof json === 'object' ? (json as { narration?: { lufsIntegrated?: unknown } }).narration : null
  const lufs = narration && typeof narration.lufsIntegrated === 'number' ? narration.lufsIntegrated : null
  return { markdown, lufs }
}
