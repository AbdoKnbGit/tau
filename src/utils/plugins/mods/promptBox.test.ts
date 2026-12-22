/** Run: bun test ./src/utils/plugins/mods/promptBox.test.ts
 *
 * The expected events are Claude Code 2.1.354's own for the same keys. */
import { describe, expect, test } from 'bun:test'
import type { Key } from '../../../ink/events/input-event.js'
import { applySplice, moveSplice, promptKeyOf, promptSplice, trackPromptBox, type PromptBox, type PromptWriter } from './promptBox.js'

const box = (marked: string): PromptBox => {
  const cursor = marked.indexOf('|')
  return { text: marked.replace('|', ''), cursor }
}
const key = (flags: Partial<Key> = {}) => flags as Key

describe('keys', () => {
  test('are named as Claude Code names them', () => {
    expect(promptKeyOf('a', key())).toEqual({ key: 'a' })
    expect(promptKeyOf('A', key({ shift: true }))).toEqual({ key: 'A', shift: true })
    expect(promptKeyOf(' ', key())).toEqual({ key: 'space' })
    expect(promptKeyOf('é', key())).toEqual({ key: 'é' })
    expect(promptKeyOf('👨‍👩‍👧', key())).toEqual({ key: '👨‍👩‍👧' })
    expect(promptKeyOf('', key({ backspace: true }))).toEqual({ key: 'backspace' })
    expect(promptKeyOf('', key({ leftArrow: true, ctrl: true }))).toEqual({ key: 'left', ctrl: true })
    expect(promptKeyOf('u', key({ ctrl: true }))).toEqual({ key: 'u', ctrl: true })
    expect(promptKeyOf('\r', key())).toEqual({ key: 'return', meta: true })
    expect(promptKeyOf('', key({ escape: true, meta: true }))).toEqual({ key: 'escape' })
  })
  test('several characters at once are no key', () => {
    expect(promptKeyOf('hello', key())).toBeUndefined()
    expect(promptKeyOf('', key())).toBeUndefined()
  })
})

describe('splices', () => {
  const cases: [string, string, string, { start: number; end: number; inputText: string } | undefined][] = [
    ['a letter at the end', 'ab|', 'abc|', { start: 2, end: 2, inputText: 'c' }],
    ['a letter among the same letter', 'a|a', 'aa|a', { start: 1, end: 1, inputText: 'a' }],
    ['a bare move', 'ab|c', '|abc', { start: 0, end: 0, inputText: '' }],
    ['backspace', 'ab|c', 'a|c', { start: 1, end: 2, inputText: '' }],
    ['backspace among the same letter', 'aa|a', 'a|a', { start: 1, end: 2, inputText: '' }],
    ['delete', '|A ', '| ', { start: 0, end: 1, inputText: '' }],
    ['a kill to the start', 'hello wor|ld', '|ld', { start: 0, end: 9, inputText: '' }],
    ['a newline for a backslash', ' \\|', ' \n|', { start: 1, end: 2, inputText: '\n' }],
    ['a paste over nothing', '|', 'one\ntwo|', { start: 0, end: 0, inputText: 'one\ntwo' }],
    ['one emoji for another', '😀|', '😁|', { start: 0, end: 2, inputText: '😁' }],
    ['a caret left inside what went in', '|', 'pas|te', undefined],
  ]
  for (const [name, before, after, expected] of cases)
    test(name, () => {
      const splice = promptSplice(box(before), box(after))
      expect(splice).toEqual(expected)
      if (splice) expect(applySplice(box(before).text, splice)).toEqual(box(after))
    })

  test('an edit moves to another draft', () => {
    const moved = (edit: [string, string], to: string) => {
      const from = box(edit[0]), target = box(to)
      return applySplice(target.text, moveSplice(promptSplice(from, box(edit[1]))!, from, target))
    }
    // The key before was consumed, rewritten, or moved the caret.
    expect(moved(['x%|', 'x%y|'], 'x|')).toEqual(box('xy|'))
    expect(moved(['ab&|', 'ab&c|'], 'AB&|')).toEqual(box('AB&c|'))
    expect(moved(['ab|', 'abc|'], '|ab')).toEqual(box('c|ab'))
    // Backspace over a key that is gone deletes nothing more.
    expect(moved(['ab%|', 'ab|'], 'ab|')).toEqual(box('ab|'))
    expect(moved(['one two|', 'one |'], '> one two|')).toEqual(box('> one |'))
  })

  test('out of range places are brought into the text', () => {
    expect(applySplice('ab', { start: 9, end: 12, inputText: 'c' })).toEqual(box('abc|'))
    expect(applySplice('ab', { start: 1, end: 0, inputText: '' })).toEqual(box('a|b'))
  })
})

type Asked = { event: string; input: any; core: () => Promise<any>; answer: (value?: any) => Promise<void>; fail: () => Promise<void> }

