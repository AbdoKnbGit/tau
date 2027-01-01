import {
  BASH_INPUT_TAG,
  BASH_STDERR_TAG,
  BASH_STDOUT_TAG,
  CHANNEL_MESSAGE_TAG,
  CHANNEL_TAG,
  COMMAND_ARGS_TAG,
  COMMAND_MESSAGE_TAG,
  COMMAND_NAME_TAG,
  CROSS_SESSION_MESSAGE_TAG,
  FORK_BOILERPLATE_TAG,
  LOCAL_COMMAND_CAVEAT_TAG,
  LOCAL_COMMAND_STDERR_TAG,
  LOCAL_COMMAND_STDOUT_TAG,
  TASK_NOTIFICATION_TAG,
  TEAMMATE_MESSAGE_TAG,
  TICK_TAG,
} from '../../constants/xml.js'
import type { Message, MessageOrigin } from '../../types/message.js'
import { stripIdeContextTags } from '../../utils/displayTags.js'
import {
  extractTag,
  extractTextContent,
  MEMORY_CORRECTION_HINT,
  REJECT_MESSAGE_WITH_REASON_PREFIX,
  SUBAGENT_REJECT_MESSAGE_WITH_REASON_PREFIX,
  SYNTHETIC_MESSAGES,
} from '../../utils/messages.js'

// A wish said in passing is the first thing a summary loses. So the user's
// messages are not left to the model, which would also have to write them all
// out again: they are taken from the conversation, put into the summary word
// for word, and kept beside it for the summary after that.

/** The messages of a summary cost at most about 4,000 tokens, fewer in a small window. */
const MAX_BYTES = 16_000
const MAX_WINDOW_SHARE = 0.03
const BYTES_PER_TOKEN = 4
/** What every message may have, and what a long one may have while there is room. */
const MESSAGE_BYTES = 2_000
const LONG_MESSAGE_BYTES = 8_000
const MAX_QUESTION_LENGTH = 200

/** A message as it was written, or both ends of a long one. */
type KeptMessage = string | { start: string; leftOut: number; end: string }

export type UserMessages = {
  /** Oldest first. */
  messages: KeptMessage[]
  /** How many more there were before these. */
  older: number
}

/** Text in the place of a user message that the user did not write. */
const NOT_WRITTEN = new RegExp(
  `^<(?:${[
    BASH_INPUT_TAG,
    BASH_STDERR_TAG,
    BASH_STDOUT_TAG,
    CHANNEL_MESSAGE_TAG,
    CHANNEL_TAG,
    CROSS_SESSION_MESSAGE_TAG,
    LOCAL_COMMAND_CAVEAT_TAG,
    LOCAL_COMMAND_STDERR_TAG,
    LOCAL_COMMAND_STDOUT_TAG,
    TASK_NOTIFICATION_TAG,
    TEAMMATE_MESSAGE_TAG,
    TICK_TAG,
    'system-reminder',
  ].join('|')})[\\s>]`,
)
const FORK_BOILERPLATE = new RegExp(
  `^<${FORK_BOILERPLATE_TAG}>[^]*?</${FORK_BOILERPLATE_TAG}>\\s*`,
)

