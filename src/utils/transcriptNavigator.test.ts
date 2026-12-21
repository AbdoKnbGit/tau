import { describe, expect, test } from 'bun:test'
import type { Message } from '../types/message.js'
import {
  createAssistantMessage,
  createCompactBoundaryMessage,
  createProgressMessage,
  createSystemMessage,
  createUserMessage,
} from './messages.js'
import {
  buildNavigatorItems,
  buildNavigatorTurns,
  promptDisplayText,
} from './transcriptNavigator.js'

function toolUse(id: string, name: string, input: Record<string, unknown>) {
  return createAssistantMessage({
    content: [{ type: 'tool_use', id, name, input }] as never,
  })
}

function toolResult(id: string, toolUseResult: unknown, isError = false) {
  return createUserMessage({
    content: [
      { type: 'tool_result', tool_use_id: id, content: 'ok', is_error: isError },
    ],
    toolUseResult,
  })
}

const editResult = {
  filePath: '/p/a.ts',
  structuredPatch: [
    {
      oldStart: 1,
      oldLines: 2,
      newStart: 1,
      newLines: 3,
      lines: [' keep', '-old', '+new', '+more'],
    },
  ],
}
const createResult = {
  type: 'create',
  filePath: '/p/b.ts',
  content: 'one\ntwo\nthree',
  structuredPatch: [],
}

function conversation(): Message[] {
  return [
    createUserMessage({ content: 'fix the login bug' }),
    createAssistantMessage({
      content: [{ type: 'thinking', thinking: 'look\nat\nauth', signature: 's' }] as never,
    }),
    toolUse('t1', 'Edit', { file_path: '/p/a.ts', old_string: 'old', new_string: 'new' }),
    toolResult('t1', editResult),
    toolUse('t2', 'Write', { file_path: '/p/b.ts', content: 'one\ntwo\nthree' }),
    toolResult('t2', createResult),
    toolUse('t3', 'Bash', { command: 'npm test' }),
    toolResult('t3', { stdout: 'fail' }, true),
    createAssistantMessage({ content: 'Fixed it.\nTests still fail.' }),
    createUserMessage({ content: 'now add a test' }),
    createAssistantMessage({ content: 'Done.' }),
  ]
}

describe('buildNavigatorTurns', () => {
  test('splits at the messages you sent, not at tool results', () => {
    const turns = buildNavigatorTurns(conversation())
    expect(turns.map(t => t.title)).toEqual(['fix the login bug', 'now add a test'])
    expect(turns.map(t => t.number)).toEqual([1, 2])
    expect(turns[0]!.messages.length).toBe(8)
    expect(turns[1]!.messages.length).toBe(1)
  })

  test('counts file changes the way /diff does', () => {
    const [first, second] = buildNavigatorTurns(conversation())
    // a.ts: +2 -1; b.ts created with 3 lines. The failed Bash adds nothing.
    expect(first!.changes).toEqual({ files: 2, added: 5, removed: 1 })
    expect(second!.changes).toEqual({ files: 0, added: 0, removed: 0 })
  })

  test('a task notification stays inside the turn it arrived in', () => {
    const messages = [
      createUserMessage({ content: 'start a helper' }),
      createAssistantMessage({ content: 'Started.' }),
      createUserMessage({
        content: '<task-notification><summary>Agent "helper" completed</summary></task-notification>',
      }),
      createAssistantMessage({ content: 'Noted.' }),
    ]
    const turns = buildNavigatorTurns(messages)
    expect(turns).toHaveLength(1)
    const items = buildNavigatorItems(turns[0]!)
    expect(items.map(i => i.kind)).toEqual(['prompt', 'text', 'notice', 'text'])
    const notice = items[2]!
    expect(notice.kind === 'notice' && notice.text).toBe('Agent "helper" completed')
  })

  test('a compaction leaves a summary turn and marks the turn after it', () => {
    const messages = [
      createUserMessage({ content: 'old work' }),
      createAssistantMessage({ content: 'Old answer.' }),
      createCompactBoundaryMessage('manual', 1000),
      createUserMessage({ content: 'This session is being continued...', isCompactSummary: true }),
      createUserMessage({ content: 'new work' }),
      createAssistantMessage({ content: 'New answer.' }),
    ]
    const turns = buildNavigatorTurns(messages)
    expect(turns.map(t => [t.kind, t.title, t.compactedBefore])).toEqual([
      ['prompt', 'old work', false],
      ['summary', 'Summary of the earlier conversation', true],
      ['prompt', 'new work', false],
    ])
  })

  test('messages before the first prompt belong to no turn', () => {
    const turns = buildNavigatorTurns([
      createSystemMessage('Welcome', 'info'),
      createUserMessage({ content: 'hello' }),
    ])
    expect(turns).toHaveLength(1)
    expect(turns[0]!.messages).toHaveLength(0)
  })

  test('an empty conversation has no turns', () => {
    expect(buildNavigatorTurns([])).toEqual([])
  })
})

