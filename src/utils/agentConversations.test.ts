/**
 * The agents a conversation started, read back from its messages.
 *
 * Run: bun test ./src/utils/agentConversations.test.ts
 */
import { describe, expect, test } from 'bun:test'
import {
  agentChangeMessages,
  agentIdOfToolResult,
  agentViewName,
  currentAgentStep,
  listConversationAgents,
  withViewToolResults,
} from './agentConversations.js'

const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString()

function spawn(id: string, input: Record<string, unknown>, seconds: number, name = 'Agent') {
  return {
    type: 'assistant',
    timestamp: at(seconds),
    message: { content: [{ type: 'tool_use', id, name, input }] },
  }
}

function result(id: string, toolUseResult: unknown, seconds: number, isError = false) {
  return {
    type: 'user',
    timestamp: at(seconds),
    message: {
      content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', ...(isError ? { is_error: true } : {}) }],
    },
    toolUseResult,
  }
}

const notification = (agentId: string, status: string) =>
  `<task-notification>\n<task-id>${agentId}</task-id>\n<tool-use-id>toolu_x</tool-use-id>\n` +
  `<status>${status}</status>\n<summary>Agent "x" ${status}</summary>\n` +
  `<result>The words <status>completed</status> in a reply change nothing.</result>\n</task-notification>`

describe('listConversationAgents', () => {
  test('a foreground run is completed, with its result, name and type', () => {
    const agents = listConversationAgents([
      spawn('toolu_1', { description: 'Read the file', prompt: 'Read input.txt', name: 'reader' }, 1),
      result('toolu_1', { status: 'completed', agentId: 'a1', agentType: 'Explore', totalTokens: 9, prompt: 'Read input.txt' }, 5),
    ])
    expect(agents).toHaveLength(1)
    expect(agents[0]).toMatchObject({
      agentId: 'a1',
      toolUseId: 'toolu_1',
      description: 'Read the file',
      prompt: 'Read input.txt',
      agentType: 'Explore',
      name: 'reader',
      status: 'completed',
      startTime: Date.parse(at(1)),
      endTime: Date.parse(at(5)),
    })
    expect(agents[0]!.result?.totalTokens).toBe(9)
  })

  test('a background run takes its latest notification, from an attachment or a user message', () => {
    const agents = listConversationAgents([
      spawn('toolu_1', { description: 'One', prompt: 'p1', subagent_type: 'general-purpose' }, 1),
      result('toolu_1', { status: 'async_launched', agentId: 'a1', description: 'One', prompt: 'p1' }, 2),
      spawn('toolu_2', { description: 'Two', prompt: 'p2' }, 3),
      result('toolu_2', { status: 'async_launched', agentId: 'a2', description: 'Two', prompt: 'p2' }, 4),
      {
        type: 'attachment',
        timestamp: at(10),
        attachment: { type: 'queued_command', prompt: notification('a1', 'completed') },
      },
      { type: 'user', timestamp: at(20), message: { content: notification('a2', 'failed') } },
      // a1 was resumed later and stopped: the later notification wins.
      { type: 'user', timestamp: at(30), message: { content: [{ type: 'text', text: notification('a1', 'killed') }] } },
    ])
    expect(agents.map(a => [a.agentId, a.status, a.endTime])).toEqual([
      ['a1', 'killed', Date.parse(at(30))],
      ['a2', 'failed', Date.parse(at(20))],
    ])
    expect(agents[0]!.agentType).toBe('general-purpose')
    expect(agents[1]!.agentType).toBeUndefined()
  })

  test('a background run nobody heard back from counts as stopped', () => {
    const [agent] = listConversationAgents([
      spawn('toolu_1', { description: 'One', prompt: 'p1' }, 1),
      result('toolu_1', { status: 'async_launched', agentId: 'a1', description: 'One', prompt: 'p1' }, 2),
    ])
    expect(agent!.status).toBe('killed')
    expect(agent!.endTime).toBeUndefined()
  })

  test('the legacy tool name counts; other tools, errors and remote launches do not', () => {
    const agents = listConversationAgents([
      spawn('toolu_1', { description: 'Legacy', prompt: 'p' }, 1, 'Task'),
      result('toolu_1', { status: 'completed', agentId: 'legacy' }, 2),
      spawn('toolu_2', { file_path: '/x' }, 3, 'Read'),
      result('toolu_2', { status: 'completed', agentId: 'not-an-agent' }, 4),
      spawn('toolu_3', { description: 'Broken', prompt: 'p' }, 5),
      result('toolu_3', { status: 'completed', agentId: 'errored' }, 6, true),
      spawn('toolu_4', { description: 'Remote', prompt: 'p' }, 7),
      result('toolu_4', { status: 'remote_launched', taskId: 't', sessionUrl: 'u' }, 8),
      result('toolu_unknown', { status: 'completed', agentId: 'orphan' }, 9),
    ])
    expect(agents.map(a => a.agentId)).toEqual(['legacy'])
  })
})