const SECTION = /^(([ \t]*)(?:#+[ \t]*)?)\**6\.[ \t]*\**All user messages\b.*$/im
const nextSection = (indentation: string): RegExp =>
  new RegExp(
    `^${indentation}(?:#+[ \\t]*)?\\**\\d+\\.[ \\t]*\\**(?:Pending Tasks|Current Work|Work Completed|Optional Next Step|Context for Continuing Work)\\b`,
    'im',
  )

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  return Array.isArray(content) ? extractTextContent(content, '\n') : ''
}

function isFromUser(origin: MessageOrigin | undefined, isMeta?: boolean): boolean {
  // What the main agent tells a subagent is the word of its user.
  if (origin?.kind === 'coordinator') return true
  return !isMeta && (!origin || origin.kind === 'human' || origin.kind === 'peer')
}

function typed(raw: string): string[] {
  const text = stripIdeContextTags(raw).replace(FORK_BOILERPLATE, '').trim()
  if (!text || NOT_WRITTEN.test(text) || SYNTHETIC_MESSAGES.has(text)) return []
  const isLocal = text.startsWith(`<${COMMAND_NAME_TAG}>`)
  if (!isLocal && !text.startsWith(`<${COMMAND_MESSAGE_TAG}>`)) return [text]
  const name = extractTag(text, COMMAND_NAME_TAG) ?? ''
  const args = (extractTag(text, COMMAND_ARGS_TAG) ?? '').trim()
  // "/model x" only sets something in Tau, "/goal fix the tests" asks for it.
  if (isLocal && !/\s/.test(args)) return []
  return [`/${name.replace(/^\//, '')} ${args}`.trim()]
}

/** What the user said in a dialog: why a tool call was refused, or an answer. */
function saidInResult(content: unknown, result: unknown): string[] {
  const text = textOf(content)
  for (const prefix of [
    REJECT_MESSAGE_WITH_REASON_PREFIX,
    SUBAGENT_REJECT_MESSAGE_WITH_REASON_PREFIX,
  ]) {
    if (!text.startsWith(prefix)) continue
    const reason = text.slice(prefix.length).replace(MEMORY_CORRECTION_HINT, '').trim()
    return reason ? [`(refusing a tool call) ${reason}`] : []
  }
  const { questions, answers, annotations, autoAnsweredQuestions } = (
    result && typeof result === 'object' ? result : {}
  ) as {
    questions?: unknown
    answers?: Record<string, unknown>
    annotations?: Record<string, { notes?: string } | undefined>
    autoAnsweredQuestions?: string[]
  }
  if (!Array.isArray(questions) || !answers || typeof answers !== 'object') return []
  return Object.entries(answers).flatMap(([question, answer]) => {
    if (typeof answer !== 'string' || autoAnsweredQuestions?.includes(question)) return []
    const notes = annotations?.[question]?.notes?.trim()
    const asked =
      question.length > MAX_QUESTION_LENGTH
        ? `${question.slice(0, MAX_QUESTION_LENGTH)}…`
        : question
    return [`(answering "${asked}") ${answer}${notes ? `. ${notes}` : ''}`]
  })
}

function writtenIn(message: Message): string[] {
  if (message.type === 'system') {
    return message.subtype === 'local_command' ? typed(textOf(message.content)) : []
  }
  if (message.type === 'attachment') {
    // Sent while the model was working.
    const { attachment } = message
    return attachment.type === 'queued_command' &&
      attachment.commandMode !== 'task-notification' &&
      isFromUser(attachment.origin, attachment.isMeta)
      ? typed(textOf(attachment.prompt))
      : []
  }
  if (
    message.type !== 'user' ||
    message.isVirtual ||
    message.isVisibleInTranscriptOnly ||
    // An approved plan, which has its own place after a summary.
    message.planContent !== undefined ||
    !isFromUser(message.origin, message.isMeta)
  ) {
    return []
  }
  const { content } = message.message
  const said = Array.isArray(content)
    ? content.flatMap(block =>
        block.type === 'tool_result'
          ? saidInResult(block.content, message.toolUseResult)
          : [],
      )
    : []
  return [...said, ...typed(textOf(content))]
}

/** Whether the user said something here, also in a dialog or while the model worked. */
export function isWrittenByUser(message: Message): boolean {
  return writtenIn(message).length > 0
}

function sectionOf(
  summary: string,
): { from: number; prefix: string; start: number; end: number } | undefined {
  // The model thinks before the summary, sometimes under the same headings.
  const offset = Math.max(0, summary.lastIndexOf('<summary>'))
  const heading = SECTION.exec(summary.slice(offset))
  if (!heading) return undefined
  const from = offset + heading.index
  const start = from + heading[0].length
  const rest = summary.slice(start)
  // A message can have such a line too, but further in than the headings.
  const next =
    nextSection(heading[2]!).exec(rest) ?? nextSection('[ \\t]*').exec(rest)
  return { from, prefix: heading[1]!, start, end: next ? start + next.index : start }
}

/** The messages in a summary that has nothing beside it: the model listed them. */
function listedIn(summary: string): string[] {
  const section = sectionOf(summary)
  const list = section ? summary.slice(section.start, section.end) : ''
  const bullet = /^([ \t]*)(?:[-*•]|\d+[.)])[ \t]+/m.exec(list)
  return (
    bullet
      ? list
          .split(new RegExp(`^${bullet[1]}(?:[-*•]|\\d+[.)])[ \\t]+`, 'm'))
          .slice(1)
          .map(item =>
            item.replace(new RegExp(`\\n[ \\t]{1,${bullet[0].length}}`, 'g'), '\n'),
          )
      : [list]
  )
    .map(item => item.trim())
    .filter(Boolean)
}

