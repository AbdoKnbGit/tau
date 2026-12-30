import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadMcpRuntime } from './helpers/mcp-built-runtime.mjs'

// What models.dev decides per provider: thinking ladders on Command Code,
// Kilo, Requesty and AgentRouter; image input and windows on NIM and
// Cloudflare; the OpenAI catalog's vision flag; Copilot's vision header; the
// MiMo and AgentRouter live lists; deprecated direct-provider rows. And that
// none of it reaches another provider. Every mutable store is redirected
// before the bundle is imported.
const fixture = mkdtempSync(join(tmpdir(), 'tau-models-dev-ladders-'))
Object.assign(process.env, {
  HOME: fixture,
  USERPROFILE: fixture,
  LOCALAPPDATA: fixture,
  XDG_CACHE_HOME: fixture,
  CLAUDE_CONFIG_DIR: fixture,
  DISABLE_TELEMETRY: '1',
  TAU_COMPAT_THINKING_STORE: join(fixture, 'compat-thinking.json'),
  TAU_COMMANDCODE_THINKING_STORE: join(fixture, 'commandcode-thinking.json'),
  TAU_DIRECT_MODEL_CATALOG_STORE: join(fixture, 'direct-models.json'),
  TAU_DISABLE_DIRECT_MODEL_CATALOG: '1',
})
for (const key of ['CLAUDEX_DISABLE_MODEL_PRICING', 'GLM_BASE_URL', 'MOONSHOT_BASE_URL', 'MINIMAX_BASE_URL']) delete process.env[key]
globalThis.fetch = async url => { throw new Error(`offline test: ${url}`) }

const r = await loadMcpRuntime({
  paths: [
    'src/utils/modelPricingCatalog.ts', 'src/utils/model/compatEffort.ts', 'src/utils/model/commandCodeThinking.ts',
    'src/utils/model/catalogVision.ts', 'src/utils/model/contextWindows.ts', 'src/utils/model/openaiGptModels.ts',
    'src/lanes/openai-compat/transformers/index.ts', 'src/utils/model/mimoCatalog.ts',
    'src/utils/model/directProviderCatalog.ts', 'src/utils/model/directProviderThinking.ts',
  ],
  exports: [
    'deriveTable', 'resetCatalogForTests', 'lookupCatalogImageInputAnyHost', 'lookupCatalogContextWindowAnyHost',
    'compatEffortLevels', 'getCompatRequestEffort', 'setCompatEffort', 'commandCodeEffortLevelsForModel',
    'catalogImageInput', 'getProviderCatalogContextWindow', 'openAICatalogImageInput', 'getTransformer',
    'getMimoModelMeta', 'deriveDirectCatalog', 'directProviderModels', 'getDirectModelMeta', 'directEffortLevels',
  ],
})

const effort = (...values) => [{ type: 'effort', values }]
const toggle = { type: 'toggle' }
// One host per row, named after the model, so fixtures never overwrite each other.
const sees = (n, id) => Object.fromEntries(
  Array.from({ length: n }, (_, i) => [`yes-${i}-${id}`, { models: { [id]: { modalities: { input: ['text', 'image'] } } } }]))
const blind = (n, id) => Object.fromEntries(
  Array.from({ length: n }, (_, i) => [`no-${i}-${id}`, { models: { [id]: { modalities: { input: ['text'] } } } }]))
const sized = (windows, id) => Object.fromEntries(
  windows.map((context, i) => [`size-${i}-${id}`, { models: { [id]: { limit: { context } } } }]))

