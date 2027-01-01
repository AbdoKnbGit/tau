import { Marked } from 'marked'
import { basename, isAbsolute, join, relative, resolve, sep } from 'path'
import { getOriginalCwd } from '../bootstrap/state.js'
import { formatFileSize } from '../utils/format.js'
import {
  type FrontmatterData,
  parseFrontmatter,
} from '../utils/frontmatterParser.js'
import { getFsImplementation } from '../utils/fsOperations.js'
import { type MemoryType, parseMemoryType } from './memoryTypes.js'

// MEMORY.md lists the notes of a memory folder, one line for each:
// `- [Title](file.md) — description`. A conversation opens with this list and
// finds a note only through its line, so the list has to name all of them.

export const ENTRYPOINT_NAME = 'MEMORY.md'
export const MAX_ENTRYPOINT_LINES = 200
// ~125 chars/line at 200 lines. At p97 today; catches long-line indexes that
// slip past the line cap (p100 observed: 197KB under 200 lines).
export const MAX_ENTRYPOINT_BYTES = 25_000

const MAX_LINE_LENGTH = 160
const MAX_TITLE_LENGTH = 80
/** Enough for the frontmatter and the first line of a note. */
const HEAD_BYTES = 4096
/** More than this many titles do not fit into the list anyway. */
const MAX_ADDED_LINES = 400
const NOTICE_LENGTH = 300

const RULES: readonly (MemoryType | undefined)[] = [
  'user',
  'feedback',
  'invariant',
]

/** What the user said about how to work: shortened last, and never removed. */
export const isRule = (type: MemoryType | undefined): boolean =>
  RULES.includes(type)

/**
 * Cut a MEMORY.md that is not a list of notes to the line AND byte caps,
 * appending a warning that names which cap fired. Line-truncates first
 * (natural boundary), then byte-truncates at the last newline before the cap
 * so we don't cut mid-line.
 */
export function truncateEntrypointContent(raw: string): string {
  const trimmed = raw.trim()
  const contentLines = trimmed.split('\n')
  const lineCount = contentLines.length
  const byteCount = trimmed.length

  const wasLineTruncated = lineCount > MAX_ENTRYPOINT_LINES
  // Check original byte count — long lines are the failure mode the byte cap
  // targets, so post-line-truncation size would understate the warning.
  const wasByteTruncated = byteCount > MAX_ENTRYPOINT_BYTES

  if (!wasLineTruncated && !wasByteTruncated) return trimmed

  let truncated = wasLineTruncated
    ? contentLines.slice(0, MAX_ENTRYPOINT_LINES).join('\n')
    : trimmed

  if (truncated.length > MAX_ENTRYPOINT_BYTES) {
    const cutAt = truncated.lastIndexOf('\n', MAX_ENTRYPOINT_BYTES)
    truncated = truncated.slice(0, cutAt > 0 ? cutAt : MAX_ENTRYPOINT_BYTES)
  }

  const reason =
    wasByteTruncated && !wasLineTruncated
      ? `${formatFileSize(byteCount)} (limit: ${formatFileSize(MAX_ENTRYPOINT_BYTES)}) — index entries are too long`
      : wasLineTruncated && !wasByteTruncated
        ? `${lineCount} lines (limit: ${MAX_ENTRYPOINT_LINES})`
        : `${lineCount} lines and ${formatFileSize(byteCount)}`

  return (
    truncated +
    `\n\n> WARNING: ${ENTRYPOINT_NAME} is ${reason}. Only part of it was loaded. Keep index entries to one line under ~200 chars; move detail into topic files.`
  )
}

// A private parser avoids changing (or inheriting) terminal Markdown extensions.
const markdown = new Marked()

/** The same for two spellings of one file name where the system ignores case. */
export function noteKey(file: string): string {
  return process.platform === 'linux' ? file : file.toLowerCase()
}

