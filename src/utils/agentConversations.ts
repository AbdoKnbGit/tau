/**
 * The subagents a conversation started, read from the conversation itself.
 *
 * The screens that open a subagent's conversation (/tasks, a click on an
 * Agent result) need every agent the conversation started, including the
 * finished ones the task registry has already let go. This module reads
 * messages only: nothing here reaches a model request.
 */
import {
  STATUS_TAG,
  TASK_ID_TAG,
  TASK_NOTIFICATION_TAG,
} from '../constants/xml.js'
import {
  AGENT_TOOL_NAME,
  LEGACY_AGENT_TOOL_NAME,
} from '../tools/AgentTool/constants.js'

export type ConversationAgentStatus = 'completed' | 'failed' | 'killed'

export type ConversationAgent = {
  agentId: string
  /** The Agent tool call that started it. */
  toolUseId: string
  description: string
  /** The prompt it was delegated. */
  prompt: string
  agentType?: string
  /** The name it was spawned with, if any. */
  name?: string
  startTime: number
  endTime?: number
  status: ConversationAgentStatus
  /** The finished run, when the conversation waited for it. */
  result?: Record<string, unknown>
}

type Block = {
  type?: unknown
  id?: unknown
  name?: unknown
  input?: unknown
  tool_use_id?: unknown
  text?: unknown
  is_error?: unknown
}

type AnyMessage = {
  type?: unknown
  timestamp?: unknown
  message?: { content?: unknown }
  toolUseResult?: unknown
  viewToolUseResult?: unknown
  attachment?: { type?: unknown; prompt?: unknown }
}

const AGENT_TOOL_NAMES = new Set<string>([AGENT_TOOL_NAME, LEGACY_AGENT_TOOL_NAME])

export function isAgentToolName(name: unknown): boolean {
  return typeof name === 'string' && AGENT_TOOL_NAMES.has(name)
}

/** The agent an Agent tool result started, or undefined for any other result. */
export function agentIdOfToolResult(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined
  const { agentId, status } = result as { agentId?: unknown; status?: unknown }
  if (typeof agentId !== 'string' || agentId === '') return undefined
  return status === 'completed' || status === 'async_launched'
    ? agentId
    : undefined
}

function blocksOf(message: AnyMessage): Block[] {
  const content = message.message?.content
  return Array.isArray(content) ? (content as Block[]) : []
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value
    .map(block =>
      block &&
      typeof block === 'object' &&
      (block as Block).type === 'text' &&
      typeof (block as Block).text === 'string'
        ? ((block as Block).text as string)
        : '',
    )
    .join('\n')
}

