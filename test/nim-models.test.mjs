import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadMcpRuntime } from './helpers/mcp-built-runtime.mjs'

// NVIDIA NIM: the live list's tool-calling chat models, their windows, image
// input and thinking levels, the usage NIM reports, and the window store that
// stops a relisting at every launch. Every mutable store is redirected before
// the bundle is imported, and the network is NIM's /v1/models and
// /chat/completions served from fixtures.
const fixture = mkdtempSync(join(tmpdir(), 'tau-nim-models-'))
Object.assign(process.env, {
  HOME: fixture,
  USERPROFILE: fixture,
  LOCALAPPDATA: fixture,
  XDG_CACHE_HOME: fixture,
  CLAUDE_CONFIG_DIR: fixture,
  DISABLE_TELEMETRY: '1',
  TAU_COMPAT_THINKING_STORE: join(fixture, 'compat-thinking.json'),
})
for (const key of ['CLAUDEX_DISABLE_MODEL_PRICING', 'NIM_API_KEY', 'NIM_BASE_URL', 'CLAUDE_CODE_EFFORT_LEVEL']) delete process.env[key]
globalThis.fetch = async url => { throw new Error(`offline test: ${url}`) }

const r = await loadMcpRuntime({
  paths: [
    'src/utils/modelPricingCatalog.ts', 'src/utils/model/compatEffort.ts', 'src/utils/model/catalogVision.ts',
    'src/utils/model/contextWindows.ts', 'src/utils/model/contextWindowStore.ts', 'src/utils/model/nim_catalog.ts',
    'src/lanes/openai-compat/transformers/index.ts', 'src/lanes/openai-compat/transformers/nim.ts',
    'src/lanes/shared/vision_capability.ts', 'src/utils/model/providerEffort.ts',
  ],
  exports: [
    'deriveTable', 'resetCatalogForTests', 'lookupCatalogToolCall', 'compatEffortLevels', 'getCompatEffort',
    'setCompatEffort', 'clearCompatEffort', 'catalogImageInput', 'modelAcceptsImages', 'getTransformer',
    'ALL_NIM_MODELS', 'getNimModelEntry', 'nimEffortLevels', 'nimModelReasons', 'nimVendorSection',
    'recordProviderModelContextWindows', 'getStoredCatalogAgeMs',
    'getProviderCatalogContextWindow', 'getProviderEffort', 'executeProviderEffort',
  ],
})

const toolCall = (id, flag) => [id, { tool_call: flag }]
const PAYLOAD = {
  nvidia: { models: Object.fromEntries([
    ['nvidia/nemotron-3-ultra-550b-a55b', { tool_call: true, limit: { context: 1_000_000, output: 65_536 }, modalities: { input: ['text'], output: ['text'] } }],
    ['vendor-x/new-chat-model', { tool_call: true, limit: { context: 131_072, output: 8_192 } }],
    toolCall('nvidia/riva-translate-4b-instruct-v2', false),
    toolCall('nvidia/nemotron-3.5-content-safety', false),
  ]) },
  // Another host's tool flag never answers for NIM.
  openrouter: { models: Object.fromEntries([toolCall('nvidia/riva-translate-4b-instruct-v2', true)]) },
}
r.resetCatalogForTests(r.deriveTable(PAYLOAD, Date.now()))

test('the table keeps tool calling for NVIDIA\'s host only', () => {
  const table = r.deriveTable(PAYLOAD, Date.now())
  assert.deepEqual(Object.keys(table.tools), ['nvidia'])
  assert.equal(r.lookupCatalogToolCall('nim', ['nvidia/riva-translate-4b-instruct-v2']), false)
  assert.equal(r.lookupCatalogToolCall('nim', ['vendor-x/new-chat-model']), true)
  assert.equal(r.lookupCatalogToolCall('nim', ['unknown/model']), undefined)
  assert.equal(r.lookupCatalogToolCall('openrouter', ['nvidia/riva-translate-4b-instruct-v2']), undefined)
})

/** One /v1/models listing served to a fresh lane; returns what the picker gets. */
async function listNim(rows) {
  const lane = new r.OpenAICompatLane()
  lane.registerProvider('nim', 'nvapi-fixture', 'https://nim.fixture.invalid/v1')
  const original = globalThis.fetch
  globalThis.fetch = async url => {
    assert.equal(String(url), 'https://nim.fixture.invalid/v1/models')
    if (rows === null) throw new Error('offline')
    return new Response(JSON.stringify({ object: 'list', data: rows }), { headers: { 'content-type': 'application/json' } })
  }
  try {
    return await lane.listModels('nim')
  } finally {
    globalThis.fetch = original
    lane.unregisterProvider('nim')
  }
}

const row = (id, extra = {}) => ({ id, object: 'model', created: 735790403, owned_by: id.split('/')[0], ...extra })