const PAYLOAD = {
  commandcode: { models: {
    'gpt-6.1-sol': { reasoning: true, reasoning_options: effort('low', 'medium', 'high', 'xhigh', 'max') },
    'gpt-5.6-luna': { reasoning: true, reasoning_options: effort('low', 'medium', 'high', 'xhigh', 'max') },
    'gpt-5.4': { reasoning: true, reasoning_options: effort('none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max') },
    'claude-opus-4-8': { reasoning: true, reasoning_options: effort('low', 'medium', 'high', 'xhigh', 'max') },
    'deepseek/deepseek-v4-flash': { reasoning: true, reasoning_options: [toggle, ...effort('low', 'high', 'max')] },
    'MiniMaxAI/MiniMax-M3': { reasoning: true, reasoning_options: [toggle] },
    'google/gemini-4-argon': { reasoning: true, reasoning_options: effort('low', 'medium', 'high') },
    'claude-haiku-4-5-20251001': { reasoning: true },
  } },
  kilo: { models: {
    'thinkingmachines/inkling-2-small': { reasoning: true, reasoning_options: effort('minimal', 'low', 'medium', 'high', 'max') },
    'openai/gpt-6.1-sol': { reasoning: true, reasoning_options: effort('low', 'medium', 'high', 'xhigh', 'max') },
    'meituan/longcat-2.5': { reasoning: true, reasoning_options: [toggle] },
    'minimax/minimax-m3': { reasoning: true, reasoning_options: effort('low', 'medium', 'high', 'adaptive') },
    'openai/o3': { reasoning: true, reasoning_options: effort('high') },
    'anthropic/claude-opus-4.1': { reasoning: true, reasoning_options: [toggle, ...effort('high')] },
  } },
  // Requesty's block states one ladder for every model, GPT Pro and chat ones included.
  requesty: { models: {
    'gpt-6.1-sol': { reasoning: true, reasoning_options: effort('none', 'low', 'medium', 'high', 'max') },
    'claude-opus-5': { reasoning: true, reasoning_options: effort('none', 'low', 'medium', 'high', 'max') },
    'gpt-5.4-pro': { reasoning: true, reasoning_options: effort('none', 'low', 'medium', 'high', 'max') },
    'gpt-5.3-chat-latest': { reasoning: true, reasoning_options: effort('none', 'low', 'medium', 'high', 'max') },
  } },
  agentrouter: { models: {
    'glm-5.3': { reasoning: true, reasoning_options: effort('low', 'high', 'max') },
    'claude-opus-4-8': { reasoning: true, reasoning_options: effort('low', 'medium', 'high', 'xhigh', 'max') },
  } },
  // Hosts name these under their own vendor prefix, and a few disagree.
  ...sees(61, 'vendor-a/kimi-k2.6'),
  ...blind(5, 'vendor-b/kimi-k2.6'),
  ...sees(4, 'vendor-a/glm-5.3'),
  ...blind(40, 'vendor-b/glm-5.3'),
  ...sized([8192, 8192, 8192, 8192], 'google/gemma-2-27b-it'),
  ...sized([1_000_000, 1_000_000, 1_048_576], 'deepseek-ai/deepseek-v4-pro'),
  xiaomi: { models: {
    'mimo-v2.6-pro-ultraspeed': { modalities: { input: ['text', 'image'] }, limit: { context: 1_048_576, output: 131_072 } },
  } },
}
r.resetCatalogForTests(r.deriveTable(PAYLOAD, Date.now()))

test('the table keeps thinking options for every effort host and names them', () => {
  const table = r.deriveTable(PAYLOAD, Date.now())
  assert.deepEqual(table.effortHosts, ['fireworks-ai', 'togetherai', 'commandcode', 'kilo', 'requesty', 'agentrouter'])
  assert.deepEqual(Object.keys(table.efforts).sort(), ['agentrouter', 'commandcode', 'kilo', 'requesty'])
})

