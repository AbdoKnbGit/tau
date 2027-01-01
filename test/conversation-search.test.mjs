// Grep in saved conversations: readable places instead of raw JSON lines. Runs the built tool with
// its own ripgrep on conversations written for the test.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { fixtureContext, loadMcpRuntime } from './helpers/mcp-built-runtime.mjs'

const sandbox = mkdtempSync(join(tmpdir(), 'tau-conversation-search-'))
process.env.CLAUDE_CONFIG_DIR = join(sandbox, 'config')
process.env.DISABLE_TELEMETRY = '1'
process.env.DISABLE_ERROR_REPORTING = '1'
const { GrepTool, patternInJson, isConversationSearch, getSessionId } = await loadMcpRuntime({
  paths: ['src/tools/GrepTool/GrepTool.ts', 'src/tools/GrepTool/conversationSearch.ts'],
  exports: ['GrepTool', 'patternInJson', 'isConversationSearch', 'getSessionId'],
})
after(() => {
  assert.equal(dirname(resolve(sandbox)), resolve(tmpdir()))
  rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 })
})

const projects = join(sandbox, 'config', 'projects')
let day = 0
/** A folder of saved conversations: `{ 'file.jsonl': [entries] }`, the last file the newest. */
function conversations(files) {
  const folder = join(projects, `project-${day++}`)
  Object.entries(files).forEach(([name, entries], index) => {
    const file = join(folder, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, entries.map(entry => (typeof entry === 'string' ? entry : JSON.stringify(entry))).join('\n') + '\n')
    utimesSync(file, 1_900_000_000 + index, 1_900_000_000 + index)
  })
  return folder
}
let minute = 0
const entry = (type, content, extra = {}) => ({
  parentUuid: null, isSidechain: false, type, message: { role: type, content }, uuid: randomUUID(), sessionId: 'older-session',
  timestamp: new Date(Date.UTC(2026, 10, 3, 12, minute++)).toISOString(), ...extra,
})
const user = (content, extra) => entry('user', content, extra)
const assistant = (content, extra) => entry('assistant', typeof content === 'string' ? [{ type: 'text', text: content }] : content, extra)
const toolCall = (name, input, extra) => assistant([{ type: 'tool_use', id: randomUUID(), name, input }], extra)
const toolResult = (content, extra) => user([{ type: 'tool_result', tool_use_id: randomUUID(), content }], extra)

async function grep(input, messages = []) {
  const { data } = await GrepTool.call(input, fixtureContext([], { messages }))
  const { content } = GrepTool.mapToolResultToToolResultBlockParam(data, 'id')
  return { data, text: content, places: content.split('\n\n').filter(part => /^\d{4}-\d\d-\d\d \d\d:\d\d /.test(part)) }
}
const spoken = place => place.slice(place.indexOf('\n') + 1)
const who = place => /^\S+ \S+ ([^,]+), /.exec(place)[1]

test('a match is shown with its time, its speaker, its file and line, and the text around it', async () => {
  const before = 'word '.repeat(300), behind = ' word'.repeat(300)
  const folder = conversations({ 'a.jsonl': [user('hello'), assistant(`${before}the KINGFISHER design won${behind}`)] })
  const { text, data, places } = await grep({ pattern: 'kingfisher', path: folder, glob: '*.jsonl', output_mode: 'content' })
  assert.ok(text.startsWith(`Saved conversations (*.jsonl) in ${folder}, newest first, tool output last:\n\n`), text)
  assert.equal(places.length, 1)
  assert.equal(data.mode, 'content')
  assert.equal(data.numLines, 1)
  assert.match(places[0], /^2026-11-\d\d \d\d:\d\d assistant, a\.jsonl:2\n….*the KINGFISHER design won.*…$/s)
  assert.ok(places[0].length < 1300)
  // The file itself as the path, as a compaction names it.
  const file = await grep({ pattern: 'kingfisher', path: join(folder, 'a.jsonl') })
  assert.match(file.places[0], / assistant, line 2\n…/)
  assert.equal(spoken(file.places[0]), spoken(places[0]))
})

