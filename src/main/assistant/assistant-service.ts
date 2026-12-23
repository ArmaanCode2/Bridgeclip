import { randomUUID } from 'crypto'
import { mkdirSync } from 'fs'
import { join } from 'path'
import { createInterface } from 'readline'
import {
  ASSISTANT_PROMPT_MAX_CHARS,
  isAssistantModel,
  type AssistantApprovalRequest,
  type AssistantConversation,
  type AssistantConversationSummary,
  type AssistantEvent,
  type AssistantMessage,
  type AssistantCliProviderId,
  type AssistantPreferences,
  type AssistantProviderId,
  type AssistantToolCall
} from '../../shared/assistant'
import { resolveCli, spawnCli, stopAllCliRuns, type ResolvedCli } from './cli-process'
import { ConversationStore, isConversationId } from './conversation-store'
import { addressKey, addressKeysIn } from './known-addresses'
import { LoopbackMcpServer, type McpToolDefinition, type McpToolResult } from './mcp-server'
import { claudeTurnArgs, claudeTurnEnv, codexTurnArgs, codexTurnEnv } from './providers'
import { runOpenRouterTurn, type OpenRouterMessage } from './openrouter-agent'
import { createClaudeStreamParser, createCodexStreamParser, describeCliFailure, type CliStreamEvent } from './stream-parsers'
import { validateToolInput } from './tool-input'
import { AssistantToolError, type AssistantConfirmContext, type AssistantToolSpec } from './tool-types'

const FIRST_OUTPUT_TIMEOUT_MS = 3 * 60 * 1000
const SILENCE_TIMEOUT_MS = 30 * 60 * 1000
const APPROVAL_TIMEOUT_MS = 15 * 60 * 1000
/** A row whose action outlived its reply (BUG-077). */
const STILL_FINISHING = 'Still finishing after the reply ended'
/** Streamed text reaches disk at least this often, so a crash loses at most this much of a reply (BUG-079). */
const STREAM_SAVE_MS = 2000
const STOPPED_TOOL = 'This reply was stopped, so the tool did not run.'
const CODEX_COMMAND_STOPPED = 'Codex tried to run a command on this computer, which the assistant isn’t allowed to do, so BridgeClip stopped the reply. Ask again, or use Claude Code or an OpenRouter model.'
const MAX_ACTIVE_TURNS = 3
const STDERR_TAIL_BYTES = 16 * 1024
const TOOL_RESULT_MAX_CHARS = 60000
const HISTORY_CONTEXT_MAX_CHARS = 24000
/** OpenRouter keeps no session, so each message resends this much of the chat. */
const OPENROUTER_HISTORY_MAX_CHARS = 60000

export interface AssistantServiceOptions {
  /** <userData>/assistant */
  root: string
  appVersion: string
  tools: () => AssistantToolSpec[]
  systemPrompt: () => string
  emit: (event: AssistantEvent) => void
  /** Finds the CLI to run; tests substitute a fake. */
  resolveCli?: (provider: AssistantCliProviderId) => Promise<ResolvedCli | null>
  /** Chat on OpenRouter models with the user's key from Settings. */
  openRouter?: {
    apiKey: () => string
    url?: string
    fetch?: typeof fetch
  }
  /** How often streamed text is saved; tests shorten it. */
  streamSaveMs?: number
}

export interface SendMessageInput {
  conversationId: string | null
  provider: AssistantProviderId
  model: string
  text: string
}

interface ActiveTurn {
  conversation: AssistantConversation
  message: AssistantMessage
  stop: (reason: string) => void
  stopReason: string | null
  busy: number
  lastActivity: number
  sawOutput: boolean
  /** Tool name → the one approval that covers it for this reply (approveOncePerReply), and whether it is answered. */
  onceApprovals: Map<string, { answer: Promise<boolean>; settled: boolean }>
  /** Tool name → calls run or running in this reply (perReply). */
  callsPerTool: Map<string, number>
  /** Tool calls inside their run(), which some tools can't stop when the reply ends (BUG-077). */
  inflight: Set<string>
  /** The pending save of streamed text, if any (BUG-079). */
  saveTimer: ReturnType<typeof setTimeout> | null
}

interface PendingApproval {
  conversationId: string
  resolve: (allowed: boolean) => void
  /** Kept so a reloaded window can show the card again (BUG-078). */
  request: AssistantApprovalRequest
}

function now(): string {
  return new Date().toISOString()
}

function titleFrom(text: string): string {
  const single = text.replace(/\s+/g, ' ').trim()
  return single.length > 60 ? `${single.slice(0, 59)}…` : single || 'New chat'
}

function messageText(message: AssistantMessage): string {
  return message.parts.map((part) => part.kind === 'text' ? part.text ?? '' : part.tool ? `[used ${part.tool.title}]` : '').join('').trim()
}

