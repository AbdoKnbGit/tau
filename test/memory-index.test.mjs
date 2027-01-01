// MEMORY.md, the list of saved notes: what a conversation opens with, and the
// line that saving a note adds to the file.
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const repository = fileURLToPath(new URL('../', import.meta.url))
const runtime = {}
const stubs = {
  'src/bootstrap/state.js': 'export const getKairosActive = () => runtime.kairos; export const getOriginalCwd = () => runtime.cwd',
  'src/services/analytics/growthbook.js': 'export const getFeatureValue_CACHED_MAY_BE_STALE = (name, fallback) => runtime.flags[name] ?? fallback',
  'src/tools/AgentTool/agentMemory.js': 'export const agentMemoryDirOf = file => runtime.agentDir && file.startsWith(runtime.agentDir) ? runtime.agentDir : undefined',
  'src/utils/debug.js': 'export const logForDebugging = () => {}',
  'src/utils/errors.js': "export const isENOENT = error => error?.code === 'ENOENT'",
  'src/utils/file.js': 'export const getFileModificationTime = file => runtime.modified(file); export const writeFileSyncAndFlush_DEPRECATED = (file, text) => runtime.fs.writeFileSync(file, text)',
  'src/utils/fsOperations.js': 'export const getFsImplementation = () => runtime.fs; export const safeResolvePath = (_, file) => ({ resolvedPath: file, isSymlink: false })',
  'src/utils/permissions/filesystem.js': 'export const checkWritePermissionForTool = (tool, input) => ({ behavior: runtime.permission(tool, input) })',
  'src/memdir/paths.js': "export const getAutoMemPath = () => runtime.root; export const isAutoMemoryEnabled = () => runtime.enabled; export const LEARNED_SUBDIR = 'learned'",
}

// The production modules with their real Markdown and frontmatter parsers.
// Only their surroundings are substituted; the application is never started.
const bundle = await build({
  absWorkingDir: repository,
  stdin: {
    contents: "export * from './src/memdir/memoryIndex.ts'; export * from './src/memdir/updateMemoryIndex.ts'",
    resolveDir: repository,
  },
  bundle: true,
  packages: 'external',
  write: false,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  plugins: [{
    name: 'memory-index-runtime',
    setup(builder) {
      builder.onResolve({ filter: /.*/ }, args => {
        const name = args.path === 'bun:bundle'
          ? args.path
          : path.relative(repository, path.resolve(args.resolveDir, args.path)).split(path.sep).join('/')
        if (name === 'bun:bundle' || Object.hasOwn(stubs, name)) return { path: name, namespace: 'memory-index-runtime' }
      })
      builder.onLoad({ filter: /.*/, namespace: 'memory-index-runtime' }, args => ({
        contents: stubs[args.path] ?? 'export const feature = name => runtime.buildFeatures.has(name)',
        loader: 'js',
      }))
    },
  }],
})
const bundled = { exports: {} }
const nativeRequire = createRequire(import.meta.url)
const testPath = new Proxy(path, { get: (_, key) => (runtime.path ?? path)[key] })
const testProcess = new Proxy(process, {
  get: (target, key) => key === 'platform' ? runtime.platform ?? target.platform : target[key],
})
new Function('require', 'module', 'exports', 'runtime', 'process', bundle.outputFiles[0].text)(
  name => name === 'path' ? testPath : nativeRequire(name),
  bundled, bundled.exports, runtime, testProcess,
)
const { listsNote, memoryIndexLine, memoryIndexView, truncateEntrypointContent, updateMemoryIndex } = bundled.exports

const note = (name, description, type = 'project', body = 'The note itself.') =>
  `---\nname: ${name}\ndescription: ${description}\ntype: ${type}\n---\n${body}\n`
