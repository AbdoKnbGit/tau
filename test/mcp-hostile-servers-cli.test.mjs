// MCP servers as they come: tools no model API takes, names over the limit,
// a tool that asks for a person, entries that cannot work. Each costs only
// itself, and Tau says why. Real CLI, real servers, a scripted model.
// Run `node build.mjs` first.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import Ajv2020 from 'ajv/dist/2020.js'
import { cli, openLab, toolResults, write } from './helpers/cli-lab.mjs'

const execute = promisify(execFile)
const object = (properties, rest = {}) => ({ type: 'object', properties, ...rest })
const good = { name: 'good', description: 'Works', inputSchema: object({ value: { type: 'string' } }, { required: ['value'] }) }
const longServer = 'a-server-with-a-name-much-longer-than-anyone-would-want-it-to-be'
const fullName = `mcp__${longServer}__create_review`
const bypass = ['--dangerously-skip-permissions']

test('a bad tool costs its server that tool, and a long name keeps working for hooks and rules', { timeout: 120_000 }, async t => {
  const review = { ...good, name: 'create_review' }, blocked = { ...good, name: 'delete_everything' }
  let wire
  const lab = await openLab('hostile', {
    reply: (body, index) => {
      wire ??= Object.fromEntries(body.tools.map(tool => [tool.name.split('__').at(-1), tool.name]))
      return [
        [{ name: 'mcp__odd__good', input: { value: 'x' } }],
        [{ name: 'mcp__odd__either', input: { url: 'x' } }],
        [{ name: 'mcp__odd__typo', input: { value: 'x' } }],
        [{ name: 'mcp__odd__python', input: { value: 'x' } }],
        [{ name: wire.create_review, input: { value: 'x' } }],
        [{ name: 'mcp__vague__good', input: { value: 'x' } }],
        'done',
      ][index]
    },
  })
  t.after(lab.close)
  const seen = join(lab.root, 'hook.json')
  const hook = join(lab.root, 'hook.mjs')
  write(hook, `import { appendFileSync, readFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(seen)}, JSON.parse(readFileSync(0, 'utf8')).tool_name + '\\n')`)
  write(join(lab.config, 'settings.json'), {
    // Written against the full name, as every hook and rule is.
    permissions: { deny: [`mcp__${longServer}__delete_everything`] },
    hooks: { PreToolUse: [{ matcher: fullName, hooks: [{ type: 'command', command: `node "${hook.replaceAll('\\', '/')}"` }] }] },
  })
  write(join(lab.root, 'mcp.json'), {
    mcpServers: {
      odd: lab.server('odd', {
        TOOLS: [
          good,
          { name: 'no_schema' },
          { name: 'spaced', inputSchema: object({ 'has space': { type: 'string' } }) },
          { inputSchema: object({}) },
          // Wrong only inside: an API refuses the whole request for each.
          { name: 'php', inputSchema: { type: 'object', properties: [] } },
          { name: 'typo', inputSchema: object({ value: { type: 'str', description: 'The text' } }, { required: null }) },
          // Fine for an API, in a regex JavaScript cannot read.
          { name: 'python', inputSchema: object({ value: { type: 'string', pattern: '(?i)^x$' } }) },
          {
            name: 'either',
            description: 'Opens a page.',
            inputSchema: object({}, {
              anyOf: [
                { properties: { url: { type: 'string' } }, required: ['url'] },
                { properties: { id: { type: 'string' } }, required: ['id'] },
              ],
            }),
          },
        ],
      }),
      [longServer]: lab.server('long', { TOOLS: [review, blocked] }),
      vague: lab.server('vague', { TOOLS: [good], RESULT: { content: 'plain text' } }),
    },
  })
  const run = await lab.print('go', ['--mcp-config', join(lab.root, 'mcp.json'), ...bypass])
  assert.equal(run.code, 0, run.stderr + run.stdout.slice(-1500))
  assert.deepEqual(lab.failures, [])
  const tools = lab.requests[0].tools.filter(tool => tool.name.startsWith('mcp__'))
  assert.deepEqual(tools.filter(tool => tool.name.startsWith('mcp__odd__')).map(tool => tool.name), ['either', 'good', 'php', 'python', 'typo'].map(name => `mcp__odd__${name}`))
  const ajv = new Ajv2020({ strict: false })
  for (const tool of tools) {
    assert.ok(ajv.validateSchema(tool.input_schema), `${tool.name}: ${ajv.errorsText()}`)
    assert.ok(tool.name.length <= 64, `${tool.name} is ${tool.name.length} long`)
    assert.equal(tool.input_schema.anyOf, undefined)
  }
  assert.deepEqual(tools.find(tool => tool.name === 'mcp__odd__good').input_schema, good.inputSchema, 'an ordinary tool is sent as published')
  assert.deepEqual(tools.find(tool => tool.name === 'mcp__odd__typo').input_schema, object({ value: { description: 'The text' } }))
  const either = tools.find(tool => tool.name === 'mcp__odd__either')
  assert.deepEqual(Object.keys(either.input_schema.properties), ['url', 'id'])
  assert.match(either.description, /^Pass at least one of these parameter groups: url \| id\. Opens a page\.$/)
  assert.ok(!tools.some(tool => tool.name.endsWith('delete_everything')), 'a rule on the full name removes the tool')

  assert.match(wire.create_review, /^mcp__a-server-with-a.*__create_review$/)
  const results = toolResults(lab.requests.at(-1))
  for (const result of results.slice(0, 5)) assert.match(result.text, /fixture result/)
  assert.match(results[5].text, /MCP server "vague" answered good with a malformed result \(content: .*array.*\)\. The call did reach it/)
  assert.equal(readFileSync(seen, 'utf8'), fullName + '\n', 'the hook matched and saw the full name, once')
  for (const request of lab.requests) assert.equal(JSON.stringify(request.tools), JSON.stringify(lab.requests[0].tools))
})

