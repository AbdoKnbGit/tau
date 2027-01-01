// The sealed CLI of cli-lab.mjs on a provider other than Anthropic. A stand-in on this machine
// answers the chat format most providers speak (as DeepSeek or Alibaba) and OpenAI's Responses (a ChatGPT
// login: over a WebSocket, or HTTP). A test writes each answer piece by piece and sees when Tau
// ends a request.
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { openLab, waitFor, write } from './cli-lab.mjs'
import { stopProcessTree } from './stop-process-tree.mjs'

export const MODELS = { deepseek: 'deepseek-chat', alibaba: 'qwen3.8-flash', openai: 'gpt-5.6-luna' }
const SHOWN = { deepseek: /DeepSeek ?\/ ?deepseek-chat/, alibaba: /qwen3\.8-flash/i, openai: /GPT-5\.6|gpt-5\.6-luna/ }

/** Writes one answer in the chat format, a piece at a time. `cut` breaks the connection. */
function chatWriter(response, model) {
  const send = (delta, finish_reason = null, usage) => {
    if (!response.headersSent) response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.write(`data: ${JSON.stringify({ id: 'answer', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason }], ...(usage && { usage }) })}\n\n`)
  }
  let calls = 0
  return {
    begin: () => send({ role: 'assistant', content: '' }),
    text: content => send({ role: 'assistant', content }),
    call: (name, input, id = `call_${Date.now()}_${calls}`) =>
      send({ role: 'assistant', tool_calls: [{ index: calls++, id, type: 'function', function: { name, arguments: typeof input === 'string' ? input : JSON.stringify(input) } }] }),
    /** `reason` is `length` for an answer cut off at the size the request asked for. */
    end(usage = {}, reason = calls ? 'tool_calls' : 'stop') {
      send({}, reason, { prompt_tokens: 1000, completion_tokens: 5, prompt_cache_hit_tokens: 900, ...usage })
      response.end('data: [DONE]\n\n')
    },
    refuse(status, error, headers = {}) {
      response.writeHead(status, { 'content-type': 'application/json', ...headers })
      response.end(JSON.stringify({ error }))
    },
    cut: () => response.destroy(),
  }
}

/** The same for OpenAI's Responses events; `send` puts one event on the wire, `done` ends the answer. */
function responsesWriter(send, done, id) {
  const output = []
  let open
  const close = () => {
    if (open) send({ type: 'response.output_item.done', output_index: output.length - 1, item: open })
    open = undefined
  }
  const writer = {
    /** What the server says it answered, item by item. */
    output,
    begin: () => send({ type: 'response.created', response: { id } }),
    text(text) {
      if (!open) {
        open = { type: 'message', id: `msg_${id}_${output.length}`, role: 'assistant', content: [{ type: 'output_text', text: '' }] }
        output.push(open)
        send({ type: 'response.output_item.added', output_index: output.length - 1, item: { ...open, content: [] } })
      }
      open.content[0].text += text
      send({ type: 'response.output_text.delta', output_index: output.length - 1, item_id: open.id, content_index: 0, delta: text })
    },
    reasoning(encrypted_content) {
      close()
      const item = { type: 'reasoning', id: `rs_${id}_${output.length}`, summary: [], encrypted_content }
      output.push(item)
      send({ type: 'response.output_item.added', output_index: output.length - 1, item: { ...item, encrypted_content: '' } })
      send({ type: 'response.output_item.done', output_index: output.length - 1, item })
    },
    call(name, input, call_id = `call_${id}_${output.length}`) {
      close()
      const item = { type: 'function_call', id: `fc_${id}_${output.length}`, call_id, name, arguments: typeof input === 'string' ? input : JSON.stringify(input) }
      output.push(item)
      send({ type: 'response.output_item.added', output_index: output.length - 1, item: { ...item, arguments: '' } })
      send({ type: 'response.function_call_arguments.done', output_index: output.length - 1, arguments: item.arguments })
      send({ type: 'response.output_item.done', output_index: output.length - 1, item })
    },
    end(usage = {}) {
      close()
      send({ type: 'response.completed', response: { id, output, usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 900 }, output_tokens: 5, ...usage } } })
      done()
    },
  }
  return writer
}

