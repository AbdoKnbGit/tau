// What the Ctrl+O navigator lists: the conversation split into turns at the
// messages you sent (the same ones /rewind lists), and each turn split into
// the things that happened in it. Pure functions over the transcript; nothing
// here is sent anywhere.
import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import { selectableUserMessagesFilter } from '../components/MessageSelector.js'
import {
  BASH_INPUT_TAG,
  COMMAND_MESSAGE_TAG,
  SUMMARY_TAG,
  TASK_NOTIFICATION_TAG,
} from '../constants/xml.js'
import { type FileEditChange, fileEditOfToolResult } from '../hooks/useTurnDiffs.js'
import type { Message, NormalizedMessage } from '../types/message.js'
import { stripDisplayTags } from './displayTags.js'
import {
  extractTag,
  isCompactBoundaryMessage,
  normalizeMessages,
} from './messages.js'

export type NavigatorTurn = {
  /** 1-based, as listed. */
  number: number
  /** A message you sent, or the summary left by a compaction. */
  kind: 'prompt' | 'summary'
  /** One line for the list. */
  title: string
  /** The message that starts the turn. */
  start: Message
  /** The rest of the turn, in order, up to the next turn. */
  messages: Message[]
  /** File changes made with edit tools, counted the way /diff counts them. */
  changes: { files: number; added: number; removed: number }
  /** The conversation was compacted just before this turn. */
  compactedBefore: boolean
}

export type NavigatorItem =
  | { kind: 'prompt'; key: string; messages: Message[]; title: string; images: number }
  | { kind: 'thinking'; key: string; messages: Message[]; lines: number; redacted: boolean }
  | { kind: 'text'; key: string; messages: Message[]; preview: string; lines: number }
  | {
      kind: 'tool'
      key: string
      messages: Message[]
      toolUse: ToolUseBlock
      isError: boolean
      isResolved: boolean
      change: FileEditChange | null
    }
  | { kind: 'notice'; key: string; messages: Message[]; text: string }

/** The prompt as the chat and /rewind show it: `! cmd` for shell input,
 *  `/name args` for commands, the text otherwise. One line. */
export function promptDisplayText(message: Message): string {
  if (message.type !== 'user') return ''
  const content = message.message.content
  const last = typeof content === 'string' ? null : content[content.length - 1]
  const raw =
    message.pastedDisplayText ??
    (typeof content === 'string'
      ? content
      : last && last.type === 'text'
        ? last.text
        : '')
  const text = stripDisplayTags(raw.trim())
  const bash = text.includes(`<${BASH_INPUT_TAG}>`)
    ? extractTag(text, BASH_INPUT_TAG)
    : null
  if (bash) return oneLine(`! ${bash}`)
  const command = text.includes(`<${COMMAND_MESSAGE_TAG}>`)
    ? extractTag(text, COMMAND_MESSAGE_TAG)
    : null
  if (command) {
    if (extractTag(text, 'skill-format') === 'true') return `Skill(${command})`
    const args = extractTag(text, 'command-args')
    return oneLine(`/${command}${args ? ` ${args}` : ''}`)
  }
  const line = oneLine(text)
  return line || (countImages(message) > 0 ? '(image)' : '(empty message)')
}

/** Split a transcript into turns. Messages before the first turn (startup
 *  notices) belong to none. */
export function buildNavigatorTurns(
  messages: readonly Message[],
): NavigatorTurn[] {
  const turns: NavigatorTurn[] = []
  let current: NavigatorTurn | null = null
  let compactedSinceLastTurn = false
  for (const message of messages) {
    if (isCompactBoundaryMessage(message)) {
      compactedSinceLastTurn = true
      continue
    }
    const kind =
      message.type === 'user' && message.isCompactSummary
        ? 'summary'
        : selectableUserMessagesFilter(message)
          ? 'prompt'
          : null
    if (kind) {
      current = {
        number: turns.length + 1,
        kind,
        title:
          kind === 'summary'
            ? 'Summary of the earlier conversation'
            : promptDisplayText(message),
        start: message,
        messages: [],
        changes: { files: 0, added: 0, removed: 0 },
        compactedBefore: compactedSinceLastTurn,
      }
      compactedSinceLastTurn = false
      turns.push(current)
      continue
    }
    current?.messages.push(message)
  }
  for (const turn of turns) turn.changes = countChanges(turn.messages)
  return turns
}

/** What happened in a turn, in order: your message, thinking, text, each
 *  tool call with its result, and notices. */