const testing = note('Test framework', 'Vitest in project tests, never Jest', 'feedback')
const testingLine = '- [Test framework](feedback_testing.md) — Vitest in project tests, never Jest'

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'tau-memory-index-'))
  const root = path.join(directory, 'memory')
  const cwd = path.join(directory, 'project')
  fs.mkdirSync(root)
  fs.mkdirSync(cwd)
  const reads = []
  Object.assign(runtime, {
    root: root + path.sep, cwd, path, platform: process.platform, enabled: true, kairos: false, agentDir: undefined,
    buildFeatures: new Set(), flags: {}, asked: [],
    modified: file => Math.floor(fs.statSync(file).mtimeMs),
    permission: (tool, input) => { runtime.asked.push([tool, input.file_path]); return 'allow' },
    fs: {
      existsSync: fs.existsSync,
      readdirStringSync: dir => fs.readdirSync(dir),
      readFileBytesSync: file => { reads.push(file); return fs.readFileSync(file) },
      readSync(file, { length }) {
        reads.push(file)
        const bytes = fs.readFileSync(file)
        const buffer = Buffer.alloc(length)
        return { buffer, bytesRead: bytes.copy(buffer, 0, 0, length) }
      },
      appendFileSync: fs.appendFileSync,
      writeFileSync: fs.writeFileSync,
    },
  })
  // Delete only this test's freshly allocated directory, never a supplied path.
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()))
    assert.ok(path.basename(directory).startsWith('tau-memory-index-'))
    fs.rmSync(directory, { recursive: true, force: true })
  })
  const write = (name, text = testing) => {
    const target = path.join(root, name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, text)
    return target
  }
  const index = (text, folder = '') => write(path.join(folder, 'MEMORY.md'), text)
  const list = (folder = '') => fs.readFileSync(path.join(root, folder, 'MEMORY.md'), 'utf8')
  const state = new Map()
  const tool = { name: 'Write' }
  const save = (name, text = testing, before = null) => {
    const file = path.isAbsolute(name) ? name : write(name, text)
    return updateMemoryIndex(tool, file, before, text, { readFileState: state, getAppState: () => ({}) })
  }
  const view = raw => memoryIndexView(raw ?? (fs.existsSync(path.join(root, 'MEMORY.md')) ? list() : ''), root)
  return { directory, root, cwd, write, index, list, save, state, view, reads, tool }
}

const added = 'Its line in MEMORY.md was added automatically.'
const updated = 'Its line in MEMORY.md was updated automatically.'

// ---- the line a saved note gets ----

test('saving a note adds its line, and creates the list with the first note', t => {
  const { save, list, tool, root } = fixture(t)
  assert.equal(save('feedback_testing.md'), added)
  assert.equal(list(), `${testingLine}\n`)
  assert.equal(save('architecture.md', note('Architecture', 'Shared service for both apps')), added)
  assert.equal(list(), `${testingLine}\n- [Architecture](architecture.md) — Shared service for both apps\n`)
  assert.deepEqual(runtime.asked.at(-1), [tool, path.join(root, 'MEMORY.md')], 'the permission for the list itself is asked')
})

test('a note that is on the list already keeps its line, however it is linked', async t => {
  for (const [label, text] of [
    ['inline', '- [Tests](feedback_testing.md)'],
    ['normalized', '- [Tests](./unused/../feedback_testing.md)'],
    ['fragment', '- [Tests](feedback_testing.md#framework)'],
    ['query', '- [Tests](feedback_testing.md?view=raw#framework)'],
    ['title', '- [Tests](feedback_testing.md "Test framework")'],
    ['reference', '[Tests][framework]\n\n[framework]: feedback_testing.md'],
    ['collapsed reference', '[Tests][]\n\n[Tests]: feedback_testing.md'],
    ['shortcut reference', '[Tests]\n\n[Tests]: feedback_testing.md'],
    ['table', '| Topic |\n| --- |\n| [Tests](feedback_testing.md) |'],
    ['after a broken link', '[Bad](feedback%ZZ.md)\n\n[Tests](feedback_testing.md)'],
  ]) {
    await t.test(label, child => {
      const { save, index, list, view } = fixture(child)
      index(text)
      assert.equal(save('feedback_testing.md'), undefined)
      assert.equal(list(), text)
      assert.equal(view(), text)
    })
  }
})