/** The note a link of the list leads to, relative to the folder. */
function noteBehind(href: string, memoryDir: string): string | undefined {
  // An address. One letter before the colon is a drive.
  if (/^[a-z][a-z\d+.-]+:/i.test(href)) return
  let target: string
  try {
    // Decode after dropping URL fragments, so an encoded '#' in a filename
    // remains part of the filename.
    target = decodeURIComponent(href.split(/[?#]/, 1)[0]!)
  } catch {
    return
  }
  const file = relative(memoryDir, resolve(memoryDir, target))
  if (!/\.md$/i.test(file) || isAbsolute(file) || file.startsWith(`..${sep}`)) {
    return
  }
  return file
}

/**
 * Those of the files that a Markdown link of any form in the text leads to.
 * Reading all of the Markdown can take long, so only for names that occur.
 */
function linkedNotes(
  text: string,
  memoryDir: string,
  files: readonly string[],
): Set<string> {
  const found = new Set<string>()
  const plain = text
    .replace(/(?:%[\da-f]{2})+/gi, encoded => {
      try {
        return decodeURIComponent(encoded)
      } catch {
        return encoded
      }
    })
    .toLowerCase()
  if (!files.some(file => plain.includes(basename(file).toLowerCase()))) {
    return found
  }
  markdown.walkTokens(markdown.lexer(text), token => {
    if (token.type !== 'link') return
    const file = noteBehind(token.href, memoryDir)
    if (file) found.add(noteKey(file))
  })
  return found
}

export function listsNote(
  index: string,
  memoryDir: string,
  file: string,
): boolean {
  const key = noteKey(file)
  return (
    index.split('\n').some(text => {
      const line = readLine(text, memoryDir)
      return line.file !== undefined && noteKey(line.file) === key
    }) || linkedNotes(index, memoryDir, [file]).has(key)
  )
}

/** `link` is the line without its description. */
type Line = { text: string; file?: string; link?: string }

// `- [Title](file.md)`: a title with brackets in it, a target in <> or ().
const LINK_LINE =
  /^\s*[-*+]\s+\[(?:[^[\]\\]|\\.|\[[^[\]]*\])*\]\((?:<([^<>]*)>|([^\s()]+(?:\([^\s()]*\)[^\s()]*)*))\)/

function readLine(text: string, memoryDir: string): Line {
  const match = LINK_LINE.exec(text)
  const file = match && noteBehind(match[1] ?? match[2]!, memoryDir)
  return file ? { text, file, link: match[0] } : { text }
}

export const withoutBom = (text: string): string =>
  text.charCodeAt(0) === 0xfeff ? text.slice(1) : text

function readHead(path: string): string {
  try {
    const { buffer, bytesRead } = getFsImplementation().readSync(path, {
      length: HEAD_BYTES,
    })
    return buffer.toString('utf8', 0, bytesRead)
  } catch {
    return ''
  }
}

/** Claude Code, which can share the folder, puts the type under `metadata`. */
export function noteType(
  frontmatter: FrontmatterData,
): MemoryType | undefined {
  const metadata = frontmatter.metadata as { type?: unknown } | null | undefined
  return parseMemoryType(frontmatter.type) ?? parseMemoryType(metadata?.type)
}

export function oneLine(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).replace(/\s+/g, ' ').trim()
    : ''
}

export function cut(text: string, length: number): string {
  const characters = [...text]
  if (characters.length <= length) return text
  const kept = characters.slice(0, length - 1).join('')
  const space = kept.lastIndexOf(' ')
  return `${(space > kept.length / 2 ? kept.slice(0, space) : kept).trimEnd()}…`
}

function linkTarget(file: string): string {
  return file
    .split(sep)
    .join('/')
    .replace(/[%#?()<>[\]\\\s]/g, character =>
      character === '('
        ? '%28'
        : character === ')'
          ? '%29'
          : encodeURIComponent(character),
    )
}

/** The line for a note, from the name and description in its frontmatter. */
export function memoryIndexLine(file: string, note: string): string {
  const { frontmatter, content } = parseFrontmatter(withoutBom(note))
  const title =
    cut(
      oneLine(frontmatter.name)
        .replace(/[\\`]/g, '')
        .replaceAll('[', '(')
        .replaceAll(']', ')'),
      MAX_TITLE_LENGTH,
    ) || basename(file).replace(/\.md$/i, '')
  const link = `- [${title}](${linkTarget(file)})`
  const description =
    oneLine(frontmatter.description) ||
    oneLine(/^[\s#*>-]*(\S.*)/.exec(content.trim())?.[1])
  return description
    ? `${link} — ${cut(description, Math.max(40, MAX_LINE_LENGTH - link.length - 3))}`
    : link
}

/**
 * The list after `files` went, with `line` for what took their place: where the
 * last of them was, as the list goes from old to new.
 */
export function replaceInIndex(
  index: string,
  memoryDir: string,
  files: readonly string[],
  line?: string,
): string {
  const gone = new Set(files.map(noteKey))
  const lines = index.split('\n')
  const isGone = lines.map(text => {
    const { file } = readLine(text, memoryDir)
    return file !== undefined && gone.has(noteKey(file))
  })
  const last = isGone.lastIndexOf(true)
  const kept = lines.flatMap((text, at) =>
    !isGone[at] ? [text] : at === last && line !== undefined ? [line] : [],
  )
  if (last !== -1 || line === undefined) return kept.join('\n')
  const gap = index === '' || index.endsWith('\n') ? '' : '\n'
  return `${index}${gap}${line}\n`
}

/** The list with the lines that `old` had for `files`, each behind the line it came after. */
export function putBackInIndex(
  index: string,
  old: string,
  memoryDir: string,
  files: readonly string[],
): string {
  const wanted = new Set(files.map(noteKey))
  const lines = index.split('\n')
  let next = 0
  for (const text of old.split('\n')) {
    const { file } = readLine(text, memoryDir)
    if (file !== undefined && wanted.has(noteKey(file))) {
      lines.splice(next++, 0, text)
    } else if (text.trim()) {
      next = lines.indexOf(text) + 1 || next
    }
  }
  return lines.join('\n')
}

/** How full the list is, as a share of what a conversation opens with. */
export function indexFill(index: string): number {
  const text = index.trim()
  return Math.max(
    text.length / MAX_ENTRYPOINT_BYTES,
    text.split('\n').length / MAX_ENTRYPOINT_LINES,
  )
}

/**
 * MEMORY.md as the conversation opens with it. That is the file itself as long
 * as it is right. The line of a deleted note is left out, a note without a
 * line gets one, and a list that is too long loses descriptions before it
 * loses notes. The file stays as it is.
 *
 * The same folder always gives the same text, as it stands in front of a
 * conversation, where a difference costs the prompt cache.
 */
export function memoryIndexView(raw: string, memoryDir: string): string {
  const text = raw.trim()
  const fs = getFsImplementation()
  let names: string[]
  try {
    // eslint-disable-next-line custom-rules/no-sync-fs
    names = fs.readdirStringSync(memoryDir)
  } catch {
    return truncateEntrypointContent(raw)
  }
  names = names
    .filter(name => /\.md$/i.test(name) && name.toUpperCase() !== 'MEMORY.MD')
    .sort()
  const notes = new Set(names.map(noteKey))
  const isThere = (file: string) =>
    notes.has(noteKey(file)) ||
    fs.existsSync(join(memoryDir, file)) ||
    // A file of the project that the user put on the list.
    fs.existsSync(resolve(getOriginalCwd(), file))

  let lines = (text ? text.split('\n') : []).map(line =>
    readLine(line, memoryDir),
  )
  const listed = new Map<string, Line[]>()
  for (const line of lines) {
    if (!line.file) continue
    const key = noteKey(line.file)
    const same = listed.get(key)
    if (same) same.push(line)
    else listed.set(key, [line])
  }

  const leftOut = new Set<Line>()
  for (const same of listed.values()) {
    const file = same[0]!.file!
    if (!isThere(file)) {
      for (const line of same) leftOut.add(line)
    } else if (same.length > 1) {
      // Somebody wrote a line besides the one that was added automatically.
      const added = memoryIndexLine(file, readHead(join(memoryDir, file)))
      const texts = new Set<string>()
      for (const line of same) {
        const own = line.text.trimEnd()
        if (own === added || texts.has(own)) leftOut.add(line)
        texts.add(own)
      }
      if (same.every(line => leftOut.has(line))) leftOut.delete(same[0]!)
    }
  }
  lines = lines.filter(line => !leftOut.has(line))

  let unlisted = names.filter(name => !listed.has(noteKey(name)))
  const linked = linkedNotes(text, memoryDir, unlisted)
  unlisted = unlisted.filter(name => !linked.has(noteKey(name)))
  for (const name of unlisted.slice(0, MAX_ADDED_LINES)) {
    const note = readHead(join(memoryDir, name))
    const { frontmatter } = parseFrontmatter(withoutBom(note))
    // Not any other Markdown file that lies in the folder.
    if (
      noteType(frontmatter) ||
      (oneLine(frontmatter.name) && oneLine(frontmatter.description))
    ) {
      lines.push(readLine(memoryIndexLine(name, note), memoryDir))
    }
  }

  const view = lines
    .map(line => line.text)
    .join('\n')
    .trim()
  return view.length <= MAX_ENTRYPOINT_BYTES
    ? view
    : (shortenedList(lines, memoryDir) ?? truncateEntrypointContent(raw))
}

/**
 * The list within the limit: the oldest lines show only their title, those
 * with the user's rules last. Nothing if it does not fit even so, because most
 * of it is other text.
 */
function shortenedList(lines: Line[], memoryDir: string): string | undefined {
  const entries = lines.filter(line => line.file)
  const rules: Line[] = []
  const leftOut = new Set<Line>()
  let shortened = 0
  let length = lines.reduce(
    (sum, line) => sum + line.text.length + 1,
    NOTICE_LENGTH,
  )
  const fits = () => length <= MAX_ENTRYPOINT_BYTES
  const shorten = (line: Line) => {
    length -= line.text.length - line.link!.length
    line.text = line.link!
    shortened++
  }
  const leaveOut = (line: Line) => {
    length -= line.text.length + 1
    leftOut.add(line)
  }

  for (const line of entries) {
    if (fits()) break
    const head = withoutBom(readHead(join(memoryDir, line.file!)))
    if (isRule(noteType(parseFrontmatter(head).frontmatter))) {
      rules.push(line)
    } else {
      shorten(line)
    }
  }
  for (const line of rules) {
    if (fits()) break
    shorten(line)
  }
  for (const line of entries) {
    if (fits()) break
    if (!rules.includes(line)) leaveOut(line)
  }
  for (const line of rules) {
    if (fits()) break
    leaveOut(line)
  }
  if (!fits()) return

  return [
    ...lines.filter(line => !leftOut.has(line)).map(line => line.text),
    '',
    `> This list is long: ${shortened - leftOut.size} older entries show only their title${leftOut.size > 0 ? `, and ${leftOut.size} more notes are only in the folder` : ''}. The notes themselves are complete.`,
  ]
    .join('\n')
    .trim()
}