/** A box, an editor that draws when told, and the asks as they come. */
function lab(first = '|', events = ['prompt.edit', 'prompt.change']) {
  const asks: Asked[] = []
  const shown: PromptBox[] = []
  let editor = box(first)
  let undrawn: (() => void)[] | undefined
  const track = trackPromptBox(editor, {
    isHooked: event => events.includes(event),
    ask: (event, input, core) => new Promise((resolve, reject) => {
      const settled = async () => { for (let i = 0; i < 4; i++) await Promise.resolve() }
      asks.push({
        event, input, core: () => core(input) as Promise<any>,
        answer: async value => { resolve(value ?? (await core(input))); await settled() },
        fail: async () => { reject(new Error('the mod failed')); await settled() },
      })
    }),
    drawn: then => { if (undrawn) undrawn.push(then); else then() },
    show: next => { shown.push(next) },
  })
  const wrote = (marked: string, by?: PromptWriter, from?: string) => { editor = box(marked); track.written(editor, by, from === undefined ? undefined : box(from)) }
  return {
    asks, shown, track,
    type: (marked: string, name?: string, from?: string) => wrote(marked, { kind: 'edit', ...(name ? { key: { key: name } } : {}) }, from),
    write: wrote,
    /** A key pressed now, and drawn when what this gives is called. */
    press: (marked: string, name: string) => {
      const due: (() => void)[] = undrawn = []
      return () => { undrawn = undefined; wrote(marked, { kind: 'edit', key: { key: name } }); for (const then of due) then() }
    },
    /** The editor draws what it was last shown. */
    draw: () => { editor = shown.at(-1)!; track.written(editor); return editor },
    /** It draws what it holds once more, for a reason of its own. */
    redraw: () => track.written(editor),
    last: () => asks.at(-1)!,
  }
}

