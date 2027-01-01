import { type FileHandle, open, stat } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import stripAnsi from 'strip-ansi'
import { getSessionId } from '../../bootstrap/state.js'
import {
  getRipgrepTimeoutMs,
  ripGrep,
  ripGrepStream,
  RipgrepTimeoutError,
} from '../../utils/ripgrep.js'
import { getProjectsDir } from '../../utils/sessionStoragePortable.js'
import { getSettings_DEPRECATED } from '../../utils/settings/settings.js'
import {
  surrogateSafeEnd,
  surrogateSafeStart,
} from '../../utils/wellFormedText.js'

// A saved conversation (<config>/projects/**/*.jsonl) has one message on each
// line: JSON, often longer than a whole tool result, among technical entries
// and every earlier search for the same word. So a match in one is shown as
// what was said around it, by whom and when, and a search never finds itself.

const MAX_PLACES = 8
/** Shared by the places shown, when no lines of context were asked for. */
const MAX_LENGTH = 2_000
const MAX_PLACE_LENGTH = 1_200
const MAX_CONTEXT_LENGTH = 12_000

/** Newest first, as far as a search reads at all. */
const MAX_ENTRIES = 400
const MAX_READ_BYTES = 32 * 1024 * 1024
const MAX_ENTRY_BYTES = 4 * 1024 * 1024
const HEAD_BYTES = 4 * 1024
const CHUNK_BYTES = 64 * 1024

const DEFAULT_CLEANUP_PERIOD_DAYS = 30
const HEADING = 'Saved conversations (*.jsonl) in '
/** Lines of a saved conversation that an earlier search printed. */
const PRINTED_LINES = /\.jsonl[:-]\d+[:-]|"(?:parentUuid|isSidechain)\\?":/

/** What was said comes before what a tool printed. */
const RANK = {
  user: 0,
  assistant: 0,
  summary: 1,
  'tool result': 1,
  'tool call': 2,
} as const

type Entry = {
  type?: string
  uuid?: string
  sessionId?: string
  timestamp?: string
  isMeta?: boolean
  isSidechain?: boolean
  isCompactSummary?: boolean
  message?: { content?: unknown }
  attachment?: { type?: string; prompt?: unknown; commandMode?: string }
}
type Part = { who: keyof typeof RANK; text: string }
type Place = Part & { entry: Entry; file: string; line: number; at: number }

/**
 * Whether a search of `path`, for the file names in `globs`, is one of saved
 * conversations. The folder of a project counts without a glob too.
 */
export function isConversationSearch(
  path: string,
  globs: readonly string[],
): boolean {
  const inside = relative(getProjectsDir(), path)
  if (isAbsolute(inside) || inside.split(sep)[0] === '..') return false
  if (/\.jsonl$/i.test(path)) return true
  return globs.length > 0
    ? globs.every(glob => /\.jsonl$/i.test(glob))
    : !inside.includes(sep)
}

/**
 * The pattern for the same text inside JSON, where quotes, backslashes and
 * control characters are written with a backslash. It may find more, but not
 * less: what it finds is read as JSON and searched with the pattern itself.
 */
export function patternInJson(pattern: string): string {
  // An escape, a class (with classes in it) or any other character.
  const tokens =
    /\\(?:[bpPxuU]\{[^}]*\}|[pP][a-zA-Z]|x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|[^])|\[\^?\]?(?:\\[^]|\[(?:\\[^]|[^\]\\])*\]|[^\]\\])*\]|[^]/g
  return pattern.replace(tokens, (token, index: number) => {
    if (/^\\[bBAz<>]/.test(token) || token === '^' || token === '$') {
      // What borders on a word can be the n of a line break.
      return '(?:)'
    }
    if (token === '"' || token === '\\"') return '(?:\\\\?")'
    if (token === '\\\\') return '(?:\\\\\\\\)'
    if (token === '.' && /[*+]/.test(pattern[index + 1] ?? '')) return token
    // Any other that can stand for a control character.
    return token < ' ' || /^(?:\.|\[.|\\[sSWDpPxuUtfrav])/s.test(token)
      ? `(?:\\\\u[\\da-f]{4}|\\\\[bfrt]|\\\\?${token})`
      : token
  })
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  return Array.isArray(content)
    ? content
        .flatMap(block => (typeof block?.text === 'string' ? block.text : []))
        .join('\n')
    : ''
}

