/** Run separately: bun test ./src/services/api/boundThinking.test.ts */
import { expect, test } from 'bun:test'
import { NO_CONTENT_MESSAGE } from '../../constants/messages.js'
import { isBoundThinkingError, refuseThinkingIn, withoutRefusedThinking, withoutThinking } from './boundThinking.js'

type Messages = Parameters<typeof withoutThinking>[0]
const thinking = (signature: string) => ({ type: 'thinking', thinking: '', signature })
const text = (value: string) => ({ type: 'text', text: value })
const say = (type: 'user' | 'assistant', content: unknown) => ({ type, message: { role: type, content } })
const chat = (...messages: unknown[]) => messages as Messages
const contents = (messages: Messages) => messages.map(({ message }) => message.content as unknown)

test('only the sentence Anthropic documents is taken for a bound block', () => {
  expect(isBoundThinkingError(new Error('400 messages.3.content.0: … The block is bound to a different conversation. …'))).toBe(true)
  expect(isBoundThinkingError(new Error('400 Invalid `signature` in `thinking` block'))).toBe(false)
  expect(isBoundThinkingError('The block is bound to a different conversation')).toBe(false)
})

test('thinking is left out, and a turn of nothing else keeps its place', () => {
  const tool = { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }
  const messages = chat(
    say('user', 'hi'),
    say('assistant', [thinking('one'), text('Reading.'), tool]),
    say('assistant', [thinking('two')]),
    say('assistant', [{ type: 'redacted_thinking', data: 'three' }, text('\n\n')]),
  )
  expect(contents(withoutThinking(messages))).toEqual([
    'hi', [text('Reading.'), tool], [text(NO_CONTENT_MESSAGE)], [text(NO_CONTENT_MESSAGE)],
  ])
  const plain = chat(say('user', 'hi'), say('assistant', [text('hello')]))
  expect(withoutThinking(plain)).toBe(plain)
})

test('refused thinking stays out of later requests, newer thinking does not', () => {
  const old = chat(say('user', 'hi'), say('assistant', [thinking('old'), text('A')]))
  expect(withoutRefusedThinking(old)).toBe(old)
  refuseThinkingIn(old)
  const later = chat(...old, say('assistant', [thinking('new'), text('B')]))
  expect(contents(withoutRefusedThinking(later))).toEqual(['hi', [text('A')], [thinking('new'), text('B')]])
})
