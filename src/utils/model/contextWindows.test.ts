/**
 * Context-window resolution tests.
 *
 * Run: bun run src/utils/model/contextWindows.test.ts
 */

import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// The durable store reads <config>/cache/model-context-windows.json. Point it
// at an empty directory so a developer's own observations cannot decide these
// results; set before the modules below first resolve the path.
const configDir = mkdtempSync(join(tmpdir(), 'tau-context-windows-'))
const previousConfigDir = process.env.CLAUDE_CONFIG_DIR
process.env.CLAUDE_CONFIG_DIR = configDir
const previousOpencodeCache = process.env.TAU_OPENCODE_MODELS_DEV_CACHE
process.env.TAU_OPENCODE_MODELS_DEV_CACHE = join(configDir, 'opencode-models-dev.json')

const { deriveTable, resetCatalogForTests } = await import('../modelPricingCatalog.js')
const { getProviderCatalogContextWindow, recordProviderModelContextWindows } =
  await import('./contextWindows.js')

let passed = 0
let failed = 0

function test(name: string, fn: () => void): void {
  try {
    fn()
    passed++
    console.log(`  ok  ${name}`)
  } catch (error: any) {
    failed++
    console.log(`  FAIL ${name}: ${error?.message ?? String(error)}`)
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

// Shaped like models.dev's api.json and trimmed to what these cases need. The
// numbers are the published ones as of September 2026.
const PAYLOAD = {
  'github-copilot': {
    models: {
      'gpt-4.1': { limit: { context: 128_000, input: 128_000, output: 16_384 } },
      'claude-opus-4.7': { limit: { context: 200_000, input: 168_000, output: 32_000 } },
      'gpt-5-mini': { limit: { context: 264_000, input: 128_000, output: 64_000 } },
    },
  },
  opencode: {
    models: {
      'claude-fable-5-1': { limit: { context: 1_000_000, output: 128_000 } },
      'gemini-3.8-flash': { limit: { context: 1_048_576, output: 65_536 } },
    },
  },
  openrouter: {
    models: {
      'openai/gpt-5': { limit: { context: 400_000, input: 272_000, output: 128_000 } },
    },
  },
  openai: {
    models: {
      'gpt-6.1-sol': { limit: { context: 1_050_000, input: 922_000, output: 128_000 } },
      'gpt-6.1-terra': { limit: { context: 1_050_000, input: 922_000, output: 128_000 } },
      'gpt-5.5': { limit: { context: 1_050_000, input: 922_000, output: 128_000 } },
    },
  },
  anthropic: {
    models: {
      'claude-sonnet-4-5': { limit: { context: 1_000_000, output: 64_000 } },
    },
  },
}

/** Install a current catalogue, so no lookup here can start a download. */
function useCatalogue(payload: unknown): void {
  resetCatalogForTests(deriveTable(payload, Date.now()))
}

console.log('context windows:')

test('GPT-6.1 Sol has its input ceiling before a catalog or picker is loaded', () => {
  useCatalogue({})
  assert(getProviderCatalogContextWindow('gpt-6.1-sol', 'openai') === 922_000,
    'expected the 922K OpenAI input ceiling without a catalog')
  assert(getProviderCatalogContextWindow('gpt-6.1-sol', 'openrouter') === undefined,
    'OpenAI fallback must not change another host')
})

test('GPT-6.1 Sol stays within the input limit after /models records its total window', () => {
  recordProviderModelContextWindows('openai', [
    { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', contextWindow: 1_050_000 },
  ])
  for (const catalog of [{}, PAYLOAD]) {
    useCatalogue(catalog)
    for (const model of ['gpt-6.1-sol', 'openai/gpt-6.1-sol', 'gpt-6.1-sol-xhigh']) {
      assert(getProviderCatalogContextWindow(model, 'openai') === 922_000,
        `expected 922K input ceiling for ${model}`)
    }
  }
})

test('GPT-6.1 Terra has its input ceiling with a missing or stale catalog', () => {
  for (const catalog of [{}, { openai: { models: { 'gpt-6.1-sol': PAYLOAD.openai.models['gpt-6.1-sol'] } } }]) {
    useCatalogue(catalog)
    assert(getProviderCatalogContextWindow('gpt-6.1-terra', 'openai') === 922_000,
      'expected the 922K Terra input ceiling before the catalog refreshes')
    assert(getProviderCatalogContextWindow('gpt-6.1-terra', 'openrouter') === undefined,
      'Terra OpenAI fallback must not change another host')
    assert(getProviderCatalogContextWindow('gpt-6.1-terra-preview', 'openai') === undefined,
      'an unknown Terra variant must not inherit the pinned window')
  }
})

test('GPT-6.1 Terra keeps output headroom after the picker records its total window', () => {
  recordProviderModelContextWindows('openai', [
    { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', contextWindow: 1_050_000 },
  ])
  for (const catalog of [{}, PAYLOAD]) {
    useCatalogue(catalog)
    for (const model of ['gpt-6.1-terra', 'openai/gpt-6.1-terra', 'gpt-6.1-terra-xhigh', 'gpt-6.1-terra::effort=max']) {
      assert(getProviderCatalogContextWindow(model, 'openai') === 922_000,
        `expected 922K Terra input ceiling for ${model}`)
    }
  }
})

test('GPT-6.2 Sol and Astra keep the 922K input ceiling of their 1.05M window', () => {
  recordProviderModelContextWindows('openai', [
    { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', contextWindow: 1_050_000 },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', contextWindow: 1_050_000 },
  ])
  for (const catalog of [{}, PAYLOAD]) {
    useCatalogue(catalog)
    for (const model of ['gpt-6.2-sol', 'openai/gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.2-astra::effort=max']) {
      assert(getProviderCatalogContextWindow(model, 'openai') === 922_000,
        `expected 922K input ceiling for ${model}`)
    }
    assert(getProviderCatalogContextWindow('gpt-6.2-sol', 'openrouter') === undefined,
      'the OpenAI ceiling must not change another host')
    assert(getProviderCatalogContextWindow('gpt-6.2-sol-preview', 'openai') === undefined,
      'an unknown 6.2 variant must not inherit the pinned window')
  }
})

test('GPT-6.3 Astra keeps the 922K input ceiling of its 1.05M window', () => {
  for (const catalog of [{}, PAYLOAD]) {
    useCatalogue(catalog)
    for (const model of ['gpt-6.3-astra', 'openai/gpt-6.3-astra', 'gpt-6.3-astra::effort=max']) {
      assert(getProviderCatalogContextWindow(model, 'openai') === 922_000,
        `expected 922K input ceiling for ${model} before /models records it`)
    }
  }
  recordProviderModelContextWindows('openai', [
    { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 1_050_000 },
  ])
  for (const catalog of [{}, PAYLOAD]) {
    useCatalogue(catalog)
    assert(getProviderCatalogContextWindow('gpt-6.3-astra', 'openai') === 922_000,
      'the recorded 1.05M total must still plan at the 922K ceiling')
    assert(getProviderCatalogContextWindow('gpt-6.3-astra', 'openrouter') === undefined,
      'the OpenAI ceiling must not change another host')
    assert(getProviderCatalogContextWindow('gpt-6.3-astra-preview', 'openai') === undefined,
      'an unknown 6.3 variant must not inherit the pinned window')
  }
})

test('OpenCode Zen claude-fable-5-1 gets its real 1M window, not the 200K default', () => {
  useCatalogue(PAYLOAD)
  const window = getProviderCatalogContextWindow('claude-fable-5-1', 'opencode')
  assert(window === 1_000_000, `expected 1M, got ${window}`)
})

test("Copilot gpt-4.1 gets the 128K Copilot serves, not OpenAI's 1M", () => {
  useCatalogue(PAYLOAD)
  const window = getProviderCatalogContextWindow('gpt-4.1', 'copilot')
  assert(window === 128_000, `expected 128K, got ${window}`)
})

test("the same id on OpenAI keeps OpenAI's own window", () => {
  useCatalogue(PAYLOAD)
  const window = getProviderCatalogContextWindow('gpt-4.1', 'openai')
  assert(window === 1_000_000, `expected 1M, got ${window}`)
})

test('a host that enforces a prompt ceiling reports the ceiling', () => {
  useCatalogue(PAYLOAD)
  const window = getProviderCatalogContextWindow('claude-opus-4.7', 'copilot')
  assert(window === 168_000, `expected 168K, got ${window}`)
})

test('picker variant suffixes resolve to the catalogued id', () => {
  useCatalogue(PAYLOAD)
  const window = getProviderCatalogContextWindow('gemini-3.8-flash-high', 'opencode')
  assert(window === 1_048_576, `expected 1,048,576, got ${window}`)
})

test("the provider's own catalogue still outranks models.dev", () => {
  useCatalogue(PAYLOAD)
  recordProviderModelContextWindows('copilot', [
    { id: 'gpt-5-mini', name: 'GPT-5 mini', contextWindow: 120_000 },
  ])
  const window = getProviderCatalogContextWindow('gpt-5-mini', 'copilot')
  assert(window === 120_000, `expected the live 120K, got ${window}`)
})

test("a provider's whole-window figure is held to the host's prompt ceiling", () => {
  // OpenRouter's own catalogue states gpt-5's whole 400K, but OpenAI rejects
  // a prompt past 272K. Sizing compaction by 400K would let one fail.
  useCatalogue(PAYLOAD)
  recordProviderModelContextWindows('openrouter', [
    { id: 'openai/gpt-5', name: 'GPT-5', contextWindow: 400_000 },
  ])
  const window = getProviderCatalogContextWindow('openai/gpt-5', 'openrouter')
  assert(window === 272_000, `expected the 272K ceiling, got ${window}`)
})

test("a provider's figure already under the ceiling is kept as it is", () => {
  // A backend may serve less than the model allows elsewhere.
  useCatalogue(PAYLOAD)
  recordProviderModelContextWindows('openai', [
    { id: 'gpt-5.5', name: 'GPT-5.5', contextWindow: 272_000 },
  ])
  const window = getProviderCatalogContextWindow('gpt-5.5', 'openai')
  assert(window === 272_000, `expected the provider's 272K, got ${window}`)
})

test("Anthropic's own platforms never take a window from models.dev", () => {
  // models.dev lists Sonnet 4.5 at 1M, which on Anthropic's API needs a beta
  // the session may not send. That decision belongs to getContextWindowForModel.
  useCatalogue(PAYLOAD)
  const window = getProviderCatalogContextWindow('claude-sonnet-4-5', 'firstParty')
  assert(window === undefined, `expected no catalogue answer, got ${window}`)
})

test('a host models.dev does not list still resolves from the static tables', () => {
  useCatalogue(PAYLOAD)
  const window = getProviderCatalogContextWindow('gemini-3.8-flash-high', 'antigravity')
  assert(window === 1_048_576, `expected the Gemini 3 family window, got ${window}`)
})

test('Argon resolves its full context before the picker or remote catalog is loaded', () => {
  useCatalogue({})
  for (const level of ['low', 'medium', 'high']) {
    const id = `gemini-4-argon-${level}`
    for (const model of [id, `models/${id}`, `antigravity-${id}`, id.toUpperCase()]) {
      assert(getProviderCatalogContextWindow(model, 'antigravity') === 1_048_576,
        `${model} must have the 1,048,576-token window`)
    }
  }
  assert(getProviderCatalogContextWindow('gemini-4-unknown', 'antigravity') === undefined,
    'Argon context must not invent limits for unrelated Gemini 4 models')
})

test('Neon, Carbon, Hydrogen and Helium resolve their full context on Antigravity only', () => {
  useCatalogue({})
  // XHigh is Neon's, Hydrogen's and Helium's alone. Helium's ids have no "4".
  for (const [family, levels] of [
    ['gemini-4-neon', ['low', 'medium', 'high', 'xhigh']],
    ['gemini-4-carbon', ['low', 'medium', 'high']],
    ['gemini-4-hydrogen', ['low', 'medium', 'high', 'xhigh']],
    ['gemini-helium', ['low', 'medium', 'high', 'xhigh']],
  ] as const) {
    for (const level of levels) {
      const id = `${family}-${level}`
      for (const model of [id, `models/${id}`, `antigravity-${id}`, id.toUpperCase()]) {
        assert(getProviderCatalogContextWindow(model, 'antigravity') === 1_048_576,
          `${model} must have the 1,048,576-token window`)
      }
      // Scoped to Antigravity: every other host resolves these ids as before.
      for (const provider of ['gemini', 'openrouter', 'opencode'] as const) {
        assert(getProviderCatalogContextWindow(id, provider) === undefined,
          `${provider}/${id} took Antigravity's window`)
      }
    }
    const notRows = [family, `${family}-max`, `${family}-minimal`, `google/${family}`,
      ...((levels as readonly string[]).includes('xhigh') ? [] : [`${family}-xhigh`])]
    for (const model of notRows) {
      assert(getProviderCatalogContextWindow(model, 'antigravity') === undefined,
        `${model} is not an Antigravity row and must not take its window`)
    }
  }
})

test("a local build's window answers only for a local runtime", () => {
  useCatalogue({})
  assert(getProviderCatalogContextWindow('mistral:7b', 'ollama') === 32_768, 'Ollama keeps its Mistral 7B build')
  assert(getProviderCatalogContextWindow('llama3', 'lmstudio') === 8_192, 'LM Studio keeps its Llama 3 build')
  // A hosted provider that does not describe a model leaves it to the default
  // window, whatever family its name starts with.
  for (const [model, provider] of [['mistral-large-4', 'requesty'], ['llama3-70b-instruct', 'vercel'], ['mixtral-8x22b', 'groq']] as const) {
    const window = getProviderCatalogContextWindow(model, provider)
    assert(window === undefined, `${provider}/${model} took a local build's window: ${window}`)
  }
  assert(getProviderCatalogContextWindow('mistral:7b') === 32_768, 'a lookup with no provider is unchanged')
})

test('with no catalogue entry an unknown model stays unknown', () => {
  useCatalogue({})
  const window = getProviderCatalogContextWindow('claude-fable-5-1', 'opencode')
  assert(window === undefined, `expected no answer, got ${window}`)
})

if (previousConfigDir === undefined) {
  delete process.env.CLAUDE_CONFIG_DIR
} else {
  process.env.CLAUDE_CONFIG_DIR = previousConfigDir
}
if (previousOpencodeCache === undefined) {
  delete process.env.TAU_OPENCODE_MODELS_DEV_CACHE
} else {
  process.env.TAU_OPENCODE_MODELS_DEV_CACHE = previousOpencodeCache
}
rmSync(configDir, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
