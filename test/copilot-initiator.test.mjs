import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadMcpRuntime } from './helpers/mcp-built-runtime.mjs'

// GitHub Copilot counts a premium request for each request marked
// `X-Initiator: user` and none for one marked `agent`. A request that only
// answers the model's own tool calls is marked agent; anything the user wrote
// during the turn keeps it user. The histories below are built with the text
// utils/messages.ts writes, so the Copilot rule cannot drift from it.
const fixture = mkdtempSync(join(tmpdir(), 'tau-copilot-initiator-'))
Object.assign(process.env, {
  HOME: fixture,
  USERPROFILE: fixture,
  LOCALAPPDATA: fixture,
  XDG_CACHE_HOME: fixture,
  CLAUDE_CONFIG_DIR: fixture,
  DISABLE_TELEMETRY: '1',
})
test.after(() => rmSync(fixture, { recursive: true, force: true, maxRetries: 5 }))
globalThis.fetch = async url => { throw new Error(`offline test: ${url}`) }

const r = await loadMcpRuntime({
  exports: [
    'isCopilotToolFollowUp', 'wrapCommandText', 'wrapInSystemReminder',
    'INTERRUPT_MESSAGE', 'INTERRUPT_MESSAGE_FOR_TOOL_USE', 'CANCEL_MESSAGE', 'REJECT_MESSAGE',
    'REJECT_MESSAGE_WITH_REASON_PREFIX', 'SUBAGENT_REJECT_MESSAGE_WITH_REASON_PREFIX',
  ],
})

const SSE = [
  { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } },
].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'

/** One request through the lane; returns the headers and body that reached the provider. */
async function send(messages, provider = 'copilot') {
  const hosts = { copilot: ['https://api.githubcopilot.com', 'gpt-5.2'], mistral: ['https://api.mistral.ai/v1', 'mistral-large-latest'] }
  const [baseUrl, model] = hosts[provider]
  const lane = new r.OpenAICompatLane()
  lane.registerProvider(provider, 'fixture-token', baseUrl)
  const previous = globalThis.fetch
  let sent
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/chat/completions')) return new Response('{}')
    sent = { headers: { ...init.headers }, body: JSON.parse(init.body) }
    return new Response(SSE, { headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    const stream = lane.streamAsProvider({
      model, messages, system: 'Stable system prompt', tools: [], max_tokens: 64,
      signal: new AbortController().signal, sessionId: 'copilot-initiator-test', providerHint: provider,
    })
    for await (const _ of stream) { /* drain */ }
  } finally {
    globalThis.fetch = previous
    lane.unregisterProvider(provider)
  }
  assert.ok(sent, `no request reached ${provider}`)
  return sent
}

const initiator = async messages => (await send(messages)).headers['X-Initiator']

const text = value => ({ type: 'text', text: value })
const reminder = value => text(r.wrapInSystemReminder(value))
const prompt = { role: 'user', content: 'List the files here.' }
const call = { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'Glob', input: { pattern: '*' } }] }
const result = (content = 'a.ts\nb.ts', ...siblings) => ({
  role: 'user',
  content: [{ type: 'tool_result', tool_use_id: 'call_1', content }, ...siblings],
})
const queued = (words, origin) => r.wrapInSystemReminder(r.wrapCommandText(words, origin))

test('a typed prompt is the user\'s request, with or without Tau\'s context around it', async () => {
  assert.equal(await initiator([prompt]), 'user')
  assert.equal(await initiator([{ role: 'user', content: [reminder('Today is 2026-12-18.'), text('Fix the build.')] }]), 'user')
  // A finished answer followed by a new prompt.
  assert.equal(await initiator([prompt, { role: 'assistant', content: [text('Done.')] }, { role: 'user', content: 'Thanks, now run the tests.' }]), 'user')
})

