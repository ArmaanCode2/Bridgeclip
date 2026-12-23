import { randomUUID } from 'crypto'
import { app } from 'electron'
import { existsSync } from 'fs'
import { copyFile, link } from 'fs/promises'
import { join } from 'path'
import { DEFAULT_OUTPUT_DIRECTORY, loadSettings } from './settings-store'
import { assertLibraryFolder, ensureOutputDir } from './file-manager'
import { getBridgeRunnerPath, getEnginePath, preflightCheck, resolvePythonPath, runtimeEnvironment, validatePython, type ClipJobConfig } from './pipeline-runner'
import { checkLocalWhisper } from './provider-checks'
import { createRunRecord, finishRunRecord, saveRunRequest, savedRun } from './run-history'
import { enqueueJob, getJob, isPartialTranscript, jobOutputFolders, resumableJob } from './job-manager'
import { logger } from './logger'
import { assertChatFile, assertMediaPath, isWebUrl } from './security'
import { assertPublicWebUrl, engineLinkProblem } from './network-policy'
import { validateJobConfig } from './validation'
import { checkProvider } from './assistant/providers'
import { agyPlanStartBlock } from './agy-plan/status'
import { claudePlanBlock, gateJobStart, localWhisperBlock, whisperSetupBlock } from './job-gates'
import { whisperSetupState } from './whisper-setup'
import { resolveAdvancedModels } from './openrouter-models'
import { captionFilterState } from './tools'
import { isActiveJobStatus, type JobSnapshot } from '../shared/jobs'

/** A passing engine check is reused briefly, so queuing several videos stays quick. */
const ENGINE_CHECK_TTL_MS = 5 * 60 * 1000
const BUSY_PC = 'The PC is too busy to check the clipping engine right now, for example because a video is being made. Try again when that is done. Nothing is broken.'
let lastEngineCheck: { key: string; at: number } | null = null

export type StartJobResult = { jobId: string; queued: boolean; job: JobSnapshot } | { error: string }

/** Starts still being checked, by what they start. */
const starting = new Map<string, Promise<StartJobResult>>()

/** The same video, options and transcript, whatever order the options came in; null when it can't be told. */
function startKey(request: unknown, resumeTranscript: string | undefined): string | null {
  const sorted = (_key: string, value: unknown): unknown => (value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
    : value)
  try { return JSON.stringify([request, resumeTranscript ?? null], sorted) } catch { return null }
}

/**
 * Validate a clipping request, check the engine and keys, create its run
 * folder and queue it. Used by the Create page and the assistant alike; it
 * needs no window, so jobs can start while every window is closed.
 *
 * The checks can take many seconds. Asked again for the very same job meanwhile, both
 * get the one job that starts (BUG-207); once it has started, the same video can start again.
 */
export function startClipJobRequest(request: unknown, options: { resumeTranscript?: string } = {}): Promise<StartJobResult> {
  const key = startKey(request, options.resumeTranscript)
  if (key === null) return startNow(request, options)
  const already = starting.get(key)
  if (already) return already
  const started = startNow(request, options).finally(() => { starting.delete(key) })
  starting.set(key, started)
  return started
}