function stringifyResult(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? { ok: true }, null, 1)
  return text.length > TOOL_RESULT_MAX_CHARS
    ? `${text.slice(0, TOOL_RESULT_MAX_CHARS)}\n…(truncated; ask for fewer items or a narrower query)`
    : text
}

function summarize(value: unknown): string | null {
  if (value && typeof value === 'object' && typeof (value as { summary?: unknown }).summary === 'string') {
    return (value as { summary: string }).summary
  }
  return null
}

/** The sources of BridgeClip's own web_search. */
function resultAddresses(value: unknown): string[] {
  const sources = (value as { sources?: unknown } | null)?.sources
  return Array.isArray(sources) ? sources.flatMap((source) => typeof (source as { url?: unknown } | null)?.url === 'string' ? [(source as { url: string }).url] : []) : []
}

/** Pauses before a finished chat that couldn't be saved is saved again; the last one goes on. */
const SAVE_AGAIN_MS = [1_000, 5_000, 30_000, 120_000]
const MAX_SEARCHED_ADDRESSES = 500

const STALE_RESUME = /no conversation found|session .*not found|thread .*not found|no rollout found|could not find (?:session|thread|conversation)/i

export class AssistantService {
  private readonly store: ConversationStore
  private readonly mcp: LoopbackMcpServer
  private readonly turns = new Map<string, ActiveTurn>()
  private readonly approvals = new Map<string, PendingApproval>()
  /** Tool calls still running after their reply ended; their rows say so until they finish (BUG-077). */
  private readonly lateCalls = new Set<string>()
  /** Chat → the addresses its web searches returned, as addressKey() writes them (BUG-257). */
  private readonly searched = new Map<string, Set<string>>()
  /** Finished chats whose last save failed: shown from here, and saved again until it works (BUG-293). */
  private readonly unsaved = new Map<string, AssistantConversation>()

  constructor(private readonly options: AssistantServiceOptions) {
    mkdirSync(options.root, { recursive: true, mode: 0o700 })
    mkdirSync(this.workspace(), { recursive: true, mode: 0o700 })
    this.store = new ConversationStore(options.root)
    this.mcp = new LoopbackMcpServer(options.appVersion)
  }

  /** An empty folder the CLIs run in, so no project's CLAUDE.md, AGENTS.md or settings apply. */
  private workspace(): string {
    return join(this.options.root, 'workspace')
  }

  listConversations(): AssistantConversationSummary[] {
    return this.store.list()
  }

  getConversation(id: string): AssistantConversation | null {
    if (!isConversationId(id)) return null
    return this.turns.get(id)?.conversation ?? this.saved(id)
  }

  /** A chat no reply is running in. */
  private saved(id: string): AssistantConversation | null {
    return this.unsaved.get(id) ?? this.settled(this.store.get(id))
  }

  /**
   * Saves a finished chat. When its file is held for a moment (a virus scanner), the chat on disk is an older
   * copy that reads as cut off: the finished one is kept and saved again (BUG-293).
   */
  private saveFinished(conversation: AssistantConversation, attempt = 0): void {
    try {
      this.store.save(conversation)
      this.unsaved.delete(conversation.id)
    } catch {
      this.unsaved.set(conversation.id, conversation)
      setTimeout(() => {
        if (this.unsaved.get(conversation.id) === conversation && !this.turns.has(conversation.id)) this.saveFinished(conversation, attempt + 1)
      }, SAVE_AGAIN_MS[Math.min(attempt, SAVE_AGAIN_MS.length - 1)]).unref?.()
    }
  }

  /**
   * A saved chat whose reply was cut off (a crash, a forced quit, a restart to update) reads as
   * interrupted: rows left running or waiting say Interrupted and the reply gets an error, saved
   * once. Rows of calls that are still finishing in this session are left as they are (BUG-079).
   */
  private settled(conversation: AssistantConversation | null): AssistantConversation | null {
    if (!conversation) return null
    let changed = false
    for (const message of conversation.messages) {
      if (message.role !== 'assistant') continue
      const stuck = message.parts.filter((part) => part.tool && (part.tool.status === 'running' || part.tool.status === 'awaiting-approval') && !this.lateCalls.has(part.tool.id))
      if (!message.inProgress && stuck.length === 0) continue
      // A reply that finished while an action went on, then the app closed, did finish: only its row
      // was cut off. Any other leftover row, or the in-progress mark, means the reply itself was.
      const cutOff = message.inProgress === true || stuck.some((part) => part.tool!.summary !== STILL_FINISHING)
      for (const part of stuck) {
        part.tool!.status = 'error'
        part.tool!.summary = !part.tool!.summary || part.tool!.summary === STILL_FINISHING ? 'Interrupted' : part.tool!.summary
      }
      if (cutOff) message.error ??= 'This reply was interrupted.'
      delete message.inProgress
      changed = true
    }
    if (changed) {
      try { this.store.save(conversation) } catch { /* shown settled even if it can't be saved */ }
    }
    return conversation
  }

