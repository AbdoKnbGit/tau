/**
 * `/memory clean` without its window: what the model is asked, which of its
 * answers count, and that every change can be taken back.
 *
 * Run: bun test src/memdir/cleanUpNotes.test.ts
 */
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { type ChangeMade, changeNotes, undoNoteChanges } from './changeNotes.js'
import {
  type Ask,
  findNoteChanges,
  type NoteChange,
  mostRead,
  notesListFill,
  readNotes,
  type SearchOptions,
} from './cleanUpNotes.js'
import { getLearnedPath, MAX_LEARNED_BYTES, undoLearned } from './learned.js'
import { memoryIndexLine, memoryIndexView } from './memoryIndex.js'

const DAY = 86_400_000
const START = Date.UTC(2026, 0, 1)
const configDir = process.env.CLAUDE_CONFIG_DIR
let home: string
let dir: string
let age: number

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tau-clean-up-'))
  dir = join(home, 'notes')
  mkdirSync(dir)
  process.env.CLAUDE_CONFIG_DIR = join(home, 'config')
  age = 0
})
afterEach(() => {
  if (configDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = configDir
  rmSync(home, { recursive: true, force: true })
})

const note = (name: string, body = 'What was found.', type = 'project') =>
  `---\nname: ${name}\ndescription: About ${name}\ntype: ${type}\n---\n\n${body}\n`

/** Each a day younger than the one before, and with a line in the list. */
function save(file: string, text: string, newline = '\n'): void {
  const path = join(dir, file)
  writeFileSync(path, text)
  utimesSync(path, new Date(), new Date(START + ++age * DAY))
  const list = join(dir, 'MEMORY.md')
  writeFileSync(list, `${memoryIndexLine(file, text)}${newline}`, { flag: 'a' })
}

const read = (file: string): string => readFileSync(join(dir, file), 'utf8')
const files = (): string[] => readdirSync(dir).sort()
/** All of the folder: names, contents and ages. */
const folder = () =>
  files().map(file => [
    file,
    readFileSync(join(dir, file), 'latin1'),
    file === 'MEMORY.md' ? 0 : Math.round(statSync(join(dir, file)).mtimeMs),
  ])

const long = 'The work went on step by step, as described here. '.repeat(20)
const joinOf = (notes: string, name = 'joined', more = '') =>
  `<join notes="${notes}"${more}>\n---\nname: ${name}\ndescription: What both say\n---\nWhat still counts.\n</join>`

async function search(answer: string | Ask, options?: Partial<SearchOptions>) {
  const asked: { rules: string; question: string }[] = []
  const found = await findNoteChanges(await readNotes(dir), {
    ask: async (rules, question) => {
      asked.push({ rules, question })
      return typeof answer === 'string' ? answer : answer(rules, question)
    },
    window: 200_000,
    atOnce: 3,
    root: home,
    signal: new AbortController().signal,
    ...options,
  })
  return { ...found, asked }
}
const namesOf = (changes: NoteChange[]) =>
  changes.map(({ notes, joined, forAll, reason }) => [
    notes.map(({ file }) => file.replace('.md', '')).join('+'),
    joined?.file ?? forAll ?? reason,
  ])
const madeOf = (made: ChangeMade[]) =>
  made.map(({ gone, joined }) => [
    gone.map(file => file.replace('.md', '')).join('+'),
    joined?.file,
  ])

describe('notes', () => {
  test('are read in the formats of Tau and Claude Code, the oldest first', async () => {
    save('b.md', note('b'))
    save('a.md', `---\nname: a\ndescription: "A: quoted"\nmetadata:\n  type: feedback\n---\nx\n`)
    save('listed.md', '# Without frontmatter\n')
    save('bom.md', `${String.fromCodePoint(0xfeff)}${note('bom')}`)
    writeFileSync(join(dir, 'readme.md'), '# Not a note\n')
    writeFileSync(join(dir, 'other.txt'), note('other'))
    writeFileSync(join(dir, 'latin.md'), Buffer.from(note('caf\xe9'), 'latin1'))
    mkdirSync(join(dir, 'learned.md'))
    try {
      symlinkSync(join(dir, 'a.md'), join(dir, 'link.md'))
    } catch {
      // Windows lets only some users make links.
    }
    expect((await readNotes(dir)).map(({ file, type, name }) => [file, type, name])).toEqual([
      ['b.md', 'project', 'b'],
      ['a.md', 'feedback', 'a'],
      ['listed.md', undefined, 'listed'],
      ['bom.md', 'project', 'bom'],
    ])
    expect(await readNotes(join(home, 'nowhere'))).toEqual([])
  })

  test('know how full their list is', () => {
    expect(notesListFill(dir)).toBeUndefined()
    writeFileSync(join(dir, 'MEMORY.md'), 'x'.repeat(5_000))
    expect(notesListFill(dir)).toBe(0.2)
    writeFileSync(join(dir, 'MEMORY.md'), 'x\n'.repeat(190))
    expect(notesListFill(dir)).toBe(0.95)
  })
})

describe('the search', () => {
  test('shows few notes at once, with what is gone from the project', async () => {
    mkdirSync(join(home, 'src'))
    writeFileSync(join(home, 'src', 'there.ts'), '')
    save('one.md', note('one', 'See src/there.ts and src\\gone.ts, https://x.test/src/a.html and other/file.ts.'))
    save('two.md', note('two'))
    const { asked, changes } = await search('<none/>')
    expect(changes).toEqual([])
    expect(asked).toHaveLength(1)
    expect(asked[0]!.question).toContain('<note number="1" kind="project" changed="2026-01-02" names-files-that-are-gone="src/gone.ts">\n---\nname: one')
    expect(asked[0]!.question).toContain('<note number="2" kind="project" changed="2026-01-03">\n---\nname: two')
  })

  test('lets the model pick from a long list first, and reads only that', async () => {
    for (let i = 1; i <= 40; i++) save(`n${i}.md`, note(`n${i}`, `${i}: ${long.repeat(3)}`))
    const { asked, changes } = await search(async rules =>
      rules.includes('<group>')
        ? '<group>3, 4, 99</group> and <group>4, 30</group>'
        : '<none/>',
    )
    expect(changes).toEqual([])
    expect(asked).toHaveLength(3)
    expect(asked[0]!.question.match(/^\d+\. project, 2026-/gm)).toHaveLength(40)
    expect(asked[0]!.question).not.toContain('step by step')
    // 99 does not exist, and 4 was in the first group already.
    expect(asked.slice(1).map(({ question }) => question.match(/number="\d+"/g))).toEqual([
      ['number="3"', 'number="4"'],
      ['number="30"'],
    ])
  })

  test('keeps to the window, to what one clean-up reads, and to so many at once', async () => {
    for (let i = 1; i <= 60; i++) save(`n${i}.md`, note(`n${i}`, `${i}: ${'x'.repeat(9_000)}`))
    save('huge.md', note('huge', 'x'.repeat(70_000)))
    let now = 0
    let most = 0
    const all = `<group>${Array.from({ length: 61 }, (_, i) => i + 1).join()}</group>`
    const ask: Ask = async rules => {
      most = Math.max(most, ++now)
      await Bun.sleep(1)
      now--
      return rules.includes('<group>') ? all : '<none/>'
    }
    const { asked, left, tooLarge } = await search(ask)
    const parts = asked.slice(1).map(({ question }) => question.length)
    expect(Math.max(...parts)).toBeLessThan(61_000)
    expect(parts.reduce((sum, size) => sum + size, 0)).toBeLessThan(305_000)
    expect([parts.length, left, tooLarge, most]).toEqual([5, 30, 1, 3])
    // No more than the window says before it starts, at 2.9 bytes a token.
    const bytes = asked.reduce((sum, { rules, question }) => sum + rules.length + question.length, 0)
    expect(mostRead(await readNotes(dir))).toBeGreaterThan(bytes / 2.9)

    most = 0
    const small = await search(ask, { window: 20_000, atOnce: 1 })
    expect(Math.max(...small.asked.map(({ question }) => question.length))).toBeLessThan(21_000)
    expect([small.tooLarge, most]).toEqual([1, 1])
  })

  test('goes on when a part fails, and stops when it is called off', async () => {
    for (let i = 1; i <= 20; i++) save(`n${i}.md`, note(`n${i}`, `${i}: ${'x'.repeat(9_000)}`))
    const progress: string[] = []
    const all = `<group>${Array.from({ length: 20 }, (_, i) => i + 1).join()}</group>`
    const found = await search(
      async (rules, question) => {
        if (rules.includes('<group>')) return all
        if (question.includes('number="1"')) throw new Error('Too many requests')
        return '<remove note="20">Over.</remove>'
      },
      { atOnce: 1, onProgress: ({ done, parts, changes }) => progress.push(`${done}/${parts} ${changes}`) },
    )
    expect(found.failures).toEqual(['Too many requests'])
    expect(namesOf(found.changes)).toEqual([['n20', 'Over.']])
    expect(progress).toEqual(['0/4 0', '1/4 0', '2/4 0', '3/4 0', '4/4 1'])

    const controller = new AbortController()
    const stopped = await search(
      async () => {
        controller.abort()
        throw new Error('aborted')
      },
      { signal: controller.signal },
    )
    expect([stopped.asked.length, stopped.failures, stopped.changes]).toEqual([1, [], []])
  })

  test('takes only answers that hold', async () => {
    for (const name of ['a', 'b', 'c', 'd']) save(`${name}.md`, note(name, long))
    for (const name of ['rule', 'rule-2']) save(`${name}.md`, note(name, long, 'feedback'))
    const found = async (answer: string) => namesOf((await search(answer)).changes)

    expect(await found(`I would do this:\n${joinOf('2, 1')}\n<remove note="4">Is\n over.</remove>`)).toEqual([['a+b', 'joined.md'], ['d', 'Is over.']])
    expect(await found(joinOf('5, 6'))).toEqual([['rule+rule-2', 'joined.md']])
    for (const answer of [
      '<none/>',
      '',
      joinOf('1'),
      joinOf('1, 1'),
      joinOf('1, 99'),
      // The user's own rules stay, and go only together.
      '<remove note="5">Old.</remove>',
      '<remove note="1, 5">Old.</remove>',
      joinOf('1, 5'),
      '<remove note="1"></remove>',
      '<join notes="1, 2">No name and no description.</join>',
      '<join notes="1, 2">---\nname: x\ndescription: y\n---\n</join>',
      `<join notes="1, 2">\n---\nname: x\ndescription: y\n---\n${long.repeat(3)}\n</join>`,
      // Cut off at the longest answer.
      joinOf('1, 2').slice(0, -3),
      `<think>Maybe ${joinOf('1, 2')}</think>`,
    ]) {
      expect([answer, await found(answer)]).toEqual([answer, []])
    }
    // Each note once, and no number from elsewhere in the tag.
    expect(await found(`${joinOf('1, 2', 'first')}${joinOf('2, 3', 'second')}<remove note='3' rank="4">Over.</remove>`)).toEqual([['a+b', 'first.md'], ['c', 'Over.']])
  })

  test('writes a joined note as the newest of the old ones is written', async () => {
    save('a.md', `${note('a', long)}\nReplaces: older, oldest.\n`)
    save('b.md', `---\nname: b\ndescription: b\nmetadata:\n  node_type: memory\n  type: reference\n---\n${long}\n`)
    const answer = '<join notes="1, 2">\n```markdown\n---\nname: Browser tool: clicks & keys\ndescription: It says "no": why\n---\n\n# Found\n\nKeep `this`.\n\nReplaces: a.\n```\n</join>'
    const { changes } = await search(answer)
    expect(changes[0]!.joined).toEqual({
      file: 'browser-tool-clicks-keys.md',
      text: '---\nname: "Browser tool: clicks & keys"\ndescription: "It says \\"no\\": why"\nmetadata:\n  type: reference\n---\n\n# Found\n\nKeep `this`.\n\nReplaces: a, older, oldest, b.\n',
    })
    expect(memoryIndexLine('x.md', changes[0]!.joined!.text)).toBe('- [Browser tool: clicks & keys](x.md) — It says "no": why')
  })

  test('names a note so that every system takes it', async () => {
    save('a.md', note('a', long))
    save('b.md', note('b', long))
    const named = async (name: string) =>
      (await search(joinOf('1, 2', JSON.stringify(name)))).changes[0]?.joined?.file
    expect(await named('../../Evil\\path: <x>?')).toBe('evil-path-x.md')
    expect(await named('MEMORY')).toBe('note-memory.md')
    expect(await named('Con')).toBe('note-con.md')
    expect(await named('Überblick 日本語')).toBe('überblick-日本語.md')
    expect(await named('ملاحظات المشروع')).toBe('ملاحظات-المشروع.md')
    expect(await named('words '.repeat(30))).toBe(`${'words-'.repeat(9)}words.md`)
    expect(await named('---')).toBeUndefined()
  })
})

describe('the changes', () => {
  const change = async (answer: string) =>
    changeNotes(dir, (await search(answer)).changes)

  for (const [name, newline] of [['LF', '\n'], ['CRLF', '\r\n']] as const) {
    test(`are made in the notes and the list, and taken back exactly (${name})`, async () => {
      writeFileSync(join(dir, 'MEMORY.md'), `# Notes${newline}${newline}`)
      for (const file of ['a', 'b', 'c', 'd', 'e']) save(`${file}.md`, note(file, long), newline)
      const before = folder()
      const line = (file: string) => memoryIndexLine(file, read(file))
      const c = line('c.md')
      const d = line('d.md')

      const { made, left, list } = await change(`${joinOf('1, 2, 4', 'b')}<remove note="5">Over.</remove>`)
      expect([madeOf(made), left]).toEqual([[['a+b+d', 'b.md'], ['e', undefined]], []])
      expect(files()).toEqual(['MEMORY.md', 'b.md', 'c.md'])
      // Where the newest of the old notes was.
      expect(read('MEMORY.md')).toBe(['# Notes', '', c, line('b.md'), ''].join(newline))
      expect(list.after).toBe(['# Notes', '', c, line('b.md'), ''].join('\n'))
      expect(list.before).toContain(d)
      expect(statSync(join(dir, 'b.md')).mtimeMs).toBe(START + 4 * DAY)

      const undone = undoNoteChanges(dir)!
      expect([undone.back.sort(), undone.out, undone.kept]).toEqual([['a.md', 'b.md', 'd.md', 'e.md'], [], []])
      expect(folder()).toEqual(before)
      expect(undoNoteChanges(dir)).toBeUndefined()
    })
  }

  test('leave out what somebody changed meanwhile', async () => {
    for (const file of ['a', 'b', 'c', 'd']) save(`${file}.md`, note(file, long))
    const { changes } = await search(`${joinOf('1, 2')}<remove note="3">Over.</remove><remove note="4">Over.</remove>`)
    writeFileSync(join(dir, 'b.md'), 'New.')
    unlinkSync(join(dir, 'd.md'))
    const { made, left } = changeNotes(dir, changes)
    expect([madeOf(made), namesOf(left)]).toEqual([[['c', undefined]], [['a+b', 'joined.md'], ['d', 'Over.']]])
    expect(files()).toEqual(['MEMORY.md', 'a.md', 'b.md'])
    expect(read('b.md')).toBe('New.')
  })

  test('are taken back around what somebody changed since', async () => {
    for (const file of ['a', 'b', 'c', 'd', 'e']) save(`${file}.md`, note(file, long))
    const old = read('a.md')
    await change(`${joinOf('2, 3')}<remove note="1">Over.</remove><remove note="4">Over.</remove>`)
    save('new.md', note('new'))
    writeFileSync(join(dir, 'joined.md'), 'With an addition.')
    writeFileSync(join(dir, 'd.md'), 'Another note with this name.')

    const { back, out, kept } = undoNoteChanges(dir)!
    expect([back.sort(), out, kept.sort()]).toEqual([['a.md', 'b.md', 'c.md'], [], ['d.md', 'joined.md']])
    expect([read('a.md'), read('d.md'), read('joined.md')]).toEqual([old, 'Another note with this name.', 'With an addition.'])
    expect(read('MEMORY.md').match(/\((.*?)\)/g)).toEqual(['(a.md)', '(b.md)', '(c.md)', '(joined.md)', '(e.md)', '(new.md)'])
    // A conversation opens with a line for every note.
    expect(memoryIndexView(read('MEMORY.md'), dir)).toContain('(joined.md)')
  })

  test('are taken back one clean-up after the other', async () => {
    for (const file of ['a', 'b', 'c']) save(`${file}.md`, note(file, long))
    const first = folder()
    await change(joinOf('1, 2', 'ab'))
    const second = folder()
    await Bun.sleep(2)
    await change('<remove note="2">Over.</remove>')
    undoNoteChanges(dir)
    expect(folder()).toEqual(second)
    undoNoteChanges(dir)
    expect(folder()).toEqual(first)
  })

  test('never take the name of another note', async () => {
    for (const file of ['a', 'b', 'c', 'd', 'joined']) save(`${file}.md`, note(file, long))
    const before = read('joined.md')
    const { made } = await change(`${joinOf('1, 2')}${joinOf('3, 4')}`)
    expect(madeOf(made)).toEqual([['a+b', 'joined-2.md'], ['c+d', 'joined-3.md']])
    expect(read('joined.md')).toBe(before)
  })

  test('are not made when the old notes cannot be saved first', async () => {
    for (const file of ['a', 'b']) save(`${file}.md`, note(file, long))
    const before = folder()
    writeFileSync(join(home, 'config'), 'A file where the folder should be.')
    const { changes } = await search(joinOf('1, 2'))
    expect(() => changeNotes(dir, changes)).toThrow()
    expect(folder()).toEqual(before)
  })

  test('work without a list, and keep one they cannot read', async () => {
    for (const file of ['a', 'b', 'c']) save(`${file}.md`, note(file, long))
    unlinkSync(join(dir, 'MEMORY.md'))
    await change(joinOf('1, 2'))
    expect(read('MEMORY.md')).toBe('- [joined](joined.md) — What both say\n')
    undoNoteChanges(dir)
    expect(files()).toEqual(['MEMORY.md', 'a.md', 'b.md', 'c.md'])

    const latin = Buffer.from('# Caf\xe9\n- [c](c.md)\n', 'latin1')
    writeFileSync(join(dir, 'MEMORY.md'), latin)
    const { list } = await change('<remove note="3">Over.</remove>')
    expect(list.before).toBe(list.after)
    expect(readFileSync(join(dir, 'MEMORY.md')).equals(latin)).toBe(true)
  })

  test('keep the last ten clean-ups', async () => {
    for (let i = 1; i <= 12; i++) save(`n${i}.md`, note(`n${i}`, long))
    for (let i = 1; i <= 12; i++) {
      await change('<remove note="1">Over.</remove>')
      await Bun.sleep(2)
    }
    const saved = join(home, 'config', 'backups', 'notes')
    expect(readdirSync(join(saved, readdirSync(saved)[0]!))).toHaveLength(10)
    expect(files()).toEqual(['MEMORY.md'])
  })
})

describe('a note that holds in all projects', () => {
  const general = (notes: string, sentence: string) => `<general note="${notes}">${sentence}</general>`
  const learned = (): string => readFileSync(getLearnedPath(), 'utf8').replace(/\(\d{4}-\d\d-\d\d\)/g, '(DATE)')
  const learn = (text: string): void => {
    mkdirSync(join(home, 'config', 'rules'), { recursive: true })
    writeFileSync(getLearnedPath(), text)
  }
  beforeEach(() => {
    for (const name of ['short', 'tabs']) save(`${name}.md`, note(name, long, 'feedback'))
    save('work.md', note('work', long))
  })

  test('is looked for only while such a list is in use', async () => {
    const answer = general('1', 'Answer in short sentences.')
    const without = await search(answer)
    expect(without.changes).toEqual([])
    const { rules } = without.asked[0]!
    expect(rules).not.toContain('<general')

    const empty = await search(answer, { learned: [] })
    expect(namesOf(empty.changes)).toEqual([['short', 'Answer in short sentences.']])
    // In the middle of the other rules it made the models lose facts.
    expect(empty.asked[0]!.rules.startsWith(rules)).toBe(true)
    expect(empty.asked[0]!.rules).toContain('The list is still empty.')
    const some = await search(answer, { learned: ['- Use tabs. (2026-01-01)'] })
    expect(some.asked[0]!.rules).toContain('The list says now:\n- Use tabs. (2026-01-01)\n\nFor all the other notes')
  })

  test('is proposed in the words of the list, and only if it fits there', async () => {
    learn('- Use tabs. (2026-01-01)\n')
    const found = async (answer: string) => namesOf((await search(answer, { learned: [] })).changes)
    expect(await found(`${general('1', '\n- Answer in\nshort sentences.\n')}${general('2', 'use tabs')}`)).toEqual([
      ['short', 'Answer in short sentences.'],
      ['tabs', 'Use tabs.'],
    ])
    for (const sentence of ['', 'x'.repeat(301), `The key is ghp_${'a1B2'.repeat(9)}`]) {
      expect(await found(general('1', sentence))).toEqual([])
    }
  })

  test('goes there, and comes back with the clean-up alone', async () => {
    learn('- Use tabs. (2026-01-01)\n')
    const before = folder()
    const { changes } = await search(`${general('1', 'Answer in short sentences.')}${general('2', 'Use tabs.')}<remove note="3">Over.</remove>`, { learned: [] })
    const { made, left, learned: list } = changeNotes(dir, changes)
    expect([made.map(({ gone, forAll }) => [gone[0], forAll]), left]).toEqual([
      [['short.md', 'Answer in short sentences.'], ['tabs.md', 'Use tabs.'], ['work.md', undefined]],
      [],
    ])
    expect(files()).toEqual(['MEMORY.md'])
    expect(learned()).toBe('- Use tabs. (DATE)\n- Answer in short sentences. (DATE)\n')
    expect([list!.before, list!.after.length > list!.before.length]).toEqual(['- Use tabs. (2026-01-01)\n', true])
    // Or the sentence would be gone, and the note too.
    expect(undoLearned()).toBeUndefined()

    const undone = undoNoteChanges(dir)!
    expect(undone.learned!.after).toBe('- Use tabs. (2026-01-01)\n')
    expect(folder()).toEqual(before)
    expect(learned()).toBe('- Use tabs. (DATE)\n')
  })

  test('stays where the list has no room for it', async () => {
    learn(`- ${'x'.repeat(MAX_LEARNED_BYTES - 60)}\n`)
    const answer = `${general('1', 'Answer in short sentences.')}${general('2', 'Use tabs.')}`
    const { changes } = await search(answer, { learned: [] })
    expect(changes).toHaveLength(2)
    const { made, left } = changeNotes(dir, changes)
    expect([madeOf(made), namesOf(left)]).toEqual([[['short', undefined]], [['tabs', 'Use tabs.']]])
    expect(files()).toEqual(['MEMORY.md', 'tabs.md', 'work.md'])
  })

  test('is not moved when the old notes cannot be saved first', async () => {
    learn('')
    mkdirSync(join(home, 'config', 'backups'))
    writeFileSync(join(home, 'config', 'backups', 'notes'), 'A file where the folder should be.')
    const before = folder()
    const { changes } = await search(general('1', 'Answer in short sentences.'), { learned: [] })
    expect(() => changeNotes(dir, changes)).toThrow()
    expect([folder(), learned()]).toEqual([before, ''])
  })
})
