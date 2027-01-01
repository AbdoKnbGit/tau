/**
 * When a request may carry only the new part of a conversation.
 *
 * Run: bun run src/lanes/codex/continuation.test.ts
 */

import assert from 'node:assert/strict'

import { followAnswer, newPartOf, type HeldResponse } from './continuation.js'
import { convertHistoryToCodex } from './loop.js'

const MODEL = 'gpt-6-luna'
const user = (text: string) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
const request = (input: unknown[], settings = {}) => ({
  type: 'response.create', model: MODEL, tools: [{ type: 'function', name: 'look' }], reasoning: { effort: 'low' },
  prompt_cache_key: 'chat', client_metadata: { turn: String(input.length) }, input, ...settings,
})

// An answer as ChatGPT gives it (GPT-6 Luna, 2026-12-31), with the fields Tau does not send back.
const thought = { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Thinking' }], content: [], encrypted_content: 'opaque-1' }
const said = { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', phase: 'commentary', content: [{ type: 'output_text', text: 'I will look.', annotations: [], logprobs: [] }] }
const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'look', arguments: '{"key":"a"}', status: 'completed' }
const patch = { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_2', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch', status: 'completed' }

const done = (item: object, output_index: number) => ({ type: 'response.output_item.done', output_index, item })
const COMPLETED = { type: 'response.completed', response: { id: 'resp_1' } }
/** What the server holds after it answered `sent` with these events. */
const heldAfter = (sent: Record<string, unknown>, events: Array<Record<string, unknown>>): HeldResponse | undefined => {
  const follow = followAnswer(sent)
  return events.map(follow).at(-1)
}
const answer = (...items: object[]) => [...items.map(done), COMPLETED]

const first = request([user('Go.')])
const blocks = [
  { type: 'thinking', thinking: 'Thinking', _codex_reasoning: { model: MODEL, items: [thought] } },
  { type: 'text', text: 'I will look.', _codex_reasoning: { model: MODEL, items: [thought] } },
  { type: 'tool_use', id: 'toolu_codex_call_1', name: 'look', input: { key: 'a' } },
  { type: 'tool_use', id: 'toolu_codex_call_2', name: 'ApplyPatch', input: { patch: patch.input } },
]
const calls = new Map([['toolu_codex_call_1', 'call_1'], ['toolu_codex_call_2', 'call_2']])
const rebuilt = convertHistoryToCodex([{ role: 'assistant', content: blocks }] as never, calls, MODEL)
const result = { type: 'function_call_output', call_id: 'call_1', output: 'a = 1' }

// The lane's own rebuild of an answer is what the server remembers of it.
const held = heldAfter(first, answer(thought, said, call, patch))
assert.deepEqual(held?.answer, rebuilt)
// So does an answer whose thinking blocks were stripped on the way: text and calls carry the state.
assert.deepEqual(convertHistoryToCodex([{ role: 'assistant', content: blocks.slice(1) }] as never, calls, MODEL), rebuilt)

const second = request([user('Go.'), ...rebuilt, result])
const short = newPartOf(second, held)
assert.deepEqual(short, { ...second, previous_response_id: 'resp_1', input: [result] })
assert.deepEqual((short as { client_metadata?: unknown }).client_metadata, second.client_metadata, 'metadata is the new request\'s own')

// A summary may not call tools, and goes on from the same conversation.
const summary = { ...second, tool_choice: 'none' }
assert.deepEqual(newPartOf(summary, held), { ...summary, previous_response_id: 'resp_1', input: [result] })

// Everything else sends the whole conversation.
assert.equal(newPartOf(second, undefined), undefined, 'nothing is held')
const whole = (why: string, next: Record<string, unknown>) => assert.equal(newPartOf(next, held), undefined, why)
whole('there is nothing new', request([user('Go.'), ...rebuilt]))
whole('the answer is missing', request([user('Go.'), user('Next.'), result, result, result, result]))
whole('an earlier message changed', request([user('Went.'), ...rebuilt, result]))
whole('a call was written differently', request([user('Go.'), ...rebuilt.map(item => item.type === 'function_call' ? { ...item, arguments: '{ "key": "a" }' } : item), result]))
whole('the conversation was compacted', request([user('Summary.')]))
for (const [why, settings] of Object.entries({
  'another model': { model: 'gpt-6-sol' }, 'another effort': { reasoning: { effort: 'high' } }, 'another tool': { tools: [] },
  'other instructions': { instructions: 'New.' }, 'another cache key': { prompt_cache_key: 'other' },
})) whole(why, request([user('Go.'), ...rebuilt, result], settings))

// An answer that is not wholly known is not continued.
const unknown = (why: string, events: Array<Record<string, unknown>>) => assert.equal(heldAfter(first, events), undefined, why)
unknown('cut short', [done(said, 0)])
unknown('ended by the output limit', [done(said, 0), { type: 'response.incomplete', response: { id: 'resp_1' } }])
unknown('no items', [COMPLETED])
unknown('no id', [done(said, 0), { type: 'response.completed', response: {} }])
unknown('an item that began and never came', [done(said, 0), { type: 'response.output_item.added', output_index: 1, item: call }, COMPLETED])
unknown('an item out of place', [done(said, 1), COMPLETED])
unknown('an item Tau never sends back', answer({ type: 'web_search_call', id: 'ws_1' }, said))
unknown('text in two parts', answer({ ...said, content: [said.content[0], said.content[0]] }))

// Answers with several thoughts and texts keep their order too.
const again = { ...thought, id: 'rs_2', encrypted_content: 'opaque-2' }
const mixed = [
  { type: 'text', text: 'One.', _codex_reasoning: { model: MODEL, items: [thought] } },
  { type: 'text', text: 'Two.' },
  { type: 'tool_use', id: 'toolu_codex_call_1', name: 'look', input: { key: 'a' }, _codex_reasoning: { model: MODEL, items: [again] } },
]
const text = (value: string) => ({ ...said, content: [{ ...said.content[0], text: value }] })
assert.deepEqual(
  convertHistoryToCodex([{ role: 'assistant', content: mixed }] as never, calls, MODEL),
  heldAfter(first, answer(thought, text('One.'), text('Two.'), again, call))?.answer,
)
console.log('Codex continuation: passed')