  /** Approval cards still waiting for an answer, for a window that reloaded (BUG-078). */
  pendingApprovals(): AssistantApprovalRequest[] {
    return [...this.approvals.values()].map((pending) => structuredClone(pending.request))
  }

  deleteConversation(id: string): void {
    if (!isConversationId(id)) throw new Error('Invalid conversation id')
    if (this.turns.has(id)) throw new Error('Stop the reply before deleting this chat.')
    this.unsaved.delete(id)
    this.searched.delete(id)
    this.store.delete(id)
  }

  preferences(): AssistantPreferences {
    return this.store.preferences()
  }

  savePreferences(preferences: AssistantPreferences): AssistantPreferences {
    return this.store.savePreferences(preferences)
  }

  isRunning(id: string): boolean {
    return this.turns.has(id)
  }

  runningConversationIds(): string[] {
    return [...this.turns.keys()]
  }

  stop(conversationId: string): void {
    this.turns.get(conversationId)?.stop('You stopped this reply.')
  }

  respondToApproval(requestId: string, allowed: boolean): void {
    const pending = this.approvals.get(requestId)
    if (!pending) return
    this.approvals.delete(requestId)
    // Allow on a card whose reply has ended (stopped, failed or finished) runs nothing (BUG-015).
    pending.resolve(allowed && this.turns.has(pending.conversationId))
    this.options.emit({ type: 'approval-resolved', conversationId: pending.conversationId, requestId })
  }

  async shutdown(): Promise<void> {
    // First and synchronously, since quitting doesn't wait for the rest: each reply is saved as
    // closed, with no row left running or waiting (BUG-079).
    for (const turn of this.turns.values()) {
      if (turn.saveTimer) { clearTimeout(turn.saveTimer); turn.saveTimer = null }
      for (const part of turn.message.parts) {
        if (part.tool && (part.tool.status === 'running' || part.tool.status === 'awaiting-approval')) {
          part.tool.status = 'error'
          part.tool.summary = part.tool.summary ?? 'Interrupted'
        }
      }
      turn.message.error = 'BridgeClip was closed before this reply finished.'
      delete turn.message.inProgress
      turn.conversation.updatedAt = now()
      try { this.store.save(turn.conversation) } catch { /* nothing more can be done while closing */ }
    }
    for (const [id, conversation] of this.unsaved) {
      if (!this.turns.has(id)) try { this.store.save(conversation) } catch { /* nor here */ }
    }
    for (const turn of this.turns.values()) turn.stop('BridgeClip is closing.')
    for (const [id, pending] of this.approvals) {
      this.approvals.delete(id)
      pending.resolve(false)
    }
    stopAllCliRuns()
    await this.mcp.stop()
  }