test('Kilo, Requesty and AgentRouter add the levels models.dev states to their id rules', () => {
  const levels = (provider, model) => [...r.compatEffortLevels(provider, model)]
  assert.deepEqual(levels('kilocode', 'thinkingmachines/inkling-2-small'), ['minimal', 'low', 'medium', 'high', 'max'])
  assert.deepEqual(levels('kilocode', 'openai/gpt-6.1-sol'), ['low', 'medium', 'high', 'xhigh', 'max'])
  // A bare toggle is Off / On; `adaptive` means nothing to these gateways.
  assert.deepEqual(levels('kilocode', 'meituan/longcat-2.5'), ['none', 'on'])
  assert.deepEqual(levels('kilocode', 'minimax/minimax-m3'), ['low', 'medium', 'high'])
  // Rows models.dev does not describe keep the id rules.
  assert.deepEqual(levels('kilocode', 'anthropic/claude-sonnet-4.5'), ['low', 'medium', 'high'])
  assert.deepEqual(levels('kilocode', 'mistralai/mistral-small'), [])
  // Requesty keys its rows without the vendor; an OpenAI model gains only
  // what OpenAI's own rules allow it.
  assert.deepEqual(levels('requesty', 'openai/gpt-6.1-sol'), ['low', 'medium', 'high', 'max'])
  assert.deepEqual(levels('requesty', 'openai/gpt-5.4-pro'), ['medium', 'high'])
  assert.deepEqual(levels('requesty', 'openai/gpt-5.3-chat-latest'), [])
  assert.deepEqual(levels('requesty', 'anthropic/claude-opus-5'), ['none', 'low', 'medium', 'high', 'max'])
  assert.deepEqual(levels('requesty', 'google/gemini-9'), [])
  assert.deepEqual(levels('agentrouter', 'glm-5.3'), ['low', 'medium', 'high', 'max'])
  assert.deepEqual(levels('agentrouter', 'claude-opus-4-8'), ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(levels('agentrouter', 'glm-5.1'), ['low', 'medium', 'high'])
  assert.deepEqual(levels('agentrouter', 'deepseek-v3.1'), [])
})

test('a level the id rules offered is never taken away', () => {
  assert.deepEqual([...r.compatEffortLevels('kilocode', 'openai/o3')], ['low', 'medium', 'high'])
  assert.deepEqual([...r.compatEffortLevels('kilocode', 'anthropic/claude-opus-4.1')], ['none', 'low', 'medium', 'high'])
})

test('a ladder stays what it was for the rest of the session when the table changes', () => {
  assert.deepEqual([...r.compatEffortLevels('agentrouter', 'glm-5.3')], ['low', 'medium', 'high', 'max'])
  r.resetCatalogForTests(r.deriveTable({ agentrouter: { models: { 'glm-5.3': { reasoning: true, reasoning_options: effort('xhigh') } } } }, Date.now()))
  assert.deepEqual([...r.compatEffortLevels('agentrouter', 'glm-5.3')], ['low', 'medium', 'high', 'max'])
  r.resetCatalogForTests(r.deriveTable(PAYLOAD, Date.now()))
})

test('On goes out as medium, the level that turns a toggle on', () => {
  r.setCompatEffort('kilocode', 'meituan/longcat-2.5', 'on')
  assert.equal(r.getCompatRequestEffort('kilocode', 'meituan/longcat-2.5'), 'medium')
  r.setCompatEffort('kilocode', 'meituan/longcat-2.5', 'none')
  assert.equal(r.getCompatRequestEffort('kilocode', 'meituan/longcat-2.5'), 'none')
})

test('Command Code adds the stated levels to its table, and keeps every level the table offered', () => {
  const levels = model => [...r.commandCodeEffortLevelsForModel(model)]
  assert.deepEqual(levels('gpt-6.1-sol'), ['default', 'low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(levels('gpt-5.6-luna'), ['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  // models.dev states max for GPT-5.4; OpenAI's rules stop at xhigh there.
  assert.deepEqual(levels('gpt-5.4'), ['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(levels('claude-opus-4-8'), ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'])
  assert.deepEqual(levels('deepseek/deepseek-v4-flash'), ['default', 'none', 'low', 'medium', 'high', 'max'])
  assert.deepEqual(levels('MiniMaxAI/MiniMax-M3'), ['default', 'none', 'low', 'medium', 'high'])
  // A model the table never knew gets its whole ladder from models.dev.
  assert.deepEqual(levels('google/gemini-4-argon'), ['default', 'low', 'medium', 'high'])
  // Reasons without stated options, or not on models.dev: the table as before.
  assert.deepEqual(levels('claude-haiku-4-5-20251001'), ['default', 'none', 'low', 'medium', 'high'])
  assert.deepEqual(levels('moonshotai/Kimi-K3'), ['default', 'low', 'high', 'max'])
  assert.deepEqual(levels('stealth/unknown-model'), ['default'])
})

test('NIM and Cloudflare accept a strong majority for image input; other providers need every host', () => {
  for (const provider of ['nim', 'cloudflare']) {
    assert.equal(r.catalogImageInput(provider, 'moonshotai/kimi-k2.6'), true)
    assert.equal(r.catalogImageInput(provider, 'z-ai/glm-5.3'), undefined)
  }
  for (const provider of ['agentrouter', 'groq', 'modelrouter', 'vercel']) {
    assert.equal(r.catalogImageInput(provider, 'moonshotai/kimi-k2.6'), undefined)
  }
  assert.equal(r.lookupCatalogImageInputAnyHost(['moonshotai/kimi-k2.6']), undefined)
  assert.equal(r.lookupCatalogImageInputAnyHost(['moonshotai/kimi-k2.6'], { majority: true }), true)
})

test('NIM and Cloudflare borrow a smaller window from other hosts, never a larger one', () => {
  assert.equal(r.getProviderCatalogContextWindow('google/gemma-2-27b-it', 'nim'), 8192)
  assert.equal(r.getProviderCatalogContextWindow('@cf/google/gemma-2-27b-it', 'cloudflare'), 8192)
  assert.equal(r.getProviderCatalogContextWindow('deepseek-ai/deepseek-v4-pro', 'nim'), undefined)
  assert.equal(r.getProviderCatalogContextWindow('google/gemma-2-27b-it', 'agentrouter'), undefined)
  assert.equal(r.getProviderCatalogContextWindow('google/gemma-2-27b-it', 'groq'), undefined)
  assert.equal(r.lookupCatalogContextWindowAnyHost(['google/gemma-2-27b-it'], 200_000), 8192)
  assert.equal(r.lookupCatalogContextWindowAnyHost(['deepseek-ai/deepseek-v4-pro'], 200_000), undefined)
})

test('the OpenAI catalog flags its rows as taking images, GPT-6.2 and 6.3 included', () => {
  for (const id of ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6-sol', 'openai/gpt-5.6-luna']) {
    assert.equal(r.openAICatalogImageInput(id), true)
    assert.equal(r.catalogImageInput('openai', id), true)
  }
  assert.equal(r.openAICatalogImageInput('gpt-5.5'), undefined)
})

test('Copilot flags a request that carries an image, and only that request', () => {
  const copilot = r.getTransformer('copilot')
  const image = { messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] }] }
  const text = { messages: [{ role: 'user', content: 'hi' }, { role: 'user', content: [{ type: 'text', text: 'x' }] }] }
  assert.equal(copilot.buildHeaders('k', { model: 'gpt-6.1-sol', body: image })['Copilot-Vision-Request'], 'true')
  assert.equal(copilot.buildHeaders('k', { model: 'gpt-6.1-sol', body: text })['Copilot-Vision-Request'], undefined)
  assert.equal(copilot.buildHeaders('k', { model: 'gpt-6.1-sol' })['Copilot-Vision-Request'], undefined)
  // Every other provider's headers ignore the body.
  for (const provider of ['openrouter', 'cloudflare', 'fireworks', 'lxd', 'opencode', 'mimo']) {
    const transformer = r.getTransformer(provider)
    if (!transformer.buildHeaders) continue
    assert.deepEqual(
      JSON.stringify(transformer.buildHeaders('k', { model: 'm', sessionId: 's', body: image })).replace(/[0-9a-f-]{36}/g, '<id>'),
      JSON.stringify(transformer.buildHeaders('k', { model: 'm', sessionId: 's' })).replace(/[0-9a-f-]{36}/g, '<id>'),
      provider)
  }
})

