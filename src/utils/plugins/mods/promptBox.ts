import type { Key } from '../../../ink/events/input-event.js'
import { getGraphemeSegmenter } from '../../intl.js'

type ModRecord = Record<string, any>

/**
 * The main prompt box as mods see it, by Claude Code 2.1.354's rules:
 * `prompt.edit` for what the person types or pastes, `prompt.change` for every
 * other write of its text.
 *
 * The box shows an edit at once; typing never waits for a mod. One edit is
 * asked about at a time, and what is typed meanwhile is the next edit, made on
 * the box the answer left. Any other write (a submit, a recalled entry) ends
 * the edits not answered yet.
 */
export type PromptBox = { text: string; cursor: number }
export type PromptKey = { key: string; ctrl?: true; shift?: true; meta?: true }
export type PromptSplice = { start: number; end: number; inputText: string }
/** Who wrote the box: the person editing it, or another origin. */
export type PromptWriter =
  | { kind: 'edit'; key?: PromptKey }
  | { kind: 'history' | 'clear' | 'undo' | 'engine' }
  | { kind: 'plugin'; name: string }

const NAMED_KEYS = [
  ['upArrow', 'up'], ['downArrow', 'down'], ['leftArrow', 'left'], ['rightArrow', 'right'],
  ['pageUp', 'pageup'], ['pageDown', 'pagedown'], ['home', 'home'], ['end', 'end'],
  ['return', 'return'], ['tab', 'tab'], ['backspace', 'backspace'], ['delete', 'delete'], ['escape', 'escape'],
] as const satisfies readonly (readonly [keyof Key, string])[]

/** A key as `prompt.edit` names it; undefined for several characters at once
 * (a paste, or a burst the terminal sent in one piece). */
export function promptKeyOf(typed: string, key: Key): PromptKey | undefined {
  // Alt+Enter reaches the text input as a lone carriage return.
  const isAltEnter = typed === '\r' && !key.return
  const name = NAMED_KEYS.find(([flag]) => key[flag])?.[1] ??
    (typed === ' ' ? 'space' : typed === '\r' || typed === '\n' ? 'return' : typed)
  if (!name) return undefined
  if (name === typed && [...getGraphemeSegmenter().segment(typed)].length !== 1) return undefined
  return {
    key: name,
    ...(key.ctrl ? { ctrl: true } : {}),
    ...(key.shift ? { shift: true } : {}),
    ...((key.meta && name !== 'escape') || isAltEnter ? { meta: true } : {}),
  }
}

const isSame = (a: PromptBox, b: PromptBox) => a.text === b.text && a.cursor === b.cursor

/** Whether `at` falls between the two halves of one character. */
const splitsPair = (text: string, at: number) =>
  at > 0 && at < text.length && text.codePointAt(at - 1)! > 0xffff

/** What turns one box into the other as one edit, the caret after what went
 * in; undefined when no single edit does (an editor command that leaves the
 * caret elsewhere). */
export function promptSplice(before: PromptBox, after: PromptBox): PromptSplice | undefined {
  const { cursor } = after
  if (before.text === after.text) return { start: cursor, end: cursor, inputText: '' }
  const tail = after.text.slice(cursor)
  if (!before.text.endsWith(tail)) return undefined
  const end = before.text.length - tail.length
  const most = Math.min(end, cursor)
  let start = 0
  while (start < most && before.text.charCodeAt(start) === after.text.charCodeAt(start)) start++
  if (splitsPair(before.text, start) || splitsPair(after.text, start)) start--
  return { start, end, inputText: after.text.slice(start, cursor) }
}

/** The box after an edit of `text`. */
export function applySplice(text: string, splice: PromptSplice): PromptBox {
  const start = Math.min(Math.max(0, splice.start), text.length)
  const end = Math.min(Math.max(start, splice.end), text.length)
  return {
    text: text.slice(0, start) + splice.inputText + text.slice(end),
    cursor: start + splice.inputText.length,
  }
}

/** The same edit on another draft. What was typed at the caret goes to that
 * draft's caret; other places keep their distance from the text both share. */
export function moveSplice(splice: PromptSplice, from: PromptBox, to: PromptBox): PromptSplice {
  if (splice.inputText && splice.start === splice.end && splice.start === from.cursor)
    return { ...splice, start: to.cursor, end: to.cursor }
  const most = Math.min(from.text.length, to.text.length)
  let head = 0
  while (head < most && from.text.charCodeAt(head) === to.text.charCodeAt(head)) head++
  let tail = 0
  while (tail < most - head && from.text.charCodeAt(from.text.length - 1 - tail) === to.text.charCodeAt(to.text.length - 1 - tail)) tail++
  if (splitsPair(to.text, to.text.length - tail)) tail--
  const place = (at: number) => at <= head ? at : to.text.length - Math.min(tail, from.text.length - at)
  return { ...splice, start: place(splice.start), end: place(splice.end) }
}

/** One edit of the person's, and the box it made. */
type Step = { splice: PromptSplice; made: PromptBox; key?: PromptKey }

