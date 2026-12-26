import { ripGrep } from '../../utils/ripgrep.js'

/** What ripgrep prints instead of a matching line over --max-columns. */
const HIDDEN = '[Omitted long matching line]'
const PART = '[long line, part around the match] '
/** What it adds to a line it cuts. */
const CUT = / \[\.\.\. (?:\d+ more match(?:es)?|omitted end of long line)\]$/

const MAX_COLUMNS = 440
const MIN_COLUMNS = 90
/** Over 20,000 characters the model would get only the start of a result. */
const MAX_RESULT_LENGTH = 19_000
const MAX_TIME_MS = 5_000

/**
 * Show the part around the match of each line ripgrep hid for its length, as
 * far as the result has room. In a log, a JSON or a minified file such a hit
 * said only that it exists. `lines` are ripgrep's, `shown` is how they go into
 * the result. A line keeps ripgrep's text when its part cannot be found.
 */
export async function showLongLines(
  lines: readonly string[],
  shown: string[],
  search: {
    pattern: string
    caseInsensitive: boolean
    target: string
    signal: AbortSignal
  },
): Promise<string[]> {
  const hidden = lines.flatMap((line, index) => {
    if (!line.endsWith(HIDDEN)) return []
    // `path:12:`, or `12:` when a single file was searched
    const at = /^(?:(.+):)?(\d+):$/s.exec(line.slice(0, -HIDDEN.length))
    return at ? [{ index, path: at[1] ?? search.target, number: at[2]! }] : []
  })
  if (hidden.length === 0) return shown

  const extra = PART.length - HIDDEN.length
  let room = MAX_RESULT_LENGTH - shown.join('\n').length
  const columns = Math.max(
    MIN_COLUMNS,
    Math.min(MAX_COLUMNS, Math.floor(room / hidden.length) - extra),
  )
  const fitting = hidden.slice(0, Math.max(0, Math.floor(room / (columns + extra))))
  const files = [...new Set(fitting.map(line => line.path))]
  if (files.length === 0) return shown

  // The match takes the rest of its line along: one part per line, however
  // often the pattern occurs in it, cut by ripgrep.
  const found = await ripGrep(
    [
      '--only-matching',
      '--line-number',
      '--with-filename',
      '--null',
      '--max-columns',
      String(columns),
      '--max-columns-preview',
      ...(search.caseInsensitive ? ['-i'] : []),
      '-e',
      `.{0,${Math.floor(columns / 3)}}(?:${search.pattern}).*`,
      ...files.slice(0, -1),
    ],
    files.at(-1)!,
    AbortSignal.any([search.signal, AbortSignal.timeout(MAX_TIME_MS)]),
  ).catch(() => [])
  search.signal.throwIfAborted()

  const parts = new Map<string, string>()
  for (const line of found) {
    const at = /^([^\0]+)\0(\d+):(.*)$/s.exec(line)
    if (at) parts.set(`${at[1]}:${at[2]}`, at[3]!.replace(CUT, ''))
  }
  const result = [...shown]
  for (const { index, path, number } of fitting) {
    const part = parts.get(`${path}:${number}`)
    if (part === undefined) continue
    room -= part.length + extra
    if (room < 0) break
    result[index] = shown[index]!.slice(0, -HIDDEN.length) + PART + part
  }
  return result
}
