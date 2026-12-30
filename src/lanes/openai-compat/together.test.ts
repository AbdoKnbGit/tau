// Together AI: what each listed model is asked for, and what a conversation
// sends turn after turn. Offline; the replies copy the shapes of its streams.
import { afterAll, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OpenAICompatLane } from './loop.js'
import { getTransformer } from './transformers/index.js'
import { withReadableTogetherImages } from './transformers/together.js'
import type { OpenAIChatRequest } from './transformers/shared_types.js'
import type { ProviderMessage, ProviderTool } from '../../services/api/providers/base_provider.js'
import type { AgentId } from '../../types/ids.js'
import type { QuerySource } from '../../constants/querySource.js'
import { resolveProviderRequestSessionId } from '../../services/api/cacheAffinity.js'
import { catalogImageInput } from '../../utils/model/catalogVision.js'
import { clearCompatEffort, compatEffortLevels, setCompatEffort } from '../../utils/model/compatEffort.js'
import { getProviderCatalogContextWindow } from '../../utils/model/contextWindows.js'
import { getTogetherModelMeta, TOGETHER_MODELS } from '../../utils/model/togetherCatalog.js'
import { runWithForcedProvider } from '../../utils/forcedProvider.js'
import { calculateUSDCost, getModelCosts } from '../../utils/modelCost.js'
import { resetSessionVolatileFreeze } from '../shared/volatile_freeze.js'

const temp = mkdtempSync(join(tmpdir(), 'tau-together-'))
const keys = ['CLAUDE_CONFIG_DIR', 'TAU_COMPAT_THINKING_STORE', 'TOGETHER_MODELS', 'CLAUDEX_DISABLE_MODEL_PRICING'] as const
const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]))
const realFetch = globalThis.fetch
process.env.CLAUDE_CONFIG_DIR = temp
process.env.TAU_COMPAT_THINKING_STORE = join(temp, 'thinking.json')
process.env.CLAUDEX_DISABLE_MODEL_PRICING = '1'
delete process.env.TOGETHER_MODELS
beforeEach(() => resetSessionVolatileFreeze())
afterAll(() => {
  globalThis.fetch = realFetch
  for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  rmSync(temp, { recursive: true, force: true })
})

const together = getTransformer('together')
type Body = OpenAIChatRequest & { chat_template_kwargs?: unknown }
const shape = (model: string, effortValue?: string, max_tokens = 32_000, sessionId?: string): Body =>
  together.transformRequest(
    { model, messages: [{ role: 'user', content: 'hi' }], max_tokens, stream: true },
    { model, isReasoning: false, reasoningEffort: null, ...(effortValue && { effortValue: effortValue as never }), sessionId },
  ) as Body
/** The thinking fields on the wire for the session's own effort level. */
const sent = (model: string, inherited?: string) => {
  const { reasoning, reasoning_effort } = shape(model, inherited)
  return { ...(reasoning && { reasoning }), ...(reasoning_effort && { reasoning_effort }) }
}
/** The same for a level picked for this model in the effort picker. */
const picked = (model: string, level: string) => {
  setCompatEffort('together', model, level)
  try { return sent(model, 'medium') } finally { clearCompatEffort('together', model) }
}

test('the list has the coding models, each with its window, and none that Together removes', () => {
  const rows = together.staticCatalog!()
  expect(rows).toHaveLength(TOGETHER_MODELS.length)
  expect(new Set(rows.map(row => row.id.toLowerCase())).size).toBe(rows.length)
  for (const row of rows) {
    expect(row.contextWindow).toBeGreaterThanOrEqual(131_072)
    expect(getProviderCatalogContextWindow(row.id, 'together')).toBe(row.contextWindow!)
    expect(row.tags).toContain('tools')
    expect(row.tags!.includes('vision')).toBe(catalogImageInput('together', row.id) === true)
  }
  const ids = rows.map(row => row.id)
  expect(ids.slice(0, 3)).toEqual(['moonshotai/Kimi-K3.1-Pro', 'moonshotai/Kimi-K3', 'zai-org/GLM-5.3'])
  expect(ids.filter(id => /spot$|Qwen4|Qwen3\.[678]/i.test(id))).toEqual([])
  process.env.TOGETHER_MODELS = 'acme/One, acme/Two'
  expect(together.staticCatalog!().map(row => [row.id, row.name])).toEqual([['acme/One', 'One'], ['acme/Two', 'Two']])
  delete process.env.TOGETHER_MODELS
})

