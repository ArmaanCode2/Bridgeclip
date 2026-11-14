import { app } from 'electron'
import { AssistantToolError } from '../assistant/tool-types'
import { validateToolInput } from '../assistant/tool-input'
import { LoopbackMcpServer, type McpSessionHandler, type McpToolDefinition, type McpToolResult } from '../assistant/mcp-server'
import { logger } from '../logger'
import type { SkillTask } from '../../shared/longform-videos'
import { MAX_IMAGES, MIN_IMAGES, makeImages, parseImageRequests } from './agy-images'
import { FreesoundError, downloadSound, searchSounds } from './freesound'

/**
 * BridgeClip's tools for Claude tasks (docs/LONGFORM_PHASE2.md, "loopback MCP"). One server for all of
 * Long-form, one session per Claude task. A task gets only the tools it needs: images for the images
 * and style tasks, sounds for the sound task. The app does the work, so the task never runs `agy` and
 * never sees the Freesound key.
 */

export interface TaskToolsContext {
  videoId: string
  videoFolder: string
  storageFolder: string
  task: SkillTask
  onAgyRun: (run: { conversationId: string | null; images: number; result: 'ok' | 'limit' | 'error'; account: string | null; startedAt: string; endedAt: string; detail: string | null }) => void
}

// YouTube makes a thumbnail only when no frame fits (tasks/youtube.md).
export const IMAGE_TASKS: readonly SkillTask[] = ['images', 'style', 'youtube']
const SOUND_TASKS: readonly SkillTask[] = ['sound']

const INSTRUCTIONS = [
  'BridgeClip tools for a Long-form video task.',
  'make_images: the app runs the Antigravity CLI (agy) under strict pacing and saves real PNGs. Never run agy yourself. One call makes 2 to 6 images and can take many minutes. On a "paused" answer, write paused with its resumeAfter and stop; never call again in a loop.',
  'find_sounds and download_sound: CC0 sounds from Freesound, saved into the shared sound library.'
].join(' ')

const toolDefinitions: Record<'make_images' | 'find_sounds' | 'download_sound', McpToolDefinition> = {
  make_images: {
    name: 'make_images',
    title: 'Make images',
    description:
      `Make ${MIN_IMAGES} to ${MAX_IMAGES} images with Gemini through the Antigravity CLI and save them as real PNG files. ` +
      'One call is one agy run: group related images (a chapter, or a style sample with its character sheet), at most 6 per call; a single image is allowed only when it is the last one left. ' +
      'Sizes are 16:9 or 1:1 only. Every path is relative to the video folder and must stay inside it; "out" may also be under style/. ' +
      'Give each image all of its reference files in "refs" (at most 3, never drop one). ' +
      'It can take several minutes and may be refused for pacing or a quota limit: the answer then has status "paused" and a resumeAfter time; stop and do not call again until then. ' +
      'Answer: { status: done | partial | paused | error, images: [{ id, status: done | missing, path, width, height }], resumeAfter?, reason?, next?, model }. ' +
      'Open every returned file and check it yourself.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['images'],
      properties: {
        images: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_IMAGES,
          description: `${MIN_IMAGES} to ${MAX_IMAGES} images, made in this order.`,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'prompt', 'aspect', 'out'],
            properties: {
              id: { type: 'string', minLength: 1, maxLength: 60, description: 'A short unique name, letters, digits, - and _ only (for example ch01-bg-1). agy is told to name the image exactly this.' },
              prompt: { type: 'string', minLength: 1, maxLength: 4000, description: 'The full image prompt, built as the images task describes. Never name a model in it.' },
              aspect: { type: 'string', enum: ['16:9', '1:1'], description: 'Image shape: "16:9" or "1:1" only.' },
              refs: { type: 'array', maxItems: 3, items: { type: 'string', minLength: 1, maxLength: 300 }, description: 'Reference image files (.png, .jpg, .jpeg, .webp), relative to the video folder, for example style/refs/style-sample.png.' },
              out: { type: 'string', minLength: 1, maxLength: 300, description: 'Where to save the PNG, relative to the video folder and ending in .png, for example assets/raw/ch01-bg-1.png.' }
            }
          }
        }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  },
  find_sounds: {
    name: 'find_sounds',
    title: 'Find sounds',
    description:
      'Search Freesound for CC0 sounds (public domain; nothing else is ever returned). Short queries of one or two words work best. ' +
      'Answer: { query, count, results: [{ id, name, duration, tags, author, url, license }] }, best match first. Needs the user\'s Freesound key in Long-form Settings.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 100, description: 'Search words, for example "soft pop".' },
        minDuration: { type: 'number', minimum: 0, maximum: 3600, description: 'Shortest length in seconds. Default 0.' },
        maxDuration: { type: 'number', minimum: 0, maximum: 3600, description: 'Longest length in seconds. Default: no limit.' },
        limit: { type: 'integer', minimum: 1, maximum: 15, description: 'How many results, 1 to 15. Default 10.' }
      }
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  },
  download_sound: {
    name: 'download_sound',
    title: 'Download a sound',
    description:
      'Download a CC0 Freesound sound (its high-quality MP3 preview) into the shared sound library and list it in that folder\'s index.json. ' +
      'Only CC0 sounds are accepted; the file is limited to 20 MB. A sound already in the library is not downloaded again. ' +
      'Answer: { id, kind, path, name, duration, author, license, alreadyInLibrary }, where path is relative to the Long-form storage folder.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'kind'],
      properties: {
        id: { type: 'integer', minimum: 1, maximum: 999999999999, description: 'The Freesound sound id from find_sounds.' },
        query: { type: 'string', maxLength: 100, description: 'The search words that found it, kept in the library index.' },
        kind: { type: 'string', enum: ['sfx', 'music'], description: '"sfx" for a sound effect, "music" for a music track.' }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }
}