test('file names with spaces and encoded characters lead to their note', async t => {
  for (const [name, target] of [
    ['testing preference.md', '<testing preference.md>'],
    ['testing preference.md', 'testing%20preference.md'],
    ['testing#preference.md', 'testing%23preference.md#details'],
    ['testing%preference.md', 'testing%25preference.md'],
    ['testing (preference).md', 'testing%20%28preference%29.md'],
    [`caf${String.fromCodePoint(0xe9)}.md`, 'caf%C3%A9.md'],
  ]) {
    await t.test(`${name} via ${target}`, child => {
      const { save, index, list, view } = fixture(child)
      index(`- [Tests](${target})\n`)
      assert.equal(save(name), undefined)
      assert.equal(view(), `- [Tests](${target})`)
      // The line added for it is found again too.
      index('')
      assert.equal(save(name), added)
      const line = list()
      assert.equal(save(name), undefined)
      assert.equal(list(), line)
      assert.equal(view(), line.trim())
    })
  }
})

test('mentions, examples and links to something else are no lines for a note', async t => {
  for (const [label, text] of [
    ['plain file name', 'Saved feedback_testing.md successfully.'],
    ['inline code', '`[Tests](feedback_testing.md)`'],
    ['fenced code', '```markdown\n[Tests](feedback_testing.md)\n```'],
    ['indented code', '    [Tests](feedback_testing.md)'],
    ['HTML comment', '<!-- [Tests](feedback_testing.md) -->'],
    ['link label only', '[feedback_testing.md](somewhere_else.md)'],
    ['same name in another folder', '[Tests](archive/feedback_testing.md)'],
    ['longer file name', '[Tests](feedback_testing.md.bak)'],
    ['address', '[Tests](https://example.test/feedback_testing.md)'],
    ['unused definition', '[unused]: feedback_testing.md'],
    ['image', '![Tests](feedback_testing.md)'],
    ['broken encoding', '[Tests](feedback%ZZ_testing.md)'],
  ]) {
    await t.test(label, child => {
      const { save, index, list } = fixture(child)
      index(text)
      assert.equal(save('feedback_testing.md'), added)
      assert.equal(list(), `${text}\n${testingLine}\n`)
    })
  }
})

test('the line that was added follows the name and description of the note', t => {
  const { save, index, list } = fixture(t)
  index('- [Older](older.md) — first\n')
  save('feedback_testing.md')
  const renamed = testing.replace('never Jest', 'Jest only in packages/legacy')
  assert.equal(save('feedback_testing.md', renamed, testing), updated)
  assert.equal(list(), `- [Older](older.md) — first\n${testingLine.replace('never Jest', 'Jest only in packages/legacy')}\n`)
  // Another body is no reason to touch the list.
  const before = list()
  assert.equal(save('feedback_testing.md', renamed.replace('The note itself.', 'More.'), renamed), undefined)
  assert.equal(list(), before)
})

test('a line in somebody else\'s words stays when its note changes', t => {
  const { save, index, list } = fixture(t)
  const own = '- [Testing](feedback_testing.md) — ask before any Jest test\n'
  index(own)
  assert.equal(save('feedback_testing.md', testing.replace('never Jest', 'Jest too'), testing), undefined)
  assert.equal(list(), own)
})

test('the list keeps its line endings, its text and a missing last newline', t => {
  const { save, index, list } = fixture(t)
  index('# Memory\r\n\r\n- [Older](older.md)\r\n')
  save('feedback_testing.md')
  assert.equal(list(), `# Memory\r\n\r\n- [Older](older.md)\r\n${testingLine}\r\n`)
  const changed = testing.replace('Vitest', 'Mocha')
  assert.equal(save('feedback_testing.md', changed, testing), updated)
  assert.equal(list(), `# Memory\r\n\r\n- [Older](older.md)\r\n${testingLine.replace('Vitest', 'Mocha')}\r\n`)
  index('- [Older](older.md)')
  save('feedback_testing.md')
  assert.equal(list(), `- [Older](older.md)\n${testingLine}\n`)
})

test('notes in folders are listed by their path from the folder of the list', t => {
  const { save, list } = fixture(t)
  assert.equal(save('preferences/testing.md'), added)
  assert.equal(list(), '- [Test framework](preferences/testing.md) — Vitest in project tests, never Jest\n')
  assert.equal(save('learned_project.md', note('Learned', 'a')), added)
  assert.equal(save('preferences/learned.md', note('Learned too', 'b')), added)
  assert.equal(list().split('\n').length, 4)
})

