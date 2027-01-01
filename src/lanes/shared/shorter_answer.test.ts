/**
 * Many providers add the longest answer a request asks for to its prompt, and
 * refuse what is then larger than the model's window. Tau sends the same
 * prompt again with an answer that fits, so the provider still finds it in its
 * cache. Offline: a stand-in counts and refuses as they do.
 *
 * Run: bun test src/lanes/shared/shorter_answer.test.ts
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ENV = ['CLAUDE_CONFIG_DIR', 'CLAUDEX_DISABLE_MODEL_PRICING', 'DISABLE_TELEMETRY'] as const
const saved = new Map(ENV.map(key => [key, process.env[key]]))
const temp = mkdtempSync(join(tmpdir(), 'tau-shorter-answer-'))
const realFetch = globalThis.fetch
Object.assign(process.env, { CLAUDE_CONFIG_DIR: temp, CLAUDEX_DISABLE_MODEL_PRICING: '1', DISABLE_TELEMETRY: '1' })

// The logins stored on this computer are neither read nor written.
const LOGIN = JSON.stringify({ accessToken: 'test', expiresAt: 4_102_444_800_000 })
const keys = { ...(await import('../../services/api/auth/api_key_manager.js')) }
mock.module('../../services/api/auth/api_key_manager.js', () => ({
  ...keys,
  loadProviderKey: (name: string) => (name === 'cline_oauth' ? LOGIN : null),
  saveProviderKey: () => { throw new Error('nothing is saved here') },
}))
const { OpenAICompatLane } = await import('../openai-compat/loop.js')
const { ClineLane } = await import('../cline/loop.js')
const { _resetClineModelsDevForTests } = await import('../../utils/model/clineModelsDevCatalog.js')

beforeAll(() => _resetClineModelsDevForTests({ fetchedAt: Date.now(), models: {} } as never))
afterAll(() => {
  globalThis.fetch = realFetch
  mock.module('../../services/api/auth/api_key_manager.js', () => keys)
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(temp, { recursive: true, force: true })
})

const WINDOW = 131_072
const ANSWER = [
  { choices: [{ index: 0, delta: { role: 'assistant', content: 'HERE-IT-IS' }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 } },
].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'
const inDeepSeeksWords = (prompt: number, max: number): string =>
  `This model's maximum context length is ${WINDOW} tokens. However, you requested ${prompt + max} tokens (${prompt} in the messages, ${max} in the completion). Please reduce the length of the messages or completion.`

type Body = Record<string, unknown> & { max_tokens?: number; max_completion_tokens?: number }

/**
 * One question on `provider`, whose host counts `prompt` tokens for it (another number for each
 * request, if a list) and refuses whatever is then over the window.
 */
async function ask(provider: string, model: string, prompt: number | number[], say = inDeepSeeksWords) {
  const bodies: Body[] = []
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    if (!String(url).endsWith('/chat/completions')) return Response.json({ data: [] })
    const body = JSON.parse(String(init?.body)) as Body
    const tokens = Array.isArray(prompt) ? prompt[bodies.length]! : prompt
    bodies.push(body)
    const max = body.max_tokens ?? body.max_completion_tokens ?? 0
    return tokens + max > WINDOW
      ? Response.json({ error: { message: say(tokens, max), type: 'invalid_request_error', code: 'invalid_request_error' } }, { status: 400 })
      : new Response(ANSWER, { headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch

  const lane = provider === 'cline' ? new ClineLane() : new OpenAICompatLane()
  if (lane instanceof OpenAICompatLane) lane.registerProvider(provider, 'test', 'https://host.invalid/v1')
  let text = '', failure = ''
  try {
    for await (const event of lane.streamAsProvider({
      model,
      messages: [{ role: 'user', content: 'What does it do?' }],
      system: 'You are a coding agent.',
      tools: [{ name: 'Look', description: 'Looks.', input_schema: { type: 'object', properties: { at: { type: 'string' } }, required: ['at'] } }],
      max_tokens: 32_000,
      signal: new AbortController().signal,
      providerHint: provider,
      sessionId: `shorter-${provider}`,
    } as never)) {
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') text += event.delta.text
    }
  } catch (error) {
    failure = String(error)
  }
  return { bodies, said: text + failure, asked: bodies.map(body => body.max_tokens ?? body.max_completion_tokens) }
}

describe('a prompt that fits, with an answer that does not', () => {
  for (const [provider, model, field] of [
    ['deepseek', 'deepseek-chat', 'max_tokens'],
    ['openrouter', 'acme/one', 'max_tokens'],
    ['mimo', 'mimo-v2.5-pro', 'max_completion_tokens'],
    ['cline', 'acme/one', 'max_tokens'],
  ] as const) {
    test(`${provider}: goes out again as it was, with the answer that fits`, async () => {
      const { bodies, asked, said } = await ask(provider, model, 110_000)
      expect(asked).toEqual([32_000, WINDOW - 110_000 - 1_311])
      expect(said).toBe('HERE-IT-IS')
      const [first, second] = bodies.map(({ [field]: _, ...rest }) => rest)
      expect(second).toEqual(first!)
      expect(JSON.stringify(second)).toBe(JSON.stringify(first))
    })
  }

  test('a second time, when the host behind a gateway counts more than the gateway', async () => {
    const { asked, said } = await ask('openrouter', 'acme/two', [105_000, 110_000, 110_000])
    expect(asked).toEqual([32_000, WINDOW - 105_000 - 1_311, WINDOW - 110_000 - 1_311])
    expect(said).toBe('HERE-IT-IS')
  })

  test('and no more than that', async () => {
    const { asked, said } = await ask('openrouter', 'acme/three', [100_000, 106_000, 112_000, 118_000])
    expect(asked).toHaveLength(3)
    expect(said).toMatch(/Prompt is too long/)
  })
})

describe('goes out once', () => {
  for (const [provider, model] of [['deepseek', 'deepseek-chat'], ['cline', 'acme/one']] as const) {
    test(`${provider}: a prompt that leaves no room for an answer`, async () => {
      const { asked, said } = await ask(provider, model, 130_000)
      expect(asked).toEqual([32_000])
      expect(said).toMatch(/Prompt is too long/)
    })
    test(`${provider}: a refusal that does not say how much fits`, async () => {
      const { asked } = await ask(provider, model, 110_000, () => 'The input is longer than this model can take.')
      expect(asked).toEqual([32_000])
    })
  }
})
