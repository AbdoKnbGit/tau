import { NO_CONTENT_MESSAGE } from '../../constants/messages.js'
import type { AssistantMessage, UserMessage } from '../../types/message.js'

/**
 * Claude 5 models tie each thinking block to everything before it: the system
 * prompt, the tools and the earlier messages. A resumed session or an MCP
 * server that connects late changes those, and the API then refuses the whole
 * request. Thinking from before the change never becomes valid again, and
 * thinking made after it does not depend on the old blocks. So the request is
 * sent once more without them, and they stay out of every later one.
 */
const BOUND_THINKING_ERROR = 'The block is bound to a different conversation'

/** The API asks clients to match this sentence and nothing else of the error. */
export function isBoundThinkingError(error: unknown): boolean {
  return error instanceof Error && error.message.includes(BOUND_THINKING_ERROR)
}

/** What identifies a thinking block; undefined for any other block. */
function thinkingKey(block: unknown): string | undefined {
  if (typeof block !== 'object' || block === null) return undefined
  const { type, signature, data } = block as {
    type?: string
    signature?: string
    data?: string
  }
  if (type === 'thinking') return signature ?? ''
  if (type === 'redacted_thinking') return data ?? ''
  return undefined
}

const isBlankText = (block: unknown): boolean => {
  const { type, text } = block as { type?: string; text?: string }
  return type === 'text' && !text?.trim()
}

/**
 * `content` without its thinking, or without the blocks `drops` picks. A turn
 * left with nothing to say keeps its place with the usual placeholder.
 */
export function withoutThinkingBlocks<T>(
  content: T[],
  drops: (key: string) => boolean = () => true,
): T[] {
  const kept = content.filter(block => {
    const key = thinkingKey(block)
    return key === undefined || !drops(key)
  })
  if (kept.length === content.length) return content
  return kept.every(isBlankText)
    ? [{ type: 'text', text: NO_CONTENT_MESSAGE } as T]
    : kept
}

type RequestMessage = UserMessage | AssistantMessage

export function withoutThinking(
  messages: RequestMessage[],
  drops?: (key: string) => boolean,
): RequestMessage[] {
  let changed = false
  const result = messages.map(message => {
    if (message.type !== 'assistant' || !Array.isArray(message.message.content)) {
      return message
    }
    const content = withoutThinkingBlocks(message.message.content, drops)
    if (content === message.message.content) return message
    changed = true
    return { ...message, message: { ...message.message, content } }
  })
  return changed ? result : messages
}

const refused = new Set<string>()

/** Keep the thinking in `messages` out of this request and every later one. */
export function refuseThinkingIn(messages: RequestMessage[]): void {
  for (const { type, message } of messages) {
    if (type !== 'assistant' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      const key = thinkingKey(block)
      if (key !== undefined) refused.add(key)
    }
  }
}

export function withoutRefusedThinking(
  messages: RequestMessage[],
): RequestMessage[] {
  return refused.size === 0
    ? messages
    : withoutThinking(messages, key => refused.has(key))
}