describe('buildNavigatorItems', () => {
  test('lists the turn in order, each tool call with its result and change', () => {
    const [turn] = buildNavigatorTurns(conversation())
    const items = buildNavigatorItems(turn!)
    expect(items.map(i => i.kind)).toEqual(['prompt', 'thinking', 'tool', 'tool', 'tool', 'text'])
    const [, thinking, edit, write, bash, text] = items
    expect(thinking!.kind === 'thinking' && thinking!.lines).toBe(3)
    if (edit!.kind !== 'tool' || write!.kind !== 'tool' || bash!.kind !== 'tool') throw new Error('tools')
    expect(edit!.change).toMatchObject({ filePath: '/p/a.ts', added: 2, removed: 1 })
    expect(edit!.messages).toHaveLength(2)
    expect(write!.change).toMatchObject({ filePath: '/p/b.ts', added: 3, removed: 0, isNewFile: true })
    expect(write!.change!.hunks[0]!.lines).toEqual(['+one', '+two', '+three'])
    expect(bash!.isError).toBe(true)
    expect(bash!.change).toBeNull()
    expect(text!.kind === 'text' && [text!.preview, text!.lines]).toEqual(['Fixed it.', 2])
  })

  test('an unanswered tool call is listed as unresolved', () => {
    const [turn] = buildNavigatorTurns([
      createUserMessage({ content: 'go' }),
      toolUse('t9', 'Bash', { command: 'sleep 5' }),
    ])
    const tool = buildNavigatorItems(turn!)[1]!
    expect(tool.kind === 'tool' && [tool.isResolved, tool.messages.length]).toEqual([false, 1])
  })

  test('progress goes with its tool call', () => {
    const [turn] = buildNavigatorTurns([
      createUserMessage({ content: 'go' }),
      toolUse('a1', 'Agent', { description: 'x', prompt: 'y' }),
      createProgressMessage({ toolUseID: 'p1', parentToolUseID: 'a1', data: { type: 'agent_progress' } as never }),
      toolResult('a1', { status: 'completed' }),
    ])
    const tool = buildNavigatorItems(turn!)[1]!
    expect(tool.kind === 'tool' && tool.messages.map(m => m.type)).toEqual(['assistant', 'user', 'progress'])
  })

  test('empty thinking and blank text are left out; errors and warnings show', () => {
    const [turn] = buildNavigatorTurns([
      createUserMessage({ content: 'go' }),
      createAssistantMessage({ content: [{ type: 'thinking', thinking: '  ', signature: 's' }] as never }),
      createAssistantMessage({ content: [{ type: 'redacted_thinking', data: 'x' }] as never }),
      createAssistantMessage({ content: '(no content)' }),
      createSystemMessage('API error: overloaded', 'error'),
      createSystemMessage('just info', 'info'),
    ])
    const items = buildNavigatorItems(turn!)
    expect(items.map(i => i.kind)).toEqual(['prompt', 'thinking', 'notice'])
    expect(items[1]!.kind === 'thinking' && items[1]!.redacted).toBe(true)
  })
})

describe('promptDisplayText', () => {
  test('shows shell input, commands and text the way /rewind does', () => {
    expect(promptDisplayText(createUserMessage({ content: '<bash-input>git status</bash-input>' }))).toBe('! git status')
    expect(
      promptDisplayText(
        createUserMessage({
          content: '<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>src</command-args>',
        }),
      ),
    ).toBe('/review src')
    expect(promptDisplayText(createUserMessage({ content: '  first line\nsecond' }))).toBe('first line')
  })

  test('an image-only message still has a title', () => {
    const message = createUserMessage({
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }],
    })
    expect(promptDisplayText(message)).toBe('(image)')
  })
})
