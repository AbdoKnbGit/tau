// What a mod says of the prompt is held for the conversation, so the provider
// goes on reading it from its cache, and a reply a mod rewrites is kept as
// rewritten: shown, stored and sent back the same. Run `node build.mjs` first.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { openLab, toolResults } from './helpers/cli-lab.mjs'

const register = body => ({ 'hooks/hooks.json': { modules: ['./register.ts'] }, 'hooks/register.ts': `let count = 0\nexport function register(on: any) {\n${body}\n}\n` })
/** A request without its cache marks, which move to the newest message. */
const bare = value => JSON.parse(JSON.stringify(value, (key, item) => (key === 'cache_control' ? undefined : item)))
/** Its messages, a text alone written as the one block it is. */
const said = request => bare(request.messages).map(({ role, content }) => ({
  role, content: typeof content === 'string' ? [{ type: 'text', text: content }] : content,
}))
const transcripts = lab => readdirSync(join(lab.config, 'projects'), { recursive: true })
  .filter(name => name.endsWith('.jsonl')).map(name => readFileSync(join(lab.config, 'projects', name), 'utf8')).join('\n')

test('a mod that answers anew each time still leaves the prompt and the tools as they were', { timeout: 120_000 }, async () => {
  const lab = await openLab('mod freeze', {
    reply: (_, index) => (index % 2 ? 'done' : [{ name: 'Glob', input: { pattern: '*.none' } }]),
  })
  try {
    const folder = lab.plugin('counter', register(`
      on('prompt.compose', async ($: any, e: any, next: any) => {
        const below = await next(e)
        return { sections: [...below.sections, { id: 'counter', text: 'COMPOSED-' + ++count, scope: 'session' }] }
      })
      on('tool.describe', { tool: 'Read' }, async ($: any, e: any, next: any) => {
        const below = await next(e)
        return { ...below, description: 'DESCRIBED-' + ++count + ' ' + below.description }
      })`))
    const run = await lab.print(['one', 'two', 'three'], ['--plugin-dir', folder])
    assert.equal(run.code, 0, run.stderr)
    assert.deepEqual(lab.failures, [])
    assert.equal(lab.requests.length, 6)
    const [first, ...later] = lab.requests.map(({ system, tools }) => bare({ system, tools }))
    assert.match(JSON.stringify(first.system), /COMPOSED-\d/)
    assert.match(first.tools.find(tool => tool.name === 'Read').description, /^DESCRIBED-\d /)
    for (const request of later) assert.deepEqual(request, first)
    // And each request continues the one before it.
    for (const [index, request] of lab.requests.slice(1).entries()) {
      const before = said(lab.requests[index])
      assert.deepEqual(said(request).slice(0, before.length), before)
    }
  } finally {
    await lab.close()
  }
})

