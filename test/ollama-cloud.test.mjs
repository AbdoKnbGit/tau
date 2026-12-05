import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadMcpRuntime } from './helpers/mcp-built-runtime.mjs'

// Ollama Cloud: the models ollama.com serves today with the windows, image
// input, thinking levels and prices Ollama states for them, scoped to `:cloud`
// models so a model on the user's machine and every other provider keep what
// they had, and nothing pulled at install or launch. Every mutable store is
// redirected before the bundle is imported, and the network is refused.
const fixture = mkdtempSync(join(tmpdir(), 'tau-ollama-cloud-'))
Object.assign(process.env, {
  HOME: fixture,
  USERPROFILE: fixture,
  LOCALAPPDATA: fixture,
  XDG_CACHE_HOME: fixture,
  CLAUDE_CONFIG_DIR: fixture,
  DISABLE_TELEMETRY: '1',
  CLAUDE_CODE_USE_OLLAMA: '1',
  TAU_COMPAT_THINKING_STORE: join(fixture, 'compat-thinking.json'),
})
for (const key of ['CLAUDEX_DISABLE_MODEL_PRICING', 'OLLAMA_API_KEY', 'OLLAMA_BASE_URL', 'OLLAMA_NO_CLOUD', 'CLAUDE_CODE_EFFORT_LEVEL']) delete process.env[key]
globalThis.fetch = async url => { throw new Error(`offline test: ${url}`) }

const r = await loadMcpRuntime({
  paths: [
    'src/utils/modelPricingCatalog.ts', 'src/utils/model/compatEffort.ts', 'src/utils/model/catalogVision.ts',
    'src/utils/model/contextWindows.ts', 'src/utils/model/ollamaCloudCatalog.ts', 'src/utils/context.ts',
    'src/lanes/shared/vision_capability.ts', 'src/utils/model/providerEffort.ts', 'src/utils/modelCost.ts',
    'src/services/localSpeed/localSpeedStats.ts',
  ],
  exports: [
    'deriveTable', 'resetCatalogForTests', 'compatEffortLevels', 'catalogImageInput', 'modelAcceptsImages',
    'getProviderCatalogContextWindow', 'getContextWindowForModel', 'getProviderEffort', 'getModelCosts',
    'CHECKED_MODELS', 'ollamaCloudModelName', 'ollamaCloudAlias', 'ollamaCloudThink', 'ollamaCloudCosts',
    'isOllamaCloudOffPeak', 'toLocalSpeedSample',
  ],
})

// models.dev's Ollama Cloud rows key models by the name ollama.com serves.
const PAYLOAD = {
  'ollama-cloud': { models: {
    'brand-new:70b': {
      limit: { context: 524_288, output: 65_536 }, modalities: { input: ['text', 'image'], output: ['text'] },
      cost: { input: 0.5, output: 2, cache_read: 0.05 },
    },
  } },
  // Another host's row for the same name never answers for Ollama Cloud.
  openrouter: { models: { 'brand-new:70b': { limit: { context: 8_192 } } } },
}
r.resetCatalogForTests(r.deriveTable(PAYLOAD, Date.now()))

test('names: the Ollama app\'s alias and the name ollama.com serves', () => {
  assert.equal(r.ollamaCloudModelName('kimi-k3:cloud'), 'kimi-k3')
  assert.equal(r.ollamaCloudModelName('gpt-oss:120b-cloud'), 'gpt-oss:120b')
  // An alias the Ollama app keeps for a tagged model is that model.
  assert.equal(r.ollamaCloudModelName('gemma4:cloud'), 'gemma4:31b')
  assert.equal(r.ollamaCloudAlias('deepseek-v4-pro:0813'), 'deepseek-v4-pro:0813-cloud')
  assert.equal(r.ollamaCloudAlias('glm-5.4'), 'glm-5.4:cloud')
})

test('windows are the ones Ollama states, never a name table\'s', () => {
  const window = model => r.getProviderCatalogContextWindow(model, 'ollama')
  // The local `mistral` entry used to read this as a 32K Mistral 7B build.
  assert.equal(window('mistral-large-4:cloud'), 1_048_576)
  // 200K used to be planned for a model that takes 131K.
  assert.equal(window('gpt-oss:120b-cloud'), 131_072)
  assert.equal(window('glm-5.4:cloud'), 1_048_576)
  assert.equal(window('kimi-k2.6:cloud'), 262_144)
  assert.equal(window('minimax-m3:cloud'), 512_000)
  // A model released since: models.dev's Ollama Cloud row, by its served name.
  assert.equal(window('brand-new:70b-cloud'), 524_288)
  // The session window the context bar and auto-compact use.
  assert.equal(r.getContextWindowForModel('mistral-large-4:cloud'), 1_048_576)
  assert.equal(r.getContextWindowForModel('gpt-oss:20b-cloud'), 131_072)
})

test('a model on this machine and every other provider keep their windows', () => {
  // Ollama on this machine still reads its local tables.
  assert.equal(r.getProviderCatalogContextWindow('mistral:7b', 'ollama'), 32_768)
  assert.equal(r.getProviderCatalogContextWindow('llama3:8b', 'ollama'), 8_192)
  // The same names elsewhere answer as they did.
  assert.equal(r.getProviderCatalogContextWindow('brand-new:70b', 'openrouter'), 8_192)
  assert.equal(r.getProviderCatalogContextWindow('glm-5.1', 'glm'), 200_000)
})

