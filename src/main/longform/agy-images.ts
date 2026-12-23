import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'path'
import { randomUUID } from 'crypto'
import { nativeImage } from 'electron'
import { writeFlushed } from '../durable-file'
import { AssistantToolError } from '../assistant/tool-types'
import { cliEnvironment, resolveCli, spawnCli } from '../assistant/cli-process'
import { logger } from '../logger'
import { isWithinDirectory } from '../security'
import { DEFAULT_AGY_MODEL, MODEL_NAME } from '../../shared/longform'
import { AGY_RUN_LIMIT_MS, acquireAgyRun, waitForAgyRun } from './agy-gate'
import { agyConversationFolder, agySubConversations, findAgyLimit, parseAgyOutput, readAgyLimit, type AgyLimitFound } from './agy-transcript'
import type { AgyRunReport } from './task-common'
import { parseAgyEmail } from './agy'
import { agyIsBusy, agyNotReady, agyReady } from './agy-ready'
import { skillFolder } from './skill'
import { landsInside } from './style-versions'
import { easeOn } from './pc-limit'

/**
 * The `make_images` run (docs/LONGFORM_PHASE2.md, "make_images run"). BridgeClip runs `agy` under the
 * pacing gate, then finds what agy made in its own folders, turns each file into a real PNG and saves
 * it where the task asked. A cancelled tool call still lets agy finish, so the quota it spent is not
 * wasted and the images are still saved; only the time limit or the quit dialog ends a run (BUG-026).
 */

export const MIN_IMAGES = 2
export const MAX_IMAGES = 6
const MAX_REFS = 3
const MAX_PROMPT_CHARS = 4000
const WINDOWS_ARGV_LIMIT = 28_000

function windowsQuoteArg(arg: string): string {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg
  let out = '"'
  let backslashes = 0
  for (let i = 0; i < arg.length; i++) {
    const ch = arg[i]
    if (ch === '\\') {
      backslashes++
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"'
      backslashes = 0
    } else {
      out += '\\'.repeat(backslashes) + ch
      backslashes = 0
    }
  }
  out += '\\'.repeat(backslashes * 2) + '"'
  return out
}

/** Conservative UTF-16 command-line length estimate using CreateProcessW / CommandLineToArgvW quoting rules. */
export function windowsArgvLength(command: string, args: string[]): number {
  return [command, ...args].map(windowsQuoteArg).join(' ').length
}

/** Splits oversized Windows image batches so every invocation stays safely under CreateProcessW's 32,767-char limit. */
export function splitImageBatches(
  command: string,
  prefixArgs: string[],
  requests: ImageRequest[],
  makeArgs: (batch: ImageRequest[]) => string[],
  options: { platform?: NodeJS.Platform; maxChars?: number } = {}
): ImageRequest[][] {
  if (requests.length === 0) return []
  const platform = options.platform ?? process.platform
  const maxChars = options.maxChars ?? WINDOWS_ARGV_LIMIT
  if (platform !== 'win32') return [requests]
  const split = (batch: ImageRequest[]): ImageRequest[][] => {
    if (windowsArgvLength(command, [...prefixArgs, ...makeArgs(batch)]) <= maxChars) return [batch]
    if (batch.length === 1) {
      throw new Error('This image prompt and its reference paths exceed Windows’ command-line limit.')
    }
    const mid = Math.ceil(batch.length / 2)
    return [...split(batch.slice(0, mid)), ...split(batch.slice(mid))]
  }
  return split(requests)
}
const MAX_WAIT_MS = 10 * 60 * 1000
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const MIN_IMAGE_BYTES = 2048
const MAX_OUTPUT_CHARS = 256 * 1024
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024
const HOUR_MS = 60 * 60 * 1000
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/

export type ImageAspect = '16:9' | '1:1'

export interface ImageRequest {
  id: string
  prompt: string
  aspect: ImageAspect
  /** Absolute paths of reference files inside the video folder. */
  refs: string[]
  /** The path as the task gave it (relative to the video folder, forward slashes). */
  out: string
  /** Absolute path to write. */
  outFile: string
}