test('each model offers the levels it tells apart, and pictures only where it reads them', () => {
  for (const [id, levels, images] of [
    ['moonshotai/Kimi-K3.1-Pro', ['none', 'low', 'medium', 'high', 'max'], true],
    ['moonshotai/Kimi-K3', ['none', 'low', 'high', 'max'], true],
    ['zai-org/GLM-5.3', ['low', 'high', 'max'], false],
    ['zai-org/GLM-5.3-Flash', ['low', 'high', 'max'], true],
    ['zai-org/GLM-5.2', ['none', 'high', 'max'], false],
    ['deepseek-ai/DeepSeek-V4.1-Flash-1214', ['none', 'low', 'high', 'max'], true],
    ['MiniMaxAI/MiniMax-M3.1-Flash', ['low', 'medium', 'high', 'xhigh', 'max'], false],
    ['meta-models/Muse-Spark-Open-816B-A42B', ['none', 'low', 'medium', 'high', 'xhigh'], true],
    ['tencent/Hy4', ['none', 'high'], true],
    ['Qwen/Qwen3.5-9B', ['none', 'on'], true],
    ['ricursive-ai/Ripple-65B-Preview', [], false],
  ] as const) {
    expect(compatEffortLevels('together', id)).toEqual([...levels])
    expect(compatEffortLevels('together', id.toLowerCase())).toEqual([...levels])
    expect(catalogImageInput('together', id)).toBe(images)
  }
  // Not listed: nothing is claimed about it.
  expect(compatEffortLevels('together', 'acme/unknown')).toEqual([])
  expect(catalogImageInput('together', 'acme/unknown')).toBeUndefined()
})

test('a level goes out the way its model takes it, and nothing goes out without a choice', () => {
  for (const row of TOGETHER_MODELS) expect(sent(row.id)).toEqual({})
  expect(sent('moonshotai/Kimi-K3.1-Pro', 'medium')).toEqual({ reasoning_effort: 'medium' })
  expect(picked('moonshotai/Kimi-K3.1-Pro', 'none')).toEqual({ reasoning_effort: 'none' })
  expect(picked('zai-org/GLM-5.3', 'max')).toEqual({ reasoning_effort: 'max' })
  // GLM 5.2 takes its levels as an effort and its switch as `reasoning`.
  expect(picked('zai-org/GLM-5.2', 'high')).toEqual({ reasoning_effort: 'high' })
  expect(picked('zai-org/GLM-5.2', 'none')).toEqual({ reasoning: { enabled: false } })
  // On and off only: the session's own level says nothing about a switch.
  expect(sent('Qwen/Qwen3.5-9B', 'high')).toEqual({})
  expect(picked('Qwen/Qwen3.5-9B', 'on')).toEqual({ reasoning: { enabled: true } })
  expect(picked('Qwen/Qwen3.5-9B', 'none')).toEqual({ reasoning: { enabled: false } })
  // Ripple takes no level at all.
  expect(sent('ricursive-ai/Ripple-65B-Preview', 'high')).toEqual({})
  // No level reaches a model that does not have it.
  for (const row of TOGETHER_MODELS) {
    for (const level of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'on']) {
      for (const fields of [sent(row.id, level), picked(row.id, level)]) {
        const { reasoning, reasoning_effort } = fields as { reasoning?: object; reasoning_effort?: string }
        if (reasoning_effort) expect(row.efforts as readonly string[]).toContain(reasoning_effort)
        if (reasoning) expect(row.toggle).toBe(true)
      }
    }
  }
})

test('the request names the model as Together spells it, with its cache key and a fitting answer limit', () => {
  const body = shape('zai-org/glm-5.3', undefined, 32_000, 'session-1')
  expect(body.model).toBe('zai-org/GLM-5.3')
  expect(body.prompt_cache_key).toBe('session-1')
  // Keeps the thinking of earlier turns in the prompt, so the cache holds.
  expect(body.chat_template_kwargs).toEqual({ clear_thinking: false })
  expect(shape('moonshotai/Kimi-K3').chat_template_kwargs).toBeUndefined()
  expect(shape('moonshotai/Kimi-K3').prompt_cache_key).toBeUndefined()
  // Tau compacts a 131K conversation at 98,072 tokens; prompt and answer must fit.
  for (const id of ['meta-models/Muse-Glimmer-30B', 'ricursive-ai/Ripple-65B-Preview']) {
    expect(98_072 + shape(id, undefined, 64_000).max_tokens!).toBeLessThan(131_072)
  }
  for (const row of TOGETHER_MODELS.filter(entry => entry.contextWindow > 200_000)) {
    expect(shape(row.id, undefined, 64_000).max_tokens).toBe(64_000)
  }
  expect(shape('acme/unknown', undefined, 64_000)).toMatchObject({ model: 'acme/unknown', max_tokens: 64_000 })
})