export function buildNavigatorItems(turn: NavigatorTurn): NavigatorItem[] {
  const items: NavigatorItem[] = [
    {
      kind: 'prompt',
      key: `prompt:${turn.start.uuid}`,
      messages: [turn.start],
      title: turn.title,
      images: countImages(turn.start),
    },
  ]
  // Results and progress by tool call, from the raw messages: the raw user
  // message carries the tool's structured result (the edit patch).
  const resultByToolUse = new Map<string, Message>()
  const progressByToolUse = new Map<string, Message[]>()
  for (const message of turn.messages) {
    if (message.type === 'progress') {
      const parent = message.parentToolUseID
      if (typeof parent === 'string') {
        const list = progressByToolUse.get(parent) ?? []
        list.push(message)
        progressByToolUse.set(parent, list)
      }
      continue
    }
    if (message.type !== 'user' || typeof message.message.content === 'string')
      continue
    for (const block of message.message.content) {
      if (block.type === 'tool_result')
        resultByToolUse.set(block.tool_use_id, message)
    }
  }
  const normalized = normalizeMessages(turn.messages as Message[])
  normalized.forEach((message: NormalizedMessage, index: number) => {
    const key = `${message.uuid}:${index}`
    if (message.type === 'assistant') {
      const block = message.message.content[0]
      if (!block) return
      if (block.type === 'thinking') {
        if (!block.thinking.trim()) return
        items.push({
          kind: 'thinking',
          key,
          messages: [message],
          lines: lineCount(block.thinking),
          redacted: false,
        })
      } else if (block.type === 'redacted_thinking') {
        items.push({
          kind: 'thinking',
          key,
          messages: [message],
          lines: 0,
          redacted: true,
        })
      } else if (block.type === 'text') {
        const preview = oneLine(block.text)
        if (!preview || preview === '(no content)') return
        items.push({
          kind: 'text',
          key,
          messages: [message],
          preview,
          lines: lineCount(block.text),
        })
      } else if (block.type === 'tool_use') {
        const result = resultByToolUse.get(block.id)
        const resultBlock =
          result && result.type === 'user' && Array.isArray(result.message.content)
            ? result.message.content.find(
                b => b.type === 'tool_result' && b.tool_use_id === block.id,
              )
            : undefined
        const isError =
          !!resultBlock &&
          resultBlock.type === 'tool_result' &&
          resultBlock.is_error === true
        items.push({
          kind: 'tool',
          key,
          messages: [
            message,
            ...(result ? [result] : []),
            ...(progressByToolUse.get(block.id) ?? []),
          ],
          toolUse: block as ToolUseBlock,
          isError,
          isResolved: !!result,
          change:
            result && result.type === 'user' && !isError
              ? fileEditOfToolResult(result.toolUseResult)
              : null,
        })
      }
      return
    }
    if (message.type === 'user') {
      const content = message.message.content
      const text =
        typeof content === 'string'
          ? content
          : content.map(b => (b.type === 'text' ? b.text : '')).join('\n')
      if (text.includes(`<${TASK_NOTIFICATION_TAG}>`)) {
        const summary = extractTag(text, SUMMARY_TAG)
        items.push({
          kind: 'notice',
          key,
          messages: [message],
          text: oneLine(summary ?? 'A background task reported back'),
        })
      }
      return
    }
    if (
      message.type === 'system' &&
      (message.level === 'error' || message.level === 'warning') &&
      typeof message.content === 'string' &&
      message.content.trim()
    ) {
      items.push({
        kind: 'notice',
        key,
        messages: [message],
        text: oneLine(message.content),
      })
    }
  })
  return items
}

function countChanges(messages: readonly Message[]): NavigatorTurn['changes'] {
  const files = new Set<string>()
  let added = 0
  let removed = 0
  for (const message of messages) {
    if (message.type !== 'user' || !message.toolUseResult) continue
    const change = fileEditOfToolResult(message.toolUseResult)
    if (!change) continue
    files.add(change.filePath)
    added += change.added
    removed += change.removed
  }
  return { files: files.size, added, removed }
}

function countImages(message: Message): number {
  if (message.type !== 'user' || typeof message.message.content === 'string')
    return 0
  return message.message.content.filter(b => b.type === 'image').length
}

function lineCount(text: string): number {
  const trimmed = text.replace(/\s+$/, '')
  return trimmed ? trimmed.split('\n').length : 0
}

/** The first non-empty line, whitespace collapsed. */
function oneLine(text: string): string {
  for (const line of text.split('\n')) {
    const collapsed = line.replace(/\s+/g, ' ').trim()
    if (collapsed) return collapsed
  }
  return ''
}