describe('the box', () => {
  test('an edit is asked about with the draft before it, and an unchanged answer changes nothing', async () => {
    const { type, asks, shown, last } = lab('a|')
    type('ab|', 'b')
    expect(asks).toHaveLength(1)
    expect(last().event).toBe('prompt.edit')
    expect(last().input).toEqual({ origin: { kind: 'composer' }, key: { key: 'b' }, text: 'a', cursor: 1, start: 1, end: 1, inputText: 'b' })
    expect(await last().core()).toEqual({ text: 'ab', cursor: 2 })
    await last().answer()
    expect(shown).toEqual([])
  })

  test('a consumed or rewritten key is what the box then holds', async () => {
    const { type, shown, last, draw, asks } = lab('a|')
    type('a%|', '%')
    await last().answer({ text: 'a', cursor: 1 })
    expect(shown).toEqual([box('a|')])
    draw()
    type('ab|', 'b')
    expect(last().input).toMatchObject({ text: 'a', inputText: 'b' })
    await last().answer({ text: 'AB', cursor: 2 })
    expect(draw()).toEqual(box('AB|'))
    expect(asks).toHaveLength(2)
  })

  test('what is typed while an answer is due is one next edit on the answered box', async () => {
    const { type, asks, shown, last, draw } = lab('x|')
    type('x%|', '%')
    type('x%y|', 'y')
    type('x%yz|', 'z')
    expect(asks).toHaveLength(1)
    await asks[0]!.answer({ text: 'x', cursor: 1 })
    expect(shown).toEqual([box('xyz|')])
    draw()
    expect(asks).toHaveLength(2)
    expect(last().input).toEqual({ origin: { kind: 'composer' }, text: 'x', cursor: 1, start: 1, end: 1, inputText: 'yz' })
    await last().answer()
    expect(shown).toHaveLength(1)
  })

  test('one key typed meanwhile keeps its name; edits no single one makes are asked about in turn', async () => {
    const { type, asks, shown } = lab('|')
    type('x|', 'x')
    type('xa|', 'a')
    type('x|a', 'left')
    await asks[0]!.answer()
    expect(asks[1]!.input).toEqual({ origin: { kind: 'composer' }, key: { key: 'a' }, text: 'x', cursor: 1, start: 1, end: 1, inputText: 'a' })
    await asks[1]!.answer()
    expect(asks[2]!.input).toEqual({ origin: { kind: 'composer' }, key: { key: 'left' }, text: 'xa', cursor: 2, start: 1, end: 1, inputText: '' })
    await asks[2]!.answer()
    expect(asks).toHaveLength(3)
    expect(shown).toEqual([])
  })

  test('a key typed and taken back meanwhile is no edit', async () => {
    const { type, asks } = lab('|')
    type('a|', 'a')
    type('ab|', 'b')
    type('a|', 'backspace')
    await asks[0]!.answer()
    expect(asks).toHaveLength(1)
  })

  test('a submit ends the edits not answered: a late answer changes nothing', async () => {
    const { type, write, asks, shown, last } = lab('|')
    type('a|', 'a')
    write('|', { kind: 'clear' })
    expect(last()).toMatchObject({ event: 'prompt.change', input: { text: '', cursor: 0, origin: { kind: 'clear' } } })
    await asks[0]!.answer({ text: 'REWRITTEN', cursor: 0 })
    expect(shown).toEqual([])
  })

  test('a mod that fails leaves the edit, and the next one is asked about', async () => {
    const { type, asks, shown, last } = lab('|')
    type('a|', 'a')
    await last().fail()
    expect(shown).toEqual([])
    type('ab|', 'b')
    expect(asks).toHaveLength(2)
  })

  test('a key pressed before the answered box was drawn is made on the answer', async () => {
    const { type, asks, shown, last, draw } = lab('x|')
    type('x%|', '%')
    await last().answer({ text: 'x', cursor: 1 })
    // Not drawn yet: the editor still held `x%` when `y` came.
    type('x%y|', 'y')
    expect(shown.at(-1)).toEqual(box('xy|'))
    expect(last().input).toMatchObject({ text: 'x', cursor: 1, inputText: 'y', key: { key: 'y' } })
    expect(draw()).toEqual(box('xy|'))
    expect(asks).toHaveLength(2)
  })

  test('so is one the editor still read against the box before, the answer drawn already', async () => {
    const { type, asks, shown, last, draw } = lab('x|')
    type('x%|', '%', 'x|')
    await last().answer({ text: 'x', cursor: 1 })
    draw()
    type('x%y|', 'y', 'x%|')
    expect(shown.at(-1)).toEqual(box('xy|'))
    expect(last().input).toEqual({ origin: { kind: 'composer' }, key: { key: 'y' }, text: 'x', cursor: 1, start: 1, end: 1, inputText: 'y' })
    draw()
    // Taking back a letter the mod had already eaten takes back nothing.
    await last().answer({ text: 'x', cursor: 1 })
    draw()
    type('x|', 'backspace', 'xy|')
    expect(asks).toHaveLength(2)
    type('xz|', 'z', 'x|')
    expect(last().input).toMatchObject({ text: 'x', inputText: 'z' })
  })

  test('an answer waits for a key pressed before it came, unless it changes nothing', async () => {
    const { type, press, asks, shown, last, draw } = lab('x|')
    type('x%|', '%')
    const drawY = press('x%y|', 'y')
    await last().answer({ text: 'x', cursor: 1 })
    expect(shown).toEqual([])
    drawY()
    expect(shown).toEqual([box('xy|')])
    expect(last().input).toEqual({ origin: { kind: 'composer' }, key: { key: 'y' }, text: 'x', cursor: 1, start: 1, end: 1, inputText: 'y' })
    draw()
    const drawZ = press('xyz|', 'z')
    await last().answer()
    drawZ()
    expect(last().input).toMatchObject({ text: 'xy', cursor: 2, inputText: 'z' })
    expect(asks).toHaveLength(3)
    expect(shown).toHaveLength(1)
  })

  test('the box drawn again before an answer is takes nothing from it', async () => {
    const { type, asks, shown, last, draw, redraw } = lab('x|')
    type('x%|', '%')
    type('x%y|', 'y')
    redraw()
    await last().answer({ text: 'x', cursor: 1 })
    redraw()
    expect(draw()).toEqual(box('xy|'))
    redraw()
    await last().answer({ text: 'xY', cursor: 2 })
    redraw()
    expect(draw()).toEqual(box('xY|'))
    expect(asks.map(ask => ask.event)).toEqual(['prompt.edit', 'prompt.edit'])
    expect(shown).toHaveLength(2)
  })

  test('other writes are changes, one at a time, only the latest kept', async () => {
    const { write, asks, last } = lab('|')
    write('old entry|', { kind: 'history' })
    write('older entry|', { kind: 'history' })
    write('filled|', { kind: 'plugin', name: 'filler' })
    expect(asks).toHaveLength(1)
    expect(asks[0]!.input).toEqual({ text: 'old entry', cursor: 9, origin: { kind: 'history' } })
    expect(await asks[0]!.core()).toEqual({ text: 'old entry' })
    await asks[0]!.answer()
    expect(asks).toHaveLength(2)
    expect(last().input).toEqual({ text: 'filled', cursor: 6, origin: { kind: 'plugin', name: 'filler' } })
    await last().answer()
    expect(asks).toHaveLength(2)
  })

  test('a caret moved by a click raises nothing; an edit no splice makes is a change of the engine', async () => {
    const { write, type, asks, last } = lab('ab|')
    write('|ab')
    expect(asks).toHaveLength(0)
    type('pas|te', undefined)
    expect(last()).toMatchObject({ event: 'prompt.change', input: { text: 'paste', cursor: 3, origin: { kind: 'engine' } } })
  })

  test('only the events hooked are raised', async () => {
    const edits = lab('|', ['prompt.edit'])
    edits.type('a|', 'a')
    edits.write('|', { kind: 'clear' })
    expect(edits.asks.map(ask => ask.event)).toEqual(['prompt.edit'])
    const changes = lab('|', ['prompt.change'])
    changes.type('a|', 'a')
    changes.write('|', { kind: 'clear' })
    expect(changes.asks.map(ask => ask.event)).toEqual(['prompt.change'])
    const none = lab('|', [])
    none.type('a|', 'a')
    none.write('|', { kind: 'clear' })
    expect(none.asks).toEqual([])
  })

  test('nothing is shown once the box is gone', async () => {
    const { type, track, shown, last } = lab('|')
    type('a|', 'a')
    track.stop()
    await last().answer({ text: 'late', cursor: 4 })
    expect(shown).toEqual([])
  })
})