test('AgentRouter lists its live models and keeps the curated list for when that fails', () => {
  const agentrouter = r.getTransformer('agentrouter')
  assert.equal(agentrouter.preferLiveModelCatalog(), true)
  assert.equal(agentrouter.staticCatalog().length, 4)
  const kept = agentrouter.filterModelCatalog([
    { id: 'claude-opus-5' }, { id: 'glm-5.3' }, { id: 'text-embedding-3-small' }, { id: 'gpt-image-2' },
  ])
  assert.deepEqual(kept.map(model => model.id), ['claude-opus-5', 'glm-5.3'])
})

test('MiMo lists its live models, sizing a new one from models.dev', () => {
  const mimo = r.getTransformer('mimo')
  assert.equal(mimo.preferLiveModelCatalog(), true)
  const ids = mimo.filterModelCatalog([
    { id: 'mimo-v2.6-pro' }, { id: 'mimo-v2.6-pro-ultraspeed' }, { id: 'mimo-v2.5-tts' },
  ]).map(model => model.id)
  assert.ok(ids.includes('mimo-v2.6-pro-ultraspeed'))
  assert.ok(ids.includes('mimo-v2.6-flash'))
  assert.ok(!ids.includes('mimo-v2.5-tts'))
  const meta = r.getMimoModelMeta('mimo-v2.6-pro-ultraspeed')
  assert.equal(meta.vision, true)
  assert.equal(meta.contextWindow, 1_048_576)
})