function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  return value && typeof value === 'object'
    ? Object.values(value).flatMap(stringsIn)
    : []
}

/** What an entry says, without what is not for reading, and no searches. */
function partsOf(entry: Entry): Part[] {
  if (entry.isMeta) return []
  const said = (content: unknown): Part => {
    const text = textOf(content)
    return {
      text,
      who:
        entry.type === 'assistant'
          ? 'assistant'
          : entry.isCompactSummary
            ? 'summary'
            : // The report of a task, or the output of a command.
              /^\s*<(?:task-notification|local-command-)/.test(text)
              ? 'tool result'
              : 'user',
    }
  }
  let parts: Part[] = []
  if (entry.type === 'attachment') {
    // Typed while the model was working.
    if (entry.attachment?.type === 'queued_command') {
      parts = [said(entry.attachment.prompt)]
    }
  } else if (entry.type === 'user' || entry.type === 'assistant') {
    const content = entry.message?.content
    parts = [said(content)]
    for (const block of Array.isArray(content) ? content : []) {
      if (block?.type === 'tool_result') {
        parts.push({ who: 'tool result', text: textOf(block.content) })
      } else if (block?.type === 'tool_use' && !/^(?:Grep|Glob)$/.test(block.name)) {
        const text = [block.name, ...stringsIn(block.input)].join('\n')
        if (!text.includes('.jsonl')) parts.push({ who: 'tool call', text })
      }
    }
  }
  return parts.filter(
    ({ who, text }) =>
      text &&
      (who !== 'tool result' ||
        !(text.startsWith(HEADING) || PRINTED_LINES.test(text))),
  )
}

/** The line that begins at `offset`, or nothing if it is no message. */
async function readEntry(
  file: FileHandle,
  offset: number,
): Promise<{ entry?: Entry; bytes: number }> {
  const chunks: Buffer[] = []
  let bytes = 0
  while (bytes < MAX_ENTRY_BYTES) {
    const size = bytes === 0 ? HEAD_BYTES : CHUNK_BYTES
    const { buffer, bytesRead } = await file.read(
      Buffer.allocUnsafe(size),
      0,
      size,
      offset + bytes,
    )
    const chunk = buffer.subarray(0, bytesRead)
    // Technical entries begin with their type, and some hold whole requests.
    if (
      bytes === 0 &&
      /^\{"type":"(?!user"|assistant"|attachment")/.test(
        chunk.toString('latin1', 0, 30),
      )
    ) {
      return { bytes: bytesRead }
    }
    const end = chunk.indexOf(10)
    chunks.push(end === -1 ? chunk : chunk.subarray(0, end))
    bytes += bytesRead
    if (end === -1 && bytesRead > 0) continue
    try {
      return { entry: JSON.parse(Buffer.concat(chunks).toString('utf8')), bytes }
    } catch {
      break
    }
  }
  return { bytes }
}

