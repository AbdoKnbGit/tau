import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHUNK_SIZE, openForScan, readCapped, readEditContext } from './readEditContext.js'

const dir = mkdtempSync(join(tmpdir(), 'tau-edit-context-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const file = join(dir, 'menu.txt')
const context = (bytes: Buffer, needle: string, lines = 2) => {
  writeFileSync(file, bytes)
  return readEditContext(file, needle, lines)
}

const menu = Array.from({ length: 9 }, (_, i) => `café n° ${i + 1} à ${i + 5} F`)
const text = menu.join('\n') + '\n'
const encodings: Array<[string, (text: string) => Buffer]> = [
  ['UTF-8', text => Buffer.from(text, 'utf8')],
  ['Latin-1', text => Buffer.from(text, 'latin1')],
  ['UTF-16', text => Buffer.from(String.fromCharCode(0xfeff) + text, 'utf16le')],
]

for (const [name, encode] of encodings) {
  for (const [ends, bytes] of [
    ['LF', encode(text)],
    ['CRLF', encode(text.replaceAll('\n', '\r\n'))],
  ] as const) {
    test(`the lines around an edit in a ${name} file with ${ends}`, async () => {
      expect(await context(bytes, 'n° 5 à')).toEqual({
        content: menu.slice(2, 7).join('\n') + '\n',
        lineOffset: 3,
        truncated: false,
      })
      // An edit without any accent: they are in the lines around it.
      expect((await context(bytes, '13 F'))?.content).toBe(menu.slice(6).join('\n') + '\n')
      // Over two lines, and up to the end of one.
      expect(await context(bytes, `${menu[3]}\n${menu[4]}\n`, 1)).toEqual({
        content: menu.slice(2, 7).join('\n') + '\n',
        lineOffset: 3,
        truncated: false,
      })
      expect(await context(bytes, 'thé')).toEqual({ content: '', lineOffset: 1, truncated: false })
    })
  }

  test(`the whole of a ${name} file`, async () => {
    writeFileSync(file, encode(text.replaceAll('\n', '\r\n')))
    const handle = (await openForScan(file))!
    try {
      expect((await readCapped(handle))?.replace(String.fromCharCode(0xfeff), '')).toBe(text)
    } finally {
      await handle.close()
    }
  })

  test(`a very long line of a ${name} file is cut`, async () => {
    const found = await context(encode(`${'a'.repeat(50_000)}é here ${'b'.repeat(50_000)}é`), 'here')
    expect(found?.content).toContain('é here b')
    expect(found!.content.length).toBeLessThan(CHUNK_SIZE * 2 + 10)
    expect(found?.lineOffset).toBe(1)
  })
}

test('a UTF-8 file with a broken byte shows it as such', async () => {
  const bytes = Buffer.concat([Buffer.from('thé, pâté\n'), Buffer.from([0xe9]), Buffer.from(' red\n')])
  expect((await context(bytes, 'red'))?.content).toBe(`thé, pâté\n${String.fromCharCode(0xfffd)} red\n`)
})
