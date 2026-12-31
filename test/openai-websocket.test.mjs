import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import { loadMcpRuntime } from './helpers/mcp-built-runtime.mjs'

// The Codex lane's ChatGPT transport: Responses over one kept WebSocket per
// conversation, HTTP when the upgrade is refused. Everything talks to a local
// server; credentials and settings never come from the developer's install.
const tempRoot = realpathSync(tmpdir())
const fixtureDirectory = mkdtempSync(join(tempRoot, 'tau-openai-ws-'))
process.env.CLAUDE_CONFIG_DIR = fixtureDirectory
process.env.DISABLE_TELEMETRY = '1'
const openaiEnv = ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_CHATGPT_ACCESS_TOKEN',
  'OPENAI_CHATGPT_ACCOUNT_ID', 'OPENAI_CHATGPT_ID_TOKEN', 'CLAUDEX_NATIVE_LANES', 'TAU_CODEX_WEBSOCKET',
  'CLAUDE_CODE_EFFORT_LEVEL']
for (const key of openaiEnv) delete process.env[key]

const r = await loadMcpRuntime({
  paths: ['src/services/api/providers/providerShim.ts',
    'src/services/api/providers/nativeLaneReadiness.ts'],
  exports: ['createProviderShim', 'providerUsesNativeLane',
    'resetReadiness: () => { readinessResolver = null; eagerLatchedProviders.clear(); }',
    'installNativeLaneReadinessResolver',
    `installCredentials: credentials => {
      getProviderApiKey = provider => provider === 'openai' ? null : 'other-provider-fixture';
      getProviderRuntimeApiKey = () => 'other-provider-fixture';
      getProviderAuthMethod = provider => provider === 'openai' ? 'oauth' : 'api_key';
      getProviderBaseUrl = () => 'https://other-provider.invalid/v1';
      getOpenAISessionToken = () => credentials.sessionToken;
      initLanes = () => { throw new Error('Unrelated provider initialization failed'); };
    }`],
})
r.installCredentials({ sessionToken: 'oauth-fixture' })
Object.defineProperty(r.codexApi, 'installationId', {
  get: () => '00000000-0000-4000-8000-000000000001',
})

const events = id => [
  { type: 'response.created', response: { id } },
  { type: 'response.output_text.delta', delta: 'ok' },
  { type: 'response.completed', response: { id, usage: {
    input_tokens: 1200, input_tokens_details: { cached_tokens: 1024 }, output_tokens: 2,
  } } },
]

// One local server for both transports. `refuse` answers upgrades with 426;
// `answerDelayMs` holds every answer that long, so a request stays in flight.
const seen = { connections: [], socketRequests: [], httpRequests: [], refuse: false, turnState: false, firstEvent: null, firstEventTimes: Infinity, answerDelayMs: 0,
  // `deflate` routes upgrades to a server that accepts permessage-deflate, as
  // the ChatGPT backend does; `wire` records what each request cost on the socket.
  deflate: false, extensions: [], wire: [] }
const server = createServer((req, res) => {
  let raw = ''
  req.on('data', chunk => { raw += chunk })
  req.on('end', () => {
    seen.httpRequests.push(JSON.parse(raw))
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(events('resp-http').map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
    }, seen.answerDelayMs)
  })
})
const wss = new WebSocketServer({ noServer: true })
const deflatingWss = new WebSocketServer({ noServer: true, perMessageDeflate: true })
const pongless = new WebSocketServer({ noServer: true, autoPong: false })

/** A line that takes in everything at once, as Windows does, and lets `bytesPerSecond` of it out. */
function slowLine(socket, bytesPerSecond) {
  const line = new Duplex({
    read() {},
    write(chunk, _encoding, done) { socket.write(chunk, done) },
    final(done) { socket.end(done) },
    destroy(error, done) { clearInterval(timer); socket.destroy(); done(error) },
  })
  let waiting = Buffer.alloc(0), last = Date.now()
  const timer = setInterval(() => {
    const size = Math.min(waiting.length, Math.round(bytesPerSecond * (Date.now() - last) / 1000))
    last = Date.now()
    if (size) line.push(waiting.subarray(0, size))
    waiting = waiting.subarray(size)
  }, 20)
  socket.on('data', chunk => { seen.handedOver += chunk.length; waiting = Buffer.concat([waiting, chunk]) })
  socket.on('error', () => line.destroy())
  socket.on('close', () => line.destroy())
  return line
}