test('the picker lists the live models that call tools, once each, with their windows and sections', async () => {
  const models = await listNim([
    row('moonshotai/kimi-k3.1-pro', { context_window: 1_048_576, model_type: 'vlm', supports_tools: true, supports_thinking: true }),
    row('nvidia/nemotron-3-ultra-550b-a55b'),
    row('nvidia/nemotron-3-ultra-550b-a55b'),
    row('vendor-x/new-chat-model', { model_type: 'vlm' }),
    row('nvidia/riva-translate-4b-instruct-v2'),
    row('nvidia/nemotron-3.5-content-safety'),
    row('nvidia/nv-embedqa-mistral-7b-v2'),
    row('nvidia/listed-but-told-no-tools', { supports_tools: false }),
  ])
  assert.deepEqual(models.map(model => model.id).sort(), [
    'moonshotai/kimi-k3.1-pro', 'nvidia/nemotron-3-ultra-550b-a55b', 'vendor-x/new-chat-model',
  ])
  const byId = Object.fromEntries(models.map(model => [model.id, model]))
  // NIM's own window first, then models.dev's for NVIDIA's host.
  assert.equal(byId['moonshotai/kimi-k3.1-pro'].contextWindow, 1_048_576)
  assert.equal(byId['nvidia/nemotron-3-ultra-550b-a55b'].contextWindow, 1_000_000)
  assert.equal(byId['vendor-x/new-chat-model'].contextWindow, 131_072)
  assert.equal(byId['nvidia/nemotron-3-ultra-550b-a55b'].provider, 'NVIDIA')
  assert.equal(byId['moonshotai/kimi-k3.1-pro'].provider, 'Moonshot AI')
  for (const model of models) assert.ok(model.tags.includes('tools'), model.id)
  assert.ok(byId['moonshotai/kimi-k3.1-pro'].tags.includes('reasoning'))
  // NVIDIA's own word on image input, from the row's model_type.
  assert.equal(r.modelAcceptsImages('nim', 'moonshotai/kimi-k3.1-pro'), true)
  assert.equal(r.modelAcceptsImages('nim', 'vendor-x/new-chat-model'), true)
  // It answers for NIM only: nothing else describes this model, and another
  // provider still does not know whether it takes images.
  for (const provider of ['openrouter', 'requesty', 'cloudflare']) {
    assert.equal(r.modelAcceptsImages(provider, 'vendor-x/new-chat-model'), undefined, provider)
  }
})

test('the fixed list is the fallback, and only when the listing cannot be read', async () => {
  const fallback = await listNim(null)
  assert.deepEqual(fallback.map(model => model.id).sort(), r.ALL_NIM_MODELS.map(model => model.id).sort())
  // A listing that names none of them is shown as listed, never replaced by them.
  const live = await listNim([row('vendor-x/new-chat-model')])
  assert.deepEqual(live.map(model => model.id), ['vendor-x/new-chat-model'])
})

test('a model neither NIM nor models.dev describes is shown only when the catalog names it', async () => {
  r.resetCatalogForTests(r.deriveTable({}, Date.now()))
  try {
    const named = r.ALL_NIM_MODELS[0].id
    const models = await listNim([row(named), row('vendor-y/undescribed-model')])
    assert.deepEqual(models.map(model => model.id), [named])
  } finally {
    r.resetCatalogForTests(r.deriveTable(PAYLOAD, Date.now()))
  }
})

test('the window store keeps NIM once a listing states windows, so the next launch does not list again', async () => {
  assert.equal(r.getStoredCatalogAgeMs('nim'), undefined)
  r.recordProviderModelContextWindows('nim', await listNim([row('nvidia/nemotron-3-ultra-550b-a55b')]))
  // The store writes after a short debounce, then reads the file afresh.
  await new Promise(resolve => setTimeout(resolve, 2_600))
  const path = join(fixture, 'cache', 'model-context-windows.json')
  assert.ok(existsSync(path))
  assert.ok(JSON.parse(readFileSync(path, 'utf8')).providers.nim)
  assert.ok(r.getStoredCatalogAgeMs('nim') < 60_000)
})

/** NIM's request for a model, after the lane's quirks and NIM's transformer. */
function request(model, effortValue) {
  const body = {
    model, stream: true, stream_options: { include_usage: true }, max_tokens: 4096,
    messages: [{ role: 'system', content: 'Stable instructions' }, { role: 'user', content: 'hi' }],
  }
  return r.getTransformer('nim').transformRequest(body, {
    model, isReasoning: true, reasoningEffort: 'medium', effortValue, sessionId: 'stable-session', provider: 'nim',
  })
}

test('NIM asks for usage, which most of its models report only when asked', () => {
  assert.deepEqual(request('nvidia/nemotron-3-ultra-550b-a55b').stream_options, { include_usage: true })
})

test('a model the catalog does not name gets no thinking control and no thinking field', () => {
  assert.deepEqual([...r.compatEffortLevels('nim', 'vendor-x/new-chat-model')], [])
  assert.equal(r.getProviderEffort('nim', 'vendor-x/new-chat-model', 'high').supported, false)
  assert.equal(request('vendor-x/new-chat-model', 'high').reasoning_effort, undefined)
})

