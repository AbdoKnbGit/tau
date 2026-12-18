import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadMcpRuntime } from './helpers/mcp-built-runtime.mjs'

// GitHub Copilot's model list. The picker keeps what Copilot's own /models says it serves this
// account on /chat/completions (the route Tau speaks); legacy, experimental, disabled and retired
// rows stay out, a model no list names still shows, a refusal suggests models the account can
// use, a retired model gets the same plain message, and the defaults are models Copilot serves.
const fixture = mkdtempSync(join(tmpdir(), 'tau-copilot-catalog-'))
Object.assign(process.env, {
  HOME: fixture,
  USERPROFILE: fixture,
  LOCALAPPDATA: fixture,
  XDG_CACHE_HOME: fixture,
  XDG_CONFIG_HOME: join(fixture, '.config'),
  CLAUDE_CONFIG_DIR: fixture,
  DISABLE_TELEMETRY: '1',
})
for (const key of ['COPILOT_MODEL_OPUS', 'COPILOT_MODEL_SONNET', 'COPILOT_MODEL_HAIKU', 'COPILOT_TIER', 'PROVIDER_TIER']) delete process.env[key]
test.after(() => rmSync(fixture, { recursive: true, force: true, maxRetries: 5 }))
globalThis.fetch = async url => { throw new Error(`offline test: ${url}`) }

const r = await loadMcpRuntime({
  paths: ['src/utils/model/copilotAccount.ts', 'src/utils/model/configs.ts'],
  exports: [
    'isCopilotModelUnsupportedError', 'formatCopilotModelUnsupportedMessage',
    'getCopilotSuggestedModelsForCurrentPlan', 'PROVIDER_CONFIGS', 'getTransformer',
  ],
})

/** A row shaped like Copilot's /models answer on 2026-12-18. */
function row(id, name, changes = {}) {
  const base = {
    id, name, object: 'model', vendor: 'Anthropic', version: id, preview: false,
    model_picker_enabled: false, model_picker_category: 'versatile', policy: { state: 'enabled', terms: '' },
    capabilities: {
      type: 'chat', family: id, object: 'model_capabilities',
      limits: { max_prompt_tokens: 200_000, max_context_window_tokens: 328_000, max_output_tokens: 128_000 },
      supports: { streaming: true, tool_calls: true, vision: true },
    },
    supported_endpoints: ['/v1/messages', '/chat/completions'],
  }
  const merged = { ...base, ...changes }
  for (const [key, value] of Object.entries(changes)) if (value === undefined) delete merged[key]
  return merged
}

const LISTING = [
  row('gpt-4.1', 'GPT-4.1', {
    vendor: 'Azure OpenAI', supported_endpoints: undefined,
    capabilities: { type: 'chat', limits: { max_prompt_tokens: 128_000, max_context_window_tokens: 128_000 }, supports: { tool_calls: true, vision: true } },
  }),
  row('claude-sonnet-5.5', 'Claude Sonnet 5.5'),
  // Nothing in Tau names this one: Copilot's word is enough.
  row('claude-sonnet-6', 'Claude Sonnet 6'),
  row('claude-opus-5.5', 'Claude Opus 5.5', { policy: { state: 'disabled' } }),
  row('gpt-6-luna', 'GPT-6 Luna', { vendor: 'OpenAI', supported_endpoints: ['/responses', 'ws:/responses'] }),
  row('kimi-k3-copilot', 'Kimi K3 (GitHub)', { vendor: 'Experimental' }),
  row('gpt-4o', 'GPT-4o', { vendor: 'Azure OpenAI', model_picker_category: undefined, policy: undefined, supported_endpoints: undefined }),
  row('copilot-search-a', 'Copilot Agent A', { vendor: 'Fireworks', model_picker_category: undefined, policy: undefined, supported_endpoints: ['/chat/completions'] }),
  row('text-embedding-3-small', 'Embedding V3 small', { capabilities: { type: 'embeddings' }, model_picker_category: undefined }),
  row('gpt-4.1-2025-04-14', 'GPT-4.1', { model_picker_category: undefined }),
  row('gpt-5-mini', 'GPT-5 mini', { vendor: 'OpenAI' }),
  row('no-tools-chat', 'No Tools', { capabilities: { type: 'chat', supports: { tool_calls: false } } }),
]