export interface ImagesContext {
  videoId: string
  videoFolder: string
  /** Where the run's settings, log and temp files go; the folder itself when left out. A style keeps them out of its own folder. */
  workFolder?: string
  onAgyRun: (run: AgyRunReport) => void
  /** How long the agy run may take before it is ended (BUG-026); AGY_RUN_LIMIT_MS when not set. */
  agyRunLimitMs?: number
  /** How long to wait between the tries when agy gives no answer (BUG-319); AGY_CHECK_WAITS_MS when not set. */
  agyCheckWaitsMs?: readonly number[]
}

export interface ImageOutcome {
  id: string
  status: 'done' | 'missing'
  path: string | null
  width: number | null
  height: number | null
  note?: string
}

export interface MakeImagesResult {
  status: 'done' | 'partial' | 'paused' | 'error'
  images: ImageOutcome[]
  resumeAfter?: string
  reason?: string
  /** What to do next, in words for the Claude task. */
  next?: string
  model: string
}

// ---- Input -------------------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Resolves a path the task gave. It must be relative and stay inside the video folder. */
function insideVideo(videoFolder: string, given: string, what: string): string {
  const text = given.trim().replace(/\\/g, '/')
  if (!text || isAbsolute(text) || /^[A-Za-z]:/.test(text) || text.includes('\0')) {
    throw new AssistantToolError(`${what} must be a path relative to the video folder, like assets/raw/bg-1.png.`)
  }
  if (text.split('/').some((seg) => seg === '..' || /^\.\.[. ]+$/.test(seg))) {
    throw new AssistantToolError(`${what} (${given}) is outside the video folder. Use a path inside it.`)
  }
  const full = resolve(videoFolder, text)
  const rel = relative(videoFolder, full)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new AssistantToolError(`${what} (${given}) is outside the video folder. Use a path inside it.`)
  }
  return full
}

/** Checks the `images` argument of make_images, after the schema check, and resolves every path. */
export function parseImageRequests(videoFolder: string, value: unknown): ImageRequest[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_IMAGES) {
    throw new AssistantToolError(`images needs ${MIN_IMAGES} to ${MAX_IMAGES} items (one only when it is the last image left to make).`)
  }
  const requests: ImageRequest[] = []
  const ids = new Set<string>()
  const outs = new Set<string>()
  value.forEach((item, index) => {
    const label = `images[${index}]`
    if (!isRecord(item)) throw new AssistantToolError(`${label} must be an object with id, prompt, aspect and out.`)
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!ID_PATTERN.test(id)) throw new AssistantToolError(`${label}.id must be 1 to 60 letters, digits, - or _, starting with a letter or digit.`)
    const key = normaliseName(id)
    if (ids.has(key)) throw new AssistantToolError(`${label}.id (${id}) is the same as another id in this call. Every id must be different.`)
    ids.add(key)
    const prompt = typeof item.prompt === 'string' ? item.prompt.replace(/\0/g, '').trim() : ''
    if (!prompt) throw new AssistantToolError(`${label}.prompt is required.`)
    if (prompt.length > MAX_PROMPT_CHARS) throw new AssistantToolError(`${label}.prompt is longer than ${MAX_PROMPT_CHARS} characters. Shorten it.`)
    if (item.aspect !== '16:9' && item.aspect !== '1:1') throw new AssistantToolError(`${label}.aspect must be "16:9" or "1:1". No other sizes exist.`)
    const refsInput = item.refs === undefined ? [] : item.refs
    if (!Array.isArray(refsInput) || refsInput.length > MAX_REFS) throw new AssistantToolError(`${label}.refs may list at most ${MAX_REFS} files.`)
    const refs = refsInput.map((ref, refIndex) => {
      if (typeof ref !== 'string') throw new AssistantToolError(`${label}.refs[${refIndex}] must be a string.`)
      const file = insideVideo(videoFolder, ref, `${label}.refs[${refIndex}]`)
      if (!IMAGE_EXTENSIONS.has(extname(file).toLowerCase())) throw new AssistantToolError(`${label}.refs[${refIndex}] (${ref}) must be a .png, .jpg, .jpeg or .webp file.`)
      if (!existsSync(file) || !statSync(file).isFile()) throw new AssistantToolError(`Reference file ${ref} does not exist. Make it first, or leave it out only if the plan says so.`)
      if (!isWithinDirectory(file, videoFolder)) throw new AssistantToolError(`${label}.refs[${refIndex}] (${ref}) points outside the video folder.`)
      return file
    })
    if (typeof item.out !== 'string') throw new AssistantToolError(`${label}.out is required: the .png path to save the image at.`)
    const out = item.out.trim().replace(/\\/g, '/')
    const outFile = insideVideo(videoFolder, out, `${label}.out`)
    if (extname(outFile).toLowerCase() !== '.png') throw new AssistantToolError(`${label}.out (${out}) must end in .png.`)
    if (!landsInside(outFile, videoFolder)) throw new AssistantToolError(`${label}.out (${out}) goes through a link or outside the video folder. Use a normal path inside it.`)
    const outKey = outFile.toLowerCase()
    if (outs.has(outKey)) throw new AssistantToolError(`${label}.out (${out}) is used twice in this call.`)
    outs.add(outKey)
    requests.push({ id, prompt, aspect: item.aspect, refs, out, outFile })
  })
  return requests
}