test('other files, proposals and logs never touch the list', t => {
  const { directory, root, save, write, index, list } = fixture(t)
  index('# Memory\n')
  for (const file of [
    path.join(directory, 'README.md'),
    path.join(directory, 'memory-neighbor', 'feedback_testing.md'),
    path.join(root, '..', 'outside.md'),
    path.join(root, '..'),
    root,
    write('preferences.json', '{}'),
    write('learned/proposed.md'),
    write('logs/2026/10/2026-10-11.md'),
    path.join(root, 'MEMORY.md'),
  ]) assert.equal(save(file), undefined, file)
  assert.equal(list(), '# Memory\n')
})

test('memory that is off, without a list or in KAIROS mode leaves the list alone', async t => {
  for (const [label, configure] of [
    ['auto memory off', () => { runtime.enabled = false }],
    ['no list', () => { runtime.flags.tengu_moth_copse = true }],
    ['active KAIROS', () => { runtime.buildFeatures.add('KAIROS'); runtime.kairos = true }],
    ['write refused', () => { runtime.permission = () => 'deny' }],
    ['write needs a question', () => { runtime.permission = () => 'ask' }],
  ]) {
    await t.test(label, child => {
      const { root, save } = fixture(child)
      configure()
      assert.equal(save('feedback_testing.md'), undefined)
      assert.equal(fs.existsSync(path.join(root, 'MEMORY.md')), false)
    })
  }
})

test('the memory of an agent has a list of its own', t => {
  const { directory, save, list } = fixture(t)
  runtime.agentDir = path.join(directory, 'agent-memory', 'reviewer')
  fs.mkdirSync(runtime.agentDir, { recursive: true })
  const file = path.join(runtime.agentDir, 'feedback_testing.md')
  fs.writeFileSync(file, testing)
  assert.equal(save(file), added)
  assert.equal(fs.readFileSync(path.join(runtime.agentDir, 'MEMORY.md'), 'utf8'), `${testingLine}\n`)
  assert.throws(() => list(), /ENOENT/)
})

test('team notes use the list of the team and need both switches', t => {
  const { root, save, list } = fixture(t)
  assert.equal(save('team/feedback_testing.md'), undefined)
  runtime.buildFeatures.add('TEAMMEM')
  assert.equal(save('team/feedback_testing.md'), undefined)
  runtime.flags.tengu_herring_clock = true
  assert.equal(save('team/feedback_testing.md'), added)
  assert.equal(list('team'), `${testingLine}\n`)
  assert.equal(fs.existsSync(path.join(root, 'MEMORY.md')), false)
  for (const name of ['team/learned/proposed.md', 'team/logs/2026-10-11.md']) assert.equal(save(name), undefined, name)
  assert.equal(list('team'), `${testingLine}\n`)
})

test('a list that cannot be read or written never turns a save into an error', t => {
  const { save, index, list, write } = fixture(t)
  index('- [Older](older.md)\n')
  const { readFileBytesSync, appendFileSync } = runtime.fs
  for (const code of ['EACCES', 'EIO', 'EISDIR']) {
    runtime.fs.readFileBytesSync = () => { throw Object.assign(new Error(code), { code }) }
    assert.equal(save('feedback_testing.md'), undefined, code)
  }
  runtime.fs.readFileBytesSync = readFileBytesSync
  runtime.fs.appendFileSync = () => { throw new Error('disk full') }
  assert.equal(save('feedback_testing.md'), undefined)
  runtime.fs.appendFileSync = appendFileSync
  assert.equal(list(), '- [Older](older.md)\n')
  // Not UTF-8: appending would mix two encodings.
  const utf16 = Buffer.from([0xff, 0xfe, 0x2d, 0x00, 0x0a, 0x00])
  write('MEMORY.md', utf16)
  assert.equal(save('feedback_testing.md'), undefined)
  assert.deepEqual(fs.readFileSync(path.join(runtime.root, 'MEMORY.md')), utf16)
})