/** Where the pattern first matches in each text, as an index into it. */
async function firstMatches(
  pattern: string,
  texts: readonly string[],
  signal: AbortSignal,
): Promise<(number | undefined)[]> {
  const buffers = texts.map(text => Buffer.from(`${text}\n`, 'utf8'))
  const starts: number[] = []
  let length = 0
  for (const buffer of buffers) {
    starts.push(length)
    length += buffer.length
  }
  const found: (number | undefined)[] = texts.map(() => undefined)
  let index = 0
  // By ripgrep as well: the same syntax, and no pattern can take forever.
  await ripGrepStream(
    [
      '--no-config',
      '--ignore-case',
      '--text',
      '--encoding',
      'none',
      '--no-line-number',
      '--column',
      '--byte-offset',
      '--max-columns',
      '1',
      '-e',
      pattern,
    ],
    '-',
    AbortSignal.any([signal, AbortSignal.timeout(getRipgrepTimeoutMs())]),
    lines => {
      for (const line of lines) {
        // The column and where the line begins, after its number in old versions.
        const match = /^(?:\d+:)?(\d+):(\d+):/.exec(line)
        if (!match) continue
        const at = Number(match[2]) + Number(match[1]) - 1
        while (index + 1 < starts.length && starts[index + 1]! <= at) index++
        found[index] ??= buffers[index]!.toString(
          'utf8',
          0,
          at - starts[index]!,
        ).length
      }
    },
    { input: Buffer.concat(buffers) },
  )
  return found
}

/** The text around a match, and only `lines` around it if they are given. */
function textAround(
  text: string,
  at: number,
  room: number,
  lines?: { before: number; after: number },
): string {
  let from = Math.max(0, Math.min(at - Math.floor(room / 3), text.length - room))
  let to = from + room
  if (lines) {
    let start = at
    for (let i = 0; i <= lines.before && start > 0; i++) {
      start = text.lastIndexOf('\n', start - 1)
    }
    let end = at - 1
    for (let i = 0; i <= lines.after && end < text.length; i++) {
      const next = text.indexOf('\n', end + 1)
      end = next === -1 ? text.length : next
    }
    from = Math.max(from, start + (text[start] === '\n' ? 1 : 0))
    to = Math.min(to, end)
  }
  from = surrogateSafeStart(text, from)
  to = surrogateSafeEnd(text, to)
  const part = stripAnsi(text.slice(from, to))
  return [
    from > 0 && !lines ? '…' : '',
    lines
      ? part
      : part
          .replace(/[^\S\n]+/g, ' ')
          .replace(/ ?\n\s*/g, '\n')
          .trim(),
    to < text.length && !lines ? '…' : '',
  ].join('')
}

function localTime(time: number): string {
  const date = new Date(time)
  return new Date(time - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16)
    .replace('T', ' ')
}

/**
 * Searches saved conversations, or nothing if the files hold something else or
 * the pattern does not work, which the ordinary search then reports.
 */