async function listCopilot(listing) {
  const lane = new r.OpenAICompatLane()
  lane.registerProvider('copilot', 'fixture-token', 'https://api.githubcopilot.com')
  const previous = globalThis.fetch
  globalThis.fetch = async url => {
    assert.equal(String(url), 'https://api.githubcopilot.com/models')
    return new Response(JSON.stringify({ object: 'list', data: listing }), { headers: { 'content-type': 'application/json' } })
  }
  try {
    return await lane.listModels('copilot')
  } finally {
    globalThis.fetch = previous
    lane.unregisterProvider('copilot')
  }
}

test('the picker keeps what Copilot says it serves this account on chat completions', async () => {
  const models = await listCopilot(LISTING)
  assert.deepEqual(models.map(model => model.id), ['gpt-4.1', 'claude-sonnet-5.5', 'claude-sonnet-6'])
  assert.deepEqual(models.map(model => model.name), ['GPT-4.1', 'Claude Sonnet 5.5', 'Claude Sonnet 6'])
  // The prompt ceiling Copilot enforces is the window.
  assert.deepEqual(models.map(model => model.contextWindow), [128_000, 200_000, 200_000])
})

test('a refusal suggests what the account can pick, base model first, never the refused one', () => {
  assert.deepEqual(r.getCopilotSuggestedModelsForCurrentPlan('claude-sonnet-5.5'), ['gpt-4.1', 'claude-sonnet-6'])
  assert.equal(
    r.formatCopilotModelUnsupportedMessage('claude-sonnet-5.5'),
    "Model 'claude-sonnet-5.5' is not available on your GitHub Copilot account. Try 'gpt-4.1', 'claude-sonnet-6' instead.",
  )
})

test('a retired model gets the same plain message as a refused one, through the lane', async () => {
  const retired = JSON.stringify({ error: {
    message: 'The requested model "gpt-5-mini" has been deprecated and is no longer available.',
    code: 'model_deprecated', param: 'model', type: 'invalid_request_error',
  } })
  assert.equal(r.isCopilotModelUnsupportedError(retired), true)
  assert.equal(r.isCopilotModelUnsupportedError('{"error":{"message":"rate limited","code":"rate_limited"}}'), false)

  const lane = new r.OpenAICompatLane()
  lane.registerProvider('copilot', 'fixture-token', 'https://api.githubcopilot.com')
  const previous = globalThis.fetch
  globalThis.fetch = async url => String(url).endsWith('/chat/completions')
    ? new Response(retired, { status: 400, headers: { 'content-type': 'application/json' } })
    : new Response('{}')
  let text = ''
  try {
    const stream = lane.streamAsProvider({
      model: 'gpt-5-mini', messages: [{ role: 'user', content: 'hi' }], system: 'S', tools: [], max_tokens: 64,
      signal: new AbortController().signal, providerHint: 'copilot',
    })
    for await (const event of stream) {
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') text += event.delta.text
    }
  } finally {
    globalThis.fetch = previous
    lane.unregisterProvider('copilot')
  }
  assert.match(text, /^Model 'gpt-5-mini' is not available on your GitHub Copilot account\. Try 'gpt-4\.1'/)
  assert.ok(!text.includes('model_deprecated'))
})

test('the defaults and the fallback list are models Copilot still serves', () => {
  const tiers = r.PROVIDER_CONFIGS.copilot.tiers
  assert.deepEqual(tiers.free, { opus: 'gpt-4.1', sonnet: 'gpt-4.1', haiku: 'gpt-4.1' })
  assert.deepEqual(tiers.pro, { opus: 'claude-opus-5.5', sonnet: 'gpt-4.1', haiku: 'gpt-4.1' })
  assert.deepEqual(tiers.plus, { opus: 'claude-opus-5.5', sonnet: 'claude-sonnet-5.5', haiku: 'gpt-4.1' })
  const copilot = r.getTransformer('copilot')
  assert.equal(copilot.smallFastModel('gpt-4.1'), 'gpt-4.1')
  const fallback = copilot.staticCatalog()
  assert.ok(fallback.some(model => model.id === 'gpt-4.1'))
  for (const model of fallback) {
    assert.ok(model.contextWindow > 0, model.id)
    assert.ok(!/^(gpt-5-mini|gpt-4o|gpt-3\.5|claude-opus-4\.7|gpt-5\.4)$/.test(model.id), model.id)
  }
})