test('what was said comes before what tools printed, the newest first', async () => {
  const word = 'osprey'
  const folder = conversations({
    'old.jsonl': [user(`${word} 1, typed first`), toolCall('Bash', { command: `echo "${word} 2, a command"` }), toolResult(`${word} 3, printed`)],
    'new.jsonl': [
      assistant([{ type: 'thinking', thinking: `${word} not for reading` }, { type: 'text', text: `${word} 4, answered` }]),
      toolResult([{ type: 'text', text: `${word} 5, printed in a block` }]),
      user(`${word} 6, the summary`, { isCompactSummary: true }),
      user(`${word} hidden`, { isMeta: true }),
      { ...entry('attachment'), message: undefined, attachment: { type: 'queued_command', commandMode: 'prompt', prompt: `${word} 7, typed meanwhile` } },
      { ...entry('attachment'), message: undefined, attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: `<task-notification>${word} 8, a report</task-notification>` } },
      { type: 'last-prompt', lastPrompt: `${word} technical`, sessionId: 'older-session' },
      { type: 'api-request-blob', uuid: randomUUID(), sessionId: 'older-session', message: { content: `${word} technical` } },
    ],
    'older-session/subagents/agent-a1.jsonl': [assistant(`${word} 9, by a helper`, { isSidechain: true })],
  })
  const { places } = await grep({ pattern: `${word} \\S+`, path: folder })
  assert.equal(places.length, 8)
  const more = await grep({ pattern: `${word} \\S+`, path: folder, offset: 8 })
  const all = [...places, ...more.places].map(place => `${who(place)}: ${/osprey (\d|\w+)/.exec(place)[1]}`)
  assert.deepEqual(all, ['assistant (subagent): 9', 'user: 7', 'assistant: 4', 'user: 1', 'tool result: 8', 'summary: 6', 'tool result: 5', 'tool result: 3', 'tool call: 2'])
  assert.match(more.text, /Saved conversations/)
  assert.match((await grep({ pattern: word, path: folder })).text, /\n\nPlaces 1-8 of 9\. A rarer word, or one of these files as the path, finds the others\.$/)
  assert.match((await grep({ pattern: word, path: folder, offset: 9 })).text, /only 9 places match\.$/)
  assert.equal((await grep({ pattern: word, path: folder, head_limit: 2 })).places.length, 2)
  assert.equal((await grep({ pattern: word, path: folder, head_limit: 100 })).places.length, 8)
  assert.equal((await grep({ pattern: word, path: folder, head_limit: 0 })).places.length, 8)
})

test('a search finds no search, neither its call nor what one printed', async () => {
  const word = 'plover-zz'
  const printed = `C:\\config\\projects\\x\\a.jsonl:12:{"parentUuid":"1","message":{"content":"${word}"}}`
  const folder = conversations({
    'a.jsonl': [
      toolCall('Grep', { pattern: word, path: projects }),
      toolCall('Glob', { pattern: `**/${word}*` }),
      toolCall('Bash', { command: `rg ${word} /config/projects/x/*.jsonl` }),
      toolResult(printed),
      toolResult(`12:{"parentUuid":null,"isSidechain":false,"text":"${word}"}`),
      toolResult(`Saved conversations (*.jsonl) in ${projects}, newest first, tool output last:\n\n${word}`),
    ],
  })
  const { text, data } = await grep({ pattern: word, path: folder })
  assert.equal(data.numLines, 0)
  assert.match(text, /^Saved conversations \(\*\.jsonl\) in .*: no match, not counting the messages you still see\. Conversations are deleted 30 days after their last use, so what is older can only be in the memories, the code and git\.$/)
})

test('what the model still sees is no find, what it lost to a compaction is one', async () => {
  const word = 'bittern'
  const sessionId = getSessionId()
  const lost = user(`${word} before the compaction`, { sessionId })
  const seen = user(`${word} still in front of the model`, { sessionId })
  const cleared = toolResult(`${word} in a result that was cleared`, { sessionId })
  const elsewhere = user(`${word} in another window, later`)
  const now = assistant(`I will look for ${word}`, { sessionId })
  const folder = conversations({
    'this.jsonl': [lost, seen, cleared, now],
    // A fork has the same messages under its own name.
    'fork.jsonl': [{ ...seen, sessionId: 'fork' }, elsewhere],
  })
  const context = [
    seen,
    { ...cleared, message: { role: 'user', content: [{ type: 'tool_result', content: '[Old tool result content cleared]' }] } },
    user('look for it', { sessionId, timestamp: now.timestamp }),
  ]
  const { places } = await grep({ pattern: word, path: folder }, context)
  assert.deepEqual(places.map(spoken), [`${word} in another window, later`, `${word} before the compaction`, `${word} in a result that was cleared`])
  assert.equal((await grep({ pattern: 'still in front', path: folder }, context)).data.numLines, 0)
})

test('the same text in several places is shown once, the newest', async () => {
  const folder = conversations({
    'a.jsonl': [toolResult('the heron file, line 1\nmore'), toolResult('the heron file,   line 1\nmore')],
    'b.jsonl': [toolResult('the heron file, line 1\nmore')],
  })
  const { places } = await grep({ pattern: 'heron', path: folder })
  assert.equal(places.length, 1)
  assert.match(places[0], /b\.jsonl:1\n/)
})

