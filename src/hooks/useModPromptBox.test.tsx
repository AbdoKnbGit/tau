/**
 * Run: bun test src/hooks/useModPromptBox.test.tsx
 * A key is in the box a moment before it is drawn. A mod's answer that comes
 * in between must not take its place, and must not bring back what was sent.
 */
import { beforeEach, describe, expect, mock, test } from 'bun:test'
import React, { useState } from 'react'
import { ConcurrentRoot } from 'react-reconciler/constants.js'

type Asked = { event: string; input: Record<string, unknown>; answer(value: unknown): void }
const asks: Asked[] = []

// Build-only declarations are erased by the production bundler.
mock.module('../ink/global.d.ts', () => ({}))
mock.module('../utils/plugins/mods/manager.js', () => ({
  hasModEvent: (event: string) => event === 'prompt.edit',
  dispatchModEvent: (event: string, input: Record<string, unknown>) =>
    new Promise(answer => { asks.push({ event, input, answer }) }),
}))
const { useModPromptBox } = await import('./useModPromptBox.js')
const { default: reconciler } = await import('../ink/reconciler.js')
const { createNode } = await import('../ink/dom.js')

let editor: { text: string; cursor: number; type(typed: string): void; send(): void }
let drawings = 0

function Editor() {
  const [text, setText] = useState('')
  const [cursor, setCursor] = useState(0)
  const box = useModPromptBox(text, cursor, next => {
    setText(next.text)
    setCursor(next.cursor)
  })
  drawings++
  editor = {
    text,
    cursor,
    type(typed) {
      const next = text.slice(0, cursor) + typed + text.slice(cursor)
      box.writes(next, 'typed', { text, cursor })
      setText(next)
      box.moves()
      setCursor(cursor + typed.length)
    },
    send() {
      box.writes('', { kind: 'clear' })
      setText('')
      setCursor(0)
    },
  }
  return null
}

const noop = () => {}
const container = reconciler.createContainer(createNode('ink-root'), ConcurrentRoot, null, false, null, 'id', noop, noop, noop, noop)
/** What a key does, as the terminal's input handler runs it: drawn by a later task. */
const press = (key: () => void) => reconciler.discreteUpdates(key, undefined, undefined, undefined, undefined)
const drawn = () => new Promise(resolve => setTimeout(resolve, 20))
let boxes = 0

beforeEach(async () => {
  asks.length = 0
  reconciler.updateContainer(<Editor key={++boxes} />, container, null, noop)
  await drawn()
})

describe('an answer that comes before a key is drawn', () => {
  test('keeps the key, which is then the next edit', async () => {
    press(() => editor.type('%'))
    await drawn()
    expect(asks).toHaveLength(1)
    press(() => editor.type('y'))
    asks[0]!.answer({ text: '', cursor: 0 })
    await drawn()
    expect(editor).toMatchObject({ text: 'y', cursor: 1 })
    expect(asks[1]!.input).toMatchObject({ text: '', cursor: 0, start: 0, end: 0, inputText: 'y' })
    press(() => editor.type('z'))
    asks[1]!.answer({ text: 'why', cursor: 3 })
    await drawn()
    expect(editor).toMatchObject({ text: 'whyz', cursor: 4 })
    asks[2]!.answer({ text: 'whyz', cursor: 4 })
    await drawn()
    expect(editor).toMatchObject({ text: 'whyz', cursor: 4 })
    expect(asks).toHaveLength(3)
  })

  test('does not bring back a prompt just sent', async () => {
    press(() => editor.type('q'))
    await drawn()
    press(() => editor.send())
    asks[0]!.answer({ text: 'Q', cursor: 1 })
    await drawn()
    expect(editor).toMatchObject({ text: '', cursor: 0 })
  })
})

test('an answer that changes nothing draws nothing', async () => {
  press(() => editor.type('a'))
  await drawn()
  const before = drawings
  asks[0]!.answer({ text: 'a', cursor: 1 })
  await drawn()
  expect(drawings).toBe(before)
})

test('a box in place of one that waited for an answer asks again', async () => {
  press(() => editor.type('a'))
  await drawn()
  asks[0]!.answer({ text: 'b', cursor: 1 })
  reconciler.updateContainer(<Editor key={++boxes} />, container, null, noop)
  await drawn()
  expect(editor.text).toBe('')
  press(() => editor.type('c'))
  await drawn()
  expect(asks.at(-1)!.input).toMatchObject({ text: '', inputText: 'c' })
})