// ---- File names ----------------------------------------------------------------------------------

/** Lowercase, every run of other characters becomes one `-`. */
export function normaliseName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/** agy saves `<name>_<timestamp>.<ext>`; the timestamp is ten digits or more. */
export function imageKey(fileName: string): string {
  return normaliseName(basename(fileName, extname(fileName))).replace(/-\d{10,}$/, '')
}

interface FoundImage {
  file: string
  modified: number
  key: string
}

/** Image files at the top of each conversation folder (the run's and its sub-agents'). */
function findImages(conversationId: string): FoundImage[] {
  const found: FoundImage[] = []
  for (const id of [conversationId, ...agySubConversations(conversationId)]) {
    const folder = agyConversationFolder(id)
    if (!folder) continue
    let entries: string[]
    try { entries = readdirSync(folder) } catch { continue }
    for (const name of entries) {
      if (!IMAGE_EXTENSIONS.has(extname(name).toLowerCase())) continue
      const file = join(folder, name)
      try {
        const info = lstatSync(file)
        if (info.isFile() && info.size > 0) found.push({ file, modified: info.mtimeMs, key: imageKey(name) })
      } catch { /* a file that vanished is not there */ }
    }
  }
  return found
}

/**
 * Matches each request to the newest file whose name, without its timestamp, is the id. A second,
 * looser pass (any trailing `-digits` dropped from both) only helps a request whose loose key no other
 * request shares, so `bg-1` and `bg-2` are never mixed up.
 */
export function matchImages(ids: string[], found: FoundImage[]): Map<string, FoundImage> {
  const matches = new Map<string, FoundImage>()
  const newest = (list: FoundImage[]): FoundImage | undefined => [...list].sort((a, b) => b.modified - a.modified)[0]
  for (const id of ids) {
    const pick = newest(found.filter((image) => image.key === normaliseName(id)))
    if (pick) matches.set(id, pick)
  }
  const loose = (text: string): string => text.replace(/-\d+$/, '')
  for (const id of ids) {
    if (matches.has(id)) continue
    if (ids.filter((other) => loose(normaliseName(other)) === loose(normaliseName(id))).length !== 1) continue
    const pick = newest(found.filter((image) => loose(image.key) === loose(normaliseName(id))))
    if (pick) matches.set(id, pick)
  }
  return matches
}

// ---- Running agy ---------------------------------------------------------------------------------

function forwardSlashes(path: string): string {
  return path.replace(/\\/g, '/')
}

function folderRule(folder: string): string {
  const text = forwardSlashes(folder)
  return text.endsWith('/') ? text : `${text}/`
}

/** The model for the image run: the video's own agy choice for images, else the app default. */
function imagesAgyModel(videoFolder: string): string {
  try {
    const project = JSON.parse(readFileSync(join(videoFolder, 'project.json'), 'utf8')) as { models?: { images?: Record<string, unknown> } }
    const choice = project.models?.images ?? {}
    for (const candidate of [choice.agyModel, choice.provider === 'antigravity' ? choice.model : undefined]) {
      if (typeof candidate === 'string' && MODEL_NAME.test(candidate)) return candidate
    }
  } catch { /* no project.json, or it does not say */ }
  return DEFAULT_AGY_MODEL
}

