/**
 * Run: bun test src/memdir/memoryReminder.test.ts
 */
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import {
  isMemoryReminderDue,
  MEMORY_REMINDER,
  memoryReminderState,
} from './memoryReminder.js'
import { getAutoMemPath } from './paths.js'

const call = (name = 'Bash', input: object = {}) =>
  ({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }, { type: 'tool_use', name, input }] } }) as never
const calls = (count: number) => Array.from({ length: count }, () => call())
const saved = (name: string) => call(name, { file_path: join(getAutoMemPath(), 'a-note.md') })
const reminder = { type: 'attachment', attachment: { type: 'memory_reminder', text: MEMORY_REMINDER } } as never
const summary = (memoryReminder?: object) =>
  ({ type: 'user', isCompactSummary: true, message: { content: 's' }, ...(memoryReminder && { carriedOver: { memoryReminder } }) }) as never

describe('the reminder to save a memory', () => {
  test('comes with the first message after a big job, or in a long one', () => {
    expect([19, 20].map(count => isMemoryReminderDue(calls(count), true))).toEqual([false, true])
    expect([20, 59, 60].map(count => isMemoryReminderDue(calls(count), false))).toEqual([false, false, true])
    expect(isMemoryReminderDue([], true)).toBe(false)
  })

  test('starts again after a saved memory, whether written or edited', () => {
    for (const name of ['Write', 'Edit']) {
      expect(memoryReminderState([...calls(30), saved(name), ...calls(3)])).toEqual({ calls: 3, reminders: 0 })
    }
    // A file of the project, and a memory that was only read.
    const others = [call('Write', { file_path: join(process.cwd(), 'memory', 'a.md') }), saved('Read'), call('Write', {})]
    expect(memoryReminderState(others)).toEqual({ calls: 3, reminders: 0 })
  })

  test('comes ever more rarely while nothing is saved', () => {
    const messages: never[] = []
    const given: number[] = []
    for (let count = 1; count <= 1_000; count++) {
      messages.push(call())
      if (!isMemoryReminderDue(messages, false)) continue
      messages.push(reminder)
      given.push(count)
    }
    expect(given).toEqual([60, 180, 420, 900])
  })

  test('counts on over a summary, and from nothing after one without a count', () => {
    const before = [...calls(60), reminder, ...calls(25)]
    const carried = memoryReminderState(before)
    expect(carried).toEqual({ calls: 25, reminders: 1 })
    expect(memoryReminderState([summary(carried), ...calls(5)])).toEqual({ calls: 30, reminders: 1 })
    // The messages kept in front of a summary are part of its count.
    expect(memoryReminderState([...calls(7), summary(carried), ...calls(5)])).toEqual({ calls: 30, reminders: 1 })
    expect(memoryReminderState([...calls(7), summary(), ...calls(5)])).toEqual({ calls: 5, reminders: 0 })
  })

  test('is the same after the conversation was saved and read back', () => {
    const messages = [summary({ calls: 12, reminders: 1 }), ...calls(5), reminder, ...calls(4)]
    expect(memoryReminderState(JSON.parse(JSON.stringify(messages)))).toEqual(memoryReminderState(messages))
  })

  test('is short, and names nothing that only some providers or systems have', () => {
    expect(MEMORY_REMINDER.length).toBeLessThan(640)
    expect(MEMORY_REMINDER).not.toMatch(/Write|Edit|Bash|MEMORY\.md|[\\/]/)
  })
})