test('image input: what Ollama states, for cloud models only', () => {
  assert.equal(r.catalogImageInput('ollama', 'kimi-k3:cloud'), true)
  assert.equal(r.catalogImageInput('ollama', 'gpt-oss:120b-cloud'), false)
  assert.equal(r.catalogImageInput('ollama', 'nemotron-3-ultra:cloud'), false)
  assert.equal(r.catalogImageInput('ollama', 'brand-new:70b-cloud'), true)
  assert.equal(r.modelAcceptsImages('ollama', 'glm-5.4:cloud'), true)
  // Every checked model states it.
  for (const model of r.CHECKED_MODELS) {
    assert.equal(typeof r.catalogImageInput('ollama', r.ollamaCloudAlias(model.id)), 'boolean', model.id)
  }
})

test('thinking levels are the `think` values Ollama lists for the model', () => {
  const levels = model => [...r.compatEffortLevels('ollama', model)]
  assert.deepEqual(levels('glm-5.4:cloud'), ['low', 'high', 'max'])
  assert.deepEqual(levels('kimi-k3:cloud'), ['none', 'low', 'high', 'max'])
  assert.deepEqual(levels('gpt-oss:120b-cloud'), ['low', 'medium', 'high'])
  assert.deepEqual(levels('kimi-k2.6:cloud'), ['none', 'on'])
  assert.deepEqual(levels('minimax-m3.1-flash:cloud'), ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'on'])
  // Thinks with no values listed: no control rather than a guess.
  assert.deepEqual(levels('ergo:cloud'), [])
  assert.match(r.getProviderEffort('ollama', 'ergo:cloud').label, /always on/)
  // Default names the model's own level.
  assert.equal(r.getProviderEffort('ollama', 'glm-5.4:cloud').label, 'provider default (max)')
  assert.equal(r.getProviderEffort('ollama', 'gemma4:31b-cloud').label, 'provider default (off)')
  // A model on this machine keeps /thinking and TAU_LOCAL_THINKING.
  assert.deepEqual(levels('qwen3:4b'), [])
  assert.equal(r.getProviderEffort('ollama', 'qwen3:4b').supported, false)
})

test('a level goes out as Ollama names it; a level the model does not list sends nothing', () => {
  assert.equal(r.ollamaCloudThink('glm-5.4:cloud', 'low'), 'low')
  assert.equal(r.ollamaCloudThink('kimi-k3:cloud', 'none'), false)
  assert.equal(r.ollamaCloudThink('kimi-k2.6:cloud', 'on'), true)
  // GLM 5.4 cannot turn thinking off, and has no medium.
  assert.equal(r.ollamaCloudThink('glm-5.4:cloud', 'none'), undefined)
  assert.equal(r.ollamaCloudThink('glm-5.4:cloud', 'medium'), undefined)
  assert.equal(r.ollamaCloudThink('glm-5.4:cloud', undefined), undefined)
})

test('prices: Ollama\'s published rates, off-peak where it has them, cached input apart', () => {
  // Wednesday 2026-12-02 14:00 UTC is peak; 20:00 and Saturday are off-peak.
  const peak = Date.UTC(2026, 11, 2, 14)
  const evening = Date.UTC(2026, 11, 2, 20)
  const saturday = Date.UTC(2026, 11, 5, 14)
  assert.equal(r.isOllamaCloudOffPeak(peak), false)
  assert.equal(r.isOllamaCloudOffPeak(evening), true)
  assert.equal(r.isOllamaCloudOffPeak(saturday), true)
  assert.deepEqual(r.ollamaCloudCosts('deepseek-v4.1-flash:cloud', 0, peak), {
    inputTokens: 0.3, outputTokens: 1.2, promptCacheReadTokens: 0.006, promptCacheWriteTokens: 0.3, webSearchRequests: 0,
  })
  assert.equal(r.ollamaCloudCosts('deepseek-v4.1-flash:cloud', 0, evening).inputTokens, 0.15)
  // No off-peak rate: the same price all day.
  assert.equal(r.ollamaCloudCosts('kimi-k3:cloud', 0, evening).outputTokens, 15)
  // A model released since: models.dev's Ollama Cloud row.
  assert.equal(r.ollamaCloudCosts('brand-new:70b-cloud', 0, peak).inputTokens, 0.5)
  // The session cost of a cloud turn is now priced; a model on this machine stays free.
  const usage = { input_tokens: 1_000, output_tokens: 100, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 0 }
  assert.equal(r.getModelCosts('kimi-k3:cloud', usage).inputTokens, 3)
  assert.equal(r.getModelCosts('qwen3:4b', usage), null)
  for (const model of r.CHECKED_MODELS) assert.ok(model.price, model.id)
})

test('/statistics times local models only', () => {
  const sample = model => r.toLocalSpeedSample({
    provider: 'ollama', model, querySource: 'repl_main_thread', attemptStartMs: 0, firstContentMs: 100, endMs: 1_100,
    reportedOutputTokens: 50, generatedChars: 200, nonStreaming: false,
  })
  assert.equal(sample('kimi-k3:cloud'), null)
  assert.notEqual(sample('qwen3:4b'), null)
})

test('nothing pulls Ollama models at install or launch', () => {
  const postinstall = readFileSync('scripts/postinstall.mjs', 'utf8')
  assert.doesNotMatch(postinstall, /spawnSync\(\s*'ollama'/)
  assert.doesNotMatch(postinstall, /'pull'/)
  const bundle = readFileSync('dist/tau.mjs', 'utf8')
  assert.doesNotMatch(bundle, /ollamaCloudModelsPrimedAt/)
  assert.doesNotMatch(bundle, /"ollama",\s*\["pull"/)
})