  /** Start a turn and return immediately; progress arrives as events. */
  sendMessage(input: SendMessageInput): { conversationId: string; messageId: string } {
    const text = input.text.trim()
    if (!text) throw new Error('Type a message first.')
    if (text.length > ASSISTANT_PROMPT_MAX_CHARS) throw new Error(`Messages are limited to ${ASSISTANT_PROMPT_MAX_CHARS.toLocaleString()} characters.`)
    if (!isAssistantModel(input.provider, input.model)) throw new Error('Choose a model for this assistant.')
    if (input.provider === 'openrouter' && !input.model) throw new Error('Choose an OpenRouter model first.')
    if (this.turns.size >= MAX_ACTIVE_TURNS) throw new Error('Too many chats are replying at once. Wait for one to finish.')

    let conversation: AssistantConversation | null = null
    if (input.conversationId) {
      if (!isConversationId(input.conversationId)) throw new Error('Invalid conversation id')
      if (this.turns.has(input.conversationId)) throw new Error('This chat is still replying.')
      // A copy: if this message can't be saved, a finished chat kept in memory stays as it was.
      conversation = structuredClone(this.saved(input.conversationId))
      if (!conversation) throw new Error('This chat no longer exists.')
    }
    const timestamp = now()
    let historyContext: string | null = null
    if (!conversation) {
      conversation = {
        id: randomUUID(),
        title: titleFrom(text),
        provider: input.provider,
        model: input.model,
        resumeId: null,
        createdAt: timestamp,
        updatedAt: timestamp,
        messages: []
      }
    } else if (conversation.provider !== input.provider) {
      // A different CLI can't resume the other's session; carry the chat over as context.
      // OpenRouter is sent the whole chat on every message anyway.
      if (input.provider !== 'openrouter') historyContext = this.historyContext(conversation)
      conversation.provider = input.provider
      conversation.resumeId = null
    } else if (conversation.resumeId === null && conversation.messages.length > 0 && input.provider !== 'openrouter') {
      // No CLI session to resume (a Codex reply stopped for running a command drops it, BUG-016):
      // a new session gets the chat so far as context.
      historyContext = this.historyContext(conversation)
    }
    conversation.model = input.model
    const userMessage: AssistantMessage = { id: randomUUID(), role: 'user', createdAt: timestamp, parts: [{ kind: 'text', text }] }
    const reply: AssistantMessage = { id: randomUUID(), role: 'assistant', createdAt: timestamp, parts: [], error: null, inProgress: true, provider: input.provider, model: input.model }
    conversation.messages.push(userMessage, reply)
    conversation.updatedAt = timestamp
    this.store.save(conversation)
    this.unsaved.delete(conversation.id)
    this.options.emit({ type: 'conversation', conversation: { id: conversation.id, title: conversation.title, provider: conversation.provider, updatedAt: conversation.updatedAt } })

    const turn: ActiveTurn = {
      conversation,
      message: reply,
      // Until a run installs its own stop, a stop is recorded here; the run checks it before it starts anything (BUG-116).
      stop: (reason) => { turn.stopReason ??= reason },
      stopReason: null,
      busy: 0,
      lastActivity: Date.now(),
      sawOutput: false,
      onceApprovals: new Map(),
      callsPerTool: new Map(),
      inflight: new Set(),
      saveTimer: null
    }
    this.turns.set(conversation.id, turn)
    this.options.emit({ type: 'turn-start', conversationId: conversation.id, messageId: reply.id })
    void this.runTurn(turn, text, historyContext)
    return { conversationId: conversation.id, messageId: reply.id }
  }

  private historyContext(conversation: AssistantConversation): string | null {
    const lines: string[] = []
    let size = 0
    for (const message of [...conversation.messages].reverse()) {
      const text = messageText(message)
      if (!text) continue
      const line = `${message.role === 'user' ? 'User' : 'Assistant'}: ${text}`
      if (size + line.length > HISTORY_CONTEXT_MAX_CHARS) break
      lines.unshift(line)
      size += line.length
    }
    return lines.length ? lines.join('\n\n') : null
  }

  private async runTurn(turn: ActiveTurn, text: string, historyContext: string | null): Promise<void> {
    const { conversation } = turn
    let error: string | null = null
    try {
      const provider = conversation.provider
      if (provider === 'openrouter') {
        error = await this.runOpenRouter(turn, text)
      } else {
        let attempt = await this.runAttempt(turn, provider, historyContext ? this.withHistory(historyContext, text) : text)
        if (attempt.staleResume && !turn.stopReason) {
          // The CLI no longer has this session (cleared, or another computer). Start fresh with the chat as context.
          conversation.resumeId = null
          const context = this.historyContext({ ...conversation, messages: conversation.messages.slice(0, -2) })
          attempt = await this.runAttempt(turn, provider, context ? this.withHistory(context, text) : text)
        }
        error = attempt.error
      }
    } catch (failure) {
      error = failure instanceof Error ? failure.message : 'The assistant could not start.'
    } finally {
      if (turn.stopReason) error = turn.stopReason
      for (const [id, pending] of this.approvals) {
        if (pending.conversationId === conversation.id) {
          this.approvals.delete(id)
          pending.resolve(false)
          this.options.emit({ type: 'approval-resolved', conversationId: conversation.id, requestId: id })
        }
      }
      if (turn.saveTimer) { clearTimeout(turn.saveTimer); turn.saveTimer = null }
      for (const part of turn.message.parts) {
        if (!part.tool) continue
        if (turn.inflight.has(part.tool.id) && part.tool.status === 'running') {
          // Its action is still going (an upload, say) and may yet succeed: the row says so, and the
          // late result is saved into the newest copy of the chat (BUG-077). A row shutdown() already
          // closed stays closed.
          part.tool.summary = STILL_FINISHING
          this.lateCalls.add(part.tool.id)
          this.options.emit({ type: 'tool', conversationId: conversation.id, messageId: turn.message.id, tool: { ...part.tool } })
        } else if (part.tool.status === 'running' || part.tool.status === 'awaiting-approval') {
          part.tool.status = 'error'
          part.tool.summary = part.tool.summary ?? 'Interrupted'
        }
      }
      delete turn.message.inProgress
      turn.message.error = error
      conversation.updatedAt = now()
      this.turns.delete(conversation.id)
      this.saveFinished(conversation)
      this.options.emit({ type: 'turn-end', conversationId: conversation.id, messageId: turn.message.id, error })
    }
  }

