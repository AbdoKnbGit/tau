import { describe, expect, test } from 'bun:test'
import { openAIStreamToAnthropicEvents } from '../../services/api/adapters/openai_to_anthropic.js'
import { ToolCallSlots } from './tool_call_slots.js'

type Fragment = { index?: number; id?: string; function?: { name?: string; arguments?: string } }
const part = (index: number | undefined, id: string | undefined, name: string | undefined, args?: string): Fragment => ({
  ...(index !== undefined && { index }),
  ...(id !== undefined && { id }),
  function: { ...(name !== undefined && { name }), ...(args !== undefined && { arguments: args }) },
})
const slots = (fragments: Fragment[]) => {
  const calls = new ToolCallSlots()
  return fragments.map(fragment => calls.slotOf(fragment))
}
const ONE = '{"file_path":"one {\\"}\\" .txt"}'
const TWO = '{"file_path":"two.txt"}'

describe('one number for several calls', () => {
  test.each([
    ['whole calls', [part(0, 'a', 'Read', ONE), part(0, 'b', 'Read', TWO), part(0, 'c', 'Grep', TWO)], [0, -1, -2]],
    ['no index', [part(undefined, 'a', 'Read', ONE), part(undefined, 'b', 'Read', TWO)], [0, -1]],
    ['no index and no id', [part(undefined, undefined, 'Read', ONE), part(undefined, undefined, 'Read', TWO)], [0, -1]],
    ['an empty id', [part(0, '', 'Read', ONE), part(0, '', 'Read', TWO)], [0, -1]],
    ['in pieces', [part(0, 'a', 'Read', ''), part(0, undefined, undefined, '{"file_path"'), part(0, undefined, undefined, ':"x"}'),
      part(0, 'b', 'Read', ''), part(0, undefined, undefined, '{"file_path"'), part(0, undefined, undefined, ':"y"}')], [0, 0, 0, -1, -1, -1]],
    ['a call without arguments first', [part(0, 'a', 'TaskList', ''), part(0, 'b', 'Read', ''), part(0, undefined, undefined, ONE)], [0, -1, -1]],
    ['id and name on every piece', [part(0, 'a', 'Read', '{"file_path"'), part(0, 'a', 'Read', ':"x"}'), part(0, 'b', 'Read', '{"file_path"'), part(0, 'b', 'Read', ':"y"}')], [0, 0, -1, -1]],
    ['a new id on every piece', [part(0, 'r1', 'Read', '{"file_path"'), part(0, 'r2', 'Read', ':"x"}'), part(0, 'r3', 'Read', ''),
      part(0, 'r4', 'Read', '{"file_path"'), part(0, 'r5', 'Read', ':"y"}')], [0, 0, 0, -1, -1]],
    ['beside a server that also counts', [part(0, 'a', 'Read', ONE), part(0, 'b', 'Read', TWO), part(1, 'c', 'Read', TWO)], [0, -1, 1]],
  ] as Array<[string, Fragment[], number[]]>)('%s', (_name, fragments, expected) => {
    expect(slots(fragments)).toEqual(expected)
  })
})

describe('one call stays one call', () => {
  test.each([
    ['numbered calls', [part(0, 'a', 'Read', ''), part(0, undefined, undefined, ONE), part(1, 'b', 'Read', ''), part(1, undefined, undefined, TWO)], [0, 0, 1, 1]],
    ['calls that alternate', [part(0, 'a', 'Read', ''), part(1, 'b', 'Read', ''), part(0, undefined, undefined, ONE), part(1, undefined, undefined, TWO)], [0, 1, 0, 1]],
    ['numbers that start at 1', [part(1, 'a', 'Read', ONE), part(2, 'b', 'Read', TWO)], [1, 2]],
    ['id and name on every piece, then an empty one', [part(0, 'a', 'Read', '{"a":'), part(0, 'a', 'Read', '1}'), part(0, 'a', 'Read', '')], [0, 0, 0]],
    ['the name on every piece, no id', [part(0, undefined, 'Read', '{"a":'), part(0, undefined, 'Read', '1}'), part(0, undefined, 'Read', ''), part(0, undefined, 'Read', '\n')], [0, 0, 0, 0]],
    ['a new id on every piece, then an empty one', [part(0, 'r1', 'Read', ''), part(0, 'r2', 'Read', '{"a":1}'), part(0, 'r3', 'Read', '')], [0, 0, 0]],
    ['an id that only comes later', [part(0, undefined, 'Read', ''), part(0, 'a', undefined, ONE)], [0, 0]],
    ['a name that only comes later', [part(0, 'tmp', undefined, ''), part(0, 'a', 'Read', ONE)], [0, 0]],
    ['the whole call sent twice, no id', [part(0, undefined, 'Read', ONE), part(0, undefined, 'Read', ONE)], [0, 0]],
    ['braces inside the text of a call', [part(0, 'a', 'Write', '{"content":"'), part(0, undefined, undefined, '{}'), part(0, undefined, 'Write', '{\\"x\\":1}'), part(0, undefined, undefined, '"}')], [0, 0, 0, 0]],
  ] as Array<[string, Fragment[], number[]]>)('%s', (_name, fragments, expected) => {
    expect(slots(fragments)).toEqual(expected)
  })

  test('a call the server lists again at the end is not a new one', () => {
    expect(slots([part(0, 'a', 'Read', ONE), part(0, 'b', 'Read', TWO), part(0, 'a', 'Read', ONE), part(0, 'b', 'Read', TWO)])).toEqual([0, -1, 0, -1])
  })

  test('a long call with its name on every piece is not parsed over and over', () => {
    const calls = new ToolCallSlots()
    const started = performance.now()
    calls.slotOf(part(0, undefined, 'Write', '{"content":"'))
    for (let i = 0; i < 40_000; i++) expect(calls.slotOf(part(0, undefined, 'Write', i % 9 ? 'x = 1; ' : '{ y } '))).toBe(0)
    expect(performance.now() - started).toBeLessThan(5_000)
  })
})

test('the events of a stream that numbers every call 0', async () => {
  const chunk = (delta: object, finish: string | null = null) => ({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })
  const events = async (fragments: Fragment[], finish = 'tool_calls') => {
    async function* source() {
      for (const fragment of fragments) yield chunk({ tool_calls: [fragment] }) as never
      yield chunk({}, finish) as never
    }
    const calls = new Map<number, { id: string; name: string; args: string; stopped: number }>()
    for await (const event of openAIStreamToAnthropicEvents(source())) {
      if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') calls.set(event.index, { id: event.content_block.id, name: event.content_block.name, args: '', stopped: 0 })
      if (event.type === 'content_block_delta' && event.delta.type === 'input_json_delta') calls.get(event.index)!.args += event.delta.partial_json
      if (event.type === 'content_block_stop') calls.get(event.index)!.stopped++
    }
    return [...calls.values()]
  }
  const glued = [part(0, 'a', 'Read', ''), part(0, undefined, undefined, ONE), part(0, 'b', 'Read', TWO.slice(0, 9)), part(0, undefined, undefined, TWO.slice(9))]
  expect(await events(glued)).toEqual([
    { id: 'a', name: 'Read', args: ONE, stopped: 1 },
    { id: 'b', name: 'Read', args: TWO, stopped: 1 },
  ])
  // The same events as from a server that counts.
  expect(await events(glued.map((fragment, i) => ({ ...fragment, index: i < 2 ? 0 : 1 })))).toEqual(await events(glued))
  // Cut off at the output limit: only the call being written is left open.
  expect((await events(glued.slice(0, 3), 'length')).map(call => call.stopped)).toEqual([1, 0])
})