function timeOf(message: AnyMessage): number | undefined {
  if (typeof message.timestamp !== 'string') return undefined
  const time = Date.parse(message.timestamp)
  return Number.isFinite(time) ? time : undefined
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function between(body: string, tag: string): string | undefined {
  const open = `<${tag}>`
  const start = body.indexOf(open)
  if (start < 0) return undefined
  const end = body.indexOf(`</${tag}>`, start + open.length)
  return end < 0 ? undefined : body.slice(start + open.length, end).trim()
}

/** Reads every task notification in `body`; a later one wins. */
function readNotifications(
  body: string,
  into: Map<string, { status: ConversationAgentStatus; time?: number }>,
  time: number | undefined,
): void {
  const open = `<${TASK_NOTIFICATION_TAG}>`
  const close = `</${TASK_NOTIFICATION_TAG}>`
  let from = 0
  for (;;) {
    const start = body.indexOf(open, from)
    if (start < 0) return
    const end = body.indexOf(close, start + open.length)
    const notification = body.slice(start + open.length, end < 0 ? undefined : end)
    const id = between(notification, TASK_ID_TAG)
    const status = between(notification, STATUS_TAG)
    if (id && (status === 'completed' || status === 'failed' || status === 'killed')) {
      into.set(id, { status, time })
    }
    if (end < 0) return
    from = end + close.length
  }
}

/**
 * Every agent an Agent tool call in `messages` started, in the order they
 * started. A foreground run is `completed` with its result; a background run
 * takes the status of its latest task notification, and counts as stopped
 * when none arrived (the session ended while it ran).
 */
export function listConversationAgents(
  messages: readonly unknown[],
): ConversationAgent[] {
  const calls = new Map<string, { input: Record<string, unknown>; time?: number }>()
  const agents = new Map<string, ConversationAgent>()
  const notified = new Map<string, { status: ConversationAgentStatus; time?: number }>()

  for (const raw of messages) {
    if (!raw || typeof raw !== 'object') continue
    const message = raw as AnyMessage
    if (message.type === 'assistant') {
      for (const block of blocksOf(message)) {
        if (
          block.type === 'tool_use' &&
          typeof block.id === 'string' &&
          isAgentToolName(block.name) &&
          block.input &&
          typeof block.input === 'object'
        ) {
          calls.set(block.id, {
            input: block.input as Record<string, unknown>,
            time: timeOf(message),
          })
        }
      }
      continue
    }
    if (message.type === 'attachment') {
      if (message.attachment?.type === 'queued_command') {
        readNotifications(textOf(message.attachment.prompt), notified, timeOf(message))
      }
      continue
    }
    if (message.type !== 'user') continue
    const content = message.message?.content
    if (typeof content === 'string') {
      readNotifications(content, notified, timeOf(message))
      continue
    }
    for (const block of blocksOf(message)) {
      if (block.type === 'text' && typeof block.text === 'string') {
        readNotifications(block.text, notified, timeOf(message))
        continue
      }
      if (
        block.type !== 'tool_result' ||
        typeof block.tool_use_id !== 'string' ||
        block.is_error === true
      ) {
        continue
      }
      const call = calls.get(block.tool_use_id)
      const agentId = agentIdOfToolResult(message.toolUseResult)
      if (!call || !agentId) continue
      const result = message.toolUseResult as Record<string, unknown>
      const completed = result.status === 'completed'
      const name = text(call.input.name)?.trim()
      agents.set(agentId, {
        agentId,
        toolUseId: block.tool_use_id,
        description: text(call.input.description) ?? text(result.description) ?? '',
        prompt: text(call.input.prompt) ?? text(result.prompt) ?? '',
        agentType: text(result.agentType) ?? text(call.input.subagent_type),
        ...(name ? { name } : {}),
        startTime: call.time ?? timeOf(message) ?? 0,
        ...(completed ? { endTime: timeOf(message), result } : {}),
        status: completed ? 'completed' : 'killed',
      })
    }
  }

  for (const [agentId, agent] of agents) {
    const latest = notified.get(agentId)
    if (!latest) continue
    agent.status = latest.status
    if (latest.time !== undefined) agent.endTime = latest.time
  }
  return [...agents.values()]
}

/**
 * What a running subagent is doing now, for the spinner line of its view: its
 * latest unfinished tool call ("+N more" when several run), else "Working"
 * while it waits on the model; and since when.
 */
export function currentAgentStep(
  messages: readonly unknown[],
  inProgressToolUseIDs: ReadonlySet<string>,
  describe: (toolName: string, input: unknown) => string | undefined,
  fallbackSince: number,
): { activity: string; since: number } {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as AnyMessage | undefined
    if (!message || message.type !== 'assistant') continue
    const running = blocksOf(message).filter(
      block =>
        block.type === 'tool_use' &&
        typeof block.id === 'string' &&
        inProgressToolUseIDs.has(block.id),
    )
    const latest = running.at(-1)
    if (!latest) break
    const name = typeof latest.name === 'string' ? latest.name : 'tool'
    const activity = describe(name, latest.input) || name
    return {
      activity: running.length > 1 ? `${activity} (+${running.length - 1} more)` : activity,
      since: timeOf(message) ?? fallbackSince,
    }
  }
  const last = messages.at(-1) as AnyMessage | undefined
  return {
    activity: 'Working',
    since: (last && timeOf(last)) ?? fallbackSince,
  }
}

/** The name a viewed agent goes by: its spawn name, else its type. */
export function agentViewName(
  agent: { agentId: string; agentType?: string },
  nameRegistry?: ReadonlyMap<string, string>,
): string {
  if (nameRegistry) {
    for (const [name, agentId] of nameRegistry) {
      if (agentId === agent.agentId) return name
    }
  }
  return agent.agentType || 'agent'
}

/**
 * A subagent's messages as the turn-by-turn changes reader should see them:
 * only file changes the agent's own tools recorded (viewToolUseResult) count.
 * A result that still has a toolUseResult was not made by the agent's tools
 * (a fork's copy of its parent's history), so it is not attributed to it.
 */
export function agentChangeMessages<T>(messages: readonly T[]): T[] {
  return messages.map(message => {
    const m = message as AnyMessage | undefined
    if (
      !m ||
      m.type !== 'user' ||
      (m.toolUseResult === undefined && m.viewToolUseResult === undefined)
    ) {
      return message
    }
    return { ...m, toolUseResult: m.viewToolUseResult } as T
  })
}

const viewCopies = new WeakMap<object, object>()

/**
 * A subagent's file-changing tool results are stored without `toolUseResult`
 * (request code treats that field as meaningful) and with the same value in
 * `viewToolUseResult` instead. For display only, hand renderers a copy that
 * has it back. Copies are cached, so a message keeps its identity across
 * renders; the array is returned as is when nothing needs a copy.
 */
export function withViewToolResults<T>(messages: readonly T[]): readonly T[] {
  const needsCopy = (message: unknown): boolean => {
    const m = message as AnyMessage | undefined
    return !!m && m.viewToolUseResult !== undefined && m.toolUseResult === undefined
  }
  if (!messages.some(needsCopy)) return messages
  return messages.map(message => {
    if (!needsCopy(message)) return message
    const original = message as unknown as object
    let copy = viewCopies.get(original)
    if (!copy) {
      copy = {
        ...(original as AnyMessage),
        toolUseResult: (original as AnyMessage).viewToolUseResult,
      }
      viewCopies.set(original, copy)
    }
    return copy as T
  })
}