  private withHistory(history: string, text: string): string {
    return `Earlier in this BridgeClip chat (for context; it happened before this session):\n\n${history}\n\n---\n\n${text}`
  }

  /** The chat before this message, as OpenRouter messages, newest kept when it's long. */
  private openRouterHistory(conversation: AssistantConversation): OpenRouterMessage[] {
    const history: OpenRouterMessage[] = []
    let size = 0
    for (const message of conversation.messages.slice(0, -2).reverse()) {
      const text = messageText(message)
      if (!text) continue
      if (size + text.length > OPENROUTER_HISTORY_MAX_CHARS) break
      history.unshift({ role: message.role, content: text })
      size += text.length
    }
    return history
  }

  private appendText(turn: ActiveTurn, text: string, newParagraph: boolean): void {
    const last = turn.message.parts[turn.message.parts.length - 1]
    const textToAdd = newParagraph && last?.kind === 'text' && last.text ? `\n\n${text}` : text
    if (last?.kind === 'text') last.text = (last.text ?? '') + textToAdd
    else turn.message.parts.push({ kind: 'text', text: textToAdd })
    turn.lastActivity = Date.now()
    this.saveSoon(turn)
    this.options.emit({ type: 'text-delta', conversationId: turn.conversation.id, messageId: turn.message.id, text: textToAdd })
  }

  /**
   * Saves a streaming reply within STREAM_SAVE_MS, so a crash keeps what was already on screen
   * (BUG-079). The timer belongs to the reply: it is cleared when the reply ends, and saves nothing
   * once its reply is no longer the chat's current one, so it can't undo a newer save or a delete.
   */
  private saveSoon(turn: ActiveTurn): void {
    if (turn.saveTimer) return
    turn.saveTimer = setTimeout(() => {
      turn.saveTimer = null
      if (this.turns.get(turn.conversation.id) !== turn) return
      try { this.store.save(turn.conversation) } catch { /* saved again when the reply ends */ }
    }, this.options.streamSaveMs ?? STREAM_SAVE_MS)
  }