// ── Conversations ────────────────────────────────────────────────

const picture = (media_type: string) => ({ type: 'image', source: { type: 'base64', media_type, data: 'AAAA' } })
const user = (content: unknown): ProviderMessage => ({ role: 'user', content } as ProviderMessage)
const boundary = '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__'
const tools = [{ name: 'Read', description: 'Read a file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }] as ProviderTool[]
const called: ProviderMessage = { role: 'assistant', content: [
  { type: 'thinking', thinking: 'Inspect first.' }, { type: 'text', text: 'Checking.' },
  { type: 'tool_use', id: 'call-1', name: 'Read', input: { path: 'a.ts' } },
] } as ProviderMessage
const read = user([{ type: 'tool_result', tool_use_id: 'call-1', content: 'file contents' }])
const answered: ProviderMessage = { role: 'assistant', content: [{ type: 'thinking', thinking: 'Done thinking.' }, { type: 'text', text: 'Done.' }] } as ProviderMessage

const chunk = (delta: object, rest: object = {}) =>
  `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null, ...rest }], usage: null })}\n\n`
const last = (finish_reason: string, usage: object, delta: object = {}) =>
  `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }], usage })}\n\ndata: [DONE]\n\n`

/** Sends one request and returns what went out and the events that came back. */
async function send(
  model: string,
  messages: ProviderMessage[],
  reply: string,
  options: { system?: string; sessionId?: string; querySource?: string; status?: number } = {},
): Promise<{ body: Body; url: string; events: any[] }> {
  const lane = new OpenAICompatLane()
  lane.registerProvider('together', 'fixture-key', 'https://api.together.ai/v1')
  let body: Body | undefined
  let url = ''
  globalThis.fetch = (async (target: RequestInfo | URL, init?: RequestInit) => {
    url = String(target)
    body = JSON.parse(String(init?.body))
    return new Response(reply, { status: options.status ?? 200, headers: { 'content-type': options.status ? 'application/json' : 'text/event-stream' } })
  }) as unknown as typeof fetch
  const events: any[] = []
  try {
    for await (const event of lane.streamAsProvider({
      model, messages, providerHint: 'together', tools, max_tokens: 32_000,
      system: options.system ?? 'Rules', sessionId: options.sessionId ?? 'session-1',
      ...(options.querySource && { querySource: options.querySource }),
      signal: new AbortController().signal,
    } as never)) events.push(event)
  } finally {
    globalThis.fetch = realFetch
  }
  return { body: body!, url, events }
}
const OK = chunk({ role: 'assistant', content: 'OK' }) + last('stop', { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102, cached_tokens: 80 })

test('a conversation only ever grows: every request starts with the one before it', async () => {
  for (const model of ['zai-org/GLM-5.3', 'moonshotai/Kimi-K3.1-Pro', 'deepseek-ai/DeepSeek-V4.1-Flash-1214']) {
    resetSessionVolatileFreeze()
    const first = [user('inspect files')]
    const turns = [first, [...first, called, read], [...first, called, read, answered, user('again')]]
    const bodies: Body[] = []
    for (const [index, messages] of turns.entries()) {
      // The environment block changes under way, as git status does.
      const { body, url } = await send(model, messages, OK, { system: `Stable rules\n${boundary}\ngitStatus: ${index}` })
      expect(url).toBe('https://api.together.ai/v1/chat/completions')
      bodies.push(body)
    }
    const [a, b, c] = bodies as [Body, Body, Body]
    expect(b.messages.slice(0, a.messages.length)).toEqual(a.messages)
    expect(c.messages.slice(0, b.messages.length)).toEqual(b.messages)
    const { messages: _a, ...restA } = a
    const { messages: _c, ...restC } = c
    expect(restC).toEqual(restA)
    expect(restA.prompt_cache_key).toBe('session-1')
    expect(restA.tools!.map(entry => entry.function.name)).toEqual(['Read'])
    expect(a.messages[0]!.role).toBe('system')
    expect(a.messages[0]!.content).toEndWith('Stable rules')
    expect(a.messages[1]!.content).toBe('<dynamic_context>\ngitStatus: 0\n</dynamic_context>')
    // Each assistant turn goes back with the thinking it came with.
    const tool = c.messages.find(message => message.tool_calls)!
    expect(tool).toMatchObject({ content: 'Checking.', reasoning_content: 'Inspect first.' })
    expect(c.messages[c.messages.indexOf(tool) + 1]).toMatchObject({ role: 'tool', tool_call_id: 'call-1' })
    expect(c.messages.find(message => message.content === 'Done.')?.reasoning_content).toBe('Done thinking.')
  }
})

test('agents and hooks get a session of their own; the main conversation keeps its key', () => {
  const session = (querySource: string, agentId?: string) => resolveProviderRequestSessionId({
    provider: 'together', rootSessionId: 'root', querySource: querySource as QuerySource, ...(agentId && { agentId: agentId as AgentId }),
  })
  expect(session('repl_main_thread')).toBe('root')
  expect(session('agent:custom', 'a')).toStartWith('tau-agent-')
  expect(session('agent:custom', 'a')).toBe(session('agent:custom', 'a'))
  expect(session('agent:custom', 'b')).not.toBe(session('agent:custom', 'a'))
  expect(session('hook_prompt')).not.toBe('root')
})

test('cached tokens count wherever the model reports them', async () => {
  const usageOf = async (usage: object) => {
    const { events } = await send('zai-org/GLM-5.3', [user('hi')], chunk({ content: 'OK' }) + last('stop', usage))
    return events.filter(event => event.usage ?? event.message?.usage).map(event => event.usage ?? event.message.usage).at(-1)
  }
  const totals = { prompt_tokens: 1_000, completion_tokens: 20, total_tokens: 1_020 }
  const expected = { input_tokens: 200, cache_read_input_tokens: 800, output_tokens: 20 }
  expect(await usageOf({ ...totals, cached_tokens: 800 })).toMatchObject(expected)
  expect(await usageOf({ ...totals, prompt_tokens_details: { cached_tokens: 800 } })).toMatchObject(expected)
  expect(await usageOf(totals)).toMatchObject({ input_tokens: 1_000, output_tokens: 20 })
})

test('every model has a price of its own before the catalogue is downloaded', () => {
  const usage = (input: number, cached: number, output: number) => ({
    input_tokens: input, cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: output,
  } as Parameters<typeof calculateUSDCost>[1])
  runWithForcedProvider({ provider: 'together' }, () => {
    for (const { id, price: [input, cached, output] } of TOGETHER_MODELS) {
      expect(getModelCosts(id, usage(1, 0, 1))).toMatchObject({ inputTokens: input, promptCacheReadTokens: cached, outputTokens: output })
      expect(cached).toBeLessThanOrEqual(input)
    }
    // 200K uncached at $1.26, 800K cached at $0.234 and 20K out at $3.96 a million.
    expect(calculateUSDCost('zai-org/GLM-5.3', usage(200_000, 800_000, 20_000))).toBeCloseTo(0.252 + 0.1872 + 0.0792, 10)
    expect(calculateUSDCost('Prism-ML/Ternary-Bonsai-27B', usage(1_000_000, 0, 1_000_000))).toBe(0)
    expect(getModelCosts('acme/unknown', usage(1, 0, 1))).toBeNull()
  })
  // The list is Together's: the same id elsewhere is not priced from it.
  runWithForcedProvider({ provider: 'fireworks' }, () => expect(getModelCosts('zai-org/GLM-5.3', usage(1, 0, 1))).toBeNull())
})

test('a model another company runs is refused with what to do about it', async () => {
  const refuse = async (code: string) => {
    const reply = JSON.stringify({ error: { message: 'Third-party data sharing is blocked.', type: 'invalid_request_error', param: null, code } })
    const { events } = await send('moonshotai/Kimi-K3', [user('hi')], reply, { status: 403 })
    return JSON.stringify(events)
  }
  const blocked = await refuse('third_party_data_sharing_blocked')
  expect(blocked).toContain('together API error 403: another company runs moonshotai/Kimi-K3,')
  expect(blocked).toContain('Passthrough models')
  expect(blocked).not.toContain('invalid_request_error')
  // Any other refusal keeps the server's own words.
  expect(await refuse('other')).toContain('Third-party data sharing is blocked.')
})

test('thinking arrives under either field name', async () => {
  for (const field of ['reasoning', 'reasoning_content']) {
    const { events } = await send('zai-org/GLM-5.3', [user('hi')],
      chunk({ role: 'assistant', [field]: 'Let me ' }) + chunk({ [field]: 'think.' }) + chunk({ content: 'Hello' }) + last('stop', { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 }))
    const deltas = events.filter(event => event.type === 'content_block_delta').map(event => event.delta)
    expect(deltas.filter(delta => delta.type === 'thinking_delta').map(delta => delta.thinking).join('')).toBe('Let me think.')
    expect(deltas.filter(delta => delta.type === 'text_delta').map(delta => delta.text).join('')).toBe('Hello')
  }
})

test('a tool call whose stream ends twice runs once', async () => {
  const call = (id: string | undefined, name: string | undefined, args: string) =>
    ({ tool_calls: [{ index: 0, ...(id && { id, type: 'function' }), function: { ...(name && { name }), arguments: args } }] })
  const { events } = await send('zai-org/GLM-5.3', [user('read a.ts')],
    chunk(call('call-9', 'Read', ''))
    + chunk(call(undefined, undefined, '{"path":"a.ts"}'), { finish_reason: 'tool_calls' })
    + last('tool_calls', { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 }))
  const starts = events.filter(event => event.type === 'content_block_start' && event.content_block.type === 'tool_use')
  expect(starts.map(event => event.content_block.name)).toEqual(['Read'])
  const json = events.filter(event => event.delta?.type === 'input_json_delta').map(event => event.delta.partial_json).join('')
  expect(JSON.parse(json)).toEqual({ path: 'a.ts' })
  expect(events.filter(event => event.type === 'content_block_stop')).toHaveLength(1)
  expect(events.find(event => event.type === 'message_delta')?.delta.stop_reason).toBe('tool_use')
})

test('a picture the model cannot read becomes a note instead of stopping the conversation', async () => {
  const model = 'zai-org/GLM-5.3-Flash'
  const shown = [user([{ type: 'text', text: 'Look' }, picture('image/png'), picture('image/gif')])]
  const { body } = await send(model, shown, OK)
  const parts = body.messages.at(-1)!.content as any[]
  expect(parts.filter(part => part.type === 'image_url').map(part => part.image_url.url)).toEqual(['data:image/png;base64,AAAA'])
  expect(JSON.stringify(parts)).toContain('[image not sent (image/gif): this model does not read this image type]')
  // Also inside a tool result, and the same way on every later turn.
  const viewed = [user('open it'), called, user([{ type: 'tool_result', tool_use_id: 'call-1', content: [picture('image/gif')] }])]
  const before = (await send(model, viewed, OK)).body.messages
  const after = (await send(model, [...viewed, answered, user('next')], OK)).body.messages
  expect(JSON.stringify(before)).toContain('image not sent (image/gif)')
  expect(JSON.stringify(before)).not.toContain('image_url')
  expect(after.slice(0, before.length)).toEqual(before)
  // Nothing to replace: the very same list goes on.
  const plain = [user('hi'), user([picture('image/webp'), picture('image/jpg')])]
  expect(withReadableTogetherImages(plain, model)).toBe(plain)
  expect(withReadableTogetherImages(shown, 'moonshotai/Kimi-K3')).toBe(shown)
  // A model that reads no pictures gets text only.
  const blind = (await send('zai-org/GLM-5.3', shown, OK)).body
  expect(JSON.stringify(blind)).not.toContain('image_url')
  expect(JSON.stringify(blind)).not.toContain('AAAA')
})

test('the models Together runs in the picker match their own rows', () => {
  expect(getTogetherModelMeta('ZAI-ORG/glm-5.3-flash')?.id).toBe('zai-org/GLM-5.3-Flash')
  expect(getTogetherModelMeta('acme/unknown')).toBeUndefined()
  for (const row of TOGETHER_MODELS) {
    expect(new Set(row.efforts).size).toBe(row.efforts.length)
    if (row.toggle) expect(row.efforts).toContain('none')
    for (const type of row.images) expect(['image/png', 'image/jpeg', 'image/gif', 'image/webp']).toContain(type)
  }
})
