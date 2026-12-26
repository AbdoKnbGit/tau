/**
 * Files that are not UTF-8: what the model reads, and that an edit leaves
 * every other byte alone.
 *
 * Run:  bun run src/utils/fileEncoding.test.ts
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync as readBytes, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  characterMissingFrom,
  decodeFileBytes,
  encodeFileText,
  STREAMED_FILE_SIZE,
} from './fileEncoding.js'
import { readFileSyncWithMetadata } from './fileRead.js'
import { readFileInRange } from './readFileInRange.js'

const BROKEN = String.fromCharCode(0xfffd)
const utf8 = (text: string): Buffer => Buffer.from(text, 'utf8')
const latin1 = (text: string): Buffer => Buffer.from(text, 'latin1')
const bytes = (...values: number[]): Buffer => Buffer.from(values)

/** What lands on disk when `text` replaces a file holding `current`. */
function written(text: string, current: Buffer): Buffer {
  const encoded = encodeFileText(text, decodeFileBytes(current).encoding, () => current)
  return Buffer.from(encoded.text, encoded.encoding)
}

/** The bytes after an edit made on the decoded text, as the tools make it. */
function edited(current: Buffer, change: (text: string) => string): Buffer {
  return written(change(decodeFileBytes(current).text), current)
}

let passed = 0
function test(name: string, run: () => void): void {
  run()
  passed++
  console.log(`  ok  ${name}`)
}

test('all 256 bytes survive as windows-1252', () => {
  const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i))
  assert.equal(decodeFileBytes(all).encoding, 'windows-1252')
  assert.deepEqual(edited(all, text => text), all)
})

test('older Western files show their own characters', () => {
  const file = bytes(0x63, 0x61, 0x66, 0xe9, 0x20, 0x93, 0x68, 0x69, 0x94, 0x20, 0x80, 0x35, 0x20, 0xb7)
  assert.equal(decodeFileBytes(file).text, 'café “hi” €5 ·')
  assert.deepEqual(
    edited(file, text => text.replace('hi', 'né — ok')),
    bytes(0x63, 0x61, 0x66, 0xe9, 0x20, 0x93, 0x6e, 0xe9, 0x20, 0x97, 0x20, 0x6f, 0x6b, 0x94, 0x20, 0x80, 0x35, 0x20, 0xb7),
  )
})

test('a character windows-1252 lacks is refused, not replaced', () => {
  const file = latin1('caf\xe9\n')
  assert.throws(() => edited(file, text => `${text}😀`), /has no "😀".*nothing was written/)
  assert.equal(characterMissingFrom('windows-1252', 'Ünï — “ok” €'), undefined)
  assert.equal(characterMissingFrom('windows-1252', 'a → b'), '→')
  assert.equal(characterMissingFrom('windows-1252', String.fromCharCode(0x93)), String.fromCharCode(0x93))
  assert.equal(characterMissingFrom('utf8', 'a → 😀'), undefined)
})

test('UTF-8, ASCII, empty and byte-order-marked files are untouched by all this', () => {
  for (const text of ['', 'plain\r\n', '日本語 — prêt 😀\n', `${String.fromCharCode(0xfeff)}é\n`, `was ${BROKEN} here\n`]) {
    assert.deepEqual(decodeFileBytes(utf8(text)), { text, encoding: 'utf8' })
    assert.deepEqual(edited(utf8(text), t => `${t}→`), utf8(`${text}→`))
  }
  const utf16 = Buffer.concat([bytes(0xff, 0xfe), Buffer.from('é → 😀\r\n', 'utf16le')])
  assert.equal(decodeFileBytes(utf16).encoding, 'utf16le')
  assert.deepEqual(edited(utf16, text => text), utf16)
})

test('a UTF-8 file with broken bytes stays readable and keeps them', () => {
  const file = Buffer.concat([utf8('日本語のメモ — prêt\r\n'), bytes(0x61, 0xe9, 0x62, 0x0d, 0x0a), utf8('color = red\r\n終わり'), bytes(0xe7, 0xb5)])
  const { text, encoding } = decodeFileBytes(file)
  assert.equal(encoding, 'utf8')
  assert.equal(text, `日本語のメモ — prêt\r\na${BROKEN}b\r\ncolor = red\r\n終わり${BROKEN}`)
  assert.deepEqual(
    edited(file, t => t.replace('red', 'blue →')),
    Buffer.concat([utf8('日本語のメモ — prêt\r\n'), bytes(0x61, 0xe9, 0x62, 0x0d, 0x0a), utf8('color = blue →\r\n終わり'), bytes(0xe7, 0xb5)]),
  )
  // A byte order mark says UTF-8 even when nothing else above ASCII is valid.
  assert.equal(decodeFileBytes(Buffer.concat([bytes(0xef, 0xbb, 0xbf), bytes(0x61, 0xe9, 0xe8)])).encoding, 'utf8')
})

test('fixing some broken characters keeps the bytes of the others', () => {
  // é, è, ï and ü as latin1 bytes in a file that is otherwise UTF-8.
  const file = Buffer.concat([utf8('日本語のメモです\n'), latin1('caf\xe9 na\xefve\ntr\xe8s caf\xe9\nm\xfcde\n')])
  assert.deepEqual(
    edited(file, t => t.replaceAll(`caf${BROKEN}`, 'café')),
    Buffer.concat([utf8('日本語のメモです\ncafé '), latin1('na\xefve\ntr\xe8s '), utf8('café\n'), latin1('m\xfcde\n')]),
  )
  // The model writes the whole file again: fixed one, changed a line, kept two.
  assert.deepEqual(
    written(`Notes\ncafé na${BROKEN}ve\ntr${BROKEN}s good\nm${BROKEN}de\n`, file),
    Buffer.concat([utf8('Notes\ncafé '), latin1('na\xefve\ntr\xe8s good\nm\xfcde\n')]),
  )
  // A new U+FFFD that stands for nothing on disk is written as one.
  assert.deepEqual(
    edited(file, t => `${BROKEN} new\n${t}`),
    Buffer.concat([utf8(`${BROKEN} new\n`), file]),
  )
})