function json(value: unknown, isError = false): McpToolResult {
  return { text: JSON.stringify(value), isError }
}

function plainError(error: unknown): McpToolResult {
  if (error instanceof AssistantToolError || error instanceof FreesoundError) return { text: error.message, isError: true }
  logger.error('longform.tools.failed', { message: error instanceof Error ? error.message.slice(0, 200) : 'unknown' })
  return { text: 'The tool failed inside BridgeClip. Try again once; if it fails again, stop and write blocked in your log.', isError: true }
}

function toolsFor(task: SkillTask): McpToolDefinition[] {
  const tools: McpToolDefinition[] = []
  if (IMAGE_TASKS.includes(task)) tools.push(toolDefinitions.make_images)
  if (SOUND_TASKS.includes(task)) tools.push(toolDefinitions.find_sounds, toolDefinitions.download_sound)
  return tools
}

function handlerFor(context: TaskToolsContext): McpSessionHandler {
  return {
    instructions: INSTRUCTIONS,
    listTools: () => toolsFor(context.task),
    callTool: async (name, args, signal) => {
      const definition = toolsFor(context.task).find((tool) => tool.name === name)
      if (!definition) return { text: `The tool ${name} is not available in the ${context.task} task.`, isError: true }
      try {
        const input = validateToolInput(args, definition.inputSchema)
        if (name === 'make_images') {
          const requests = parseImageRequests(context.videoFolder, input.images)
          const result = await makeImages({ videoId: context.videoId, videoFolder: context.videoFolder, onAgyRun: context.onAgyRun }, requests, signal)
          return json(result, result.status === 'error')
        }
        if (name === 'find_sounds') {
          const min = typeof input.minDuration === 'number' ? input.minDuration : undefined
          const max = typeof input.maxDuration === 'number' ? input.maxDuration : undefined
          if (min !== undefined && max !== undefined && min > max) throw new AssistantToolError('minDuration is longer than maxDuration. Swap them or change one.')
          const found = await searchSounds({ query: String(input.query).trim(), minDuration: min, maxDuration: max, limit: typeof input.limit === 'number' ? input.limit : undefined }, signal)
          return json(found)
        }
        const saved = await downloadSound({
          id: Number(input.id),
          kind: input.kind === 'music' ? 'music' : 'sfx',
          query: typeof input.query === 'string' ? input.query.trim() : undefined,
          storageFolder: context.storageFolder
        }, signal)
        return json(saved)
      } catch (error) {
        return plainError(error)
      }
    }
  }
}

let server: LoopbackMcpServer | null = null

/** Opens a session for one Claude task. The caller passes the url and token to the CLI and calls close() when the task ends. */
export async function openTaskTools(context: TaskToolsContext): Promise<{ url: string; token: string; close: () => void }> {
  server ??= new LoopbackMcpServer(app.getVersion())
  const session = await server.openSession(handlerFor(context))
  return { url: session.url, token: session.token, close: session.close }
}

/** Closes the server and every session. An agy run in progress still finishes; the server waits for its call to end. */
export async function stopTaskTools(): Promise<void> {
  const current = server
  server = null
  if (current) await current.stop()
}
