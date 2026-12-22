import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef } from 'react'
import type { Key } from '../ink/events/input-event.js'
import { dispatchModEvent, hasModEvent } from '../utils/plugins/mods/manager.js'
import { promptKeyOf, trackPromptBox, type PromptBox, type PromptKey, type PromptWriter } from '../utils/plugins/mods/promptBox.js'

/** `typed` is the person editing in the text input itself: the key that did it
 * goes with the edit. */
export type BoxWriter = PromptWriter | 'typed'

export type ModPromptBox = {
  /** The box is about to hold `text`: by whom, and made from which box. */
  writes(text: string, by: BoxWriter, from?: PromptBox): void
  /** The person moved the caret in the text input. */
  moves(): void
  /** A key the text input is about to handle. */
  presses(typed: string, key: Key): void
}

/** The editor, while one is drawn. */
let editor: { show(box: PromptBox): void; redraw(): void } | undefined
/** What waits for the drawing the editor was asked for. */
let waiting: (() => void)[] = []
/** The draft outlives the editor: a dialog takes the prompt's place, and the
 * command that opened it clears the draft. */
let draft = ''
const tracked = trackPromptBox({ text: draft, cursor: 0 }, {
  isHooked: hasModEvent,
  ask: (event, input, core) => dispatchModEvent(event, input, core),
  drawn: then => {
    if (!editor) return then()
    waiting.push(then)
    editor.redraw()
  },
  show: box => editor?.show(box),
})
const report = (text: string, cursor: number, by?: PromptWriter, from?: PromptBox) => {
  draft = text
  tracked.written({ text, cursor: Math.min(cursor, text.length) }, by, from)
}

/** The draft as the session keeps it, for a write made while no editor is drawn. */
export function useModPromptDraft(text: string): void {
  useLayoutEffect(() => {
    if (text !== draft) report(text, text.length)
  }, [text])
}

/**
 * Raises `prompt.edit` and `prompt.change` for the prompt box as it is drawn:
 * whatever writes it, each commit is compared with the one before.
 */
export function useModPromptBox(text: string, cursor: number, show: (box: PromptBox) => void): ModPromptBox {
  const showRef = useRef(show)
  showRef.current = show
  const signed = useRef<{ text: string; by: BoxWriter; from?: PromptBox } | undefined>(undefined)
  const isMoved = useRef(false)
  // The keys handled in one go; more than one leaves no single key to name.
  const pressed = useRef<{ key: PromptKey | undefined; isOver: boolean } | undefined>(undefined)
  const [round, redraw] = useReducer((count: number) => count + 1, 0)
  const lastRound = useRef(round)

  useLayoutEffect(() => {
    const write = signed.current?.text === text ? signed.current : undefined
    const by = write?.by ?? (isMoved.current && draft === text ? 'typed' : undefined)
    const key = pressed.current?.key
    // Drawn again for another reason, what was signed is still to come.
    if (write || text !== draft) signed.current = undefined
    isMoved.current = false
    pressed.current = undefined
    report(text, cursor, by === 'typed' ? { kind: 'edit', ...(key ? { key } : {}) } : by, write?.from)
    // Only the drawing asked for holds all that was written before it.
    if (lastRound.current === round) return
    lastRound.current = round
    for (const then of waiting.splice(0)) then()
  })
  useEffect(() => {
    const mine = { show: (box: PromptBox) => showRef.current(box), redraw }
    editor = mine
    // Asked of the editor this one takes the place of.
    if (waiting.length) redraw()
    return () => {
      if (editor !== mine) return
      editor = undefined
      waiting = []
      tracked.stop()
    }
  }, [])

  const writes = useCallback((next: string, by: BoxWriter, from?: PromptBox) => {
    signed.current = { text: next, by, ...(from ? { from } : {}) }
  }, [])
  const moves = useCallback(() => {
    isMoved.current = true
  }, [])
  const presses = useCallback((typed: string, key: Key) => {
    if (!hasModEvent('prompt.edit')) return
    const run = pressed.current
    if (run && !run.isOver) {
      run.key = undefined
      return
    }
    const next = { key: promptKeyOf(typed, key), isOver: false }
    pressed.current = next
    queueMicrotask(() => {
      next.isOver = true
    })
  }, [])
  return useMemo(() => ({ writes, moves, presses }), [writes, moves, presses])
}
