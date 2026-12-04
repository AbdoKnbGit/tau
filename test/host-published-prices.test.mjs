import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadMcpRuntime } from './helpers/mcp-built-runtime.mjs'

// Where a request's price comes from: a gateway's own model list (Cline,
// Kilo, Requesty), else the host's models.dev row (Gemini, Copilot, OpenCode,
// Vercel, Kilo), else the vendor tables as before. Also Muse Ember's
// long-context tier and Gemini's thoughts billed as output. Every other
// provider keeps the vendor tables first. Every mutable store is redirected
// before the bundle is imported.
const fixture = mkdtempSync(join(tmpdir(), 'tau-host-prices-'))
Object.assign(process.env, {
  HOME: fixture,
  USERPROFILE: fixture,
  LOCALAPPDATA: fixture,
  XDG_CACHE_HOME: fixture,
  CLAUDE_CONFIG_DIR: fixture,
  DISABLE_TELEMETRY: '1',
})
for (const key of ['CLAUDEX_DISABLE_MODEL_PRICING', 'GEMINI_MODEL_OPUS']) delete process.env[key]
globalThis.fetch = async url => { throw new Error(`offline test: ${url}`) }

// Each load is a fresh module instance: a new session, as far as these stores go.
const load = () => loadMcpRuntime({
  paths: [
    'src/utils/modelPricingCatalog.ts', 'src/utils/modelCost.ts', 'src/utils/model/gatewayListPrices.ts',
    'src/utils/model/metaCatalog.ts', 'src/utils/forcedProvider.ts', 'src/utils/model/configs.ts',
    'src/lanes/openai-compat/transformers/index.ts', 'src/lanes/openai-compat/meta_responses.ts',
  ],
  exports: [
    'deriveTable', 'resetCatalogForTests', 'getModelCosts', 'runWithForcedProvider', 'getProviderModelSet',
    'recordClineListPrices', 'recordKiloListPrices', 'lookupGatewayListPrice',
    'flushGatewayListPrices', 'getTransformer', 'recordMetaModelsDev', 'getMetaCatalogPrice', 'metaRequestCostUsd',
  ],
})
const r = await load()

const cost = (input, output, extra = {}) => ({ cost: { input, output, ...extra } })
const PAYLOAD = {
  google: { models: {
    'gemini-4-carbon': cost(4, 20, { cache_read: 0.2 }),
    'gemini-3.1-pro-preview': cost(2, 12, {
      cache_read: 0.2,
      tiers: [{ input: 4, output: 18, cache_read: 0.4, tier: { type: 'context', size: 200_000 } }],
    }),
  } },
  'github-copilot': { models: { 'claude-opus-4.8': cost(5, 25, { cache_read: 0.5, cache_write: 6.25 }) } },
  vercel: { models: { 'anthropic/claude-opus-5.5-fast': cost(8, 40, { cache_read: 0.4, cache_write: 10 }) } },
  opencode: { models: { 'claude-opus-5-5': cost(4, 20, { cache_read: 0.2, cache_write: 5 }) } },
  kilo: { models: { 'anthropic/claude-opus-4.7': cost(5, 25, { cache_read: 0.5, cache_write: 6.25 }) } },
  // Rows the vendor tables must still outrank on the hosts outside the scope.
  anthropic: { models: { 'claude-opus-4-8': cost(1, 2) } },
  openrouter: { models: {
    'anthropic/claude-opus-4.8': cost(1, 2),
    'openai/gpt-6.1-sol': cost(2, 10, {
      cache_read: 0.1,
      cache_write: 2.5,
      tiers: [{ input: 4, output: 15, cache_read: 0.2, tier: { type: 'context', size: 272_000 } }],
    }),
  } },
}
// The Gemini model a Claude name resolves to on the Gemini provider.
const geminiOpus = r.getProviderModelSet('gemini').opus
PAYLOAD.google.models[geminiOpus] ??= cost(0.5, 3, { cache_read: 0.05 })
r.resetCatalogForTests(r.deriveTable(PAYLOAD, Date.now()))

const prompt = tokens => ({ input_tokens: tokens, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })
const SMALL = prompt(1000)
const rates = costs => costs && [costs.inputTokens, costs.outputTokens, costs.promptCacheReadTokens, costs.promptCacheWriteTokens]
const costOn = (provider, model, usage = SMALL) =>
  r.runWithForcedProvider({ provider }, () => rates(r.getModelCosts(model, usage)))