export async function searchConversations({
  pattern,
  path,
  filters,
  lines,
  limit,
  offset,
  messages,
  signal,
}: {
  pattern: string
  path: string
  /** ripgrep's arguments for which files to search. */
  filters: readonly string[]
  /** Lines of context around the match, if they were asked for. */
  lines?: { before: number; after: number }
  limit?: number
  offset: number
  /** What the model sees already. */
  messages: readonly unknown[]
  signal: AbortSignal
}): Promise<{ content: string; count: number } | undefined> {
  // A key of the JSON is asked for, so the files themselves are meant.
  if (/"\s*:/.test(pattern)) return undefined

  const places: Place[] = []
  let known = false
  let all = true
  try {
    const found = await ripGrep(
      [
        '--no-config',
        '--ignore-case',
        '--hidden',
        '--no-ignore',
        '--text',
        '--with-filename',
        '--null',
        '--line-number',
        '--byte-offset',
        '--max-columns',
        '1',
        ...filters,
        '-e',
        patternInJson(pattern),
      ],
      path,
      signal,
      { strictErrors: true, globsRelativeToTarget: true },
    )
    const hits = new Map<string, { line: number; offset: number }[]>()
    for (const hit of found) {
      const match = /^([^\0]+)\0(\d+):(\d+):/.exec(hit)
      if (!match) continue
      const inFile = hits.get(match[1]!) ?? []
      inFile.push({ line: Number(match[2]), offset: Number(match[3]) })
      hits.set(match[1]!, inFile)
    }
    const files = await Promise.all(
      [...hits].map(async ([file, inFile]) => ({
        file,
        hits: inFile.reverse(),
        modified: await stat(file).then(
          stats => stats.mtimeMs,
          () => 0,
        ),
      })),
    )
    files.sort((a, b) => b.modified - a.modified || (a.file < b.file ? -1 : 1))

    const seen = new Set(
      (messages as Entry[]).flatMap(partsOf).map(part => part.text),
    )
    // Later entries of this conversation belong to the search itself.
    const now = (messages.at(-1) as Entry | undefined)?.timestamp
    const sessionId = getSessionId()
    let entries = 0
    let bytes = 0
    for (const { file, hits } of files) {
      // Conversations past their time are deleted while others are searched.
      const handle = await open(file).catch(() => undefined)
      if (!handle) continue
      try {
        for (const { line, offset } of hits) {
          signal.throwIfAborted()
          if (entries >= MAX_ENTRIES || bytes >= MAX_READ_BYTES) {
            all = false
            break
          }
          const { entry, bytes: read } = await readEntry(handle, offset)
          bytes += read
          if (typeof entry?.uuid !== 'string') continue
          known = true
          if (
            entry.sessionId === sessionId &&
            now !== undefined &&
            (entry.timestamp ?? '') >= now
          ) {
            continue
          }
          const parts = partsOf(entry).filter(part => !seen.has(part.text))
          if (parts.length > 0) entries++
          for (const part of parts) {
            places.push({ ...part, entry, file, line, at: 0 })
          }
        }
      } finally {
        await handle.close()
      }
    }
    if (found.length > 0 && !known) return undefined

    const matches = places.length
      ? await firstMatches(
          pattern,
          places.map(place => place.text),
          signal,
        )
      : []
    places.forEach((place, index) => {
      place.at = matches[index] ?? -1
    })
  } catch (error) {
    if (signal.aborted || error instanceof RipgrepTimeoutError) throw error
    return undefined
  }

  const time = ({ entry }: Place) => Date.parse(entry.timestamp ?? '') || 0
  const told = new Set<string>()
  const different = places
    .filter(place => place.at >= 0)
    .sort((a, b) => RANK[a.who] - RANK[b.who] || time(b) - time(a))
    .filter(({ text, at }) => {
      const key = text
        .slice(Math.max(0, at - 60), at + 60)
        .replace(/[^\p{L}\p{M}\p{N}]+/gu, '')
        .toLowerCase()
      if (key && told.has(key)) return false
      told.add(key)
      return true
    })
  const shown = different.slice(
    offset,
    offset + Math.min(limit || MAX_PLACES, MAX_PLACES),
  )
  if (shown.length === 0) {
    const days =
      getSettings_DEPRECATED()?.cleanupPeriodDays ?? DEFAULT_CLEANUP_PERIOD_DAYS
    return {
      count: 0,
      content:
        different.length > 0
          ? `${HEADING}${path}: only ${different.length} places match.`
          : `${HEADING}${path}: no match, not counting the messages you still see. Conversations are deleted ${days} days after their last use, so what is older can only be in the memories, the code and git.`,
    }
  }

  const room = lines
    ? Math.floor(MAX_CONTEXT_LENGTH / shown.length)
    : Math.min(MAX_PLACE_LENGTH, Math.floor(MAX_LENGTH / shown.length))
  const last = offset + shown.length
  return {
    count: shown.length,
    content: [
      `${HEADING}${path}, newest first, tool output last:`,
      ...shown.map(place => {
        const file = relative(path, place.file)
        return [
          time(place) ? `${localTime(time(place))} ` : '',
          place.who,
          place.entry.isSidechain ? ' (subagent)' : '',
          `, ${file ? `${file}:` : 'line '}${place.line}\n`,
          textAround(place.text, place.at, room, lines),
        ].join('')
      }),
      ...(last < different.length || !all
        ? [
            `Places ${offset + 1}-${last} of ${different.length}${all ? '' : ' or more'}. A rarer word, or one of these files as the path, finds the others.`,
          ]
        : []),
    ].join('\n\n'),
  }
}