test('what the model knows of the list grows with it, so its own line is no news', t => {
  const { root, save, state, index, list } = fixture(t)
  index('- [Older](older.md)\r\n')
  const key = path.join(root, 'MEMORY.md')
  state.set(key, { content: '- [Older](older.md)\r\n', timestamp: 1, offset: undefined, limit: undefined, isPartialView: true })
  save('feedback_testing.md')
  assert.deepEqual(state.get(key), {
    content: `- [Older](older.md)\n${testingLine}\n`, timestamp: runtime.modified(key), offset: undefined, limit: undefined, isPartialView: true,
  })
  // Not if another session changed the list meanwhile: that is still news.
  fs.appendFileSync(key, '- [Other window](other.md)\n')
  const known = state.get(key)
  save('architecture.md', note('Architecture', 'a'))
  assert.equal(state.get(key), known)
  assert.match(list(), /Other window.*\n- \[Architecture\]/)
  // Nor is a part of it that was read taken for the whole.
  const part = { content: list(), timestamp: 1, offset: 1, limit: 2 }
  state.set(key, part)
  save('third.md', note('Third', 'b'))
  assert.equal(state.get(key), part)
})

test('titles and descriptions become one safe line', () => {
  const line = (file, text) => memoryIndexLine(file, text)
  assert.equal(line('a.md', note('"Mermaid: item 8"', '"It is: on"')), '- [Mermaid: item 8](a.md) — It is: on')
  assert.equal(line('a.md', note('Fix [x] `y` \\z', 'd')), '- [Fix (x) y z](a.md) — d')
  assert.equal(line('a b(1).md', note('T', 'd')), '- [T](a%20b%281%29.md) — d')
  assert.equal(line('sub/plain_note.md', 'Only text\nand more'), '- [plain_note](sub/plain_note.md) — Only text')
  assert.equal(line('plain_note.md', ''), '- [plain_note](plain_note.md)')
  assert.equal(line('a.md', '---\nname: T\n---\n\n## Heading\n'), '- [T](a.md) — Heading')
  assert.equal(line('a.md', '---\nname: T\ndescription: >\n  two\n  lines\n---\n'), '- [T](a.md) — two lines')
  const long = line('a.md', note('T', 'word '.repeat(80)))
  assert.ok(long.length <= 160 && long.endsWith(' word…'), long)
  const flags = String.fromCodePoint(0x1f600).repeat(200)
  const cut = line('a.md', note(flags, flags))
  assert.equal(cut.isWellFormed?.() ?? true, true)
  assert.ok([...cut].length <= 200)
  assert.equal(line('a.md', `${String.fromCharCode(0xfeff)}${testing}`), line('a.md', testing))
})

// ---- what a conversation opens with ----

test('a list that is right is shown as it is, to the last character', t => {
  const { write, view, reads, cwd } = fixture(t)
  write('feedback_testing.md')
  write('sub/deep.md')
  write('notes.txt', 'x')
  write('README.md', '# Not a note\n')
  fs.writeFileSync(path.join(cwd, 'PLAN.md'), 'a file of the project')
  const list = [
    '# Memory', '', 'My own words.', '',
    '* [Tests](feedback_testing.md) - with a star',
    '- [Deep](sub/deep.md)',
    '- [Plan](PLAN.md)',
    '- [Docs](https://example.test/a.md)',
    '- not a link at all', '',
    '| [Tests](feedback_testing.md) |',
  ].join('\n')
  assert.equal(view(`\n${list}\n\n`), list)
  assert.equal(view(list.replaceAll('\n', '\r\n')), list.replaceAll('\n', '\r\n'))
  assert.deepEqual(reads.filter(file => !file.endsWith('README.md')), [], 'no note is opened for it')
})

test('the line of a deleted note is left out, and the file stays as it is', t => {
  const { write, index, list, view } = fixture(t)
  write('kept.md', note('Kept', 'a'))
  const text = '- [Gone](gone.md) — b\n- [Kept](kept.md) — a\n- [Gone too](sub/gone.md)\n'
  index(text)
  assert.equal(view(), '- [Kept](kept.md) — a')
  assert.equal(list(), text)
})