test('different texts stay apart in every script', async () => {
  const said = ['первый план: kestrel 7', 'второй план: kestrel 7', '最初の kestrel 7 案', '別の kestrel 7 案', 'الخطة الأولى kestrel 7', 'الخطة الثانية kestrel 7']
  const folder = conversations({ 'a.jsonl': [...said, said[0]].map(text => user(text)) })
  const { places } = await grep({ pattern: 'kestrel', path: folder })
  assert.deepEqual(places.map(spoken).sort(), [...said].sort())
})

test('lines of context come as they are', async () => {
  const lines = Array.from({ length: 40 }, (_, i) => `${i % 2 ? '    ' : ''}line ${i}${i === 20 ? ' with the egret' : ''}`)
  const folder = conversations({ 'a.jsonl': [assistant(lines.join('\n'))] })
  const body = async extra => spoken((await grep({ pattern: 'egret', path: folder, output_mode: 'content', ...extra })).places[0])
  assert.equal(await body({ '-C': 2 }), lines.slice(18, 23).join('\n'))
  assert.equal(await body({ context: 1 }), lines.slice(19, 22).join('\n'))
  assert.equal(await body({ '-A': 3 }), lines.slice(20, 24).join('\n'))
  assert.equal(await body({ '-B': 3 }), lines.slice(17, 21).join('\n'))
  assert.equal(await body({ '-C': 500 }), lines.join('\n'))
  assert.equal(await body({ '-C': 0 }), lines.map(line => line.trim()).join('\n'))
})

test('no cut goes through a character, and colours are left out', async () => {
  const smile = String.fromCodePoint(0x1f600), escape = String.fromCharCode(27)
  const folder = conversations({ 'a.jsonl': [assistant(`${smile.repeat(1500)}stork${smile.repeat(1500)}`), toolResult(`${escape}[31mred stork${escape}[0m end`)] })
  const { places } = await grep({ pattern: 'stork', path: folder })
  assert.equal(places.length, 2)
  for (const place of places) assert.equal(place.isWellFormed?.() ?? true, true)
  assert.equal(spoken(places[1]), 'red stork end')
})