async function startNow(request: unknown, options: { resumeTranscript?: string }): Promise<StartJobResult> {
  let config: ClipJobConfig
  const settings = loadSettings()
  // Continuing from a whole saved transcript skips transcription, so nothing it needs is checked. A partial
  // one, saved chunk by chunk by a run that stopped mid-transcription, still transcribes the rest.
  const transcribes = !options.resumeTranscript || isPartialTranscript(options.resumeTranscript)
  try {
    // Local Whisper and Your endpoint use their own model, so no OpenRouter transcription model is required.
    config = validateJobConfig(request, { transcriptionOptional: !transcribes || settings.transcriptionSource !== 'cloud' })
  } catch (error) { return { error: error instanceof Error ? error.message : 'Invalid job options' } }
  // A folder that is gone is named here, before anything is checked or paid for: making an empty one in its place
  // would hide the missing Library (BUG-251).
  try { assertLibraryFolder(settings.outputDirectory, DEFAULT_OUTPUT_DIRECTORY) } catch (error) { return { error: error instanceof Error ? error.message : 'Your output folder can’t be found.' } }
  // Kept as submitted: Run again and Continue check it against the Settings of their own moment.
  const submitted: ClipJobConfig = { ...config }
  if (options.resumeTranscript) {
    config.resumeTranscript = options.resumeTranscript
    // Advanced picks OpenRouter models. Continuing after a switch to Gemini or a custom endpoint
    // plans with that provider's saved model, as Quality does.
    if (config.clippingMode === 'advanced' && settings.aiProvider !== 'openrouter') {
      config.clippingMode = 'quality'
      delete config.plannerModel
      delete config.transcriptionModel
    }
  }

  // Before anything reaches OpenRouter's catalog: is the chosen provider ready, and can it run this job?
  const gate = gateJobStart(settings, config, { transcribes })
  if (!gate.ok) {
    logger.warn('job.start.blocked', { blockedBy: gate.missing })
    return { error: gate.error }
  }
  config.clippingMode = gate.clippingMode
  if (gate.layoutVision !== undefined) config.layoutVision = gate.layoutVision
  if (settings.aiProvider === 'claude-plan') {
    const blocked = claudePlanBlock(await checkProvider('claude'))
    if (blocked) {
      logger.warn('job.start.blocked', { blockedBy: 'claude-plan' })
      return { error: blocked }
    }
  }
  if (settings.aiProvider === 'agy-plan') {
    const blocked = await agyPlanStartBlock()
    if (blocked) {
      logger.warn('job.start.blocked', { blockedBy: 'agy-plan' })
      return { error: blocked }
    }
  }

  try {
    if (config.clippingMode === 'advanced') {
      // Local Whisper, Your endpoint or a saved transcript: any OpenRouter transcription model is ignored rather than validated.
      if (settings.transcriptionSource !== 'cloud' || !transcribes) delete config.transcriptionModel
      config.plannerCapabilities = await resolveAdvancedModels(config.plannerModel!, config.transcriptionModel)
    }
    if (isWebUrl(config.videoUrl)) {
      const problem = engineLinkProblem(config.videoUrl)
      if (problem) return { error: problem }
      await assertPublicWebUrl(config.videoUrl)
    } else assertMediaPath(config.videoUrl, settings.outputDirectory)
    if (config.bannerChannelUrl) await assertPublicWebUrl(config.bannerChannelUrl)
  } catch (error) { return { error: error instanceof Error ? error.message : 'Invalid job options' } }

  const enginePath = getEnginePath()
  const bridgePath = getBridgeRunnerPath()
  const pythonPath = resolvePythonPath(enginePath, settings.pythonPath)

  const preflight = preflightCheck({ pythonPath, bridgePath, enginePath })
  if (!preflight.ok) {
    const message = preflight.hint
      ? `${preflight.error}\n\n${preflight.hint}`
      : preflight.error!
    logger.error('job.start.preflight.failed', {
      error: preflight.error,
      hint: preflight.hint,
      pythonPath,
      bridgePath,
      enginePath
    })
    return { error: message }
  }
  const engineKey = `${pythonPath}\0${enginePath}`
  if (!lastEngineCheck || lastEngineCheck.key !== engineKey || Date.now() - lastEngineCheck.at > ENGINE_CHECK_TTL_MS) {
    const pythonValidation = await validatePython(pythonPath, enginePath)
    if (!pythonValidation.ok) {
      lastEngineCheck = null
      logger.warn('job.start.blocked', { blockedBy: pythonValidation.busy ? 'engine-check-busy' : 'engine-check' })
      return { error: pythonValidation.busy ? BUSY_PC : `${pythonValidation.error} Open Settings → System check to see how to fix it.` }
    }
    lastEngineCheck = { key: engineKey, at: Date.now() }
  }
  const captions = config.includeCaptions ? await captionFilterState() : 'ok'
  if (captions === 'busy') return { error: BUSY_PC }
  if (captions === 'missing') {
    return { error: 'FFmpeg cannot render captions because its ass filter is missing. Install an FFmpeg build with libass, or turn captions off.' }
  }
  const setupBlocked = transcribes ? whisperSetupBlock(whisperSetupState()?.task ?? null) : null
  if (setupBlocked) return { error: setupBlocked }
  if (transcribes && settings.transcriptionSource === 'local' && settings.localWhisperMode === 'builtin') {
    const whisper = await checkLocalWhisper(settings, { python: pythonPath, enginePath, env: runtimeEnvironment(), packaged: app.isPackaged })
    if (whisper.busy) {
      logger.warn('job.start.blocked', { blockedBy: 'whisper-check-busy' })
      return { error: BUSY_PC }
    }
    const blocked = localWhisperBlock(whisper, settings.localWhisperModel)
    if (blocked) {
      logger.warn('job.start.blocked', { blockedBy: whisper.available ? 'whisper-model-missing' : 'whisper-missing' })
      return { error: blocked }
    }
  }

  ensureOutputDir(settings.outputDirectory)
  let chatSource: string | null = null
  if (config.chatPath) {
    // Run again and Continue bring the copy of an earlier run, which may lie in the output folder of that moment.
    for (const folder of [settings.outputDirectory, ...jobOutputFolders()]) {
      try { chatSource = assertChatFile(config.chatPath, folder); break } catch { /* not a run of that folder */ }
    }
    if (!chatSource) return { error: 'Could not use the Twitch chat file. Start a new job and choose it again.' }
  }

  const jobId = randomUUID()
  logger.info('job.start.request', { jobId, sourceType: isWebUrl(config.videoUrl) ? 'remote' : 'local', aspectRatio: config.aspectRatio, resumed: !transcribes })
  try {
    createRunRecord(settings.outputDirectory, jobId, config.videoUrl)
  } catch {
    try { finishRunRecord(settings.outputDirectory, jobId, 'failed', 'Could not start this run.') } catch { /* Output folder may be unavailable. */ }
    return { error: 'Could not create the clipping run. Check the output folder and retry.' }
  }
  // The run keeps its own copy, so Run again and Continue still find the chat after the original moves.
  // A hard link on the same drive costs no space or time; another drive gets a real copy.
  if (chatSource) {
    const copy = join(settings.outputDirectory, jobId, chatSource.toLowerCase().endsWith('.gz') ? 'chat.json.gz' : 'chat.json')
    try { await link(chatSource, copy).catch(() => copyFile(chatSource, copy)) } catch {
      try { finishRunRecord(settings.outputDirectory, jobId, 'failed', 'Could not copy the Twitch chat file.') } catch { /* Output folder may be unavailable. */ }
      return { error: 'Could not copy the Twitch chat file. Check the output folder and retry.' }
    }
    config.chatPath = copy
    submitted.chatPath = copy
  }
  // Run again and Continue still work after a quit, crash or update restart (BUG-006). A run that
  // can't save them still runs; it just can't be started again from its folder later.
  try {
    saveRunRequest(settings.outputDirectory, jobId, { request: submitted, resumeTranscript: config.resumeTranscript ?? null })
  } catch {
    logger.warn('job.start.requestNotSaved', { jobId })
  }
  // Starts now when a slot is free; otherwise waits its turn in the queue.
  const job = enqueueJob(jobId, config, settings.outputDirectory, submitted)
  return { jobId, queued: job.status === 'queued', job }
}