describe('agentIdOfToolResult', () => {
  test('reads only completed and background launches', () => {
    expect(agentIdOfToolResult({ status: 'completed', agentId: 'a' })).toBe('a')
    expect(agentIdOfToolResult({ status: 'async_launched', agentId: 'b' })).toBe('b')
    expect(agentIdOfToolResult({ status: 'remote_launched', agentId: 'c' })).toBeUndefined()
    expect(agentIdOfToolResult({ status: 'completed', agentId: '' })).toBeUndefined()
    expect(agentIdOfToolResult('text')).toBeUndefined()
    expect(agentIdOfToolResult(undefined)).toBeUndefined()
  })
})

describe('agentViewName', () => {
  test('the spawn name wins, then the type', () => {
    const registry = new Map([['reader', 'a1']])
    expect(agentViewName({ agentId: 'a1', agentType: 'Explore' }, registry)).toBe('reader')
    expect(agentViewName({ agentId: 'a2', agentType: 'Explore' }, registry)).toBe('Explore')
    expect(agentViewName({ agentId: 'a3' })).toBe('agent')
  })
})

describe('currentAgentStep', () => {
  const describeTool = (name: string, input: unknown) =>
    name === 'Bash' ? `Running ${(input as { command: string }).command}` : undefined

  test('names the latest unfinished tool call and when it started', () => {
    const step = currentAgentStep(
      [
        { type: 'user', timestamp: at(1), message: { content: 'go' } },
        spawn('toolu_a', { command: 'sleep 45' }, 2, 'Bash'),
      ],
      new Set(['toolu_a']),
      describeTool,
      0,
    )
    expect(step).toEqual({ activity: 'Running sleep 45', since: Date.parse(at(2)) })
  })

  test('counts parallel calls and falls back to the tool name', () => {
    const step = currentAgentStep(
      [{
        type: 'assistant',
        timestamp: at(3),
        message: { content: [
          { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
          { type: 'tool_use', id: 't2', name: 'Grep', input: {} },
        ] },
      }],
      new Set(['t1', 't2']),
      describeTool,
      0,
    )
    expect(step.activity).toBe('Grep (+1 more)')
  })

  test('is Working while it waits on the model, timed from the latest message', () => {
    const finished = currentAgentStep(
      [
        spawn('toolu_a', { command: 'ls' }, 2, 'Bash'),
        result('toolu_a', undefined, 5),
      ],
      new Set(),
      describeTool,
      0,
    )
    expect(finished).toEqual({ activity: 'Working', since: Date.parse(at(5)) })
    expect(currentAgentStep([], new Set(), describeTool, 42)).toEqual({ activity: 'Working', since: 42 })
  })
})

describe('agentChangeMessages', () => {
  test("counts only the agent's own recorded edits", () => {
    const own = { type: 'user', viewToolUseResult: { filePath: '/own' } }
    const inherited = { type: 'user', toolUseResult: { filePath: '/parent' } }
    const prompt = { type: 'user', message: { content: 'go' } }
    const reply = { type: 'assistant' }
    const out = agentChangeMessages([own, inherited, prompt, reply])
    expect((out[0] as any).toolUseResult).toEqual({ filePath: '/own' })
    expect((out[1] as any).toolUseResult).toBeUndefined()
    expect(out[2]).toBe(prompt)
    expect(out[3]).toBe(reply)
    expect((inherited as any).toolUseResult).toEqual({ filePath: '/parent' })
  })
})

describe('withViewToolResults', () => {
  test('hands back the same array when no message needs a copy', () => {
    const messages = [{ type: 'user', toolUseResult: { a: 1 } }, { type: 'assistant' }]
    expect(withViewToolResults(messages)).toBe(messages)
  })

  test('copies the view-only result into toolUseResult, keeping identity across calls', () => {
    const edit = { type: 'user', uuid: 'u1', viewToolUseResult: { filePath: '/f', structuredPatch: [] } }
    const plain = { type: 'assistant', uuid: 'u2' }
    const kept = { type: 'user', uuid: 'u3', toolUseResult: 'own', viewToolUseResult: 'other' }
    const messages = [edit, plain, kept]
    const first = withViewToolResults(messages)
    const second = withViewToolResults([...messages])
    expect(first).not.toBe(messages)
    expect((first[0] as any).toolUseResult).toEqual(edit.viewToolUseResult)
    expect(first[0]).toBe(second[0])
    expect(first[1]).toBe(plain)
    expect(first[2]).toBe(kept)
    expect((edit as any).toolUseResult).toBeUndefined()
  })
})