function settingsFor(videoFolder: string): { permissions: { allow: string[] } } {
  const skill = skillFolder()
  const gemini = join(homedir(), '.gemini')
  const name = basename(skill)
  return {
    permissions: {
      allow: [
        'generate_image',
        'invoke_subagent',
        `read_file(${folderRule(videoFolder)})`,
        `read_file(${folderRule(skill)})`,
        `read_file(${folderRule(join(gemini, 'skills', name))})`,
        `read_file(${folderRule(join(gemini, 'antigravity', 'skills', name))})`
      ]
    }
  }
}

export function buildImagesPrompt(requests: ImageRequest[]): string {
  const lines = [
    `Make exactly ${requests.length} image${requests.length === 1 ? '' : 's'}, in the order listed, with one generate_image call each.`,
    '',
    'Rules:',
    '- Name each image exactly its id (the name you give the image tool is the id and nothing else).',
    '- For each image, read its reference files first and pass every one of them to the image tool as a reference. Never drop a reference.',
    '- Make no test images, no sample images and no extra images. Do not copy images anywhere. Never use write_file.',
    '- If the image tool reports a quota, rate limit or "limit reached" message, stop at once, make no more attempts, and quote the message with any reset time.',
    '- Finish right after the last image. Do nothing else.',
    '- Hex colour codes in a prompt are colour guidance only; never draw them or any text in an image.',
    '- In your final answer, give one line per image (its id and "made" or why not) and name the image model if the tool reports one.',
    ''
  ]
  requests.forEach((request, index) => {
    lines.push(`IMAGE ${index + 1}`)
    lines.push(`id: ${request.id}`)
    lines.push(`aspect ratio: ${request.aspect}`)
    lines.push(request.refs.length ? `reference files: ${request.refs.map(forwardSlashes).join(' ; ')}` : 'reference files: none')
    lines.push('prompt:')
    lines.push(request.prompt)
    lines.push('')
  })
  return lines.join('\n').trim()
}


/** The image model agy reported, if any. The first line of a transcript is the prompt we sent, so it is skipped. */
function reportedModel(conversationId: string | null, stdout: string): string {
  const pattern = /gemini-[A-Za-z0-9._-]*image[A-Za-z0-9._-]*/i
  const fromOutput = stdout.match(pattern)?.[0]
  if (fromOutput) return fromOutput
  if (!conversationId) return 'not reported'
  for (const id of [conversationId, ...agySubConversations(conversationId)]) {
    const folder = agyConversationFolder(id)
    if (!folder) continue
    try {
      const file = join(folder, '.system_generated', 'logs', 'transcript.jsonl')
      if (!existsSync(file) || statSync(file).size > MAX_TRANSCRIPT_BYTES) continue
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        if (line.includes('"type":"USER_INPUT"')) continue
        const found = line.match(pattern)?.[0]
        if (found) return found
      }
    } catch { /* an unreadable transcript reports nothing */ }
  }
  return 'not reported'
}

function writePngAtomic(file: string, png: Buffer, root: string): void {
  mkdirSync(dirname(file), { recursive: true })
  if (!landsInside(file, root)) throw new Error('the image path goes through a link or outside the folder')
  const temp = `${file}.${randomUUID()}.tmp`
  let created = false
  try {
    writeFlushed(temp, png)
    created = true
    if (!landsInside(file, root)) throw new Error('the image path goes through a link or outside the folder')
    renameSync(temp, file)
    created = false
  } catch (error) {
    if (created) rmSync(temp, { force: true })
    throw error
  }
}

/** A real PNG from whatever agy saved (often a JPEG named .png), or why it could not be made. */
function convertToPng(source: string, outFile: string, root: string): { width: number; height: number } | string {
  try {
    if (!landsInside(outFile, root)) return 'the image path goes through a link or outside the folder'
    const sourceInfo = lstatSync(source)
    if (!sourceInfo.isFile() || sourceInfo.size < MIN_IMAGE_BYTES) return 'agy saved a file that is only a few bytes, not an image'
    let image = nativeImage.createFromPath(source)
    if (image.isEmpty()) image = nativeImage.createFromBuffer(readFileSync(source))
    if (image.isEmpty()) return 'agy saved a file that could not be opened as an image'
    const png = image.toPNG()
    const size = image.getSize()
    writePngAtomic(outFile, png, root)
    return { width: size.width, height: size.height }
  } catch {
    return 'the image could not be saved at the path given'
  }
}