test('notes without a line are added at the end, always in the same order', t => {
  const { write, index, view } = fixture(t)
  write('zebra.md', note('Zebra', 'last by name'))
  write('apple.md', note('Apple', 'first by name', 'user'))
  write('nested.md', '---\nname: nested-type\ndescription: "Claude Code: writes it so"\nmetadata:\n  node_type: memory\n  type: feedback\n---\nx\n')
  write('untyped.md', '---\nname: Untyped\ndescription: with both fields\n---\nx\n')
  write('README.md', '# Some other file\n')
  write('draft.md', '---\ntitle: no note\n---\nx\n')
  write('kept.md', note('Kept', 'k'))
  index('- [Kept](kept.md) — k\n')
  const expected = [
    '- [Kept](kept.md) — k',
    '- [Apple](apple.md) — first by name',
    '- [nested-type](nested.md) — Claude Code: writes it so',
    '- [Untyped](untyped.md) — with both fields',
    '- [Zebra](zebra.md) — last by name',
  ].join('\n')
  assert.equal(view(), expected)
  assert.equal(view(), expected)
  const { readdirStringSync } = runtime.fs
  runtime.fs.readdirStringSync = dir => readdirStringSync(dir).reverse()
  assert.equal(view(), expected, 'whatever order the system gives the files in')
  assert.equal(view(''), expected.split('\n').slice(1).concat('- [Kept](kept.md) — k').sort((a, b) => a.match(/\((.*?)\)/)[1] < b.match(/\((.*?)\)/)[1] ? -1 : 1).join('\n'), 'also without a list')
})

test('of two lines for one note the one somebody wrote is shown', t => {
  const { write, view } = fixture(t)
  write('feedback_testing.md')
  const own = '- [Testing](feedback_testing.md) — ask before any Jest test'
  assert.equal(view(`${own}\n${testingLine}\n`), own)
  assert.equal(view(`${testingLine}\n${own}\n`), own)
  assert.equal(view(`${testingLine}\n${testingLine}\n`), testingLine)
  assert.equal(view(`${own}\n- [Testing](feedback_testing.md) — and read the plan\n`), `${own}\n- [Testing](feedback_testing.md) — and read the plan`)
})

test('a folder that cannot be listed shows the file as before', t => {
  const { view } = fixture(t)
  runtime.fs.readdirStringSync = () => { throw Object.assign(new Error('no'), { code: 'EACCES' }) }
  assert.equal(view('- [Gone](gone.md)\n'), '- [Gone](gone.md)')
})

test('a long list names every note: old descriptions go first, the rules of the user last', t => {
  const { write, view } = fixture(t)
  const lines = []
  for (let i = 0; i < 300; i++) {
    const name = `note_${String(i).padStart(3, '0')}.md`
    const type = i % 10 === 0 ? 'feedback' : 'project'
    const text = note(`Note number ${i}`, `what it is about, in a line that is as long as such lines are, ${i}`, type)
    write(name, text)
    lines.push(memoryIndexLine(name, text))
  }
  const shown = view(lines.join('\n'))
  assert.ok(shown.length <= 25_000, `${shown.length} characters`)
  assert.ok(lines.join('\n').length > 25_000)
  for (let i = 0; i < 300; i++) assert.ok(shown.includes(`(note_${String(i).padStart(3, '0')}.md)`), `note ${i} is named`)
  const rows = shown.split('\n').filter(row => row.startsWith('- '))
  assert.equal(rows.length, 300)
  rows.forEach((row, i) => { if (i % 10 === 0) assert.equal(row, lines[i], 'a rule stays whole') })
  const short = rows.findLastIndex(row => !row.includes(' — '))
  rows.forEach((row, i) => { if (i > short) assert.equal(row, lines[i], 'the newest stay whole') })
  const count = rows.filter(row => !row.includes(' — ')).length
  assert.match(shown, new RegExp(`\\n\\n> This list is long: ${count} older entries show only their title\\. The notes themselves are complete\\.$`))
  // One more note changes little of it.
  const text = note('Note number 300', 'the newest', 'project')
  write('note_300.md', text)
  const next = view([...lines, memoryIndexLine('note_300.md', text)].join('\n')).split('\n')
  assert.ok(rows.filter((row, i) => row !== next[i]).length <= 3)
})

