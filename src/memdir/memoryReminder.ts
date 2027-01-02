import { FILE_EDIT_TOOL_NAME } from '../tools/FileEditTool/constants.js'
import { FILE_WRITE_TOOL_NAME } from '../tools/FileWriteTool/constants.js'
import type { Message } from '../types/message.js'
import { isLearnedFile, isLearning, LEARNED_REMINDER } from './learned.js'
import { isAutoMemPath } from './paths.js'

// The memory instructions stand at the front of a conversation, far from the
// end of a long job. One sentence there brings them back. It is added at the
// end, like a message, so nothing that was sent before it changes, and it asks
// for the memory together with other tool calls where there are any, because a
// step of its own reads the whole conversation again.

/** The job is over: the user writes again. */
const CALLS_BEFORE_A_MESSAGE = 20
/** The job goes on: before a summary takes the details away. */
const CALLS_WITHIN_A_JOB = 60

export const MEMORY_REMINDER =
  'Many tool calls have passed since a memory was last saved. Before you go on, look back: did the user correct you or say how they want something done, was a decision made for a reason, did a trap cost time? What a later conversation would need and could not find in the code, in git or in a memory belongs in a memory: save it now, together with your next tool calls, or alone if you need none. If there is nothing like that, save nothing. Do not mention this reminder.'

export const memoryReminder = (): string =>
  isLearning() ? MEMORY_REMINDER + LEARNED_REMINDER : MEMORY_REMINDER

/** Counted from the messages, so it is the same in a conversation opened again. */
export type MemoryReminderState = {
  /** Tool calls since a memory was saved or the reminder was given. */
  calls: number
  /** Reminders since a memory was saved. */
  reminders: number
}

function savesMemory(block: { name: string; input: unknown }): boolean {
  if (block.name !== FILE_WRITE_TOOL_NAME && block.name !== FILE_EDIT_TOOL_NAME) {
    return false
  }
  const path = (block.input as { file_path?: unknown } | null)?.file_path
  return (
    typeof path === 'string' && (isAutoMemPath(path) || isLearnedFile(path))
  )
}

export function memoryReminderState(
  messages: readonly Message[],
): MemoryReminderState {
  let state: MemoryReminderState = { calls: 0, reminders: 0 }
  for (const message of messages) {
    if (message.type === 'user' && message.isCompactSummary) {
      // It stands for all messages before it.
      state = { calls: 0, reminders: 0, ...message.carriedOver?.memoryReminder }
    } else if (message.type === 'attachment') {
      if (message.attachment.type === 'memory_reminder') {
        state = { calls: 0, reminders: state.reminders + 1 }
      }
    } else if (
      message.type === 'assistant' &&
      Array.isArray(message.message.content)
    ) {
      for (const block of message.message.content) {
        if (block.type !== 'tool_use') continue
        state = savesMemory(block)
          ? { calls: 0, reminders: 0 }
          : { ...state, calls: state.calls + 1 }
      }
    }
  }
  return state
}

/** Every reminder that led to nothing doubles the way to the next. */
export function isMemoryReminderDue(
  messages: readonly Message[],
  withUserMessage: boolean,
): boolean {
  const { calls, reminders } = memoryReminderState(messages)
  return (
    calls >=
    (withUserMessage ? CALLS_BEFORE_A_MESSAGE : CALLS_WITHIN_A_JOB) *
      2 ** reminders
  )
}
