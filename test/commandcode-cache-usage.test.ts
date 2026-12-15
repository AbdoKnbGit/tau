import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CommandCodeProvider } from '../src/services/api/providers/commandcode_provider.js'
import { CommandCodeUsageAccumulator } from '../src/services/api/providers/commandcode_usage.js'

// The live catalog, the effort store and the models.dev table stay off this
// machine's copies.
const configDir = mkdtempSync(join(tmpdir(), 'tau-commandcode-usage-'))
process.env.CLAUDE_CONFIG_DIR = configDir
process.env.TAU_COMMANDCODE_THINKING_STORE = join(configDir, 'commandcode-thinking.json')
process.env.CLAUDEX_DISABLE_MODEL_PRICING = '1'

const originalFetch = globalThis.fetch
const provider = new CommandCodeProvider({ apiKey: 'test-key' })
const expectedWarm = { input_tokens: 1_000, output_tokens: 20, cache_read_input_tokens: 9_000 }
const expectedCold = { input_tokens: 2_417, output_tokens: 37 }
let checks = 0

/** Usage as Tau counts it; a zero cache field is the same as none. */
const counted = (usage: unknown) => Object.fromEntries(Object.entries(usage ?? {})
  .filter(([key, value]) => !(key.startsWith('cache_') && value === 0)))

const sse = (events: object[], done = false) =>
  events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : '')

async function check(
  name: string,
  model: string,
  route: RegExp,
  answer: (stream: boolean) => Response,
  expected: Record<string, number>,
) {
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.match(String(url), route, `${name}: ${model} took ${url}`)
    return answer(JSON.parse(String(init?.body)).stream === true)
  }) as typeof fetch
  const params = { model, messages: [{ role: 'user' as const, content: 'Cache usage fixture' }], max_tokens: 32, effortValue: null }
  const stream = await provider.stream(params)
  const output = []
  for await (const event of stream) output.push(event)
  assert.deepEqual(counted(output.findLast(event => event.type === 'message_delta')?.usage), expected, `${name}: stream usage`)
  assert.deepEqual(counted((await stream.finalMessage()).usage), expected, `${name}: assembled usage`)
  assert.deepEqual(counted((await provider.create(params)).usage), expected, `${name}: create usage`)
  assert.equal(output.filter(event => event.type === 'message_stop').length, 1, `${name}: one message_stop`)
  checks++
}

// ─── Chat route ──────────────────────────────────────────────────────

/** A chat answer whose usage rides on its own chunk after the finish, or on the finish. */
function chatAnswer(usage: Record<string, unknown>, onFinish = false) {
  return (stream: boolean) => stream
    ? new Response(sse([
        { id: 'c', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] },
        { id: 'c', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], ...(onFinish && { usage }) },
        ...(onFinish ? [] : [{ id: 'c', object: 'chat.completion.chunk', model: 'm', choices: [], usage }]),
      ], true), { headers: { 'content-type': 'text/event-stream' } })
    : Response.json({ id: 'c', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage })
}

const CHAT = /\/provider\/v1\/chat\/completions$/
const chatModel = 'deepseek/deepseek-v4-flash-fast'

try {
  await check('OpenAI cached_tokens after the finish chunk', chatModel, CHAT, chatAnswer({
    prompt_tokens: 10_000, completion_tokens: 20, total_tokens: 10_020, prompt_tokens_details: { cached_tokens: 9_000 },
  }), expectedWarm)

  await check('usage on the finish chunk itself', chatModel, CHAT, chatAnswer({
    prompt_tokens: 10_000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 9_000 },
  }, true), expectedWarm)

  await check('DeepSeek prompt_cache_hit_tokens', chatModel, CHAT, chatAnswer({
    prompt_tokens: 10_000, completion_tokens: 20, prompt_cache_hit_tokens: 9_000, prompt_cache_miss_tokens: 1_000,
  }), expectedWarm)

  await check('Moonshot top-level cached_tokens', chatModel, CHAT, chatAnswer({
    prompt_tokens: 10_000, completion_tokens: 20, cached_tokens: 9_000,
  }), expectedWarm)

  await check('GLM cache_hit_tokens', chatModel, CHAT, chatAnswer({
    prompt_tokens: 10_000, completion_tokens: 20, cache_hit_tokens: 9_000,
  }), expectedWarm)

  // Never infer cache hits from a repeated prompt.
  await check('a real upstream zero stays zero', chatModel, CHAT, chatAnswer({
    prompt_tokens: 2_417, completion_tokens: 37, prompt_tokens_details: { cached_tokens: 0 },
  }), expectedCold)

  await check('absent cache stays absent', chatModel, CHAT, chatAnswer({
    prompt_tokens: 2_417, completion_tokens: 37,
  }), expectedCold)

  // ─── Responses route ───────────────────────────────────────────────

  const responsesAnswer = (usage: Record<string, unknown>) => () => new Response(sse([
    { type: 'response.created', response: { id: 'r', model: 'm' } },
    { type: 'response.output_text.delta', output_index: 0, delta: 'ok' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', content: [{ type: 'output_text', text: 'ok' }] } },
    { type: 'response.completed', response: { id: 'r', usage } },
  ]), { headers: { 'content-type': 'text/event-stream' } })
  const RESPONSES = /\/provider\/v1\/responses$/

  // Every model family Command Code serves on this route reads the same way.
  for (const model of ['gpt-6-luna', 'deepseek/deepseek-v4-flash', 'deepseek/deepseek-v4-pro',
    'moonshotai/Kimi-K2.6', 'MiniMaxAI/MiniMax-M3', 'Qwen/Qwen3.7-Plus', 'zai-org/GLM-5.1']) {
    await check(`${model} input_tokens_details.cached_tokens`, model, RESPONSES, responsesAnswer({
      input_tokens: 10_000, output_tokens: 20, total_tokens: 10_020, input_tokens_details: { cached_tokens: 9_000 },
    }), expectedWarm)
  }

  await check('Anthropic-style counts on Responses', 'gpt-6-luna', RESPONSES, responsesAnswer({
    input_tokens: 1_000, output_tokens: 20, cache_read_input_tokens: 9_000,
  }), expectedWarm)

  await check('DeepSeek hit tokens on Responses', 'deepseek/deepseek-v4-flash', RESPONSES, responsesAnswer({
    input_tokens: 10_000, output_tokens: 20, prompt_cache_hit_tokens: 9_000,
  }), expectedWarm)

  await check('Responses zero stays zero', 'gpt-6-luna', RESPONSES, responsesAnswer({
    input_tokens: 2_417, output_tokens: 37, input_tokens_details: { cached_tokens: 0 },
  }), expectedCold)

  // The accumulator still reads every alias, strings and junk values included.
  const accumulator = new CommandCodeUsageAccumulator()
  assert.deepEqual(accumulator.finish({ inputTokens: '10000', outputTokens: '20',
    inputTokenDetails: { cacheReadTokens: '', cacheWriteTokens: -1 },
    cachedInputTokens: '9000', cacheWriteTokens: Infinity,
  }), expectedWarm)
  checks++
  console.log(`Passed ${checks} Command Code cache checks (chat and Responses routes: streams, final messages and create calls).`)
} finally {
  globalThis.fetch = originalFetch
}
