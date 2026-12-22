import stripAnsi from 'strip-ansi'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SuggestionItem } from '../components/PromptInput/PromptInputFooterSuggestions.js'
import { dispatchModEvent, hasModEvent } from '../utils/plugins/mods/manager.js'

const ROW = 'mod-suggestion-'
const MAX_ROWS = 100

/** A row a mod added to the typeahead: taking it writes `text` over the word
 * that begins at `start`. */
export type ModSuggestion = SuggestionItem & { metadata: { text: string; start: number } }

export const isModSuggestion = (item: SuggestionItem | undefined): item is ModSuggestion =>
  item?.id.startsWith(ROW) === true

type Word = { text: string; cursor: number; token: string; start: number }

/** The run of characters, none of them a space, that ends at the caret. */
export function wordAtCaret(text: string, cursor: number): Word | undefined {
  const end = Math.min(cursor, text.length)
  let start = end
  while (start > 0 && !/\s/.test(text[start - 1]!)) start--
  return start < end ? { text, cursor: end, token: text.slice(start, end), start } : undefined
}

const oneLine = (text: string) => stripAnsi(text).replace(/[\s\p{Cc}]+/gu, ' ').trim()

const rowsOf = (suggestions: readonly { text: string; label?: string; description?: string }[], start: number): ModSuggestion[] =>
  suggestions.slice(0, MAX_ROWS).map(({ text, label, description }, index) => ({
    id: `${ROW}${index}`,
    displayText: oneLine(label ?? text) || oneLine(text),
    ...(description ? { description: oneLine(description) } : {}),
    metadata: { text, start },
  }))

const NONE: ModSuggestion[] = []

/**
 * `prompt.autocomplete`: the rows mods add beneath the engine's own for the
 * word being typed. Nothing waits on a mod. It is asked about one draft at a
 * time, and an answer for a draft already typed past is dropped.
 */
export function useModSuggestions(text: string, cursor: number, isOff: boolean, onChange: () => void): {
  rows: ModSuggestion[]
  dismiss(): void
} {
  const [rows, setRows] = useState(NONE)
  const wanted = useRef<Word | undefined>(undefined)
  const isAsking = useRef(false)
  const typed = useRef(text)
  const shown = useRef(rows)
  const changed = useRef(onChange)
  changed.current = onChange

  const show = useCallback((next: ModSuggestion[]) => {
    if (!next.length && !shown.current.length) return
    shown.current = next.length ? next : NONE
    setRows(shown.current)
    changed.current()
  }, [])

  const ask = useCallback(async () => {
    if (isAsking.current) return
    isAsking.current = true
    while (wanted.current) {
      const word = wanted.current
      const answer = await dispatchModEvent('prompt.autocomplete', word, async () => ({ suggestions: [] }))
        .catch(() => undefined) as { suggestions: Parameters<typeof rowsOf>[0] } | undefined
      if (wanted.current !== word) continue
      wanted.current = undefined
      show(rowsOf(answer?.suggestions ?? [], word.start))
    }
    isAsking.current = false
  }, [show])

  useEffect(() => {
    const isTyped = typed.current !== text
    typed.current = text
    wanted.current = isTyped && !isOff && hasModEvent('prompt.autocomplete') ? wordAtCaret(text, cursor) : undefined
    // Rows stay up while the same word is typed on, until its own answer.
    if (shown.current[0]?.metadata.start !== wanted.current?.start) show(NONE)
    if (wanted.current) void ask()
  }, [text, cursor, isOff, ask, show])

  const dismiss = useCallback(() => {
    wanted.current = undefined
    show(NONE)
  }, [show])
  return { rows, dismiss }
}