test('file names, counts, multiline and a key of the JSON search the files as before', async () => {
  const folder = conversations({ 'a.jsonl': [user('a crane "here"'), user('a crane')] })
  assert.match((await grep({ pattern: 'crane', path: folder, output_mode: 'files_with_matches' })).text, /^Found 1 file\n.*a\.jsonl$/)
  assert.match((await grep({ pattern: 'crane', path: folder, output_mode: 'count' })).text, /a\.jsonl:2\n\nFound 2 total occurrences/)
  assert.match((await grep({ pattern: 'crane', path: folder, output_mode: 'content', multiline: true })).text, /a\.jsonl:1:\{"parentUuid"/)
  assert.match((await grep({ pattern: '"type":"user"', path: folder, output_mode: 'content' })).text, /a\.jsonl:1:\{"parentUuid"/)
  await assert.rejects(grep({ pattern: 'crane(', path: folder }), /regex parse error/)
})

test('other files are searched as before, also in the folder of the conversations', async () => {
  const folder = conversations({
    'a.jsonl': [user('a wagtail')],
    'memory/birds.md': ['# A wagtail note'],
    'data.jsonl': ['{"bird":"ruff"}', '{"bird":"knot"}'],
  })
  assert.match((await grep({ pattern: 'wagtail', path: join(folder, 'memory'), output_mode: 'content' })).text, /birds\.md:1:# A wagtail note/)
  assert.match((await grep({ pattern: 'wagtail', path: folder, glob: '*.md', output_mode: 'content' })).text, /birds\.md:1:# A wagtail note/)
  assert.match((await grep({ pattern: 'wagtail', path: folder, glob: '*.{md,jsonl}', output_mode: 'content' })).text, /birds\.md:1:/)
  // Lines that are no conversation at all.
  assert.match((await grep({ pattern: 'ruff', path: join(folder, 'data.jsonl'), output_mode: 'content' })).text, /1:\{"bird":"ruff"\}/)
  const elsewhere = join(sandbox, 'elsewhere')
  mkdirSync(elsewhere, { recursive: true })
  writeFileSync(join(elsewhere, 'b.jsonl'), JSON.stringify(user('a wagtail')) + '\n')
  assert.match((await grep({ pattern: 'wagtail', path: elsewhere, output_mode: 'content' })).text, /b\.jsonl:1:\{"parentUuid"/)
})

test('which searches are of conversations', () => {
  const is = (path, ...globs) => isConversationSearch(path, globs)
  assert.equal(is(projects), true)
  assert.equal(is(join(projects, 'x')), true)
  assert.equal(is(join(projects, 'x'), '*.jsonl'), true)
  assert.equal(is(join(projects, 'x'), '**/*.jsonl', 'agent-*.jsonl'), true)
  assert.equal(is(join(projects, 'x', 'session', 'subagents'), '*.jsonl'), true)
  assert.equal(is(join(projects, 'x', 'session.jsonl')), true)
  assert.equal(is(join(projects, 'x', 'session.jsonl'), '*.ts'), true, 'a glob does not apply to a file')
  assert.equal(is(join(projects, 'x', 'memory')), false)
  assert.equal(is(join(projects, 'x'), '*.md'), false)
  assert.equal(is(join(projects, 'x'), '*.jsonl', '*.md'), false)
  assert.equal(is(join(sandbox, 'config')), false)
  assert.equal(is(`${projects}-old`, '*.jsonl'), false)
  assert.equal(is(join(projects, '..', 'history.jsonl')), false)
})

test('a broken line, one that is being written and a very long one stop nothing', async () => {
  const folder = conversations({ 'a.jsonl': [
    user('the avocet was first'),
    '{"parentUuid":null,"type":"user","message":{"content":"avocet broken',
    user(`avocet ${'x'.repeat(5 * 1024 * 1024)}`),
    toolResult(`${'y'.repeat(300_000)} avocet in a long result`),
    String.fromCharCode(0).repeat(50),
    user('avocet last').constructor === Object ? user('avocet last') : '',
  ] })
  const { places } = await grep({ pattern: 'avocet', path: folder })
  assert.deepEqual(places.map(spoken).map(text => text.slice(-12)), ['avocet last', 'et was first', ' long result'].map(text => text.slice(-12)))
})

test('the word is found as it was written, whatever JSON makes of it', async () => {
  const said = [
    ['say "hello there" twice', ['"hello there"', 'say "hel', '"[a-z ]+" twice', 'say .hello', 'say \\S+ there', '\\bhello\\b', 'say\\s"hello', '["\']hello', 'there.{1,2}twice', '^say', 'twice$', '(?i)HELLO THERE" T', 'say "hello there" (?:once|twice)']],
    ['in C:\\Users\\ok\\new folder', ['C:\\\\Users\\\\ok', 'C:.Users', '\\\\new', 'ok[\\\\/]new', 'Users\\\\+ok', '[^a-z]new', 'C:\\W+Users', 'ok\\\\new folder$', '\\x5cnew']],
    ['one\ttab\tapart', ['one\\ttab', 'one\\stab', 'one\ttab', 'one.tab', 'one[\\t ]tab', 'one\\s+tab\\s+apart', 'tab\\W']],
    ['first line\nnext line\r\nlast', ['^next', 'line$', '\\bnext\\b', '^last$', '\\Bine']],
    [`caf${String.fromCodePoint(0xe9)} ${String.fromCodePoint(0x1f600)} ${String.fromCharCode(1)}end`, [`caf${String.fromCodePoint(0xe9)}`, 'caf.', 'caf\\w', 'f\\p{L} .', 'f\\pL .', '\\x{1F600}', `[${String.fromCodePoint(0x1f600)}]`, '\\x01end', '[^a]end', '.end']],
    ['if (a[0] && b{1}) return x*2', ['if \\(a\\[0\\]', 'a[\\[]0[\\]]', '[[:alpha:]]\\[0', 'x\\*2', 'b\\{1\\}', '[)] return', '\\{\\d\\}']],
    ['key": value, "other": 1', ['key", val|value', 'other', 'value, "o']],
  ]
  for (const [words, patterns] of said) {
    const folder = conversations({ 'a.jsonl': [user('something else'), user(words)] })
    await Promise.all(patterns.map(async pattern => {
      const { data } = await grep({ pattern, path: folder })
      assert.equal(data.numLines, 1, `${pattern} finds ${JSON.stringify(words)} (${patternInJson(pattern)})`)
    }))
    const escapes = words.includes('\\') ? [] : ['\\\\n', '\\\\t', '\\\\"', 'nnext', 'ttab']
    for (const pattern of ['qqq', '^xyz$', 'hello  there', 'parentUuid', 'sessionId', 'older-session', ...escapes]) {
      assert.equal((await grep({ pattern, path: folder })).data.numLines, 0, `${pattern} does not find ${JSON.stringify(words)}`)
    }
  }
})

test('a search that is given up ends at once', async () => {
  const folder = conversations({ 'a.jsonl': [user('a dunlin')] })
  const abortController = new AbortController()
  abortController.abort()
  await assert.rejects(GrepTool.call({ pattern: 'dunlin', path: folder }, fixtureContext([], { abortController })), /abort/i)
})