/** OpenAI's keep-alive on a scale of 1 to 20: a ping every second, and the end when the reply to one takes 4.5. */
function keepAlive(ws) {
  const timer = setInterval(() => {
    const limit = setTimeout(() => ws.close(1011, 'keepalive ping timeout'), 4500)
    ws.once('pong', () => clearTimeout(limit))
    ws.once('close', () => clearTimeout(limit))
    ws.ping()
  }, 1000)
  ws.once('close', () => clearInterval(timer))
}
server.on('upgrade', (req, socket, head) => {
  if (seen.refuse) {
    // The client drops the connection as soon as it reads the refusal.
    socket.on('error', () => {})
    socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n')
    return
  }
  const line = seen.bytesPerSecond ? slowLine(socket, seen.bytesPerSecond) : socket
  ;(seen.pongless ? pongless : seen.deflate ? deflatingWss : wss).handleUpgrade(req, line, head, ws => {
    if (seen.bytesPerSecond) keepAlive(ws)
    seen.connections.push(req.headers)
    seen.extensions.push(ws.extensions)
    let readBefore = socket.bytesRead
    ws.on('message', data => {
      const text = data.toString()
      seen.wire.push({ json: Buffer.byteLength(text), socket: socket.bytesRead - readBefore })
      readBefore = socket.bytesRead
      seen.socketRequests.push(JSON.parse(text))
      const count = seen.socketRequests.length
      setTimeout(() => {
        if (seen.firstEvent && count <= seen.firstEventTimes) {
          ws.send(JSON.stringify(seen.firstEvent))
          return
        }
        if (seen.turnState) ws.send(JSON.stringify({ type: 'response.metadata', headers: { 'x-codex-turn-state': 'routing-fixture' } }))
        const [start, ...rest] = events(`resp-ws-${count}`)
        ws.send(JSON.stringify(start))
        const sendRest = () => { for (const event of rest) ws.send(JSON.stringify(event)) }
        if (seen.heldBack) seen.heldBack.then(sendRest)
        else sendRest()
      }, seen.answerDelayMs)
    })
  })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const baseUrl = `http://127.0.0.1:${server.address().port}`

test.after(async () => {
  r.codexApi.clearChain()
  for (const client of [...wss.clients, ...deflatingWss.clients, ...pongless.clients]) client.terminate()
  wss.close()
  deflatingWss.close()
  pongless.close()
  await new Promise(resolve => server.close(resolve))
  const resolved = realpathSync(fixtureDirectory)
  const child = relative(tempRoot, resolved)
  assert.ok(child && !child.startsWith('..') && !isAbsolute(child), 'unsafe fixture cleanup path')
  rmSync(resolved, { recursive: true, force: true })
})

test.beforeEach(() => {
  for (const key of openaiEnv) delete process.env[key]
  process.env.OPENAI_BASE_URL = baseUrl
  seen.connections.length = 0
  seen.socketRequests.length = 0
  seen.httpRequests.length = 0
  seen.refuse = false
  seen.turnState = false
  seen.firstEvent = null
  seen.firstEventTimes = Infinity
  seen.answerDelayMs = 0
  seen.heldBack = undefined
  seen.deflate = false
  seen.pongless = false
  seen.bytesPerSecond = 0
  seen.handedOver = 0
  seen.extensions.length = 0
  seen.wire.length = 0
  r.codexApi.clearChain()
  r.resetReadiness()
  r.installNativeLaneReadinessResolver(r.providerUsesNativeLane)
})

// What a ChatGPT plan answers once its usage is spent, as seen on a real account: this type and message.
const usageLimit = fields => ({ type: 'error', status: 429, error: {
  type: 'usage_limit_reached', message: 'The usage limit has been reached', ...fields,
} })

// A conversation's requests carry its tools; a standalone helper (a title, a
// plan name) sends none.
const conversationTools = [{ name: 'fixture_lookup', description: 'Look a value up',
  input_schema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }]

async function sendAndCollect(sessionId = 'conversation-fixture') {
  const shim = r.createProviderShim('openai', 'repl_main_thread')
  const response = await shim.beta.messages.create({
    model: 'gpt-5.6-luna', messages: [{ role: 'user', content: 'hello' }],
    system: 'Fixture instructions', tools: conversationTools, max_tokens: 64, sessionId, stream: true,
  })
  const received = []
  for await (const event of response) received.push(event)
  return received
}

async function send(sessionId = 'conversation-fixture', overrides = {}, querySource = 'repl_main_thread') {
  const shim = r.createProviderShim('openai', querySource)
  assert.equal(shim._provider.name, 'codex')
  const response = await shim.beta.messages.create({
    model: 'gpt-5.6-luna', messages: [{ role: 'user', content: 'hello' }],
    system: 'Fixture instructions', tools: conversationTools, max_tokens: 64, sessionId, stream: true,
    ...overrides,
  })
  const received = []
  for await (const event of response) received.push(event)
  assert.ok(received.some(event => event.type === 'message_stop'), 'stream did not finish')
}

test('a ChatGPT login streams every request of a conversation over one kept socket', async () => {
  await send()
  await send()
  assert.equal(seen.httpRequests.length, 0)
  assert.equal(seen.connections.length, 1)
  assert.equal(seen.socketRequests.length, 2)
  const headers = seen.connections[0]
  assert.equal(headers['openai-beta'], 'responses_websockets=2026-02-06')
  assert.equal(headers.authorization, 'Bearer oauth-fixture')
  assert.equal(headers.originator, 'codex_cli_rs')
  assert.equal(headers.session_id, 'conversation-fixture')
  assert.match(headers['sec-websocket-extensions'] ?? '', /^permessage-deflate\b/, 'the socket asks for compression')
  assert.deepEqual(seen.extensions, [''], 'a server that does not compress keeps plain frames')
})

test('a server that accepts compression gets each request compressed, and intact', async () => {
  seen.deflate = true
  // A conversation's bulk: code and tool output, repetitive as real JSON is.
  const bulk = Array.from({ length: 4000 }, (_, i) => `line ${i}: const value${i % 50} = compute(input, ${i % 7});`).join('\n')
  await send('conversation-fixture', { messages: [{ role: 'user', content: bulk }] })
  await send('conversation-fixture', { messages: [{ role: 'user', content: bulk }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'again' }] })
  assert.equal(seen.httpRequests.length, 0)
  assert.equal(seen.connections.length, 1, 'compression keeps the one kept socket')
  assert.deepEqual(seen.extensions, ['permessage-deflate'])
  assert.equal(seen.socketRequests.length, 2)
  const tail = JSON.stringify(bulk.slice(-200)).slice(1, -1)
  for (const request of seen.socketRequests) {
    assert.ok(JSON.stringify(request.input).includes(tail), 'the request arrived whole')
  }
  for (const { json, socket } of seen.wire) {
    assert.ok(json > 150_000, `request too small to judge: ${json}`)
    assert.ok(socket < json / 3, `expected compressed frames, ${socket} bytes on the socket for ${json} of JSON`)
  }
})

test('a spent plan over the socket fails on the first answer, says when it resets, and is marked as a failure', async () => {
  seen.firstEvent = usageLimit({ resets_in_seconds: 8040 })
  const started = Date.now()
  const received = await sendAndCollect()
  assert.equal(seen.socketRequests.length, 1, 'a limit that will not lift must not be asked again')
  assert.ok(Date.now() - started < 5_000, 'no waiting')
  const block = received.find(event => event.content_block?._tau_provider_failure === true)
  assert.ok(block, 'the failure has to be told apart from the model\'s own text')
  const text = received.filter(event => event.index === block.index && event.delta?.type === 'text_delta').map(event => event.delta.text).join('')
  assert.match(text, /The usage limit has been reached\. Resets in 2h 14m\./)
  assert.ok(received.some(event => event.type === 'message_stop'), 'the turn still ends properly')
})

// The frames below are the ones in OpenAI's own client tests, codex-rs/codex-api/src/endpoint/responses_websocket.rs.
test('the frame OpenAI\'s client tests use for a spent plan fails the same way', async () => {
  seen.firstEvent = usageLimit({ plan_type: 'pro', resets_at: Math.floor(Date.now() / 1000) + 8040 })
  seen.firstEvent.headers = { 'x-codex-primary-used-percent': '100.0', 'x-codex-primary-window-minutes': 15 }
  const received = await sendAndCollect()
  assert.equal(seen.socketRequests.length, 1)
  const block = received.find(event => event.content_block?._tau_provider_failure === true)
  assert.ok(block)
  const text = received.filter(event => event.index === block.index && event.delta?.type === 'text_delta').map(event => event.delta.text).join('')
  assert.match(text, /The usage limit has been reached\. Resets in 2h 1[34]m\./)
})

test('a spent plan with no message, which OpenAI\'s client allows, says what happened in words', async () => {
  seen.firstEvent = { type: 'error', status: 429, error: { type: 'usage_limit_reached', plan_type: 'free', limit_window_minutes: 43200 } }
  const received = await sendAndCollect()
  assert.equal(seen.socketRequests.length, 1)
  const block = received.find(event => event.content_block?._tau_provider_failure === true)
  assert.ok(block)
  const text = received.filter(event => event.index === block.index && event.delta?.type === 'text_delta').map(event => event.delta.text).join('')
  assert.match(text, /usage limit reached/)
  assert.doesNotMatch(text, /[{"]/, 'no raw JSON for a person to read')
})

test('the other code for a plan without this model is treated the same', async () => {
  seen.firstEvent = { type: 'error', status: 429, error: { type: 'usage_not_included', message: 'Your plan does not include this model' } }
  const received = await sendAndCollect()
  assert.equal(seen.socketRequests.length, 1)
  assert.ok(received.some(event => event.content_block?._tau_provider_failure === true))
})

test('a short rate limit over the socket is still retried', async () => {
  seen.firstEvent = { type: 'error', status: 429, headers: { 'retry-after': '0.01' }, error: { type: 'rate_limit_exceeded', message: 'Slow down' } }
  seen.firstEventTimes = 1
  await send()
  assert.equal(seen.socketRequests.length, 2, 'refused once, then answered')
})

test('the provider bridge carries turn identity without sending it as a request field', async () => {
  seen.turnState = true
  await send('conversation-fixture', { turnId: 'one-user-turn' })
  await send('conversation-fixture', { turnId: 'one-user-turn' })
  await send('conversation-fixture', { turnId: 'next-user-turn' })
  assert.deepEqual(seen.socketRequests.map(body => body.client_metadata['x-codex-turn-state']), [undefined, 'routing-fixture', undefined])
  assert.ok(seen.socketRequests.every(body => body.turnId === undefined))
  assert.equal(seen.connections.length, 1)
})

test('the socket carries the same request body HTTP would send', async () => {
  process.env.TAU_CODEX_WEBSOCKET = '0'
  await send()
  delete process.env.TAU_CODEX_WEBSOCKET
  r.codexApi.clearChain()
  await send()
  assert.equal(seen.httpRequests.length, 1)
  assert.equal(seen.socketRequests.length, 1)
  const { type, include, ...overSocket } = seen.socketRequests[0]
  const { include: httpInclude, ...overHttp } = seen.httpRequests[0]
  assert.equal(type, 'response.create')
  assert.deepEqual(include, httpInclude ?? [])
  assert.deepEqual(overSocket, overHttp)
})

test('GPT-6.1 Sol is listed by the native lane with the published total window', async () => {
  const shim = r.createProviderShim('openai', 'repl_main_thread')
  const models = await shim._provider.listModels()
  const model = models.find(model => model.id === 'gpt-6.1-sol')
  assert.equal(model?.name, 'GPT-6.1 Sol')
  assert.equal(model?.contextWindow, 1_050_000)
  assert.equal(model?.supportsToolCalling, true)
  assert.ok(model?.tags?.includes('reasoning'))
})

test('GPT-6.1 Sol sends all five efforts identically over HTTP and WebSocket with a stable prefix', async () => {
  const levels = ['low', 'medium', 'high', 'xhigh', 'max']
  for (const websocket of [false, true]) {
    process.env.TAU_CODEX_WEBSOCKET = websocket ? '1' : '0'
    r.codexApi.clearChain()
    for (const effortValue of levels) {
      // Repeated requests prove the same model/effort has a stable body.
      for (let repeat = 0; repeat < 2; repeat++) {
        await send('conversation-fixture', { model: 'gpt-6.1-sol', effortValue })
      }
    }
  }
  assert.equal(seen.connections.length, 1)
  assert.equal(seen.httpRequests.length, levels.length * 2)
  assert.equal(seen.socketRequests.length, levels.length * 2)
  for (let i = 0; i < seen.httpRequests.length; i++) {
    const { type, ...socketBody } = seen.socketRequests[i]
    const httpBody = seen.httpRequests[i]
    assert.equal(type, 'response.create')
    assert.deepEqual(socketBody, httpBody)
    assert.equal(httpBody.model, 'gpt-6.1-sol')
    assert.deepEqual(httpBody.reasoning, { effort: levels[Math.floor(i / 2)], summary: 'auto' })
    assert.equal(httpBody.prompt_cache_key, 'conversation-fixture')
    assert.equal(httpBody.service_tier, undefined)
    assert.deepEqual({ ...httpBody, reasoning: seen.httpRequests[0].reasoning }, seen.httpRequests[0])
  }
})

test('another conversation gets its own socket', async () => {
  await send('conversation-a')
  await send('conversation-b')
  assert.equal(seen.connections.length, 2)
  assert.deepEqual(seen.connections.map(headers => headers.session_id), ['conversation-a', 'conversation-b'])
})

test('a standalone helper with no tools goes over HTTP and leaves the socket to the conversation', async () => {
  await send('conversation-fixture', { tools: [] })
  await send()
  assert.equal(seen.httpRequests.length, 1)
  assert.deepEqual(seen.httpRequests[0].tools ?? [], [])
  assert.equal(seen.httpRequests[0].prompt_cache_key, 'conversation-fixture')
  assert.equal(seen.socketRequests.length, 1)
  assert.ok(seen.socketRequests[0].tools.length > 0)
})

test('a request in a query chain keeps the socket without tools, and so does a standalone one with tools', async () => {
  await send('conversation-fixture', { tools: [], turnId: 'chain-fixture' })
  await send()
  assert.equal(seen.httpRequests.length, 0)
  assert.equal(seen.socketRequests.length, 2)
})

test('a helper still answering does not push the conversation\'s request off its socket', async () => {
  seen.answerDelayMs = 400
  // A plan-name helper starts as the approved plan's first request goes out.
  const helper = send('conversation-fixture', { tools: [] })
  await new Promise(resolve => setTimeout(resolve, 100))
  await send()
  await helper
  assert.equal(seen.socketRequests.length, 1)
  assert.ok(seen.socketRequests[0].tools.length > 0, 'the conversation\'s request went over its socket')
  assert.equal(seen.httpRequests.length, 1)
  assert.deepEqual(seen.httpRequests[0].tools ?? [], [], 'the helper went over HTTP')
})

test('a hook keeps a socket of its own, so the conversation\'s request keeps its socket', async () => {
  seen.answerDelayMs = 400
  // A background agent's Stop check: the conversation's tools and session,
  // sent as the main thread's next request goes out.
  const check = send('conversation-fixture', {}, 'hook_prompt')
  await new Promise(resolve => setTimeout(resolve, 100))
  await send()
  await check
  assert.equal(seen.httpRequests.length, 0, 'neither request fell back to HTTP')
  assert.equal(seen.socketRequests.length, 2)
  assert.deepEqual(seen.connections.map(headers => headers.session_id), ['conversation-fixture', 'conversation-fixture'])
  assert.ok(seen.socketRequests.every(request => request.prompt_cache_key === 'conversation-fixture'),
    'the hook keeps the conversation\'s cache key')
  // Its next request reuses the hooks' connection; the conversation's stays its own.
  seen.answerDelayMs = 0
  await send('conversation-fixture', {}, 'hook_agent')
  await send()
  assert.equal(seen.connections.length, 2)
  assert.equal(seen.socketRequests.length, 4)
})

// What Tau asks for after a stream broke off: the whole answer in one piece,
// with a time limit.
function askWithoutStreaming({ signal, timeout, activity, source = 'repl_main_thread', messages = [{ role: 'user', content: 'hello' }] }) {
  return r.createProviderShim('openai', source).beta.messages.create({
    model: 'gpt-5.6-luna', messages,
    system: 'Fixture instructions', tools: conversationTools, max_tokens: 64, sessionId: 'conversation-fixture',
  }, { signal, timeout, activity })
}
const reports = answers => ({ sending() {}, handedOver() {}, sizeOnTheWire() {}, heard() {}, msLeft: () => 0, stillSending: () => true, ...answers })
const waitUntil = async done => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 25))
}

test('a request given up at its limit does not go on next to the one that follows', async () => {
  seen.answerDelayMs = 1500
  const msLeft = () => (seen.socketRequests.length ? 0 : 50)
  await assert.rejects(askWithoutStreaming({ timeout: 300, activity: reports({ msLeft }) }), /error 408: Request timed out after 300ms/)
  await waitUntil(() => wss.clients.size === 0)
  assert.equal(wss.clients.size, 0)
  seen.answerDelayMs = 0
  const answer = await askWithoutStreaming({ timeout: 5000, activity: reports() })
  assert.equal(answer.usage.output_tokens, 2)
  assert.equal(seen.httpRequests.length, 0, 'the follower has a socket again')
  assert.equal(seen.connections.length, 2)
})

test('the limit of a request does not count its sending', async () => {
  seen.answerDelayMs = 700
  let asked = 0
  const answer = await askWithoutStreaming({ timeout: 200, activity: reports({ msLeft: () => (asked++, 200) }) })
  assert.equal(answer.usage.output_tokens, 2)
  assert.ok(asked >= 2, `asked ${asked} times`)
})

// 2 MB of a conversation, with characters of several bytes, so that pieces also end inside one.
const LONG = Array.from({ length: 20_000 }, (_, i) => `line ${i}: où est la réponse ${i % 97} → 漢字 "quoted" and a tail that fills it up to a hundred.`).join('\n')
const longChat = [{ role: 'user', content: LONG }]

for (const deflate of [false, true])
  test(`a long conversation gets through a slow line, and the server's pings are answered meanwhile (${deflate ? 'compressed' : 'plain'})`, async () => {
    // Behind one frame with all of it, the reply to the first ping would come after 6 seconds.
    seen.deflate = deflate
    seen.bytesPerSecond = deflate ? 12_000 : 280_000
    let size, progress, taken = 0
    const answer = await askWithoutStreaming({ timeout: 60_000, messages: longChat,
      activity: reports({ msLeft: () => 60_000, sending(bytes, seesPieces = true) { size = bytes; progress = seesPieces }, handedOver(bytes) { taken += bytes } }) })
    assert.equal(answer.usage.output_tokens, 2)
    assert.equal(seen.connections.length, 1, 'the server never closed the connection')
    assert.equal(seen.httpRequests.length, 0)
    assert.equal(seen.socketRequests.length, 1, 'the pieces are one message')
    assert.equal(seen.socketRequests[0].input.at(-1).content[0].text, LONG)
    assert.ok(progress && taken > size - 256 * 1024 && taken <= size, `${taken} of ${size} bytes confirmed`)
  })

test('a long conversation goes out all the same when the server answers no pings', async () => {
  seen.pongless = true
  await send('conversation-fixture', { messages: longChat })
  assert.equal(seen.connections.length, 1)
  assert.equal(seen.socketRequests[0].input.at(-1).content[0].text, LONG)
})

test('Escape stops a long conversation that is still going out', async () => {
  seen.bytesPerSecond = 100_000
  const escape = new AbortController()
  const sending = assert.rejects(askWithoutStreaming({ signal: escape.signal, timeout: 60_000, messages: longChat, activity: reports({ msLeft: () => 60_000 }) }), { name: 'AbortError' })
  await waitUntil(() => seen.handedOver > 0)
  await new Promise(resolve => setTimeout(resolve, 1000))
  escape.abort()
  await sending
  await waitUntil(() => wss.clients.size === 0)
  assert.equal(wss.clients.size, 0)
  assert.ok(seen.handedOver < 600_000, `${seen.handedOver} bytes were handed over in a second`)
  assert.equal(seen.socketRequests.length, 0)
})

test('Escape ends a request that OpenAI has not begun to answer', async () => {
  seen.answerDelayMs = 1500
  const escape = new AbortController()
  const sending = assert.rejects(askWithoutStreaming({ signal: escape.signal, timeout: 5000, activity: reports() }), { name: 'AbortError' })
  await waitUntil(() => seen.socketRequests.length === 1)
  escape.abort()
  await sending
  await waitUntil(() => wss.clients.size === 0)
  assert.equal(wss.clients.size, 0)
  // Also one that is out already.
  const later = new AbortController()
  const received = assert.rejects(askWithoutStreaming({ signal: later.signal, timeout: 5000, activity: reports({ stillSending: () => false }) }), { name: 'AbortError' })
  await waitUntil(() => seen.socketRequests.length === 2)
  later.abort()
  await received
  await waitUntil(() => wss.clients.size === 0)
  assert.equal(wss.clients.size, 0)
})

test('the time limit of a prompt hook leaves its request alone once OpenAI has it', async () => {
  seen.answerDelayMs = 400
  const limit = new AbortController()
  const verdict = askWithoutStreaming({ signal: limit.signal, timeout: 5000, activity: reports({ stillSending: () => false }), source: 'hook_prompt' })
  await waitUntil(() => seen.socketRequests.length === 1)
  limit.abort()
  assert.equal((await verdict).usage.output_tokens, 2)
})

// One request read event by event, as claude.ts reads it. The server answers
// the start of it at once and the rest when the test says so.
async function askAndStop(eventsRead = 1) {
  seen.heldBack = new Promise(resolve => { seen.sendRest = resolve })
  const { data } = await r.createProviderShim('openai', 'repl_main_thread').beta.messages.create({
    model: 'gpt-5.6-luna', messages: [{ role: 'user', content: 'hello' }], system: 'Fixture instructions',
    tools: conversationTools, max_tokens: 64, sessionId: 'conversation-fixture', stream: true,
  }, { signal: new AbortController().signal }).withResponse()
  const reader = data[Symbol.asyncIterator]()
  for (let i = 0; i < eventsRead; i++) await reader.next()
  data.controller.abort()
  await reader.return()
}

test('after Escape the connection is kept once the old answer is over', async () => {
  await askAndStop()
  assert.equal(wss.clients.size, 1, 'the rest of the answer is still to come')
  seen.sendRest()
  await new Promise(resolve => setTimeout(resolve, 200))
  seen.heldBack = undefined
  await send()
  assert.equal(seen.connections.length, 1, 'the next message uses the connection that holds the cache')
  assert.equal(seen.socketRequests.length, 2)
  assert.equal(seen.httpRequests.length, 0)
})

test('a message typed before the old answer is over gets a connection of its own at once', async () => {
  await askAndStop()
  seen.heldBack = undefined
  const before = Date.now()
  await send()
  assert.ok(Date.now() - before < 3000, 'it does not wait for the old answer')
  assert.equal(seen.connections.length, 2)
  assert.equal(seen.httpRequests.length, 0, 'and does not go over HTTP')
  await waitUntil(() => wss.clients.size === 1)
  assert.equal(wss.clients.size, 1, 'the old connection is closed')
  await send()
  assert.equal(seen.connections.length, 2, 'later messages stay on the new one')
})

test('a refused upgrade sends the request over HTTP', async () => {
  seen.refuse = true
  await send()
  assert.equal(seen.connections.length, 0)
  assert.equal(seen.httpRequests.length, 1)
  assert.equal(seen.httpRequests[0].prompt_cache_key, 'conversation-fixture')
})