/**
 * Start a failed or cancelled job again from the transcript it saved. It is a new run with the
 * same clip options and today's Settings, so a changed AI provider, endpoint, key or model
 * applies, and the video is not transcribed again.
 */
export async function resumeClipJobRequest(jobId: unknown): Promise<StartJobResult> {
  const resumable = typeof jobId === 'string' ? resumableJob(jobId) : null
  if (resumable) return startClipJobRequest(resumable.request, { resumeTranscript: resumable.transcript })
  const saved = typeof jobId === 'string' ? earlierRun(jobId) : null
  // This session may still open what was chosen in it.
  if (saved?.pickedFile && !getJob(jobId as string)) return { error: PICKED_FILE }
  if (!saved?.transcript) return { error: 'This job has no saved transcript to continue from. Use Run again instead.' }
  return startClipJobRequest(saved.request, { resumeTranscript: saved.transcript })
}

const PICKED_FILE = 'This run’s video was chosen from outside the Library in an earlier session, so BridgeClip can’t open it again by itself. Start the job again from Create and choose the video.'

/**
 * A run from an earlier session, as its folder saved it (BUG-006). A job this session knows is not read from its
 * folder: it may still be running, and its own state decides. Only when it has ended and its folder is gone, moved
 * with the whole output folder, is it looked for in the Library as it is now (BUG-233).
 */
function earlierRun(jobId: string): ReturnType<typeof savedRun> {
  const own = getJob(jobId)
  if (own && (isActiveJobStatus(own.status) || existsSync(own.outputDir))) return null
  return savedRun(loadSettings().outputDirectory, jobId)
}

/**
 * Start a run again with the options its folder saved, re-checked against today's Settings (BUG-006). One of this
 * session has its options in the job list; its folder says them only after the output folder was moved (BUG-233).
 */
export async function rerunClipJobRequest(jobId: unknown): Promise<StartJobResult> {
  const own = typeof jobId === 'string' ? getJob(jobId) : null
  const saved = typeof jobId === 'string' ? earlierRun(jobId) : null
  if (own && !isActiveJobStatus(own.status)) return startClipJobRequest(saved?.request ?? own.request)
  if (!saved) return { error: 'This run’s options weren’t saved, so it can’t run again from here. Start it again from Create.' }
  if (saved.pickedFile) return { error: PICKED_FILE }
  return startClipJobRequest(saved.request)
}
