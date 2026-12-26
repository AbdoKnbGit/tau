/**
 * How a text file becomes a string and goes back to disk, shared by every tool
 * that reads a file and rewrites part of it: the bytes an edit does not touch
 * must come back as they were, also in a file that is not UTF-8.
 *
 * A leaf on purpose: fileRead.ts and readFileInRange.ts import it, and tests
 * can run it on its own.
 */

import { diffChars } from 'diff'
import { isUtf8 } from 'node:buffer'

/** Node has no windows-1252 encoding; encodeFileText maps it to bytes itself. */
export type FileEncoding = BufferEncoding | 'windows-1252'

/**
 * The Read tool streams a file from this size on, as UTF-8 whatever it holds.
 * An edit has to match the text the model saw, so it decodes them the same way.
 */
export const STREAMED_FILE_SIZE = 10 * 1024 * 1024 // 10 MB

/** What a decoder puts in place of bytes that are not UTF-8. */
export const REPLACEMENT = String.fromCharCode(0xfffd)
const REPLACEMENT_BYTES = Buffer.from(REPLACEMENT, 'utf8')
/** Past this, a U+FFFD between two changes of a rewritten file is a new one. */
const ALIGN_TIMEOUT_MS = 1000

/**
 * Bytes 0x80 to 0x9F in windows-1252, as the WHATWG encoding standard has them:
 * five are undefined there and stand for themselves, so all 256 bytes survive
 * a round trip. Everywhere else windows-1252 and latin1 agree.
 */
const WINDOWS_1252_HIGH = [
  0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021,
  0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f,
  0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
].map(code => String.fromCharCode(code))
const WINDOWS_1252_BYTES = new Map(
  WINDOWS_1252_HIGH.map((char, i) => [char, String.fromCharCode(0x80 + i)]),
)
// eslint-disable-next-line no-control-regex
const NOT_WINDOWS_1252 = new RegExp(
  `[^\\x00-\\x7f\\xa0-\\xff${WINDOWS_1252_HIGH.join('')}]`,
  'u',
)

/**
 * The text of a file, and the encoding that writes it back. A file that is not
 * UTF-8 reads as windows-1252, the usual encoding of older Western files, so
 * its accents and quotes show as themselves. A UTF-8 file with a few broken
 * bytes stays UTF-8: they show as U+FFFD, and encodeFileText restores them.
 */
export function decodeFileBytes(bytes: Buffer): {
  text: string
  encoding: FileEncoding
} {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: bytes.toString('utf16le'), encoding: 'utf16le' }
  }
  const text = bytes.toString('utf8')
  if (
    bytes.length >= STREAMED_FILE_SIZE ||
    isUtf8(bytes) ||
    !isMostlyBroken(bytes, text)
  ) {
    return { text, encoding: 'utf8' }
  }
  return {
    text: bytes
      .toString('latin1')
      .replace(/[\x80-\x9f]/g, char => WINDOWS_1252_HIGH[char.charCodeAt(0) - 0x80]!),
    encoding: 'windows-1252',
  }
}

/** Whether bytes that are not UTF-8 outnumber the UTF-8 characters above ASCII. */
function isMostlyBroken(bytes: Buffer, text: string): boolean {
  if (text.charCodeAt(0) === 0xfeff) return false // a UTF-8 byte order mark
  let replaced = 0
  let valid = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0xfffd) replaced++
    // The second half of a surrogate pair is not another character.
    else if (code > 0x7f && (code < 0xdc00 || code > 0xdfff)) valid++
  }
  // U+FFFD can also be in the file as a character of its own.
  let at = bytes.indexOf(REPLACEMENT_BYTES)
  while (at !== -1) {
    replaced--
    valid++
    at = bytes.indexOf(REPLACEMENT_BYTES, at + REPLACEMENT_BYTES.length)
  }
  return replaced > valid
}

/** The first character of `text` that a file in `encoding` cannot hold. */
export function characterMissingFrom(
  encoding: FileEncoding,
  text: string,
): string | undefined {
  return encoding === 'windows-1252'
    ? NOT_WINDOWS_1252.exec(text)?.[0]
    : undefined
}

export function missingCharacterMessage(character: string): string {
  return `This file is not UTF-8. It reads as windows-1252, which has no "${character}", so nothing was written. Use only characters that windows-1252 has, or convert the file to UTF-8 first.`
}

/**
 * `text` in a form Node can write. For UTF-8 text, every U+FFFD that stands
 * for broken bytes of the file on disk is written as those bytes again;
 * `readCurrent` gives that file, and is called only when there is a U+FFFD.
 */