test('Requesty prices each upstream and region from its own list, with its prompt-size tiers', () => {
  const step = (above, input, read, output, write) => ({
    prompt_tokens_threshold: above, input_price: input, cached_price: read, output_price: output, caching_price: write,
  })
  // Recorded through the transformer hook the compat lane calls on /models.
  r.getTransformer('requesty').recordModelList([
    { id: 'bedrock/claude-opus-4-7@eu-central-1', input_price: 0.0000055, cached_price: 5.5e-7,
      output_price: 0.0000275, caching_price: 0.000006875, pricing: [step(0, 0.0000055, 5.5e-7, 0.0000275, 0.000006875)] },
    { id: 'google/gemini-3.1-pro-preview', input_price: 0.000002, cached_price: 2e-7, output_price: 0.000012,
      caching_price: 0.0000045, pricing: [step(0, 0.000002, 2e-7, 0.000012, 0.0000045), step(200_000, 0.000004, 4e-7, 0.000018, 0.000009)] },
    { id: 'vertex/gemini-4-carbon', input_price: 0.000004, cached_price: 2e-7, output_price: 0.00002, caching_price: 0.000004 },
    { id: 'router/auto', input_price: -1, output_price: -1 },
  ])
  assert.deepEqual(costOn('requesty', 'bedrock/claude-opus-4-7@eu-central-1'), [5.5, 27.5, 0.55, 6.875])
  assert.deepEqual(costOn('requesty', 'google/gemini-3.1-pro-preview', prompt(100_000)), [2, 12, 0.2, 4.5])
  assert.deepEqual(costOn('requesty', 'google/gemini-3.1-pro-preview', prompt(300_000)), [4, 18, 0.4, 9])
  assert.deepEqual(costOn('requesty', 'vertex/gemini-4-carbon'), [4, 20, 0.2, 4])
  // A router's -1 is no price: unpriced, never another model's rate.
  assert.equal(costOn('requesty', 'router/auto'), null)
  // An id the list does not name keeps the old chain: Anthropic's table for Claude.
  assert.deepEqual(costOn('requesty', 'anthropic/claude-sonnet-4-6'), [3, 15, 0.3, 3.75])
})

test('Kilo prices from its own list, and from its models.dev row before the vendor tables', () => {
  // No list yet: the host row answers, not the table's Opus 4 reading of a dotted id.
  assert.deepEqual(costOn('kilocode', 'anthropic/claude-opus-4.7'), [5, 25, 0.5, 6.25])
  assert.equal(r.lookupGatewayListPrice('kilocode', 'anthropic/claude-opus-4.8'), null)
  r.recordKiloListPrices([
    { id: 'anthropic/claude-opus-4.8', pricing: { prompt: '0.000005', completion: '0.000025', input_cache_read: '0.0000005', input_cache_write: '0.00000625' } },
    { id: 'deepseek/deepseek-v4-flash-0731', pricing: { prompt: '0.0000000458', completion: '0.00000027' } },
    { id: 'kilo-auto/efficient', pricing: { prompt: '-1', completion: '-1' } },
  ])
  assert.deepEqual(costOn('kilocode', 'anthropic/claude-opus-4.8'), [5, 25, 0.5, 6.25])
  // An unstated cache rate is the input rate for a model other than Claude.
  assert.deepEqual(costOn('kilocode', 'deepseek/deepseek-v4-flash-0731'), [0.0458, 0.27, 0.0458, 0.0458])
  assert.equal(r.lookupGatewayListPrice('kilocode', 'kilo-auto/efficient'), null)
})

test("Cline prices from its own list; OpenRouter's terms fill its gaps only at the same rates", () => {
  r.recordClineListPrices([
    { id: 'anthropic/claude-opus-4.8', pricing: { prompt: '0.000005', completion: '0.000025', input_cache_read: '0.0000005' } },
    { id: 'openai/gpt-6.1-sol', pricing: { prompt: '0.000002', completion: '0.00001', input_cache_read: '0.0000001' } },
  ])
  // OpenRouter's row states other rates for Opus 4.8, so it lends nothing:
  // the unstated cache write is Claude's 1.25x of input.
  assert.deepEqual(costOn('cline', 'anthropic/claude-opus-4.8'), [5, 25, 0.5, 6.25])
  // The effort variant Tau adds to a Cline id prices as the model.
  assert.deepEqual(costOn('cline', 'anthropic/claude-opus-4.8::cline-effort=high'), [5, 25, 0.5, 6.25])
  // The same rates as OpenRouter's row: its cache write and 272K tier apply.
  assert.deepEqual(costOn('cline', 'openai/gpt-6.1-sol'), [2, 10, 0.1, 2.5])
  assert.deepEqual(costOn('cline', 'openai/gpt-6.1-sol', prompt(300_000)), [4, 15, 0.2, 4])
  // Cline Pass keeps its own prices.
  assert.equal(r.lookupGatewayListPrice('clinepass', 'anthropic/claude-opus-4.8'), null)
})