test('line endings may be normalized between the read and the write', () => {
  const file = Buffer.concat([utf8('日本語\r\n'), bytes(0xe9, 0x0a), utf8('b\r\n'), bytes(0xe8, 0x0d, 0x0a)])
  const { text } = decodeFileBytes(file)
  const normalized = text.replaceAll('\r\n', '\n').replace('b', 'B').split('\n').join('\r\n')
  assert.deepEqual(written(normalized, file), Buffer.concat([utf8('日本語\r\n'), bytes(0xe9), utf8('\r\nB\r\n'), bytes(0xe8, 0x0d, 0x0a)]))
})

test('a file the Read tool streams is decoded as it streams it, and still loses nothing', () => {
  const line = latin1('caf\xe9;1\n')
  const file = Buffer.alloc(Math.ceil(STREAMED_FILE_SIZE / line.length) * line.length, line)
  const { text, encoding } = decodeFileBytes(file)
  assert.equal(encoding, 'utf8')
  const at = Math.floor(text.length / 2)
  const from = text.indexOf(';1', at)
  const started = performance.now()
  const after = written(`${text.slice(0, from)};2${text.slice(from + 2)}`, file)
  assert.ok(performance.now() - started < 5000, 'too slow for a large file')
  const expected = Buffer.from(file)
  expected[from + 1] = 0x32
  assert.ok(after.equals(expected), 'a large file changed outside the edit')
  assert.equal(decodeFileBytes(file.subarray(0, line.length * 10)).encoding, 'windows-1252')
})

test('random files and random edits: every byte outside the edit is kept', () => {
  let seed = 20261226
  const random = (below: number): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
    return seed % below
  }
  const pieces = [
    () => utf8('plain text '), () => utf8('\n'), () => utf8('\r\n'), () => utf8('日本語'), () => utf8('é—“'), () => utf8('😀'),
    () => bytes(0x80 + random(128)), () => bytes(0x80 + random(128), 0x80 + random(128)),
    () => utf8('😀').subarray(0, 1 + random(3)), () => utf8('語').subarray(0, 1 + random(2)), () => utf8(BROKEN),
  ]
  const seen = { utf8: 0, 'windows-1252': 0, broken: 0, repaired: 0 }
  for (let round = 0; round < 6000; round++) {
    const make = (): Buffer => Buffer.concat(Array.from({ length: random(12) }, () => pieces[random(pieces.length)]!()))
    const [head, tail] = [make(), make()]
    const file = Buffer.concat([head, utf8('<<OLD>>'), tail])
    if (file[0] === 0xff && file[1] === 0xfe) continue
    const { text, encoding } = decodeFileBytes(file)
    seen[encoding as 'utf8' | 'windows-1252']++
    if (encoding === 'utf8' && text.includes(BROKEN)) seen.broken++
    const now = written(text.replace('<<OLD>>', '<<a new one>>'), file)
    assert.ok(
      now.equals(Buffer.concat([head, utf8('<<a new one>>'), tail])),
      `round ${round} (${encoding}): ${file.toString('hex')} became ${now.toString('hex')}`,
    )
    // Repairing one broken character everywhere must not move the others.
    const damaged = Buffer.concat([utf8('日本語日本語日本語日本語'), head, latin1('caf\xe9<<'), tail, latin1('caf\xe9<<'), head])
    if (decodeFileBytes(damaged).encoding !== 'utf8') continue
    const repaired = edited(damaged, t => t.replaceAll(`caf${BROKEN}<<`, 'café<<'))
    assert.ok(
      repaired.equals(Buffer.concat([utf8('日本語日本語日本語日本語'), head, utf8('café<<'), tail, utf8('café<<'), head])),
      `round ${round} (repair): ${damaged.toString('hex')} became ${repaired.toString('hex')}`,
    )
    seen.repaired++
  }
  assert.ok(Object.values(seen).every(count => count > 1000), JSON.stringify(seen))
})

const folder = mkdtempSync(join(tmpdir(), 'tau-encoding-'))
try {
  // Edit compares its own read with what the Read tool recorded: same text.
  for (const [name, content] of [
    ['latin1.txt', latin1('caf\xe9\r\n\x93q\x94\r\n')],
    ['broken.txt', Buffer.concat([utf8('日本語\n'), bytes(0xe9, 0x0a)])],
    ['utf16.txt', Buffer.concat([bytes(0xff, 0xfe), Buffer.from('caf\xe9\r\n', 'utf16le')])],
    ['utf8.txt', utf8('café 😀\n')],
  ] as const) {
    const file = join(folder, name)
    writeFileSync(file, content)
    const read = await readFileInRange(file)
    const metadata = readFileSyncWithMetadata(file)
    assert.equal(read.content, metadata.content.replace(/^\uFEFF/, ''), name)
    assert.ok(read.content.startsWith(name === 'broken.txt' ? '日本語' : 'café'), `${name}: ${read.content}`)
    assert.deepEqual(readBytes(file), content)
  }
  passed++
  console.log('  ok  the Read tool and the editing tools decode a file alike')
} finally {
  rmSync(folder, { recursive: true, force: true })
}

console.log(`\n${passed} passed`)