export function encodeFileText(
  text: string,
  encoding: FileEncoding,
  readCurrent: () => Buffer | undefined,
): { text: string; encoding: BufferEncoding } {
  if (encoding === 'windows-1252') {
    const missing = characterMissingFrom(encoding, text)
    if (missing !== undefined) throw new Error(missingCharacterMessage(missing))
    return {
      // eslint-disable-next-line no-control-regex
      text: text.replace(/[^\x00-\xff]/g, char => WINDOWS_1252_BYTES.get(char)!),
      encoding: 'latin1',
    }
  }
  if ((encoding === 'utf8' || encoding === 'utf-8') && text.includes(REPLACEMENT)) {
    const current = readCurrent()
    if (current && !isUtf8(current)) {
      return {
        text: restoreBrokenBytes(text, current).toString('latin1'),
        encoding: 'latin1',
      }
    }
  }
  return { text, encoding }
}

function restoreBrokenBytes(text: string, current: Buffer): Buffer {
  const broken = replacedSequences(current)
  // Line endings may have been normalized since the read. That moves no U+FFFD
  // past another, so their order is all that is taken from these two copies.
  const was = current.toString('utf8').replaceAll('\r\n', '\n')
  // This runtime's decoder counts them in another way: restore nothing.
  if (broken.length !== positions(was).length) return Buffer.from(text, 'utf8')
  const source = matchReplacements(was, text.replaceAll('\r\n', '\n'))
  const parts: Buffer[] = []
  text.split(REPLACEMENT).forEach((part, i) => {
    if (i > 0) parts.push(broken[source[i - 1]!] ?? REPLACEMENT_BYTES)
    parts.push(Buffer.from(part, 'utf8'))
  })
  return Buffer.concat(parts)
}

/**
 * The bytes behind each U+FFFD of `bytes.toString('utf8')`, in order. Decoders
 * emit one per longest prefix of a valid sequence (WHATWG, Unicode table 3-7).
 */
function replacedSequences(bytes: Buffer): Buffer[] {
  const found: Buffer[] = []
  for (let i = 0; i < bytes.length; ) {
    const lead = bytes[i]!
    if (lead < 0x80) {
      i++
      continue
    }
    const continuation =
      lead >= 0xc2 && lead <= 0xdf ? 1
      : lead >= 0xe0 && lead <= 0xef ? 2
      : lead >= 0xf0 && lead <= 0xf4 ? 3
      : 0
    const last = i + continuation
    // Only the byte after the lead has limits of its own.
    let low = lead === 0xe0 ? 0xa0 : lead === 0xf0 ? 0x90 : 0x80
    let high = lead === 0xed ? 0x9f : lead === 0xf4 ? 0x8f : 0xbf
    let end = i + 1
    while (end <= last && bytes[end]! >= low && bytes[end]! <= high) {
      end++
      low = 0x80
      high = 0xbf
    }
    const sequence = bytes.subarray(i, end)
    if (continuation === 0 || end <= last || sequence.equals(REPLACEMENT_BYTES)) {
      found.push(sequence)
    }
    i = end
  }
  return found
}

/** For each U+FFFD of `now`, which one of `was` it is, or -1 for a new one. */
function matchReplacements(was: string, now: string): number[] {
  const before = positions(was)
  const after = positions(now)
  if (before.length === after.length) return after.map((_, i) => i)

  // Some were removed or added. Around that change the text is the same.
  const longest = Math.min(was.length, now.length)
  let start = 0
  while (start < longest && was.charCodeAt(start) === now.charCodeAt(start)) start++
  let end = 0
  while (
    end < longest - start &&
    was.charCodeAt(was.length - 1 - end) === now.charCodeAt(now.length - 1 - end)
  ) end++
  const head = before.filter(at => at < start).length
  const tail = before.filter(at => at >= was.length - end).length
  const source = after.map((_, i) =>
    i < head ? i
    : i >= after.length - tail ? before.length - (after.length - i)
    : -1,
  )
  const changes = diffChars(
    was.slice(start, was.length - end),
    now.slice(start, now.length - end),
    { timeout: ALIGN_TIMEOUT_MS },
  )
  let from = head
  let to = head
  for (const { value, added, removed } of changes ?? []) {
    const count = positions(value).length
    if (!added && !removed) {
      for (let i = 0; i < count; i++) source[to + i] = from + i
    }
    if (!added) from += count
    if (!removed) to += count
  }
  return source
}

function positions(text: string): number[] {
  const found: number[] = []
  for (let at = text.indexOf(REPLACEMENT); at !== -1; at = text.indexOf(REPLACEMENT, at + 1)) {
    found.push(at)
  }
  return found
}