test("the scoped hosts' models.dev rows come before the vendor tables; elsewhere the tables still do", () => {
  assert.deepEqual(costOn('gemini', 'gemini-4-carbon'), [4, 20, 0.2, 4])
  assert.deepEqual(costOn('gemini', 'gemini-3.1-pro-preview', prompt(300_000)), [4, 18, 0.4, 4])
  // A Claude name on the Gemini provider prices as the Gemini model it runs.
  assert.deepEqual(costOn('gemini', 'claude-opus-4-8'), rates({
    inputTokens: PAYLOAD.google.models[geminiOpus].cost.input,
    outputTokens: PAYLOAD.google.models[geminiOpus].cost.output,
    promptCacheReadTokens: PAYLOAD.google.models[geminiOpus].cost.cache_read,
    promptCacheWriteTokens: PAYLOAD.google.models[geminiOpus].cost.input,
  }))
  assert.deepEqual(costOn('copilot', 'claude-opus-4.8'), [5, 25, 0.5, 6.25])
  assert.deepEqual(costOn('vercel', 'anthropic/claude-opus-5.5-fast'), [8, 40, 0.4, 10])
  assert.deepEqual(costOn('opencode', 'claude-opus-5-5'), [4, 20, 0.2, 5])
  // Antigravity, OpenRouter and Anthropic keep the vendor tables first.
  assert.deepEqual(costOn('antigravity', 'gemini-4-carbon'), [0.15, 0.6, 0.0375, 0.15])
  assert.notDeepEqual(costOn('openrouter', 'anthropic/claude-opus-4.8'), [1, 2, 1, 1])
  assert.deepEqual(costOn('firstParty', 'claude-opus-4-8'), [5, 25, 0.5, 6.25])
})

test('Muse Ember bills a prompt over 200K tokens wholly at its long-context rate', () => {
  assert.equal(r.recordMetaModelsDev({ meta: { models: {
    'muse-ember-1.0': {
      name: 'Muse Ember',
      modalities: { input: ['text'], output: ['text'] },
      cost: {
        input: 0.1, output: 0.5, cache_read: 0.004,
        tiers: [{ input: 0.3, output: 1.5, cache_read: 0.012, tier: { type: 'context', size: 200_000 } }],
      },
    },
  } } }), true)
  const flat = price => price && [price.input, price.cachedInput, price.output]
  assert.deepEqual(flat(r.getMetaCatalogPrice('muse-ember-1.0', 150_000)), [0.1, 0.004, 0.5])
  assert.deepEqual(flat(r.getMetaCatalogPrice('muse-ember-1.0', 250_000)), [0.3, 0.012, 1.5])
  assert.deepEqual(costOn('meta', 'muse-ember-1.0', prompt(250_000)), [0.3, 1.5, 0.012, 0.3])
  // The Meta lane's own spend count uses the same tier.
  const usage = { input_tokens: 250_000, output_tokens: 1_000_000, cache_read_tokens: 0, cache_write_tokens: 0, thinking_tokens: 0 }
  assert.equal(r.metaRequestCostUsd('muse-ember-1.0', usage), (250_000 * 0.3 + 1_000_000 * 1.5) / 1_000_000)
})

test('a stored list prices the next session before any list loads', async () => {
  // Write the lists recorded above now rather than after the debounce.
  await r.flushGatewayListPrices()
  const next = await load()
  assert.deepEqual(rates(next.lookupGatewayListPrice('kilocode', 'anthropic/claude-opus-4.8')), [5, 25, 0.5, 6.25])
  assert.deepEqual(rates(next.lookupGatewayListPrice('requesty', 'vertex/gemini-4-carbon')), [4, 20, 0.2, 4])
  assert.deepEqual(rates(next.lookupGatewayListPrice('cline', 'openai/gpt-6.1-sol')), [2, 10, 0.1, 2])
})

test('Gemini bills thoughts as output; Antigravity keeps its own count', async () => {
  const outputTokens = async providerHint => {
    const original = r.geminiApi.streamGenerateContent
    r.geminiApi.streamGenerateContent = async function* () {
      yield {
        candidates: [{ content: { role: 'model', parts: [{ text: 'ready' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 40 },
      }
    }
    try {
      const events = []
      for await (const event of new r.GeminiLane().streamAsProvider({
        model: 'gemini-3.1-pro-preview',
        messages: [{ role: 'user', content: 'say ready' }],
        system: 'You are a coding agent.',
        tools: [],
        max_tokens: 1024,
        thinking: { type: 'disabled' },
        signal: new AbortController().signal,
        sessionId: 'session-fixed',
        providerHint,
      })) events.push(event)
      return events.findLast(event => event.type === 'message_delta')?.usage?.output_tokens
    } finally {
      r.geminiApi.streamGenerateContent = original
    }
  }
  assert.equal(await outputTokens('gemini'), 50)
  assert.equal(await outputTokens('antigravity'), 10)
})