/** An item of an answer as a client sends it back: what the model reads of it. */
function sentBack({ type, encrypted_content, content, call_id, name, arguments: input }) {
  if (type === 'reasoning') return { type, encrypted_content, summary: [] }
  if (type === 'message') return { type, role: 'assistant', content: content.map(({ type, text }) => ({ type, text })) }
  return { type, call_id, name, arguments: input }
}

/**
 * A lab on `provider`. `answer(request, writer)` is called for every request that offers tools;
 * `request` holds `{ via, body, number, connection, ended, finished }`: `ended` turns true when Tau
 * ends the request before the stand-in has. Helper requests without tools are answered at once.
 *
 * On a WebSocket it remembers its last answer, as OpenAI does. For a request that continues it,
 * `sent` counts the items that came and `body.input` is the whole conversation; one that names any
 * other answer is refused in OpenAI's words and never reaches `answer`, only `refused`.
 */
export async function openProviderLab(name, provider, { answer, settings = {}, state = {}, env = {}, home: files = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'tau provider home '))
  const requests = [], failures = [], refused = [], remembered = new Map()
  let connections = 0
  const take = async (via, body, connection, makeWriter, sent) => {
    const request = { via, body, connection, sent, number: requests.length, ended: false, finished: false, at: Date.now() }
    const writer = makeWriter(() => { request.finished = true })
    if (!body.tools?.length) {
      writer.begin()
      writer.text('{"title":"Lab","name":"lab"}')
      writer.end()
      return undefined
    }
    requests.push(request)
    request.writer = writer
    try {
      await answer(request, writer)
    } catch (error) {
      failures.push(String(error.stack ?? error))
    }
    return request
  }
  const server = createServer((request, response) => {
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', part => { raw += part })
    request.on('end', async () => {
      const isChat = /\/chat\/completions/.test(request.url), isResponses = /\/responses/.test(request.url)
      if (request.method !== 'POST' || !(isChat || isResponses)) {
        response.writeHead(200, { 'content-type': 'application/json' })
        return response.end('{"data":[]}')
      }
      const body = JSON.parse(raw)
      let mine, closed = false
      response.on('close', () => { closed = true; if (mine && !mine.finished) mine.ended = true })
      const taken = take('http', body, undefined, finish => {
        if (isChat) {
          const writer = chatWriter(response, body.model), over = last => (...args) => { finish(); last(...args) }
          return { ...writer, end: over(writer.end), refuse: over(writer.refuse), cut: over(writer.cut) }
        }
        const send = event => {
          if (!response.headersSent) response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        }
        return {
          ...responsesWriter(send, () => { finish(); response.end() }, `resp_http_${requests.length}`),
          refuse(status, error, headers = {}) {
            finish()
            response.writeHead(status, { 'content-type': 'application/json', ...headers })
            response.end(JSON.stringify({ error }))
          },
          fail(error) { send({ type: 'response.failed', response: { status: 'failed', error } }); finish(); response.end() },
          cut() { finish(); response.destroy() },
        }
      })
      if (body.tools?.length) mine = requests.at(-1)
      if (closed && mine && !mine.finished) mine.ended = true
      await taken
    })
  })
  const sockets = new WebSocketServer({ noServer: true })
  server.on('upgrade', (request, raw, head) => sockets.handleUpgrade(request, raw, head, socket => {
    const connection = ++connections
    let mine
    socket.on('error', () => {})
    socket.on('close', () => { if (mine && !mine.finished) mine.ended = true })
    socket.on('message', data => {
      const { type, previous_response_id, ...body } = JSON.parse(data.toString())
      const send = event => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event)) }
      send({ type: 'codex.rate_limits', plan_type: 'free', rate_limits: { allowed: true, limit_reached: false } })
      const before = remembered.get(connection), sent = body.input.length
      remembered.delete(connection)
      if (previous_response_id !== undefined) {
        if (before?.id !== previous_response_id) {
          refused.push({ connection, sent })
          return send({ type: 'error', status: 400, error: { type: 'invalid_request_error', message: 'Invalid `previous_response_id`.' } })
        }
        body.input = [...before.items, ...body.input]
      }
      const id = `resp_${connection}_${requests.length + 1}`
      void take('socket', body, connection, finish => {
        const writer = responsesWriter(send, () => {
          remembered.set(connection, { id, items: [...body.input, ...writer.output.map(sentBack)] })
          finish()
        }, id)
        return {
          ...writer,
          refuse(status, error, headers = {}) {
            finish()
            send({ type: 'error', status, headers, error })
          },
          /** The other way OpenAI refuses: the answer begins and fails. */
          fail(error) { finish(); send({ type: 'response.failed', response: { id, status: 'failed', error } }) },
          cut() { finish(); socket.terminate() },
        }
      }, sent)
      if (body.tools?.length) mine = requests.at(-1)
    })
  }))
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const address = `http://127.0.0.1:${server.address().port}`
  write(join(home, '.config', 'claude-code', 'provider-keys.json'), {
    version: 1,
    keys: {
      deepseek: 'provider-lab-fixture-key',
      ...(provider === 'alibaba' && { alibaba: 'provider-lab-fixture-key' }),
      openai_oauth: JSON.stringify({ accessToken: 'fixture-access', sessionToken: 'fixture-session', refreshToken: 'fixture-refresh', expiresAt: 4102444800000 }),
    },
    metadata: {},
  })
  for (const [path, value] of Object.entries(files)) write(join(home, path), value)
  const lab = await openLab(name, {
    settings,
    state: { activeProvider: provider, ...state },
    env: {
      HOME: home, USERPROFILE: home, APPDATA: join(home, 'appdata'), LOCALAPPDATA: join(home, 'localappdata'),
      ANTHROPIC_API_KEY: '', ANTHROPIC_BASE_URL: `${address}/anthropic`, DEEPSEEK_BASE_URL: `${address}/deepseek`,
      DASHSCOPE_BASE_URL: `${address}/alibaba`,
      OPENAI_BASE_URL: `${address}/openai`, OPENAI_CHATGPT_ACCOUNT_ID: 'fixture-account',
      ...env,
    },
  })
  const windows = []
  return {
    lab, requests, failures, refused, address, home,
    /** Closes every WebSocket, as the server does after an hour. */
    hangUp: () => { for (const socket of sockets.clients) socket.close() },
    /** Loses the answers it remembers; the connections stay. */
    forget: () => remembered.clear(),
    /** The texts of a request, oldest first: `role: text`, tool calls and results included. */
    rows: request => (request.body.input ?? request.body.messages).map(item => JSON.stringify(item)),
    async terminal(pty, { args = [], ...rest } = {}) {
      let term
      const spawn = (...how) => (term = pty.spawn(...how))
      const window = await lab.terminal({ spawn }, { args: ['--model', MODELS[provider], ...args], isReady: screen => SHOWN[provider].test(screen), ...rest })
      windows.push({ term, window })
      return window
    },
    next: (count, details, milliseconds = 30_000) =>
      waitFor(() => requests.length >= count, `request ${count}`, milliseconds, () => `${failures}\n${details?.() ?? ''}`),
    async close() {
      // With the shell in which Tau reads the user's settings at the first question: on Windows
      // that takes ten seconds, in the home folder that has to go.
      const open = windows.filter(({ window }) => !window.hasExited)
      open.forEach(({ term }) => stopProcessTree(term))
      await waitFor(() => open.every(({ window }) => window.hasExited), 'the end of the CLI', 10_000).catch(() => {})
      await lab.close()
      for (const socket of sockets.clients) socket.terminate()
      sockets.close()
      server.closeAllConnections()
      server.close()
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {})
    },
  }
}
