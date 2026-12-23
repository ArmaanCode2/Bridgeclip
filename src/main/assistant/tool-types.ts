// A BridgeClip capability the assistant can call. Tools run in the main
// process with the same functions the renderer's IPC handlers use.

import type { AssistantProviderId } from '../../shared/assistant'

export interface AssistantToolContext {
  conversationId: string
  signal: AbortSignal
}

/** What a confirm() may ask about the chat its call belongs to. */
export interface AssistantConfirmContext {
  /** The user wrote this whole address in the chat, or a web search returned it (BUG-257). */
  knownAddress: (url: string) => boolean
}

export interface AssistantToolSpec {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  /** Only reads state; never changes files, settings, queues or accounts. */
  readOnly?: boolean
  /** Deletes or overwrites something the user can't get back. */
  destructive?: boolean
  /** Only offered to these providers (default: all). web_search is for OpenRouter models; the CLIs have their own. */
  providers?: readonly AssistantProviderId[]
  /**
   * Plain-language lines describing exactly what will happen, when the call
   * needs the user's approval in the chat first (publishing, spending API
   * credit, deleting). Return null to run without asking.
   */
  confirm?: (input: Record<string, unknown>, context: AssistantConfirmContext) => Promise<string[] | null> | string[] | null
  /**
   * The state an approval card rests on (accounts, queue order, captions), as a string. Read just
   * before the card is built and again after Allow; if it changed while the card was open, nothing
   * runs, so what runs is what the card showed.
   */
  fingerprint?: (input: Record<string, unknown>) => string
  /**
   * With confirm: one card covers every call of this tool in the same reply. A call that arrives
   * while the card is open waits for the same answer, and Don't allow refuses the reply's later
   * calls without asking again (paid web searches, BUG-076).
   */
  approveOncePerReply?: boolean
  /** The most calls of this tool one reply may run; later calls are refused before anything is sent. */
  perReply?: number
  /** A short label for the chat, e.g. "Started a clipping job". */
  describe?: (input: Record<string, unknown>) => string
  run: (input: Record<string, unknown>, context: AssistantToolContext) => Promise<unknown>
}

/** A tool error the agent should see verbatim and can recover from. */
export class AssistantToolError extends Error {}