function readLog(file: string): string {
  try { return readFileSync(file, 'utf8') } catch { return '' }
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function failure(reason: string, next?: string, extra: Partial<MakeImagesResult> = {}): MakeImagesResult {
  return { status: 'error', images: [], reason, next, model: 'not reported', ...extra }
}

export async function makeImages(context: ImagesContext, requests: ImageRequest[], signal?: AbortSignal): Promise<MakeImagesResult> {
  const { videoFolder } = context
  // 1. The account.
  const before = await agyReady(signal, context.agyCheckWaitsMs)
  if (!before.email) {
    if (agyIsBusy(before)) {
      return failure(before.detail ?? 'agy is busy.', 'Wait for the current agy run to finish, then try again.')
    }
    return failure(
      before.installed ? `${agyNotReady(before)} The user checks the internet connection, and the sign-in under Long-form Settings → Accounts.` : 'agy is not installed. The user installs it, then signs in under Long-form Settings → Accounts.',
      'Stop and write blocked in your log with this reason. Do not try again.'
    )
  }
  const account = before.label ?? before.email

  // 2. Resolve CLI and split oversized Windows batches BEFORE acquiring any gate ticket (BUG-057).
  const cli = await resolveCli('agy')
  if (!cli) {
    return failure('agy is not installed.', 'Stop and write blocked in your log with this reason.')
  }
  const stampText = stamp()
  const workFolder = context.workFolder ? join(context.workFolder, '.work') : join(videoFolder, '.work')
  const runnerFolder = context.workFolder ? join(context.workFolder, 'runner') : join(videoFolder, 'runner')
  const tempFolder = join(workFolder, 'tmp')
  const modelArg = imagesAgyModel(videoFolder)
  const buildArgs = (batch: ImageRequest[], settingsFile: string, logFile: string): string[] => [
    '-p', buildImagesPrompt(batch), '--model', modelArg, '--output-format', 'json',
    '--settings', settingsFile, '--log-file', logFile
  ]
  const reserveSettings = join(runnerFolder, `images-${stampText}-99.agy.json`)
  const reserveLog = join(workFolder, `agy-images-${stampText}-99.log`)
  let batches: ImageRequest[][]
  try {
    batches = splitImageBatches(cli.command, cli.prefixArgs, requests, (batch) => buildArgs(batch, reserveSettings, reserveLog))
  } catch (error) {
    return failure(
      error instanceof Error ? error.message : 'This image batch exceeds Windows’ command-line limit.',
      'Shorten the prompt or pass fewer reference files, then try again.'
    )
  }

  const deadline = Date.now() + (context.agyRunLimitMs ?? AGY_RUN_LIMIT_MS)
  const allImages: ImageOutcome[] = []
  let totalMade = 0
  let lastModel = 'not reported'
  const missingRest = (startBatch: number, note: string): void => {
    for (const pendingBatch of batches.slice(startBatch)) {
      for (const req of pendingBatch) {
        allImages.push({ id: req.id, status: 'missing', path: null, width: null, height: null, note })
      }
    }
  }

  // Each sub-batch acquires its own agy-gate ticket (Option A2) so pacing/caps stay strictly enforced.
  for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
    const batch = batches[batchIndex]
    const suffix = batches.length > 1 ? `-${batchIndex + 1}` : ''
    const prevCount = allImages.length
    if (batchIndex > 0 && Date.now() >= deadline) {
      missingRest(batchIndex, 'agy did not run this image because the time limit was reached')
      const reason = `agy didn’t finish within its time limit (${AGY_RUN_LIMIT_MS / HOUR_MS} hours), so the remaining images were skipped.`
      return totalMade > 0
        ? { status: 'partial', images: allImages, model: lastModel, reason, next: 'Keep what was made. Ask again only for the missing ids, in a new call, after you have checked the made images.' }
        : failure(reason, 'Try again later for the missing images.', { images: allImages, model: lastModel })
    }
    let gate: Awaited<ReturnType<typeof acquireAgyRun>>
    try {
      const maxWaitMs = batchIndex > 0 ? Math.min(MAX_WAIT_MS, Math.max(0, deadline - Date.now())) : MAX_WAIT_MS
      gate = await acquireAgyRun({ videoId: context.videoId, images: batch.length, maxWaitMs, signal })
    } catch (error) {
      missingRest(batchIndex, 'agy did not run this image yet')
      return failure(
        error instanceof Error ? error.message : 'The agy pacing record couldn’t be read.',
        'Try make_images once more. If it fails the same way, stop and write blocked in your log with this reason.',
        { images: allImages, model: lastModel, status: totalMade > 0 ? 'partial' : 'error' }
      )
    }
    if (!gate.ok) {
      missingRest(batchIndex, 'agy did not run this image yet')
      if (!gate.resumeAfter) {
        return failure(
          gate.reason,
          totalMade > 0 ? 'Keep what was made. Ask again only for the missing ids, in a new call, after you have checked the made images.' : undefined,
          { images: allImages, model: lastModel, status: totalMade > 0 ? 'partial' : 'error' }
        )
      }
      return {
        status: 'paused', images: allImages, resumeAfter: gate.resumeAfter, reason: gate.reason, model: lastModel,
        next: 'Keep what was made. Write paused with this resume time in your log and stop. Do not call again in a loop.'
      }
    }
    const ticket = gate.ticket
    const startedAt = new Date().toISOString()
    let finished = false
    const finish = (outcome: Parameters<typeof ticket.finish>[0]): void => {
      if (finished) return
      finished = true
      ticket.finish(outcome)
    }
    if (batchIndex > 0 && Date.now() >= deadline) {
      if (!finished) {
        finished = true
        ticket.cancel()
      }
      missingRest(batchIndex, 'agy did not run this image because the time limit was reached')
      const reason = `agy didn’t finish within its time limit (${AGY_RUN_LIMIT_MS / HOUR_MS} hours), so the remaining images were skipped.`
      return totalMade > 0
        ? { status: 'partial', images: allImages, model: lastModel, reason, next: 'Keep what was made. Ask again only for the missing ids, in a new call, after you have checked the made images.' }
        : failure(reason, 'Try again later for the missing images.', { images: allImages, model: lastModel })
    }
    let batchMade = 0
    try {
      mkdirSync(tempFolder, { recursive: true })
      mkdirSync(runnerFolder, { recursive: true })
      const settingsFile = join(runnerFolder, `images-${stampText}${suffix}.agy.json`)
      writeFileSync(settingsFile, JSON.stringify(settingsFor(videoFolder), null, 2), 'utf8')
      const logFile = join(workFolder, `agy-images-${stampText}${suffix}.log`)
      const args = buildArgs(batch, settingsFile, logFile)
      const run = spawnCli(cli, args, { cwd: videoFolder, env: cliEnvironment(cli.pathValue, { TEMP: tempFolder, TMP: tempFolder, TMPDIR: tempFolder }) })
      easeOn(run.child)
      let stdout = ''
      let stderr = ''
      run.child.stdout?.on('data', (chunk: Buffer) => { stdout = (stdout + chunk.toString('utf8')).slice(-MAX_OUTPUT_CHARS) })
      run.child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-MAX_OUTPUT_CHARS) })
      run.child.stdin?.on('error', () => {})
      run.child.stdin?.end()
      // A cancelled call still lets the run finish (`signal` is not wired to it); only the time limit or
      // the quit dialog ends it (BUG-026). All sub-batches share one absolute deadline.
      const exit = await waitForAgyRun(run, Math.max(1, deadline - Date.now()))
      const endedNote = exit.ended === 'limit'
        ? `agy didn’t finish within its time limit (${AGY_RUN_LIMIT_MS / HOUR_MS} hours), so BridgeClip ended it.`
        : exit.ended === 'user' ? 'The agy run was ended from the quit dialog so BridgeClip could quit.' : null
      const endedAt = new Date().toISOString()
      const output = parseAgyOutput(stdout) ?? { conversationId: null, status: null, tokens: 0, error: null }
      logger.info('longform.images.agy_exit', { code: exit.code, conversation: output.conversationId, status: output.status })

      const conversationId = output.conversationId
      const found = conversationId ? findImages(conversationId) : []
      const matches = matchImages(batch.map((request) => request.id), found)
      const images: ImageOutcome[] = batch.map((request) => {
        const match = matches.get(request.id)
        if (!match) return { id: request.id, status: 'missing', path: null, width: null, height: null, note: 'agy did not save an image with this id' }
        const converted = convertToPng(match.file, request.outFile, videoFolder)
        if (typeof converted === 'string') return { id: request.id, status: 'missing', path: null, width: null, height: null, note: converted }
        return { id: request.id, status: 'done', path: request.out, width: converted.width, height: converted.height }
      })
      batchMade = images.filter((image) => image.status === 'done').length
      totalMade += batchMade
      allImages.push(...images)
      const model = reportedModel(conversationId, stdout)
      if (model !== 'not reported') lastModel = model

      // The limit only matters when something is missing: a 429 that agy got past is not a block.
      let limit: AgyLimitFound = conversationId ? readAgyLimit(conversationId) : { limited: false, resetAt: null, message: null }
      if (!limit.limited && batchMade === 0) limit = findAgyLimit(`${stdout}\n${stderr}`)
      const limited = limit.limited && batchMade < batch.length

      // The account the run really used.
      const after = parseAgyEmail(readLog(logFile))
      const switched = after !== null && after.toLowerCase() !== before.email.toLowerCase()

      const result: 'ok' | 'limit' | 'error' = limited ? 'limit' : batchMade === 0 ? 'error' : 'ok'
      finish({ result, conversationId, images: batchMade, blockedUntil: limited ? limit.resetAt : undefined })
      const detail = limited
        ? limit.message
        : batchMade === batch.length ? `${batchMade} image${batchMade === 1 ? '' : 's'} made`
          : `${batchMade} of ${batch.length} images made${endedNote ? `: ${endedNote}` : output.error ? `: ${output.error.slice(0, 200)}` : ''}`
      context.onAgyRun({ conversationId, images: batchMade, result, account, startedAt, endedAt, detail })

      if (switched) {
        missingRest(batchIndex + 1, 'agy did not run this image after the account changed')
        return {
          status: 'error', images: allImages, model: lastModel,
          reason: 'The Google account changed during the task, so the run is not trusted.',
          next: 'Stop and write blocked in your log: "account changed during the task". Images already saved are listed above.'
        }
      }
      if (limited) {
        missingRest(batchIndex + 1, 'agy did not run this image after hitting a limit')
        const resumeAfter = limit.resetAt ?? new Date(Date.now() + HOUR_MS).toISOString()
        return {
          status: 'paused', images: allImages, model: lastModel, resumeAfter,
          reason: limit.message ?? 'agy reported a quota or rate limit.',
          next: 'Keep what was made. Write paused with this resume time in your log and stop. Do not call again in a loop.'
        }
      }
      if (batchMade < batch.length) {
        missingRest(batchIndex + 1, 'agy did not run this image yet')
        if (totalMade > 0) {
          const remaining = requests.length - totalMade
          const detail = endedNote ? ` ${endedNote}` : output.error ? ` ${output.error.slice(0, 200)}` : ''
          return {
            status: 'partial', images: allImages, model: lastModel,
            reason: `${remaining} image${remaining === 1 ? '' : 's'} not made.${detail}`,
            next: 'Keep what was made. Ask again only for the missing ids, in a new call, after you have checked the made images.'
          }
        }
        return {
          status: 'error', images: allImages, model: lastModel,
          reason: endedNote ?? output.error ?? (conversationId ? 'agy finished without saving any of the images.' : 'agy did not report a conversation, so no images could be found.'),
          next: 'Do not retry at once: a retry spends quota. Write blocked in your log with this reason, or ask again later for one image to test.'
        }
      }
    } catch (error) {
      // Anything unexpected still frees the gate and keeps any images saved in earlier sub-batches.
      finish({ result: 'error', images: batchMade })
      missingRest(batchIndex + (allImages.length > prevCount ? 1 : 0), 'agy did not run this image yet')
      logger.error('longform.images.failed', { message: error instanceof Error ? error.message.slice(0, 200) : 'unknown' })
      return failure(
        'The image run failed inside BridgeClip before it could finish.',
        'Stop and write blocked in your log with this reason.',
        { images: allImages, model: lastModel, status: totalMade > 0 ? 'partial' : 'error' }
      )
    }
  }
  return { status: 'done', images: allImages, model: lastModel }
}