  private async runOpenRouter(turn: ActiveTurn, text: string): Promise<string | null> {
    const { conversation } = turn
    const apiKey = this.options.openRouter?.apiKey().trim() ?? ''
    if (!apiKey) return 'Add your OpenRouter API key in Settings → API keys to chat with OpenRouter models.'
    if (!conversation.model) return 'Choose an OpenRouter model for this chat.'
    const controller = new AbortController()
    turn.stop = (reason) => {
      turn.stopReason ??= reason
      controller.abort()
    }
    if (turn.stopReason) return turn.stopReason
    turn.lastActivity = Date.now()
    turn.sawOutput = false
    const watchdog = setInterval(() => {
      if (turn.busy > 0) return
      const idle = Date.now() - turn.lastActivity
      if (!turn.sawOutput && idle > FIRST_OUTPUT_TIMEOUT_MS) turn.stop('OpenRouter didn’t respond. Check your connection, or choose another model.')
      else if (idle > SILENCE_TIMEOUT_MS) turn.stop('The reply stalled and was stopped.')
    }, 5000)
    try {
      const error = await runOpenRouterTurn({
        apiKey,
        model: conversation.model,
        systemPrompt: this.options.systemPrompt(),
        history: this.openRouterHistory(conversation),
        prompt: text,
        tools: this.toolsFor('openrouter').map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.inputSchema })),
        signal: controller.signal,
        url: this.options.openRouter?.url,
        fetch: this.options.openRouter?.fetch,
        onText: (delta, newParagraph) => this.appendText(turn, delta, newParagraph),
        onActivity: () => {
          turn.lastActivity = Date.now()
          turn.sawOutput = true
        },
        callTool: (name, args, signal) => this.callTool(turn, name, args, signal)
      })
      return turn.stopReason ?? error
    } finally {
      clearInterval(watchdog)
    }
  }

  private async runAttempt(turn: ActiveTurn, provider: AssistantCliProviderId, prompt: string): Promise<{ error: string | null; staleResume: boolean }> {
    const { conversation } = turn
    const cli = await (this.options.resolveCli ?? resolveCli)(provider)
    // Stopped while the CLI was being looked up: no tools session is opened and nothing is started.
    if (turn.stopReason) return { error: turn.stopReason, staleResume: false }
    if (!cli) {
      return {
        error: provider === 'claude'
          ? 'Claude Code isn’t installed. Connect it in Settings → Assistant.'
          : 'Codex isn’t installed. Connect it in Settings → Assistant.',
        staleResume: false
      }
    }
    const session = await this.mcp.openSession({
      instructions: 'Tools for controlling the BridgeClip desktop app: clipping jobs, the clip library, automations, social posting and settings.',
      listTools: () => this.toolDefinitions(provider),
      callTool: (name, args, signal) => this.callTool(turn, name, args, signal)
    })
    const resumeId = conversation.resumeId
    try {
      const commandOptions = {
        cli,
        model: conversation.model,
        resumeId,
        systemPrompt: this.options.systemPrompt(),
        mcpUrl: session.url,
        cwd: this.workspace()
      }
      const args = provider === 'claude' ? claudeTurnArgs(commandOptions) : codexTurnArgs(commandOptions)
      const env = provider === 'claude' ? claudeTurnEnv(cli, session.token) : codexTurnEnv(cli, session.token)
      if (turn.stopReason) return { error: turn.stopReason, staleResume: false }
      const run = spawnCli(cli, args, { cwd: this.workspace(), env })
      turn.stop = (reason) => {
        turn.stopReason ??= reason
        run.stop()
      }
      turn.lastActivity = Date.now()
      turn.sawOutput = false
      const watchdog = setInterval(() => {
        if (turn.busy > 0) return
        const idle = Date.now() - turn.lastActivity
        if (!turn.sawOutput && idle > FIRST_OUTPUT_TIMEOUT_MS) {
          turn.stop(`${provider === 'claude' ? 'Claude Code' : 'Codex'} didn’t respond. Check that it’s signed in and online, then try again.`)
        } else if (idle > SILENCE_TIMEOUT_MS) {
          turn.stop('The reply stalled and was stopped.')
        }
      }, 5000)

      let stderr = ''
      run.child.stderr?.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES)
      })
      run.child.stdin?.on('error', () => {})
      run.child.stdin?.end(prompt)

      const parser = provider === 'claude' ? createClaudeStreamParser() : createCodexStreamParser()
      let doneError: string | null | undefined
      let pendingBreak = false
      let commandStopped = false
      const apply = (events: CliStreamEvent[]): void => {
        for (const event of events) {
          // After a command stop nothing more of the reply is shown or saved, while the CLI winds down.
          if (commandStopped && event.kind !== 'done') continue
          if (event.kind === 'session') {
            conversation.resumeId = event.id
            // Kept at once: a crash before the reply ends would otherwise start the next message without this session (BUG-079).
            if (this.turns.get(conversation.id) === turn) {
              try { this.store.save(conversation) } catch { /* saved again when the reply ends */ }
            }
          } else if (event.kind === 'text-break') {
            pendingBreak = true
          } else if (event.kind === 'text-delta') {
            this.appendText(turn, event.text, pendingBreak)
            pendingBreak = false
          } else if (event.kind === 'found') {
            this.rememberSearched(conversation.id, event.addresses)
          } else if (event.kind === 'activity') {
            this.upsertTool(turn, { id: event.id, name: 'activity', title: event.title, input: null, status: event.status, summary: event.summary })
          } else if (event.kind === 'command') {
            // The assistant may not run commands or read files on this computer (BUG-016). Codex's own
            // thread keeps the command (and its output, if it finished first), so the next message
            // starts a new thread with the chat as context instead of resuming this one.
            commandStopped = true
            conversation.resumeId = null
            // The thread with the command must not be resumed even after a crash (BUG-016 with BUG-079's early save).
            if (this.turns.get(conversation.id) === turn) {
              try { this.store.save(conversation) } catch { /* saved again when the reply ends */ }
            }
            turn.stop(CODEX_COMMAND_STOPPED)
          } else if (event.kind === 'done') {
            doneError = event.error
          }
        }
      }

      const lines = createInterface({ input: run.child.stdout!, crlfDelay: Infinity })
      lines.on('line', (line) => {
        turn.lastActivity = Date.now()
        turn.sawOutput = true
        apply(parser.push(line))
      })
      const exit = await run.exited
      await new Promise<void>((resolve) => {
        if ((run.child.stdout as NodeJS.ReadableStream & { readableEnded?: boolean })?.readableEnded) resolve()
        else lines.once('close', () => resolve())
        setTimeout(resolve, 1000)
      })
      clearInterval(watchdog)
      apply(parser.finish())

      if (turn.stopReason) return { error: turn.stopReason, staleResume: false }
      const staleResume = Boolean(resumeId) && STALE_RESUME.test(`${stderr}\n${doneError ?? ''}`) && !messageText(turn.message)
      if (doneError === null && (exit.code === 0 || exit.code === null)) return { error: null, staleResume: false }
      if (doneError === null) return { error: null, staleResume: false }
      // Prefer the CLI's own explanation when it printed one; the parser's fallback is generic.
      const stderrExplanation = stderr.trim() ? describeCliFailure(provider, stderr, exit.code) : null
      const parserError = typeof doneError === 'string' ? doneError : null
      const authOrLimit = stderrExplanation && !stderrExplanation.includes('stopped')
      return { error: (authOrLimit ? stderrExplanation : parserError ?? stderrExplanation) ?? describeCliFailure(provider, stderr, exit.code), staleResume }
    } finally {
      session.close()
    }
  }

  private upsertTool(turn: ActiveTurn, tool: AssistantToolCall): void {
    const existing = turn.message.parts.find((part) => part.tool?.id === tool.id)
    if (existing?.tool) Object.assign(existing.tool, tool)
    else turn.message.parts.push({ kind: 'tool', tool: { ...tool } })
    turn.lastActivity = Date.now()
    this.options.emit({ type: 'tool', conversationId: turn.conversation.id, messageId: turn.message.id, tool: { ...tool } })
  }

  /** The tools offered on this provider: web_search only goes to OpenRouter models, which can't search by themselves. */
  private toolsFor(provider: AssistantProviderId): AssistantToolSpec[] {
    return this.options.tools().filter((tool) => !tool.providers || tool.providers.includes(provider))
  }

  private toolDefinitions(provider: AssistantProviderId): McpToolDefinition[] {
    return this.toolsFor(provider).map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: { readOnlyHint: Boolean(tool.readOnly), destructiveHint: Boolean(tool.destructive), openWorldHint: false }
    }))
  }

  /** The reply this call belongs to was stopped or has ended: nothing more may run or ask (BUG-015). */
  private stopped(turn: ActiveTurn, signal: AbortSignal): boolean {
    return signal.aborted || turn.stopReason !== null || this.turns.get(turn.conversation.id) !== turn
  }

  private requestApproval(turn: ActiveTurn, call: AssistantToolCall, details: string[], signal: AbortSignal): Promise<boolean> {
    // An abort listener never fires for a signal that is already aborted.
    if (this.stopped(turn, signal)) return Promise.resolve(false)
    const request: AssistantApprovalRequest = {
      id: randomUUID(),
      conversationId: turn.conversation.id,
      toolCallId: call.id,
      tool: call.name,
      title: call.title,
      details
    }
    return new Promise((resolve) => {
      const finish = (allowed: boolean): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        resolve(allowed)
      }
      const timer = setTimeout(() => this.respondToApproval(request.id, false), APPROVAL_TIMEOUT_MS)
      const onAbort = (): void => this.respondToApproval(request.id, false)
      signal.addEventListener('abort', onAbort, { once: true })
      this.approvals.set(request.id, { conversationId: turn.conversation.id, resolve: finish, request })
      this.options.emit({ type: 'approval', conversationId: turn.conversation.id, request })
    })
  }

  private rememberSearched(conversationId: string, addresses: string[]): void {
    const known = this.searched.get(conversationId) ?? new Set<string>()
    for (const address of addresses) {
      const key = addressKey(address)
      if (key && known.size < MAX_SEARCHED_ADDRESSES) known.add(key)
    }
    this.searched.set(conversationId, known)
  }

  private confirmContext(turn: ActiveTurn): AssistantConfirmContext {
    return {
      knownAddress: (url) => {
        const key = addressKey(url)
        if (!key) return false
        return this.searched.get(turn.conversation.id)?.has(key) === true || turn.conversation.messages.some((message) =>
          message.role === 'user' && message.parts.some((part) => part.kind === 'text' && addressKeysIn(part.text ?? '').includes(key)))
      }
    }
  }

  /** The card for an approveOncePerReply tool: shown once, and its answer covers the reply's later calls. */
  private async askOncePerReply(turn: ActiveTurn, call: AssistantToolCall, spec: AssistantToolSpec, input: Record<string, unknown>, signal: AbortSignal): Promise<boolean> {
    const details = spec.confirm ? await spec.confirm(input, this.confirmContext(turn)) : null
    if (!details) return true
    if (this.stopped(turn, signal)) return false
    call.status = 'awaiting-approval'
    this.upsertTool(turn, call)
    return this.requestApproval(turn, call, details, signal)
  }

  private async callTool(turn: ActiveTurn, name: string, rawArgs: Record<string, unknown>, signal: AbortSignal): Promise<McpToolResult> {
    const spec = this.toolsFor(turn.conversation.provider).find((tool) => tool.name === name)
    if (!spec) return { text: `Unknown tool: ${name}`, isError: true }
    if (this.stopped(turn, signal)) return { text: STOPPED_TOOL, isError: true }
    const call: AssistantToolCall = { id: randomUUID(), name, title: spec.title, input: rawArgs, status: 'running', summary: null }
    turn.busy += 1
    // A per-reply slot taken by this call, given back if the call ends without running.
    let slotTaken = false
    let ran = false
    try {
      let input: Record<string, unknown>
      try {
        input = validateToolInput(rawArgs, spec.inputSchema)
      } catch (error) {
        return { text: error instanceof Error ? error.message : 'Invalid input', isError: true }
      }
      call.title = spec.describe?.(input) ?? spec.title
      // Over a per-reply limit (paid web searches) nothing is sent (BUG-076). The slot is taken
      // before any wait, so calls running side by side can't pass the limit together.
      if (spec.perReply !== undefined) {
        const used = turn.callsPerTool.get(name) ?? 0
        if (used >= spec.perReply) {
          call.status = 'error'
          call.summary = `Limit of ${spec.perReply} in one reply reached`
          this.upsertTool(turn, call)
          return { text: `This reply already ran ${spec.perReply} of these, the most one reply may run. Answer with what you have, or ask the user to send another message.`, isError: true }
        }
        turn.callsPerTool.set(name, used + 1)
        slotTaken = true
      }
      // Read before confirm(), which reads the same state synchronously before any await (BUG-012).
      const shown = spec.confirm && spec.fingerprint ? spec.fingerprint(input) : null
      let allowed: boolean | null = null
      if (spec.approveOncePerReply && spec.confirm) {
        let shared = turn.onceApprovals.get(name)
        if (!shared) {
          const entry = { answer: this.askOncePerReply(turn, call, spec, input, signal), settled: false }
          const settle = (): void => { entry.settled = true }
          entry.answer.then(settle, settle)
          turn.onceApprovals.set(name, entry)
          shared = entry
        } else if (!shared.settled) {
          // Waiting for the card another call raised: shown as waiting, not as running.
          call.status = 'awaiting-approval'
          this.upsertTool(turn, call)
        }
        allowed = await shared.answer
      } else {
        const details = spec.confirm ? await spec.confirm(input, this.confirmContext(turn)) : null
        // A confirm() that looks something up can finish after Stop: no card, and nothing runs.
        if (this.stopped(turn, signal)) return { text: STOPPED_TOOL, isError: true }
        if (details) {
          call.status = 'awaiting-approval'
          this.upsertTool(turn, call)
          allowed = await this.requestApproval(turn, call, details, signal)
        }
      }
      if (allowed !== null) {
        if (!allowed) {
          call.status = 'denied'
          call.summary = 'Not approved'
          this.upsertTool(turn, call)
          return { text: 'The user did not approve this action. Do not retry it unless they ask you to.', isError: true }
        }
        if (shown !== null && spec.fingerprint?.(input) !== shown) {
          call.status = 'error'
          call.summary = 'Changed before it ran'
          this.upsertTool(turn, call)
          return { text: 'What the approval card showed changed before the user allowed it, so nothing was done. Read the current state and ask again.', isError: true }
        }
        call.status = 'running'
      }
      if (this.stopped(turn, signal)) return { text: STOPPED_TOOL, isError: true }
      this.upsertTool(turn, call)
      ran = true
      turn.inflight.add(call.id)
      const result = await spec.run(input, { conversationId: turn.conversation.id, signal })
      call.status = 'done'
      call.summary = summarize(result)
      if (name === 'web_search') this.rememberSearched(turn.conversation.id, resultAddresses(result))
      this.upsertTool(turn, call)
      return { text: stringifyResult(result) }
    } catch (error) {
      const message = error instanceof AssistantToolError || error instanceof Error ? error.message : 'The tool failed.'
      call.status = 'error'
      call.summary = message
      this.upsertTool(turn, call)
      return { text: message, isError: true }
    } finally {
      turn.inflight.delete(call.id)
      if (slotTaken && !ran) turn.callsPerTool.set(name, Math.max(0, (turn.callsPerTool.get(name) ?? 1) - 1))
      turn.busy -= 1
      turn.lastActivity = Date.now()
      if (this.turns.get(turn.conversation.id) === turn) {
        try { this.store.save(turn.conversation) } catch { /* saved again when the turn ends */ }
      } else if (this.lateCalls.delete(call.id)) {
        // The reply ended while this ran: never save its old copy of the chat (BUG-077).
        this.saveLateCall(turn.conversation.id, turn.message.id, call)
      }
    }
  }

  /**
   * A call that finished after its reply ended: its row is updated in the newest copy of the chat,
   * which a reply now running in it saves later, and a deleted chat stays deleted (BUG-077).
   */
  private saveLateCall(conversationId: string, messageId: string, call: AssistantToolCall): void {
    const active = this.turns.get(conversationId)
    const conversation = active?.conversation ?? this.unsaved.get(conversationId) ?? this.store.get(conversationId)
    const tool = conversation?.messages.find((message) => message.id === messageId)?.parts.find((part) => part.tool?.id === call.id)?.tool
    if (!conversation || !tool) return
    tool.status = call.status
    tool.summary = call.summary
    if (!active) this.saveFinished(conversation)
  }
}
