import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadMcpRuntime } from './helpers/mcp-built-runtime.mjs'

// Some NIM models run OpenAI's strict schema check when a tool carries
// `strict: true`, and refuse Tau's tools because they have optional
// parameters (minimaxai/minimax-m3.1-flash on 2026-12-05). The lane resends
// once with only that flag removed and leaves it off for the model; every
// other model and provider keeps what it sent before.
const fixture = mkdtempSync(join(tmpdir(), 'tau-nim-strict-'))
Object.assign(process.env, {
  HOME: fixture,
  USERPROFILE: fixture,
  LOCALAPPDATA: fixture,
  XDG_CACHE_HOME: fixture,
  CLAUDE_CONFIG_DIR: fixture,
  DISABLE_TELEMETRY: '1',
  TAU_COMPAT_THINKING_STORE: join(fixture, 'compat-thinking.json'),
})
for (const key of ['NIM_API_KEY', 'NIM_BASE_URL', 'NIM_FAST_TOOLS', 'CLAUDE_CODE_EFFORT_LEVEL']) delete process.env[key]
test.after(() => rmSync(fixture, { recursive: true, force: true, maxRetries: 5 }))
globalThis.fetch = async url => { throw new Error(`offline test: ${url}`) }

const r = await loadMcpRuntime({ exports: ['isNimStrictToolSchemaRefusal'] })

/** NIM's answer on 2026-12-05, byte for byte. */
const STRICT_400 = JSON.stringify({
  message: "Validation: Invalid schema for function 'Agent': In context=#/required, must include property 'isolation'",
  type: 'Bad Request',
  code: 400,
})
const OTHER_400 = JSON.stringify({ message: 'Validation: temperature must be at most 1', type: 'Bad Request', code: 400 })

const TOOLS = [
  {
    name: 'Agent',
    description: 'Launch a subagent.',
    input_schema: {
      type: 'object',
      properties: {
        description: { type: 'string' },
        prompt: { type: 'string' },
        isolation: { type: 'string', enum: ['worktree', 'remote'] },
      },
      required: ['description', 'prompt'],
    },
  },
  {
    name: 'Read',
    description: 'Read a file.',
    input_schema: {
      type: 'object',
      properties: { file_path: { type: 'string' }, limit: { type: 'number' } },
      required: ['file_path'],
    },
  },
]

const SSE = [
  { choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } },
].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'

/** One turn; `answers` are what the server says to each chat request in order. */
async function turn(model, messages, answers, provider = 'nim') {
  const baseUrl = provider === 'nim' ? 'https://nim.fixture.invalid/v1' : 'https://api.deepseek.com'
  const lane = new r.OpenAICompatLane()
  lane.registerProvider(provider, 'fixture-key', baseUrl)
  const previous = globalThis.fetch
  const bodies = []
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/chat/completions')) return new Response('{"data":[]}')
    bodies.push(JSON.parse(init.body))
    const answer = answers[Math.min(bodies.length, answers.length) - 1]
    if (answer === 'ok') return new Response(SSE, { headers: { 'content-type': 'text/event-stream' } })
    return new Response(answer, { status: 400, headers: { 'content-type': 'application/json' } })
  }
  let output = ''
  try {
    const stream = lane.streamAsProvider({
      model, messages, system: 'You are a coding agent.', tools: TOOLS, max_tokens: 64,
      signal: new AbortController().signal, sessionId: 'nim-strict-test', providerHint: provider,
    })
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') output += event.delta.text
    }
  } catch (error) {
    output += `[threw] ${error?.message ?? error}`
  } finally {
    globalThis.fetch = previous
    lane.unregisterProvider(provider)
  }
  return { bodies, output }
}

const strictFlags = body => body.tools.map(tool => tool.function.strict)
const withoutStrict = body => ({
  ...body,
  tools: body.tools.map(({ function: { strict: _strict, ...fn }, ...tool }) => ({ ...tool, function: fn })),
})
const ask = [{ role: 'user', content: 'Plan the refactor.' }]

test('the matcher takes the strict refusal and nothing else', () => {
  assert.equal(r.isNimStrictToolSchemaRefusal(400, STRICT_400), true)
  assert.equal(r.isNimStrictToolSchemaRefusal(400, "Invalid schema for function 'Agent': In context=(), 'required' is required to be supplied and to be an array including every key in properties. Missing 'isolation'."), true)
  assert.equal(r.isNimStrictToolSchemaRefusal(422, STRICT_400), false)
  assert.equal(r.isNimStrictToolSchemaRefusal(400, OTHER_400), false)
  assert.equal(r.isNimStrictToolSchemaRefusal(400, "Invalid schema for function 'Agent': unknown keyword 'format'"), false)
  assert.equal(r.isNimStrictToolSchemaRefusal(400, ''), false)
})

test('a strict refusal is resent once with only the strict flag removed, and the turn succeeds', async () => {
  const { bodies, output } = await turn('minimaxai/minimax-m3.1-flash', ask, [STRICT_400, 'ok'])
  assert.equal(bodies.length, 2)
  assert.deepEqual(strictFlags(bodies[0]), [true, true])
  assert.deepEqual(strictFlags(bodies[1]), [undefined, undefined])
  assert.deepEqual(bodies[1], withoutStrict(bodies[0]))
  assert.equal(output, 'Done.')
})

test('the model is remembered, so the next turn sends the same tools without failing first', async () => {
  const first = await turn('minimaxai/minimax-m3.1-flash', ask, ['ok'])
  assert.equal(first.bodies.length, 1)
  assert.deepEqual(strictFlags(first.bodies[0]), [undefined, undefined])
  const later = [...ask, { role: 'assistant', content: 'Done.' }, { role: 'user', content: 'Now start.' }]
  const next = await turn('minimaxai/minimax-m3.1-flash', later, ['ok'])
  assert.equal(next.bodies.length, 1)
  // Same system message and tools as before: the cached prefix carries over.
  assert.deepEqual(next.bodies[0].tools, first.bodies[0].tools)
  assert.deepEqual(next.bodies[0].messages.slice(0, 2), first.bodies[0].messages.slice(0, 2))
})

test('other NIM models keep strict', async () => {
  const { bodies } = await turn('vendor-x/new-chat-model', ask, ['ok'])
  assert.deepEqual(strictFlags(bodies[0]), [true, true])
})

test('a different 400 is not retried and stays strict for later', async () => {
  const refused = await turn('vendor-y/other-model', ask, [OTHER_400, 'ok'])
  assert.equal(refused.bodies.length, 1)
  assert.match(refused.output, /temperature must be at most 1/)
  const again = await turn('vendor-y/other-model', ask, ['ok'])
  assert.deepEqual(strictFlags(again.bodies[0]), [true, true])
})

test('a refusal that comes back after the resend is reported, not retried again', async () => {
  const { bodies, output } = await turn('vendor-z/stubborn-model', ask, [STRICT_400, STRICT_400, 'ok'])
  assert.equal(bodies.length, 2)
  assert.match(output, /must include property 'isolation'/)
})

test('another provider that sends strict is not retried on the same 400', async () => {
  const { bodies } = await turn('deepseek-chat', ask, [STRICT_400, 'ok'], 'deepseek')
  assert.equal(bodies.length, 1)
})