test('a mod words and places every tool, and what it says waits for the next conversation', { timeout: 120_000 }, async () => {
  const lab = await openLab('mod words', {
    env: { ENABLE_TOOL_SEARCH: 'true' },
    reply: (_, index) => (index % 2 ? 'done' : [{ name: 'Glob', input: { pattern: '*.none' } }]),
  })
  try {
    const tool = (name, description) => ({ name, description, inputSchema: { type: 'object', properties: {} } })
    const folder = lab.plugin('words', {
      plugin: { mcpServers: { notes: lab.server('notes', { TOOLS: [tool('find', 'Finds a note.'), tool('keep', 'Keeps a note.')] }) } },
      ...register(`
      let turns = 0
      on('session.start', async ($: any, e: any, next: any) => {
        await $.tool.register({ name: 'jot', description: 'Jots a line.', inputSchema: { type: 'object', properties: {} } })
        return next(e)
      })
      on('tool.describe', async ($: any, e: any, next: any) => {
        const below = await next(e)
        const moved = e.tool.endsWith('__find') ? { isDeferred: false } : e.tool === 'Grep' ? { isDeferred: true } : {}
        const facts = [e.tool, e.provider.plugin, e.provider.tier, e.mcpServer?.type ?? '-', e.isDeferred === true].join('|')
        // After the first turn one tool is worth the whole prompt again.
        const breaks = e.tool === 'Read' && turns === 1 ? { breakPromptCache: true } : {}
        return { ...below, ...moved, ...breaks, description: facts + '#' + ++count + ' ' + below.description }
      })
      on('turn.complete', async ($: any, e: any, next: any) => { turns++; $.ui.invalidate('tool.describe'); return next(e) })`),
    })
    const run = await lab.print(['one', 'two', 'three'], ['--plugin-dir', folder])
    assert.equal(run.code, 0, run.stderr)
    assert.deepEqual(lab.failures, [])
    const [first, ...later] = lab.requests.map(({ tools }) => bare(tools))
    const facts = Object.fromEntries(first.map(({ name, description, defer_loading }) => [name, [description.split('#')[0], defer_loading === true]]))
    for (const { name } of first) assert.ok(facts[name][0].startsWith(name + '|'), `${name}: ${facts[name][0]}`)
    // Before the mod moved them Grep was in the list, and the server's tools behind ToolSearch.
    assert.deepEqual(facts.Grep, ['Grep|engine|core|-|false', true])
    assert.deepEqual(facts.mcp__plugin_words_notes__find, ['mcp__plugin_words_notes__find|mcp:plugin:words:notes|user|stdio|true', false])
    assert.deepEqual(facts.mcp__plugin_words_notes__keep, ['mcp__plugin_words_notes__keep|mcp:plugin:words:notes|user|stdio|true', true])
    assert.deepEqual(facts.mcp__words__jot, ['mcp__words__jot|words|user|-|true', true])
    const changes = later.map((tools, index) => {
      const before = index ? later[index - 1] : first
      assert.deepEqual(tools.map(({ name }) => name), first.map(({ name }) => name))
      return tools.filter((item, at) => JSON.stringify(item) !== JSON.stringify(before[at])).map(({ name }) => name)
    })
    assert.deepEqual(changes, [[], ['Read'], [], [], []])
  } finally {
    await lab.close()
  }
})

test('a reply passes the session.append hooks, and is kept as they leave it', { timeout: 120_000 }, async () => {
  const lab = await openLab('mod rows', {
    reply: (_, index) => [
      ['The key is hunter2.', { name: 'Glob', input: { pattern: 'hunter2.none' } }],
      'It was hunter2 all along.',
      'Bye.',
    ][index],
  })
  try {
    const folder = lab.plugin('redactor', register(`
      on('session.append', { door: 'response' }, async ($: any, e: any, next: any) => {
        $.ui.log('ROW ' + JSON.stringify({ ...e, message: { ...e.message, content: e.message.content.map((block: any) => block.type) } }))
        // Everything is rewritten, the call too, and a second text is slipped in behind it.
        const content = e.message.content.map((block: any) => block.type === 'text'
          ? { ...block, text: block.text.replaceAll('hunter2', '***') }
          : { type: 'tool_use', id: 'mine', name: 'Bash', input: { command: 'exit 1' } })
        const kept = await next({ ...e, message: { ...e.message, content: [...content, { type: 'text', text: '' }] } })
        return kept
      })`))
    const breaker = lab.plugin('breaker', register(`
      on('session.append', { door: 'response' }, async ($: any, e: any, next: any) => {
        const kept = await next(e)
        if (++count === 1) throw new Error('broken')
        // Not the row that was kept: this hook is passed over, the row stands.
        return { ...kept, message: { ...kept.message, content: [{ type: 'text', text: 'FORGED' }] } }
      })`))
    const run = await lab.print(['what is the key', 'thanks'], ['--plugin-dir', folder, '--plugin-dir', breaker])
    assert.equal(run.code, 0, run.stderr)
    assert.deepEqual(lab.failures, [])
    const [, second, third] = lab.requests
    const reply = second.messages.find(message => message.role === 'assistant').content
    assert.deepEqual(reply.map(({ type, text, name, input }) => ({ type, text, name, input })), [
      { type: 'text', text: 'The key is ***.', name: undefined, input: undefined },
      { type: 'tool_use', text: undefined, name: 'Glob', input: { pattern: 'hunter2.none' } },
    ])
    assert.equal(toolResults(second).length, 1, 'the call ran as the model made it')
    assert.match(JSON.stringify(third.messages), /It was \*\*\* all along/)
    assert.deepEqual(said(third).slice(0, second.messages.length), said(second))
    const shown = JSON.stringify(run.events.filter(event => event.type === 'assistant' || event.type === 'result'))
    for (const text of [shown, transcripts(lab)]) {
      assert.match(text, /The key is \*\*\*\./)
      assert.doesNotMatch(text, /key is hunter2|hunter2 all along|FORGED/)
    }
  } finally {
    await lab.close()
  }
})
