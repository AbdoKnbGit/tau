import { describe, expect, test } from 'bun:test'
import { rewrittenBlocks } from './rowAppend.js'

const text = (value: string, extra = {}) => ({ type: 'text', text: value, ...extra })
const call = (id: string) => ({ type: 'tool_use', id, name: 'Read', input: { file_path: 'a' } })
const thinking = { type: 'thinking', thinking: 'plan', signature: 'sig' }

describe('a reply row as a session.append hook rewrote it', () => {
  test('an unchanged row is the row itself', () => {
    const row = [thinking, text('hi'), call('1')]
    expect(rewrittenBlocks(row, structuredClone(row))).toBe(row)
  })

  test('blank text the model wrote is no change', () => {
    const row = [text('\n'), call('1')]
    expect(rewrittenBlocks(row, structuredClone(row))).toBe(row)
  })

  test('text is rewritten and keeps what else its block carries', () => {
    expect(rewrittenBlocks([text('key 123', { citations: [1] })], [text('key ***')]))
      .toEqual([text('key ***', { citations: [1] })])
  })

  test('a call and the thinking are put back whatever the hook did to them', () => {
    const row = [thinking, text('a'), call('1')]
    expect(rewrittenBlocks(row, [{ ...thinking, thinking: 'x' }, text('b'), { ...call('1'), input: {} }]))
      .toEqual([thinking, text('b'), call('1')])
    expect(rewrittenBlocks(row, [text('b')])).toEqual([thinking, text('b'), call('1')])
    expect(rewrittenBlocks(row, [text('b'), text('c')])).toEqual([thinking, text('b'), text('c'), call('1')])
  })

  test('texts keep their side of a call', () => {
    const row = [text('a'), call('1'), text('b')]
    expect(rewrittenBlocks(row, [call('1'), text('B')])).toEqual([call('1'), text('B')])
    expect(rewrittenBlocks(row, [text('A'), text('B')])).toEqual([text('A'), call('1'), text('B')])
  })

  test('no text is added where the model wrote none', () => {
    const row = [thinking]
    expect(rewrittenBlocks(row, [text('before'), thinking])).toEqual([thinking])
    expect(rewrittenBlocks([call('1')], [text('x')])).toEqual([call('1')])
  })

  test('a row emptied of its text still says something', () => {
    expect(rewrittenBlocks([text('secret')], [])).toEqual([text('(no content)')])
    expect(rewrittenBlocks([text('secret')], [text('  ')])).toEqual([text('(no content)')])
    expect(rewrittenBlocks([text('secret'), call('1')], [])).toEqual([call('1')])
  })

  test('what is no block is passed over', () => {
    expect(rewrittenBlocks([text('a')], [null, 7, 'x', { type: 'text' }, text('b')])).toEqual([text('b')])
  })
})