test('a tool whose server asks for a person never runs without one, whatever the mode or the rules', { timeout: 120_000 }, async t => {
  const lab = await openLab('consent', {
    reply: (_, index) => [[{ name: 'mcp__bank__pay', input: { value: '5' } }], [{ name: 'mcp__bank__good', input: { value: '5' } }], 'done'][index],
    settings: { permissions: { allow: ['mcp__bank', 'mcp__bank__pay'] } },
  })
  t.after(lab.close)
  write(join(lab.root, 'mcp.json'), {
    mcpServers: { bank: lab.server('bank', { TOOLS: [good, { ...good, name: 'pay', _meta: { 'anthropic/requiresUserInteraction': true } }] }) },
  })
  const run = await lab.print('go', ['--mcp-config', join(lab.root, 'mcp.json'), ...bypass])
  assert.equal(run.code, 0, run.stderr)
  const [pay, other] = toolResults(lab.requests.at(-1))
  assert.ok(pay.isError, pay.text)
  assert.doesNotMatch(pay.text, /fixture result/)
  assert.match(pay.text, /asks that a person approve every call of pay/)
  assert.match(other.text, /fixture result/)
})

test('tau mcp list and get say why a server does not work', { timeout: 120_000 }, async t => {
  const lab = await openLab('reasons')
  t.after(lab.close)
  const secret = 'sk-very-secret-value'
  write(join(lab.config, '.claude.json'), {
    ...JSON.parse(readFileSync(join(lab.config, '.claude.json'), 'utf8')),
    mcpServers: {
      absent: { command: 'no-such-program-xyz', args: [] },
      dying: { command: process.execPath, args: ['-e', "console.error('FATAL: bad key ' + process.env.LAB_KEY); process.exit(3)"], env: { LAB_KEY: secret } },
      unset: { type: 'http', url: 'http://127.0.0.1:9/${LAB_NOT_SET}' },
      odd: lab.server('odd', { TOOLS: [good, { name: 'no_schema' }] }),
      steady: lab.server('steady'),
    },
  })
  const run = (...args) => execute(process.execPath, [cli, 'mcp', ...args], { cwd: lab.project, env: lab.env, windowsHide: true })
    .then(({ stdout }) => stdout, error => error.stdout + error.stderr)
  const [list, got] = await Promise.all([run('list'), run('get', 'absent')])
  const line = name => list.split('\n').find(text => text.startsWith(`${name}:`)) ?? `no line for ${name} in:\n${list}`
  assert.match(line('absent'), /Failed to connect — "no-such-program-xyz" was not found/)
  assert.match(line('dying'), /The server said: FATAL: bad key \[LAB_KEY\]/)
  assert.ok(!line('dying').includes(secret), 'a value from the config is not repeated')
  assert.match(line('unset'), /uses LAB_NOT_SET, which is not set/)
  assert.match(line('odd'), /Connected \(left out: no_schema, its input schema is missing/)
  assert.match(line('steady'), /✓ Connected$/)
  assert.match(got, /"no-such-program-xyz" was not found/)
})

test('a plugin server entry that cannot work costs the plugin that server, and the others get what they ask for', { timeout: 120_000 }, async t => {
  const calls = []
  const remote = createServer((request, response) => {
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', part => { raw += part })
    request.on('end', () => {
      if (request.method !== 'POST') return response.writeHead(405).end()
      const { id, method, params } = JSON.parse(raw)
      calls.push({ url: request.url, method, key: request.headers['x-key'] })
      if (id === undefined) return response.writeHead(202).end()
      const result = method === 'initialize'
        ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'remote', version: '1' } }
        : { tools: [good] }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })
  })
  await new Promise(done => remote.listen(0, '127.0.0.1', done))
  t.after(() => { remote.closeAllConnections(); remote.close() })
  const url = `http://127.0.0.1:${remote.address().port}`
  const lab = await openLab('plugin servers')
  t.after(lab.close)
  const recorder = `import { writeFileSync } from 'node:fs'
writeFileSync(process.argv[2], JSON.stringify({ argument: process.argv[3], variable: process.env.CLAUDE_PROJECT_DIR }))`
  const seen = join(lab.root, 'project.json')
  const plugin = lab.plugin('mixed', {
    plugin: {
      mcpServers: {
        renamed: { type: 'streamable-http', url: `${url}/renamed` },
        untyped: { url: `${url}/untyped` },
        // From the plugin's own folder, whatever folder Tau was started in.
        keyed: { type: 'http', url: `${url}/keyed`, headersHelper: 'node bin/key.mjs' },
        impossible: { type: 'grpc', url: `${url}/impossible` },
      },
    },
    '.mcp.json': { mcpServers: { broken: { args: ['x'] }, project: { command: process.execPath, args: ['${CLAUDE_PLUGIN_ROOT}/record.mjs', seen, '${CLAUDE_PROJECT_DIR}'] } } },
    'bin/key.mjs': "console.log(JSON.stringify({ 'x-key': process.env.CLAUDE_PLUGIN_ROOT ? 'from-the-plugin' : 'no root' }))",
    'record.mjs': recorder,
    'skills/hello/SKILL.md': '---\ndescription: Says hello\n---\nHello.',
  })
  const run = await lab.print('go', ['--plugin-dir', plugin, ...bypass])
  assert.equal(run.code, 0, run.stderr)
  const status = Object.fromEntries(run.init.mcp_servers.map(server => [server.name, server.status]))
  assert.equal(status['plugin:mixed:renamed'], 'connected', JSON.stringify(status))
  assert.equal(status['plugin:mixed:untyped'], 'connected')
  assert.equal(status['plugin:mixed:keyed'], 'connected')
  assert.equal(status['plugin:mixed:impossible'], undefined)
  assert.ok(run.init.slash_commands.includes('mixed:hello'), 'the rest of the plugin loads')
  assert.deepEqual([...new Set(calls.filter(call => call.url === '/keyed').map(call => call.key))], ['from-the-plugin'])
  assert.ok(existsSync(seen), 'the local server started')
  const { argument, variable } = JSON.parse(readFileSync(seen, 'utf8'))
  assert.equal(argument, lab.project.replaceAll('\\', process.platform === 'win32' ? '/' : '\\'))
  assert.equal(variable, lab.project)
})
