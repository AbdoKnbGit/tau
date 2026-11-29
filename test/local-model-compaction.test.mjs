// Auto compaction on local models, through the built CLI and a fake Ollama or
// LM Studio that counts tokens and refuses a request larger than its context,
// as Ollama 0.40 does with `truncate: false`. Tau must compact before the
// conversation outgrows the context the model has, fit every request into that
// context, and never refuse its own requests.
//
// TAU_LOCAL_COMPACTION_CLI runs the case against another build.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { stopProcessTree } from './helpers/stop-process-tree.mjs'

const cli = resolve(process.env.TAU_LOCAL_COMPACTION_CLI ?? 'dist/cli.mjs')
const root = mkdtempSync(join(tmpdir(), 'tau-local-compaction-'))
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

const MODEL = 'compact-test:4b'
// What Ollama 0.40 counted for Tau's request: 16,014 tokens for 74K characters.
const CHARS_PER_TOKEN = 4.6
const SUMMARY_MARKER = 'Your task is to create a detailed summary'

// ownDefault: the context this fake Ollama picks when it loads the model with
// no options, as Ollama 0.40 picks 4K, 32K or 256K from the GPU's memory.
async function startFakeOllama({ ownDefault }) {
  const chats = []
  const calls = []
  let loaded
  const server = createServer(async (request, response) => {
    request.setEncoding('utf8')
    let raw = ''
    for await (const part of request) raw += part
    const body = raw ? JSON.parse(raw) : null
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    const json = (data, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(data))
    }
    if (path === '/api/tags') return json({ models: [{ name: MODEL, model: MODEL, modified_at: '2026-01-01T00:00:00Z', size: 1, digest: 'fake', details: {} }] })
    if (path === '/api/show') return json({ capabilities: ['completion', 'tools'], model_info: { 'qwen3.context_length': 262_144 } })
    calls.push(`${request.method} ${path}`)
    if (path === '/api/ps') return json({ models: loaded === undefined ? [] : [{ name: MODEL, model: MODEL, context_length: loaded }] })
    if (path === '/api/generate') {
      loaded = ownDefault
      return json({ model: MODEL, done: true, done_reason: 'load', options: body.options ?? null })
    }
    if (path !== '/api/chat') return json({ error: `no route for ${path}` }, 404)
    const reloaded = loaded !== body.options.num_ctx
    loaded = body.options.num_ctx

    const promptTokens = Math.ceil(JSON.stringify({ messages: body.messages, tools: body.tools ?? [] }).length / CHARS_PER_TOKEN)
    const lastUser = [...body.messages].reverse().find(message => message.role === 'user')
    const isCompaction = String(lastUser?.content ?? '').includes(SUMMARY_MARKER)
    const refused = body.truncate === false && promptTokens > body.options.num_ctx
    chats.push({ promptTokens, numCtx: body.options.num_ctx, numPredict: body.options.num_predict, truncate: body.truncate, isCompaction, refused, reloaded })
    if (refused) {
      return json({ error: `request (${promptTokens} tokens) exceeds the available context size (${body.options.num_ctx} tokens), try increasing it` }, 400)
    }
    const text = isCompaction ? '<summary>The user shared long project notes in several parts.</summary>' : 'Noted.'
    response.writeHead(200, { 'content-type': 'application/x-ndjson' })
    response.write(`${JSON.stringify({ model: MODEL, message: { role: 'assistant', content: text }, done: false })}\n`)
    response.end(`${JSON.stringify({ model: MODEL, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: promptTokens, eval_count: 8 })}\n`)
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  return {
    chats,
    calls,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise(done => { server.closeAllConnections?.(); server.close(() => done()) }),
  }
}

const LMS_MODEL = 'compact-test-lms'

// A fake LM Studio: its REST list has the model loaded with `loaded` tokens of
// context, and its OpenAI-compatible chat counts tokens like the fake Ollama,
// refuses a prompt over the loaded context, and sends usage only when asked.
async function startFakeLmStudio({ loaded }) {
  const chats = []
  const server = createServer(async (request, response) => {
    request.setEncoding('utf8')
    let raw = ''
    for await (const part of request) raw += part
    const body = raw ? JSON.parse(raw) : null
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    const json = (data, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(data))
    }
    if (path === '/api/v1/models') {
      return json({ models: [{
        type: 'llm',
        key: LMS_MODEL,
        display_name: 'Compact Test',
        max_context_length: 131_072,
        loaded_instances: [{ id: LMS_MODEL, config: { context_length: loaded } }],
        capabilities: { trained_for_tool_use: true },
      }] })
    }
    if (path === '/v1/models') return json({ object: 'list', data: [{ id: LMS_MODEL, object: 'model' }] })
    if (path !== '/v1/chat/completions') return json({ error: `no route for ${path}` }, 404)

    const promptTokens = Math.ceil(JSON.stringify({ messages: body.messages, tools: body.tools ?? [] }).length / CHARS_PER_TOKEN)
    const lastUser = [...body.messages].reverse().find(message => message.role === 'user')
    const isCompaction = JSON.stringify(lastUser?.content ?? '').includes(SUMMARY_MARKER)
    const refused = promptTokens > loaded
    const asksUsage = body.stream_options?.include_usage === true
    chats.push({ promptTokens, maxTokens: body.max_tokens, asksUsage, isCompaction, refused })
    if (refused) return json({ error: `The model is loaded with a context length of ${loaded} tokens, not enough for this prompt` }, 400)
    const text = isCompaction ? '<summary>The user shared long project notes in several parts.</summary>' : 'Noted.'
    const chunk = data => response.write(`data: ${JSON.stringify(data)}\n\n`)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    chunk({ id: 'x', object: 'chat.completion.chunk', model: LMS_MODEL, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })
    chunk({ id: 'x', object: 'chat.completion.chunk', model: LMS_MODEL, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    if (asksUsage) chunk({ id: 'x', object: 'chat.completion.chunk', model: LMS_MODEL, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 8, total_tokens: promptTokens + 8 } })
    response.end('data: [DONE]\n\n')
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  return {
    chats,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise(done => { server.closeAllConnections?.(); server.close(() => done()) }),
  }
}

const LLAMA_MODEL = 'compact-test-llama'
const VLLM_MODEL = 'compact-test-vllm'

// Another OpenAI-compatible server behind the LM Studio provider: no LM Studio
// list (404, as llama.cpp and vLLM answer), its own model list, token counts
// when asked, and its own refusals, word for word:
//   llama.cpp: its running context in /v1/models and /props; it refuses a
//     prompt over that context.
//   vLLM: max_model_len in /v1/models; it refuses a request whose prompt and
//     answer limit together pass max_model_len.
async function startFakeOtherServer({ kind, context }) {
  const chats = []
  const calls = []
  const model = kind === 'llama.cpp' ? LLAMA_MODEL : VLLM_MODEL
  const server = createServer(async (request, response) => {
    request.setEncoding('utf8')
    let raw = ''
    for await (const part of request) raw += part
    const body = raw ? JSON.parse(raw) : null
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    calls.push(`${request.method} ${path}`)
    const json = (data, status = 200) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(data))
    }
    if (path === '/v1/models') {
      return json({
        object: 'list',
        data: [kind === 'llama.cpp'
          ? { id: model, aliases: [model], object: 'model', owned_by: 'llamacpp', architecture: { input_modalities: ['text'], output_modalities: ['text'] }, meta: { n_ctx: context, n_ctx_train: 131_072 } }
          : { id: model, object: 'model', owned_by: 'vllm', root: model, max_model_len: context }],
      })
    }
    if (kind === 'llama.cpp' && path === '/props') {
      return json({ default_generation_settings: { n_ctx: context }, total_slots: 1, modalities: { vision: false, audio: false } })
    }
    if (path !== '/v1/chat/completions') {
      return kind === 'llama.cpp'
        ? json({ error: { code: 404, message: 'File Not Found', type: 'not_found_error' } }, 404)
        : json({ detail: 'Not Found' }, 404)
    }

    const promptTokens = Math.ceil(JSON.stringify({ messages: body.messages, tools: body.tools ?? [] }).length / CHARS_PER_TOKEN)
    const lastUser = [...body.messages].reverse().find(message => message.role === 'user')
    const isCompaction = JSON.stringify(lastUser?.content ?? '').includes(SUMMARY_MARKER)
    const asksUsage = body.stream_options?.include_usage === true
    const refused = kind === 'llama.cpp' ? promptTokens > context : promptTokens + body.max_tokens > context
    chats.push({ promptTokens, maxTokens: body.max_tokens, asksUsage, isCompaction, refused })
    if (refused && kind === 'llama.cpp') {
      return json({ error: { code: 400, message: `request (${promptTokens} tokens) exceeds the available context size (${context} tokens), try increasing it`, type: 'exceed_context_size_error', n_prompt_tokens: promptTokens, n_ctx: context } }, 400)
    }
    if (refused) {
      return json({ object: 'error', message: `'max_tokens' or 'max_completion_tokens' is too large: ${body.max_tokens}. This model's maximum context length is ${context} tokens and your request has ${promptTokens} input tokens (${body.max_tokens} > ${context} - ${promptTokens}). (parameter=max_tokens, value=${body.max_tokens})`, type: 'BadRequestError', param: null, code: 400 }, 400)
    }
    const text = isCompaction ? '<summary>The user shared long project notes in several parts.</summary>' : 'Noted.'
    const chunk = data => response.write(`data: ${JSON.stringify(data)}\n\n`)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    chunk({ id: 'x', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })
    chunk({ id: 'x', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    if (asksUsage) chunk({ id: 'x', object: 'chat.completion.chunk', model, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 8, total_tokens: promptTokens + 8 } })
    response.end('data: [DONE]\n\n')
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  return {
    chats,
    calls,
    model,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise(done => { server.closeAllConnections?.(); server.close(() => done()) }),
  }
}

function freshPlace(name, provider = 'ollama') {
  const home = join(root, name)
  const workspace = join(home, 'workspace')
  const configDir = join(home, 'config')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  writeFileSync(join(configDir, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true,
    lastOnboardingVersion: '99.0.0',
    activeProvider: provider,
    // A throwaway config would pull Ollama's cloud models into this machine's
    // Ollama on every run (ensureCloudModelsPrimed).
    ollamaCloudModelsPrimedAt: 1,
  }))
  return { home, workspace, configDir }
}

function cleanEnv({ home, configDir }, extra) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(CLAUDE|ANTHROPIC|OPENAI|GEMINI|GOOGLE_|TAU_|CLAUDEX|CODEX_|OLLAMA|LMSTUDIO|LM_STUDIO|DEEPSEEK|CI$|ENABLE_TOOL_SEARCH|NODE_OPTIONS$|SESSIONNAME$|WT_SESSION$|ConEmuPID$|DISABLE_AUTO_COMPACT$|DISABLE_COMPACT$)/i.test(key)))
  return {
    ...env,
    HOME: home, USERPROFILE: home, APPDATA: join(home, 'appdata'), LOCALAPPDATA: join(home, 'localappdata'),
    CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_PLUGIN_CACHE_DIR: join(home, 'cache'),
    NODE_ENV: 'production', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1', TAU_SKIP_PREFLIGHT: '1', NO_PROXY: '127.0.0.1,localhost',
    ...extra,
  }
}