/** What the user wrote in `messages`, also before a summary among them. */
export function collectUserMessages(messages: readonly Message[]): UserMessages {
  const found = new Map<string, KeptMessage>()
  let older = 0
  const add = (message: KeptMessage): void => {
    // Sent again, it stands where it was sent last.
    const key = JSON.stringify(message)
    found.delete(key)
    found.set(key, message)
  }
  for (const message of messages) {
    if (message.type === 'user' && message.isCompactSummary) {
      const kept: UserMessages | undefined = message.carriedOver?.userMessages
      older += kept?.older ?? 0
      ;(kept?.messages ?? listedIn(textOf(message.message.content))).forEach(add)
    } else {
      writtenIn(message).forEach(add)
    }
  }
  return { messages: [...found.values()], older }
}

function bytesOf(message: KeptMessage): number {
  return typeof message === 'string'
    ? Buffer.byteLength(message)
    : Buffer.byteLength(message.start) + Buffer.byteLength(message.end)
}

function startOf(text: string, bytes: number): string {
  const buffer = Buffer.from(text)
  let end = Math.min(bytes, buffer.length)
  // Not in the middle of a character.
  while (end < buffer.length && (buffer[end]! & 0xc0) === 0x80) end--
  return buffer.toString('utf8', 0, end).trimEnd()
}

function endOf(text: string, bytes: number): string {
  const buffer = Buffer.from(text)
  let start = Math.max(0, buffer.length - bytes)
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++
  return buffer.toString('utf8', start).trimStart()
}

function shorten(message: KeptMessage, bytes: number): KeptMessage {
  if (bytesOf(message) <= bytes) return message
  const endBytes = Math.floor(bytes * 0.4)
  const whole = typeof message === 'string'
  const start = startOf(whole ? message : message.start, bytes - endBytes)
  const end = endOf(whole ? message : message.end, endBytes)
  const length = whole
    ? message.length
    : message.start.length + message.leftOut + message.end.length
  return { start, leftOut: length - start.length - end.length, end }
}

/**
 * The newest messages there is room for. First each gets its share, then the
 * long ones get what is left, so that one pasted log cannot push out the rest.
 */
export function fitUserMessages(
  { messages, older }: UserMessages,
  contextWindow: number,
): UserMessages {
  let room = Math.floor(
    Math.min(MAX_BYTES, contextWindow * BYTES_PER_TOKEN * MAX_WINDOW_SHARE),
  )
  const share = Math.min(MESSAGE_BYTES, Math.floor(room / 4))
  const sizes: number[] = []
  let first = messages.length
  while (first > 0 && room > 0) {
    const size = Math.min(bytesOf(messages[first - 1]!), share)
    if (size > room) break
    room -= size
    sizes[--first] = size
  }
  for (let index = messages.length - 1; index >= first; index--) {
    const wanted = Math.min(bytesOf(messages[index]!), LONG_MESSAGE_BYTES)
    const more = Math.min(wanted - sizes[index]!, room)
    sizes[index]! += more
    room -= more
  }
  return {
    messages: messages
      .slice(first)
      .map((message, index) => shorten(message, sizes[first + index]!)),
    older: older + first,
  }
}

/** `summary` with the messages in the place the model left for them. */
export function withUserMessages(
  summary: string,
  { messages, older }: UserMessages,
): string {
  const list = messages.map(message => {
    const text =
      typeof message === 'string'
        ? message
        : `${message.start}\n[… ${message.leftOut} characters left out …]\n${message.end}`
    return `- ${text.replace(/\r?\n/g, '\n  ')}`
  })
  if (older > 0) {
    list.unshift(`- [${older} older ${older === 1 ? 'message is' : 'messages are'} only in the transcript]`)
  }
  const text = list.length
    ? `6. All user messages, word for word, oldest first:\n(A record. The other sections say what is done and what is open.)\n${list.join('\n')}`
    : '6. All user messages:\n(They are in the messages that follow.)'
  const section = sectionOf(summary)
  return section
    ? `${summary.slice(0, section.from)}${section.prefix}${text}\n\n${summary.slice(section.end).trimStart()}`
    : `${summary}\n\n${text}`
}
