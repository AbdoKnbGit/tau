import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { build } from 'esbuild'
import { WebSocketServer } from 'ws'
import { loadMcpRuntime } from './helpers/mcp-built-runtime.mjs'

// A long conversation on a slow or busy line: sending it can take longer than
// the five minutes after which a silent request is given up. These run under
// Node: its fetch shows how the sending goes on, Bun's does not.
const bundle = await build({
  stdin: {
    contents: `export * from './src/services/api/requestActivity.ts'
export { AgentRouterClient } from './src/services/api/agentRouterClient.ts'
export { CodexResponsesSockets } from './src/lanes/codex/websocket.ts'`,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  packages: 'external',
  write: false,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
})
const loaded = { exports: {} }, require = createRequire(import.meta.url)
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(require, loaded, loaded.exports)
const { AgentRouterClient, CodexResponsesSockets, RequestActivity, trackedFetch } = loaded.exports

const LIMIT = 300_000, MINUTE = 60_000
const text = value => new TextEncoder().encode(value)
const pause = ms => new Promise(done => setTimeout(done, ms))

/** Runs `check` on a clock of its own; `pass(ms)` moves it on. */
function onAClock(check) {
  const real = performance.now
  let now = 1000
  performance.now = () => now
  try {
    check(ms => { now += ms })
  } finally {
    performance.now = real
  }
}

test('a request that is still going out is not silent, however long it takes', () => onAClock(pass => {
  const activity = new RequestActivity()
  activity.sending(3_800_000)
  for (let sent = 0; sent < 3_800_000; sent += 65_536) {
    pass(4 * MINUTE)
    assert.ok(activity.msLeft(LIMIT) > 0)
    assert.ok(activity.stillSending())
    activity.handedOver(65_536)
  }
  assert.equal(activity.stillSending(), false, 'all of it is out')
  assert.equal(activity.msLeft(LIMIT), LIMIT, 'the wait for the answer starts now')
  pass(LIMIT)
  assert.equal(activity.msLeft(LIMIT), 0)
  assert.match(activity.explain('Alibaba', LIMIT), /^Alibaba did not answer: the whole request went out, then nothing came back for 5 minutes\./)
}))

test('a line that takes nothing more ends the request, and says what was out', () => onAClock(pass => {
  const activity = new RequestActivity()
  activity.sending(3_800_000)
  activity.handedOver(400_000)
  pass(LIMIT)
  assert.equal(activity.msLeft(LIMIT), 0)
  assert.match(activity.explain('Alibaba', LIMIT), /^This chat could not be sent: after 5 minutes only 400 KB of 3\.8 MB were out/)
}))

test('a WebSocket shows no progress, so its size decides how long sending may take', () => onAClock(pass => {
  const activity = new RequestActivity()
  activity.sending(5_500_000, false)
  activity.sizeOnTheWire(3_400_000)
  assert.equal(activity.msLeft(LIMIT), LIMIT + 425_000)
  pass(LIMIT + 424_000)
  assert.equal(activity.msLeft(LIMIT), 1000)
  assert.ok(activity.stillSending())
  activity.heard()
  assert.equal(activity.stillSending(), false, 'an answer shows that it arrived')
  assert.equal(activity.msLeft(LIMIT), LIMIT)

  const small = new RequestActivity()
  small.sending(40_000, false)
  assert.equal(small.msLeft(LIMIT), LIMIT + 5000, 'a short conversation is given up on as before')
}))

test('a request that the provider has just received is no longer going out', () => onAClock(pass => {
  // Ending it would cost the connection that OpenAI's prompt cache depends on.
  const activity = new RequestActivity()
  assert.equal(activity.stillSending(), false)
  activity.sending(200_000, false)
  pass(9000)
  assert.equal(activity.stillSending(), false)
  pass(2000)
  assert.ok(activity.stillSending(), 'no receipt after ten seconds')
}))

test('signs of life keep a request waiting, for a while', () => onAClock(pass => {
  const activity = new RequestActivity()
  activity.sending(1000)
  activity.handedOver(1000)
  let waited = 0
  while (activity.msLeft(LIMIT) > 0 && waited < 60 * MINUTE) {
    pass(MINUTE)
    waited += MINUTE
    activity.heard(text(': OPENROUTER PROCESSING\n\n'))
  }
  assert.equal(waited, 3 * LIMIT)
  assert.match(activity.explain('OpenRouter', LIMIT), /^OpenRouter kept the connection open but sent nothing more for 15 minutes/)
  activity.heard(text(': still here\n\ndata: {"choices":[]}\n\n'))
  assert.equal(activity.msLeft(LIMIT), LIMIT, 'bytes of an answer are no mere sign of life')
}))

test('the time spent sending is told apart from the time spent waiting', () => onAClock(pass => {
  // Antigravity gives all attempts of a request one window, and that is for waiting.
  const activity = new RequestActivity()
  assert.equal(activity.sendingMs(), 0)
  for (let attempt = 1; attempt <= 2; attempt++) {
    pass(MINUTE)
    activity.sending(200)
    pass(20_000)
    activity.handedOver(100)
    pass(5000)
    assert.equal(activity.sendingMs(), attempt * 30_000 - 5000, 'the piece that is on its way counts')
    pass(5000)
    activity.handedOver(100)
    pass(MINUTE)
    assert.equal(activity.sendingMs(), attempt * 30_000, 'waiting for the answer does not')
  }
}))

test('a transport that reports nothing keeps the plain limit and the plain message', () => onAClock(pass => {
  const activity = new RequestActivity()
  assert.equal(activity.msLeft(LIMIT), LIMIT)
  pass(LIMIT)
  assert.equal(activity.msLeft(LIMIT), 0)
  assert.equal(activity.explain('Google', LIMIT), undefined)
  assert.equal(activity.slowSending(), undefined)
}))

test('the user hears about a slow line after a minute, and only while it is slow', () => onAClock(pass => {
  const http = new RequestActivity(), socket = new RequestActivity(), short = new RequestActivity()
  http.sending(3_800_000)
  http.handedOver(1_200_000)
  socket.sending(3_400_000, false)
  short.sending(100_000, false)
  pass(59_000)
  assert.deepEqual([http, socket, short].map(activity => activity.slowSending()), [undefined, undefined, undefined])
  pass(2000)
  assert.match(http.slowSending(), /^Still sending this chat \(1\.2 MB of 3\.8 MB\)/)
  assert.match(socket.slowSending(), /^No answer yet\. This chat is 3\.4 MB/)
  assert.equal(short.slowSending(), undefined, 'a short conversation is out by now on any line')
  http.accepted()
  socket.heard()
  assert.deepEqual([http, socket].map(activity => activity.slowSending()), [undefined, undefined])
}))

const until = async done => { for (let i = 0; i < 250 && !done(); i++) await pause(20) }

/** A provider that reads `bytesPerSecond` of what it is sent, then answers after `thinkingMs`. */
async function withSlowProvider(bytesPerSecond, check, thinkingMs = 0) {
  const seen = { begun: 0, requests: [], ended: 0, leftWaiting: 0 }
  const server = createServer((request, response) => {
    seen.begun++
    const parts = []
    request.on('data', part => {
      parts.push(part)
      if (!bytesPerSecond) return
      request.pause()
      setTimeout(() => request.resume(), (part.length / bytesPerSecond) * 1000)
    })
    request.on('error', () => {})
    request.on('close', () => { if (!request.complete) seen.ended++ })
    response.on('close', () => { if (request.complete && !response.writableEnded) seen.leftWaiting++ })
    request.on('end', () => {
      const { host, ...headers } = request.headers
      seen.requests.push({ method: request.method, headers, body: Buffer.concat(parts).toString() })
      setTimeout(() => response.end('answer'), thinkingMs).unref()
    })
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  try {
    await check(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, seen)
  } finally {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
  }
}

/**
 * While `check` runs, a connection takes 64 KB of a request every 50 ms. A slow
 * provider would not do for the time limits: the system holds megabytes for
 * it, and how many differs from one system to the next.
 */
async function onASlowLine(check) {
  void globalThis.Headers // Node loads its fetch, and the dispatcher, on the first use
  const names = [1, 2].map(version => Symbol.for(`undici.globalDispatcher.${version}`)).filter(name => globalThis[name])
  const lines = names.map(name => globalThis[name])
  async function* slowly(body) {
    for await (const chunk of body) {
      for (let at = 0; at < chunk.byteLength; at += 65_536) {
        await pause(50)
        yield chunk.subarray(at, at + 65_536)
      }
    }
  }
  names.forEach((name, i) => {
    globalThis[name] = { dispatch: (options, handler) => lines[i].dispatch({ ...options, body: slowly(options.body) }, handler) }
  })
  try {
    await check()
  } finally {
    names.forEach((name, i) => { globalThis[name] = lines[i] })
  }
}

test('what a provider receives is the same with and without the reports', () => withSlowProvider(0, async (url, seen) => {
  const init = {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
    // Characters of more than one byte, cut apart by the pieces.
    body: JSON.stringify({ text: 'Zürich – 東京 – 🚀 '.repeat(20_000) }),
  }
  const activity = new RequestActivity()
  assert.equal(await (await fetch(url, init)).text(), 'answer')
  assert.equal(await (await trackedFetch(url, init, undefined)).text(), 'answer')
  assert.equal(await (await trackedFetch(url, init, activity)).text(), 'answer')
  assert.equal(seen.requests.length, 3)
  assert.deepEqual(seen.requests[1], seen.requests[0])
  assert.deepEqual(seen.requests[2], seen.requests[0])
  assert.equal(seen.requests[2].body, init.body)
  assert.equal(activity.stillSending(), false)
}))

test('the fetch of the undici package reports too, also on a connection that a request brings along', () => withSlowProvider(0, async (url, seen) => {
  // Tau puts it in the place of Node 26's own (utils/mtls.ts). A proxy and
  // Antigravity bring a connection of their own.
  const { Agent, fetch } = require('undici'), own = globalThis.fetch, agent = new Agent(), limits = []
  const connection = {
    dispatch(options, handler) {
      limits.push(options.headersTimeout, options.bodyTimeout)
      return agent.dispatch(options, handler)
    },
  }
  globalThis.fetch = fetch
  try {
    for (const dispatcher of [undefined, connection]) {
      const activity = new RequestActivity()
      const response = await trackedFetch(url, { method: 'POST', body: 'x'.repeat(300_000), ...(dispatcher && { dispatcher }) }, activity)
      assert.equal(await response.text(), 'answer')
      assert.equal(activity.bytesOut, 300_000)
    }
  } finally {
    globalThis.fetch = own
    await agent.close()
  }
  assert.deepEqual(limits, [0, 0], 'the request took the connection it brought, without Node\'s limits')
  assert.deepEqual(seen.requests.map(request => request.body.length), [300_000, 300_000])
}))

/** One request the way claude.ts sends it to AgentRouter; resolves with the answer's text. */
async function askAgentRouter(url, size, { timeout, ...options } = {}) {
  const client = new AgentRouterClient({ apiKey: 'fixture', baseURL: new URL(url).origin, maxRetries: 0, ...(timeout && { timeout }) })
  const messages = [{ role: 'user', content: 'x'.repeat(size) }]
  const response = await client.beta.messages.create({ model: 'fixture', max_tokens: 5, stream: true, messages }, options).asResponse()
  return response.text()
}

test('AgentRouter receives the same request with and without the reports', () => withSlowProvider(0, async (url, seen) => {
  const activity = new RequestActivity()
  assert.equal(await askAgentRouter(url, 300_000), 'answer')
  assert.equal(await askAgentRouter(url, 300_000, { activity }), 'answer')
  assert.equal(seen.requests[0].headers['x-stainless-timeout'], '600')
  assert.deepEqual(seen.requests[1], seen.requests[0])
  assert.ok(activity.bytesOut > 300_000)
}))

test('AgentRouter\'s time limit leaves out the sending, and only that', () => onASlowLine(async () => {
  await withSlowProvider(0, async (url, seen) => {
    // Over two seconds of sending.
    const timeout = 1000, size = 3_000_000
    await assert.rejects(askAgentRouter(url, size, { timeout }), { name: 'Error', message: 'Request timed out.' })
    assert.equal(seen.requests.length, 0)
    assert.equal(await askAgentRouter(url, size, { timeout, activity: new RequestActivity() }), 'answer')
  })
  const silent = createServer(request => request.resume())
  await new Promise(done => silent.listen(0, '127.0.0.1', done))
  try {
    const url = `http://127.0.0.1:${silent.address().port}`
    await assert.rejects(askAgentRouter(url, 1000, { timeout: 300, activity: new RequestActivity() }), { message: 'Request timed out.' })
    const escape = new AbortController(), asked = askAgentRouter(url, 1000, { signal: escape.signal, activity: new RequestActivity() })
    setTimeout(() => escape.abort(), 100)
    await assert.rejects(asked, { message: 'Request was aborted.' })
  } finally {
    silent.closeAllConnections()
    await new Promise(done => silent.close(done))
  }
}))

test('Command Code: the sending does not count, silence does, and Escape ends the request', () => onASlowLine(async () => {
  // As the shipped bundle asks it, with one second in place of the five
  // minutes, and with a home of its own: no sign-in of this PC is read.
  const home = mkdtempSync(join(tmpdir(), 'tau-slow-sending-')), before = { ...process.env }
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home, CMD_API_KEY: 'fixture-key-000000', DISABLE_TELEMETRY: '1', CLAUDEX_DISABLE_MODEL_PRICING: '1',
  })
  try {
    const { createProviderShim } = await loadMcpRuntime({
      paths: ['src/services/api/providers/providerShim.ts'],
      exports: ['createProviderShim'],
      transform(source) {
        const short = source.replace('ANSWER_LIMIT_MS = 3e5', 'ANSWER_LIMIT_MS = 1000')
        assert.notEqual(short, source)
        return short
      },
    })
    const ask = (url, size, signal) => {
      process.env.COMMANDCODE_BASE_URL = `${new URL(url).origin}/provider/v1`
      const messages = [{ role: 'user', content: 'x'.repeat(size) }]
      return createProviderShim('commandcode').beta.messages.create(
        { model: 'gpt-6-luna', messages, system: 'Fixture', tools: [], max_tokens: 64, stream: true }, { signal, activity: new RequestActivity() })
    }
    await withSlowProvider(0, async (url, seen) => {
      await ask(url, 3_000_000)
      assert.equal(seen.requests.length, 1, 'it took longer than the limit to get out, and was answered')
      const escape = new AbortController(), refused = assert.rejects(ask(url, 3_000_000, escape.signal), { name: 'AbortError' })
      await until(() => seen.begun === 2)
      escape.abort()
      await refused
      await until(() => seen.ended)
      assert.equal(seen.ended, 1, 'the provider sees it end')
      assert.equal(seen.requests.length, 1)
    })
    await withSlowProvider(0, async (url, seen) => {
      const escape = new AbortController(), refused = assert.rejects(ask(url, 1000, escape.signal), { name: 'AbortError' })
      await until(() => seen.requests.length === 1)
      escape.abort()
      await refused
      await until(() => seen.leftWaiting)
      assert.equal(seen.leftWaiting, 1, 'Escape also ends a request that Command Code already has')
    }, 60_000)
    await withSlowProvider(0, url => assert.rejects(ask(url, 1000), error => {
      // "fetch failed" is what Tau repeats a request for, as at Node's own limit.
      assert.match(error.message, /^Command Code did not answer: the whole request went out, .* \(fetch failed\)$/)
      return true
    }), 60_000)
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key]
    Object.assign(process.env, before)
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
}))

test('a model on the user\'s own machine may take an hour to say something, a hosted one five minutes', async () => {
  const { getStreamIdleTimeoutMs, getNonstreamingFallbackTimeoutMs, useProvider } = await loadMcpRuntime({
    paths: ['src/services/api/claude.ts'],
    exports: ['getStreamIdleTimeoutMs', 'getNonstreamingFallbackTimeoutMs', 'useProvider: name => { getAPIProvider = () => name }'],
  })
  const names = ['CLAUDE_STREAM_IDLE_TIMEOUT_MS', 'CLAUDE_DISABLE_STREAM_WATCHDOG', 'CLAUDE_ENABLE_STREAM_WATCHDOG', 'API_TIMEOUT_MS', 'CLAUDE_CODE_REMOTE']
  const before = names.map(name => process.env[name])
  for (const name of names) delete process.env[name]
  try {
    for (const [provider, model, minutes] of [
      ['ollama', 'qwen3:4b', 60], ['lmstudio', 'qwen/qwen3-8b', 60],
      ['ollama', 'gpt-oss:120b-cloud', 5], ['deepseek', 'deepseek-chat', 5], ['openai', 'gpt-6-luna', 5], ['openrouter', 'z-ai/glm-5', 5], ['agentrouter', 'claude-opus-4-6', 5],
    ]) {
      assert.equal(getStreamIdleTimeoutMs(provider, model), minutes * 60_000, `${provider} ${model}`)
      useProvider(provider)
      assert.equal(getNonstreamingFallbackTimeoutMs(model), minutes * 60_000, `${provider} ${model}, in one piece`)
    }
    assert.equal(getStreamIdleTimeoutMs('firstParty', 'claude-opus-5-5'), undefined)
    useProvider('ollama')
    process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = '7000'
    process.env.API_TIMEOUT_MS = '8000'
    assert.equal(getStreamIdleTimeoutMs('ollama', 'qwen3:4b'), 7000, 'the user\'s own limit counts')
    assert.equal(getNonstreamingFallbackTimeoutMs('qwen3:4b'), 8000)
  } finally {
    names.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i] })
  }
})