test('with more titles than fit, the oldest are left out and counted', t => {
  const { write, view } = fixture(t)
  const lines = []
  for (let i = 0; i < 390; i++) {
    const name = `a_rather_long_file_name_for_a_note_${String(i).padStart(3, '0')}.md`
    write(name, note(`A rather long title for a note, number ${i}`, 'd', i < 3 ? 'user' : 'project'))
    lines.push(`- [A rather long title for a note, number ${i}](${name}) — d`)
  }
  const shown = view(lines.join('\n'))
  assert.ok(shown.length <= 25_000)
  const rows = shown.split('\n').filter(row => row.startsWith('- '))
  assert.ok(rows[0].includes('number 0]'), 'the rules of the user are still there')
  assert.ok(rows.at(-1).includes('number 389]'))
  const left = Number(/and (\d+) more notes are only in the folder/.exec(shown)[1])
  assert.equal(rows.length + left, 390)
})

test('long text that is no list of notes is cut with the warning it always had', t => {
  const { view } = fixture(t)
  const lines = Array.from({ length: 250 }, (_, i) => `line ${i}`)
  const text = lines.join('\n')
  const shown = truncateEntrypointContent(text)
  assert.ok(shown.startsWith(lines.slice(0, 200).join('\n')))
  assert.match(shown, /\n\n> WARNING: MEMORY\.md is 250 lines \(limit: 200\)\. Only part of it was loaded\./)
  const wide = 'x'.repeat(99).concat('\n').repeat(400)
  assert.equal(view(wide), truncateEntrypointContent(wide))
  assert.match(view(wide), /WARNING: MEMORY\.md is 400 lines and 39\.1KB/)
})

test('no list is so strange that it takes long to read', t => {
  const { view, write } = fixture(t)
  write('a.md', testing)
  for (const text of ['- ['.repeat(8000), `- [${'['.repeat(12_000)}](a.md)`, `- [x](${'('.repeat(12_000)}`, `- [${'\\'.repeat(12_001)}](a.md)`, `- [x](<${'a'.repeat(20_000)}`]) {
    const start = performance.now()
    view(text)
    assert.ok(performance.now() - start < 2_000, text.slice(0, 20))
  }
})

// Exercise both path dialects on every host; the tests above use the real one.
for (const [platform, dialect, root] of [
  ['linux', path.posix, '/srv/project-memory'],
  ['win32', path.win32, 'D:\\projects\\project-memory'],
]) {
  test(`${platform} paths lead to the right note`, t => {
    fixture(t)
    Object.assign(runtime, { root, path: dialect, platform })
    const topic = dialect.join('preferences', 'testing.md')
    assert.equal(listsNote('[Tests](preferences/testing.md)', root, topic), true)
    assert.equal(listsNote('[Tests](./preferences//testing.md)', root, topic), true)
    assert.equal(listsNote('[Tests](other/testing.md)', root, topic), false)
    assert.equal(listsNote('[Tests](../preferences/testing.md)', root, topic), false)
    assert.equal(listsNote('[Tests](Preferences/Testing.md)', root, topic), platform === 'win32')
    assert.equal(listsNote('[Tests](preferences\\testing.md)', root, topic), platform === 'win32')
    assert.equal(memoryIndexLine(topic, ''), '- [testing](preferences/testing.md)')
  })
}

test('Windows ignores the case of file names, in the list and in what is left out', { skip: process.platform !== 'win32' }, t => {
  const { save, index, list, view } = fixture(t)
  index('[Tests](FEEDBACK_TESTING.MD)\n')
  assert.equal(save('Feedback_Testing.md'), undefined)
  assert.equal(view(), '[Tests](FEEDBACK_TESTING.MD)')
  for (const name of ['LEARNED/proposed.md', 'LOGS/today.md']) assert.equal(save(name), undefined, name)
  assert.equal(list(), '[Tests](FEEDBACK_TESTING.MD)\n')
})