test('deprecated direct rows keep their data where the provider still serves them', () => {
  const catalog = r.deriveDirectCatalog({
    moonshotai: { models: {
      'kimi-k2.6': { status: 'deprecated', reasoning: true, reasoning_options: [toggle], limit: { context: 262_144, output: 262_144 }, modalities: { input: ['text', 'image'], output: ['text'] } },
      'kimi-k3': { reasoning: true, reasoning_options: effort('low', 'high', 'max'), limit: { context: 1_048_576, output: 1_048_576 }, modalities: { input: ['text', 'image'], output: ['text'] } },
    } },
    deepseek: { models: {
      'deepseek-v4-flash': { status: 'deprecated', reasoning: true, limit: { context: 1_048_576, output: 393_216 }, modalities: { input: ['text', 'image'], output: ['text'] } },
      'deepseek-flash': { reasoning: true, limit: { context: 1_048_576, output: 393_216 }, modalities: { input: ['text', 'image'], output: ['text'] } },
    } },
  })
  assert.equal(catalog.moonshotai['kimi-k2.6'].deprecated, true)
  assert.equal(catalog.moonshotai['kimi-k3'].deprecated, undefined)
  // Install it as a refresh would, then read it back through the catalog.
  writeFileSync(process.env.TAU_DIRECT_MODEL_CATALOG_STORE, JSON.stringify({ version: 1, fetchedAt: Date.now(), catalog }))
  assert.equal(r.getDirectModelMeta('moonshot', 'kimi-k2.6').contextWindow, 262_144)
  assert.deepEqual([...r.directEffortLevels('moonshot', 'kimi-k2.6')], ['off', 'on'])
  assert.deepEqual(r.directProviderModels('moonshot').map(model => model.id), ['kimi-k3'])
  // DeepSeek's deprecated ids are legacy aliases with their own handling.
  assert.equal(r.getDirectModelMeta('deepseek', 'deepseek-v4-flash'), undefined)
  assert.equal(r.getDirectModelMeta('deepseek', 'deepseek-flash').vision, true)
})