/** The steps as made on `to` instead of `from`, those that change nothing left out. */
function moveSteps(steps: readonly Step[], from: PromptBox, to: PromptBox): Step[] {
  const moved: Step[] = []
  for (const step of steps) {
    const splice = moveSplice(step.splice, from, to)
    const made = applySplice(to.text, splice)
    if (!isSame(made, to)) moved.push({ ...step, splice, made })
    from = step.made
    to = made
  }
  return moved
}

export type PromptBoxEvents = {
  /** The box as the editor draws it, and who wrote it, where that is told: it
   * is drawn again for other reasons too. `from` is the box the writer had: a
   * key can come between an answer being drawn and the editor reading keys
   * against it. */
  written(now: PromptBox, by?: PromptWriter, from?: PromptBox): void
  /** The box is gone: an answer still to come changes nothing. */
  stop(): void
}

export function trackPromptBox(first: PromptBox, engine: {
  isHooked(event: 'prompt.edit' | 'prompt.change'): boolean
  ask(event: string, input: ModRecord, core: (event: ModRecord) => Promise<ModRecord>): Promise<unknown>
  /** Runs `then` once the editor has drawn, and `written` was told, all that
   * was typed until now: a key is drawn a moment after it is pressed. */
  drawn(then: () => void): void
  /** Puts a box a mod answered with in the editor. */
  show(box: PromptBox): void
}): PromptBoxEvents {
  let box = first
  /** The edit being asked about, and what was typed since. */
  let asked: { made: PromptBox; since: Step[] } | undefined
  /** What the editor holds: an answer is the box before it is drawn there. */
  let drawn = first
  let isObserved = false
  let unobserved: PromptWriter | undefined

  const show = (next: PromptBox) => {
    box = next
    engine.show(next)
  }

  const ask = (from: PromptBox, step: Step, since: Step[]) => {
    const edit = { made: step.made, since }
    asked = edit
    const settle = (answer: PromptBox) => {
      if (asked !== edit) return
      asked = undefined
      const [next, ...rest] = moveSteps(edit.since, edit.made, answer)
      const last = rest.at(-1)?.made ?? next?.made ?? answer
      if (!isSame(last, box)) show(last)
      if (next) ask(answer, next, rest)
    }
    // A mod that fails leaves the edit as the person made it.
    engine.ask('prompt.edit', {
      origin: { kind: 'composer' }, ...(step.key ? { key: step.key } : {}), text: from.text, cursor: from.cursor, ...step.splice,
    }, async event => applySplice(event.text as string, event as PromptSplice))
      .then(answer => answer as PromptBox, () => edit.made)
      // Put in the box over a key not drawn yet, an answer would take its place.
      .then(answer => (isSame(answer, edit.made) ? settle(answer) : engine.drawn(() => settle(answer))))
  }

  /** What is typed while an answer is due is one edit where it can be. */
  const wait = (due: { made: PromptBox; since: Step[] }, step: Step) => {
    const { since } = due
    const splice = since.length ? promptSplice(since.at(-2)?.made ?? due.made, step.made) : undefined
    if (splice) since.splice(-1, 1, { splice, made: step.made })
    else since.push(step)
  }

  const observe = (origin: PromptWriter) => {
    if (!engine.isHooked('prompt.change')) return
    if (isObserved) {
      unobserved = origin
      return
    }
    isObserved = true
    const done = () => {
      isObserved = false
      const next = unobserved
      unobserved = undefined
      if (next) observe(next)
    }
    engine.ask('prompt.change', { text: box.text, cursor: box.cursor, origin }, async event => ({ text: event.text })).then(done, done)
  }

  return {
    written(now, by, writtenOn) {
      const held = writtenOn ?? drawn
      const over = held.text === box.text ? undefined : held
      const isRedrawn = isSame(now, drawn)
      drawn = now
      // Nobody wrote what is drawn again while an answer waits to be.
      if (isSame(now, box) || (isRedrawn && !by)) return
      const isHooked = engine.isHooked('prompt.edit')
      if (!isHooked && !engine.isHooked('prompt.change')) {
        asked = undefined
        box = now
        return
      }
      const isMove = now.text === box.text
      if (by?.kind === 'edit' || (isMove && asked)) {
        const from = box
        let splice = promptSplice(over ?? from, now)
        if (splice) {
          let made = now
          if (over) {
            // Typed on the box before the answer: the same edit on the answer.
            splice = moveSplice(splice, over, from)
            made = applySplice(from.text, splice)
            show(made)
          } else box = now
          if (!isHooked || isSame(made, from)) return
          const step: Step = { splice, made, ...(by?.kind === 'edit' && by.key ? { key: by.key } : {}) }
          if (asked) wait(asked, step)
          else ask(from, step, [])
          return
        }
      }
      asked = undefined
      box = now
      // A write nobody signed is the engine's, or a clear when it left nothing.
      if (!isMove) observe(by && by.kind !== 'edit' ? by : { kind: now.text ? 'engine' : 'clear' })
    },
    stop() {
      asked = undefined
      unobserved = undefined
    },
  }
}