test('a slow line shows how much is out, and Escape ends it there', () => withSlowProvider(8_000_000, async (url, seen) => {
  const activity = new RequestActivity(), escape = new AbortController(), progress = []
  const request = trackedFetch(url, { method: 'POST', body: 'x'.repeat(24_000_000), signal: escape.signal }, activity)
  const ended = assert.rejects(request, { name: 'AbortError' })
  for (let i = 0; i < 4; i++) {
    await pause(250)
    progress.push(activity.bytesOut)
  }
  assert.ok(activity.stillSending())
  assert.ok(progress[0] > 0 && progress[3] > progress[0] && progress[3] < 24_000_000, `progress: ${progress}`)
  escape.abort()
  await ended
  await until(() => seen.ended)
  assert.equal(seen.ended, 1, 'the provider sees it end')
  assert.equal(seen.requests.length, 0, 'and never gets the whole request')
}))

test('an OpenAI request given up before any answer is cut off, one with an answer is read out', async () => {
  const server = createServer(), sockets = new WebSocketServer({ noServer: true }), ends = []
  let answers = false, received = 0, newest
  server.on('upgrade', (request, raw, head) => sockets.handleUpgrade(request, raw, head, socket => {
    raw.on('error', error => ends.push(error.code))
    raw.on('end', () => ends.push('closed'))
    socket.on('error', () => {})
    socket.on('message', () => {
      received++
      newest = socket
      if (answers) socket.send(JSON.stringify({ type: 'response.created', response: { id: 'r1' } }))
    })
  }))
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const client = new CodexResponsesSockets(), url = `http://127.0.0.1:${server.address().port}`
  const giveUp = async (conversation, activity, ending = () => {}) => {
    const escape = new AbortController(), receivedBefore = received, endsBefore = ends.length
    const started = client.start(url, {}, { model: 'gpt', input: [] }, conversation, escape.signal, undefined, activity)
    if (answers) {
      const { rest } = await started
      const read = assert.rejects(rest.next(), { name: 'AbortError' })
      escape.abort()
      await read
    } else {
      const refused = assert.rejects(started, { name: 'AbortError' })
      for (let i = 0; i < 100 && received === receivedBefore; i++) await pause(50)
      escape.abort()
      await refused
    }
    await ending()
    for (let i = 0; i < 100 && ends.length === endsBefore; i++) await pause(50)
  }
  try {
    await giveUp('unanswered', new RequestActivity())
    assert.equal(ends.at(-1), 'ECONNRESET', 'the system drops what it still holds')
    answers = true
    // Its connection holds the prompt cache, so it stays until the answer is over.
    await giveUp('answered', new RequestActivity(), async () => {
      await pause(300)
      assert.equal(ends.length, 1, 'still open while the rest of the answer comes')
      newest.send(JSON.stringify({ type: 'response.failed', response: { id: 'r1' } }))
    })
    assert.equal(ends.at(-1), 'closed', 'an answer that failed does not keep it')
    answers = false
    await giveUp('without reports', undefined)
    assert.equal(ends.at(-1), 'closed')
  } finally {
    for (const socket of sockets.clients) socket.terminate()
    sockets.close()
    server.closeAllConnections()
    await new Promise(done => server.close(done))
  }
})