test('thinking levels are the ones that changed the model\'s thinking on NIM', () => {
  const levels = model => [...r.compatEffortLevels('nim', model)]
  assert.deepEqual(levels('nvidia/nemotron-3-ultra-550b-a55b'), ['none', 'medium', 'high'])
  // `minimal`, `medium` and `max` are a 400 there, and the `low`, `high` and
  // `xhigh` it takes thought as long as its default: only `none` changes it.
  assert.deepEqual(levels('qwen/qwen4-35b-a3b'), ['none'])
  // Takes every level and thinks the same at each, `none` included.
  assert.deepEqual(levels('thinkingmachines/inkling-2-mini'), [])
  // Off, less and more, the same in two runs; `max` thought as long as `high`.
  assert.deepEqual(levels('thinkingmachines/inkling-2-small'), ['none', 'low', 'high'])
  // Retired on 2026-12-15 (410): no longer named, so no control.
  assert.deepEqual(levels('mistralai/mistral-large-4-1t-a52b'), [])
  assert.equal(r.getNimModelEntry('mistralai/mistral-large-4-1t-a52b'), undefined)
  assert.deepEqual(levels('nvidia/nemotron-3.5-lightning-30b-a3b'), ['none'])
  // Thinks only when asked, at one depth.
  assert.deepEqual(levels('nvidia/nemotron-3.5-bolt-e4b'), ['on'])
  // `high` turned MiniMax's thinking off: no control rather than a trap.
  assert.deepEqual(levels('minimaxai/minimax-m3.1-flash'), [])
  const state = r.getProviderEffort('nim', 'minimaxai/minimax-m3.1-flash', 'high')
  assert.equal(state.supported, false)
  assert.match(state.label, /always on/)
})

test('a picked level goes out as reasoning_effort, On as medium, and Default sends nothing', () => {
  assert.equal(request('nvidia/nemotron-3-ultra-550b-a55b', null).reasoning_effort, undefined)
  r.setCompatEffort('nim', 'nvidia/nemotron-3-ultra-550b-a55b', 'none')
  r.setCompatEffort('nim', 'nvidia/nemotron-3.5-bolt-e4b', 'on')
  try {
    assert.equal(request('nvidia/nemotron-3-ultra-550b-a55b', 'high').reasoning_effort, 'none')
    assert.equal(request('nvidia/nemotron-3.5-bolt-e4b').reasoning_effort, 'medium')
  } finally {
    r.clearCompatEffort('nim', 'nvidia/nemotron-3-ultra-550b-a55b')
    r.clearCompatEffort('nim', 'nvidia/nemotron-3.5-bolt-e4b')
  }
})

test('a session effort reaches a model only when the model has that level', () => {
  assert.equal(request('nvidia/nemotron-3-ultra-550b-a55b', 'high').reasoning_effort, 'high')
  assert.equal(request('qwen/qwen4-35b-a3b', 'none').reasoning_effort, 'none')
  assert.equal(request('qwen/qwen4-35b-a3b', 'medium').reasoning_effort, undefined)
  assert.equal(request('thinkingmachines/inkling-2-mini', 'high').reasoning_effort, undefined)
  assert.equal(request('minimaxai/minimax-m3.1-flash', 'high').reasoning_effort, undefined)
  assert.equal(request('nvidia/nemotron-3.5-lightning-30b-a3b', 'high').reasoning_effort, undefined)
})

test('image input: what NIM did with an image comes before models.dev', () => {
  // models.dev calls Bolt text-only; NIM's deployment read both test colors.
  r.resetCatalogForTests(r.deriveTable({ nvidia: { models: {
    'nvidia/nemotron-3.5-bolt-e4b': { modalities: { input: ['text'], output: ['text'] } },
  } } }, Date.now()))
  try {
    assert.equal(r.catalogImageInput('nim', 'nvidia/nemotron-3.5-bolt-e4b'), true)
    // Ultra answered an image with a stream error: never sent one.
    assert.equal(r.catalogImageInput('nim', 'nvidia/nemotron-3-ultra-550b-a55b'), false)
    assert.equal(r.catalogImageInput('nim', 'nvidia/nemotron-3.5-super-vl-120b-a12b'), true)
    // NIM's word stays NIM's: another provider still reads the hosts' own rows.
    assert.equal(r.catalogImageInput('openrouter', 'nvidia/nemotron-3.5-bolt-e4b'), false)
  } finally {
    r.resetCatalogForTests(r.deriveTable(PAYLOAD, Date.now()))
  }
})

test('the catalog\'s models each have checked facts, and every vendor a section', () => {
  for (const model of r.ALL_NIM_MODELS) {
    assert.equal(typeof model.reasoning, 'boolean', model.id)
    assert.equal(r.nimVendorSection(model.id), model.provider, model.id)
  }
})