test('a request that only answers the model\'s tool calls is marked agent', async () => {
  assert.equal(await initiator([prompt, call, result()]), 'agent')
  // Tau's own reminders beside the result, or folded into it.
  assert.equal(await initiator([prompt, call, result('a.ts', reminder('The task list is empty.'))]), 'agent')
  assert.equal(await initiator([prompt, call, result([text('a.ts'), reminder('A file changed on disk.')])]), 'agent')
  // A background task's update is not the user's words.
  assert.equal(await initiator([prompt, call, result('a.ts', text(queued('build finished', { kind: 'task-notification' })))]), 'agent')
  // Results that arrive as separate user messages.
  assert.equal(await initiator([prompt, call, result('a.ts'), { role: 'user', content: [reminder('Diagnostics: none.')] }]), 'agent')
  // An image a tool returned stays inside its result.
  const screenshot = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }
  assert.equal(await initiator([prompt, call, result([text('Captured.'), screenshot])]), 'agent')
})

test('anything the user wrote during the turn keeps the request user', async () => {
  const cases = {
    'a prompt typed while tools ran': result('a.ts', text(queued('Also run the tests.'))),
    'the same prompt folded into the tool result': result([text('a.ts'), text(queued('Also run the tests.'))]),
    'a queued prompt with an image': result('a.ts', text(queued('Like this one.')), { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } }),
    'a tool declined with a reason': result(`${r.REJECT_MESSAGE_WITH_REASON_PREFIX}Use pnpm instead.`),
    'a subagent tool declined with a reason': result(`${r.SUBAGENT_REJECT_MESSAGE_WITH_REASON_PREFIX}Not that folder.`),
    'a tool declined without one': result(r.REJECT_MESSAGE),
    'a tool cancelled': result(r.CANCEL_MESSAGE),
    'an interrupt followed by a new prompt': result(r.INTERRUPT_MESSAGE_FOR_TOOL_USE, text('Actually, stop and explain.')),
    'plain text beside a result': result('a.ts', text('One more thing.')),
  }
  for (const [name, newest] of Object.entries(cases)) {
    assert.equal(await initiator([prompt, call, newest]), 'user', name)
  }
  assert.equal(await initiator([prompt, call, result(r.INTERRUPT_MESSAGE_FOR_TOOL_USE), { role: 'user', content: 'New plan.' }]), 'user')
  assert.equal(await initiator([prompt, { role: 'assistant', content: [text(r.INTERRUPT_MESSAGE)] }, { role: 'user', content: 'Go on.' }]), 'user')
})

test('the rule says user whenever the newest turn is not a tool answer', () => {
  assert.equal(r.isCopilotToolFollowUp(undefined), false)
  assert.equal(r.isCopilotToolFollowUp([]), false)
  assert.equal(r.isCopilotToolFollowUp([prompt, call]), false)
  assert.equal(r.isCopilotToolFollowUp([result()]), false)
  assert.equal(r.isCopilotToolFollowUp([prompt, call, { role: 'user', content: [] }]), false)
  assert.equal(r.isCopilotToolFollowUp([prompt, call, { role: 'user', content: r.wrapInSystemReminder('note') }]), false)
})

test('the mark is the only header that changes, and the body does not depend on it', async () => {
  const user = await send([prompt, call, result(r.INTERRUPT_MESSAGE_FOR_TOOL_USE, text('Go on.'))])
  const agent = await send([prompt, call, result()])
  assert.equal(user.headers['X-Initiator'], 'user')
  assert.equal(agent.headers['X-Initiator'], 'agent')
  assert.deepEqual(Object.keys(agent.headers), Object.keys(user.headers))
  for (const key of Object.keys(user.headers)) {
    if (key === 'X-Initiator' || key === 'x-request-id') continue
    assert.equal(agent.headers[key], user.headers[key], key)
  }
  assert.ok(!JSON.stringify(agent.body).includes('X-Initiator'))
})

test('other providers never get the header', async () => {
  const sent = await send([prompt, call, result()], 'mistral')
  assert.ok(!Object.keys(sent.headers).some(key => key.toLowerCase() === 'x-initiator'))
})