// Long, distinct notes: about 2,300 tokens each at Ollama's ratio.
function note(turn) {
  const line = `Part ${turn} of the project notes. Module ${turn} handles queue ${turn} and writes report ${turn}.`
  return `${line}\n`.repeat(110) + `End of part ${turn}. Reply with one word.`
}

async function runConversation(place, env, turns, model = MODEL) {
  const child = spawn(process.execPath, [
    cli, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--strict-mcp-config', '--setting-sources', 'project', '--no-session-persistence', '--tools', 'Read',
    '--model', model,
  ], {
    cwd: place.workspace, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  let sent = 0
  let results = 0
  const send = content => child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`)
  child.stdout.on('data', part => {
    stdout += part
    // One turn at a time, as a person would type them.
    const seen = (stdout.match(/"type":"result"/g) ?? []).length
    while (results < seen) {
      results++
      if (sent < turns) send(note(++sent))
      else child.stdin.end()
    }
  })
  child.stderr.on('data', part => { stderr += part })
  send(note(++sent))
  const timer = setTimeout(() => stopProcessTree(child), 300_000)
  try {
    const code = await new Promise((done, reject) => { child.once('error', reject); child.once('close', done) })
    return { code, stdout, stderr, results }
  } finally {
    clearTimeout(timer)
  }
}

function describeRun(run, server) {
  return [
    `exit ${run.code}, results ${run.results}`,
    `calls: ${JSON.stringify(server.calls ?? [])}`,
    `chats: ${JSON.stringify(server.chats)}`,
    `stdout tail: ${run.stdout.slice(-1500)}`,
    `stderr tail: ${run.stderr.slice(-1500)}`,
  ].join('\n')
}

// The questions Tau asked Ollama about the model before its first request.
function probesBeforeFirstChat(server) {
  const firstChat = server.calls.indexOf('POST /api/chat')
  return server.calls.slice(0, firstChat).filter(call => /^(GET|POST) \/api\/(ps|generate)$/.test(call))
}

test("a long conversation compacts within the context Tau needs where Ollama's own is too small (an 8 GB GPU)", async () => {
  const server = await startFakeOllama({ ownDefault: 4096 })
  try {
    const place = freshPlace('small-gpu')
    const turns = 14
    const run = await runConversation(place, cleanEnv(place, { OLLAMA_BASE_URL: server.baseUrl }), turns)
    const chats = server.chats
    const context = describeRun(run, server)
    if (process.env.TAU_LOCAL_COMPACTION_VERBOSE) console.log(server.calls, chats)

    assert.equal(run.results, turns, context)
    assert.doesNotMatch(run.stdout, /Prompt is too long/, context)
    // Tau asked Ollama what it gives the model before its first request.
    assert.deepEqual(probesBeforeFirstChat(server), ['GET /api/ps', 'POST /api/generate', 'GET /api/ps'], context)
    // Tau compacted, and every request fit the context it asked for.
    const compactions = chats.filter(chat => chat.isCompaction)
    assert.ok(compactions.length >= 1, `no compaction request\n${context}`)
    assert.deepEqual(chats.filter(chat => chat.refused), [], context)
    for (const chat of chats) {
      assert.equal(chat.truncate, false, context)
      assert.ok(chat.numCtx > 4096, context)
      assert.ok(chat.promptTokens + 1024 <= chat.numCtx || chat.isCompaction, `no room for an answer: ${JSON.stringify(chat)}\n${context}`)
    }
    // One context for the whole conversation: Ollama loaded the model once
    // for Tau's requests, after the 4K load that answered Tau's question.
    assert.deepEqual(chats.filter(chat => chat.reloaded).length, 1, context)
    // Compaction fired near 80% of that context, not at a 200K default, and
    // left the summary room to be written.
    const before = chats[chats.indexOf(compactions[0]) - 1]
    assert.ok(before.promptTokens < before.numCtx * 0.8 + 3000, context)
    assert.ok(compactions[0].numPredict >= 2000, context)
    // The conversation went on after it, smaller.
    const afterCompaction = chats.slice(chats.indexOf(compactions[0]) + 1).filter(chat => !chat.isCompaction)
    assert.ok(afterCompaction.length >= 1, context)
    assert.ok(afterCompaction[0].promptTokens < before.promptTokens / 2, context)
  } finally {
    await server.close()
  }
})

test('where Ollama gives the model 256K on its own (a 48 GB GPU), Tau keeps that context and does not compact early', async () => {
  const server = await startFakeOllama({ ownDefault: 262_144 })
  try {
    const place = freshPlace('big-gpu')
    const turns = 4
    const run = await runConversation(place, cleanEnv(place, { OLLAMA_BASE_URL: server.baseUrl }), turns)
    const chats = server.chats
    const context = describeRun(run, server)

    assert.equal(run.results, turns, context)
    assert.deepEqual(probesBeforeFirstChat(server), ['GET /api/ps', 'POST /api/generate', 'GET /api/ps'], context)
    assert.ok(chats.length >= turns, context)
    for (const chat of chats) {
      assert.equal(chat.numCtx, 262_144, context)
      assert.equal(chat.reloaded, false, context)
      assert.equal(chat.isCompaction, false, context)
    }
  } finally {
    await server.close()
  }
})

test('an LM Studio model compacts within the context LM Studio loaded it with', async () => {
  const loaded = 32_768
  const server = await startFakeLmStudio({ loaded })
  try {
    const place = freshPlace('lmstudio', 'lmstudio')
    const turns = 14
    const run = await runConversation(place, cleanEnv(place, { LMSTUDIO_BASE_URL: server.baseUrl }), turns, LMS_MODEL)
    const chats = server.chats
    const context = describeRun(run, server)
    if (process.env.TAU_LOCAL_COMPACTION_VERBOSE) console.log(chats)

    assert.equal(run.results, turns, context)
    assert.doesNotMatch(run.stdout, /Prompt is too long/, context)
    const compactions = chats.filter(chat => chat.isCompaction)
    assert.ok(compactions.length >= 1, `no compaction request\n${context}`)
    assert.deepEqual(chats.filter(chat => chat.refused), [], context)
    for (const chat of chats) {
      // Tau asks for LM Studio's exact counts and keeps room for an answer.
      assert.equal(chat.asksUsage, true, context)
      assert.ok(chat.promptTokens + 1024 <= loaded || chat.isCompaction, `no room for an answer: ${JSON.stringify(chat)}\n${context}`)
    }
    // Compaction fired near 80% of the loaded context, not at the 131K LM
    // Studio lists as the model's maximum, and left the summary room.
    const before = chats[chats.indexOf(compactions[0]) - 1]
    assert.ok(before.promptTokens < loaded * 0.8 + 3000, context)
    assert.ok(compactions[0].maxTokens >= 2000, context)
    const afterCompaction = chats.slice(chats.indexOf(compactions[0]) + 1).filter(chat => !chat.isCompaction)
    assert.ok(afterCompaction.length >= 1, context)
    assert.ok(afterCompaction[0].promptTokens < before.promptTokens / 2, context)
  } finally {
    await server.close()
  }
})

for (const kind of ['llama.cpp', 'vLLM']) {
  test(`a ${kind} model behind the LM Studio provider compacts within the context ${kind} runs it with`, async () => {
    const contextSize = 32_768
    const server = await startFakeOtherServer({ kind, context: contextSize })
    try {
      const place = freshPlace(`other-${kind}`, 'lmstudio')
      const turns = 14
      const run = await runConversation(place, cleanEnv(place, { LMSTUDIO_BASE_URL: server.baseUrl }), turns, server.model)
      const chats = server.chats
      const context = describeRun(run, server)
      if (process.env.TAU_LOCAL_COMPACTION_VERBOSE) console.log(server.calls, chats)

      assert.equal(run.results, turns, context)
      assert.doesNotMatch(run.stdout, /Prompt is too long|API error/, context)
      // The server was never asked for a request it had to refuse.
      assert.deepEqual(chats.filter(chat => chat.refused), [], context)
      const compactions = chats.filter(chat => chat.isCompaction)
      assert.ok(compactions.length >= 1, `no compaction request\n${context}`)
      for (const chat of chats) {
        assert.equal(chat.asksUsage, true, context)
        // Room for an answer, within the context: what vLLM checks, and what
        // keeps llama.cpp from running out of context mid-answer.
        assert.ok(chat.promptTokens + chat.maxTokens <= contextSize, `answer limit past the context: ${JSON.stringify(chat)}\n${context}`)
        assert.ok(chat.promptTokens + 1024 <= contextSize || chat.isCompaction, `no room for an answer: ${JSON.stringify(chat)}\n${context}`)
      }
      // Compaction fired near 80% of the server's context, not at a 200K default.
      const before = chats[chats.indexOf(compactions[0]) - 1]
      assert.ok(before.promptTokens < contextSize * 0.8 + 3000, context)
      assert.ok(compactions[0].maxTokens >= 2000, context)
      const afterCompaction = chats.slice(chats.indexOf(compactions[0]) + 1).filter(chat => !chat.isCompaction)
      assert.ok(afterCompaction.length >= 1, context)
      assert.ok(afterCompaction[0].promptTokens < before.promptTokens / 2, context)
      // LM Studio's list was asked for once: its 404 says this is another server.
      assert.equal(server.calls.filter(call => call === 'GET /api/v1/models').length, 1, context)
    } finally {
      await server.close()
    }
  })
}
