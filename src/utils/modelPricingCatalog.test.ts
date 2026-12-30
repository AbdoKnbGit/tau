/**
 * models.dev price catalogue tests.
 *
 * Run: bun run src/utils/modelPricingCatalog.test.ts
 */

import { mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import * as os from 'os'
import { join } from 'path'
import type { CatalogTable } from './modelPricingCatalog.js'

// The table lives under <home>/.config/claude-code, and a refresh re-reads it
// from there when the copy in memory is outdated. Point home at an empty
// directory so this machine's own table cannot decide these results; set
// before the module resolves the path. Bun's homedir() on Linux and macOS does
// not follow a HOME changed from inside the script, so it is replaced as well.
const home = mkdtempSync(join(os.tmpdir(), 'tau-model-prices-'))
const previousHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
process.env.HOME = home
process.env.USERPROFILE = home
mock.module('os', () => ({ ...os, homedir: () => home }))

const {
  deriveTable,
  lookupCatalogContextWindow,
  lookupCatalogEfforts,
  lookupCatalogPrice,
  lookupCatalogPromptCeiling,
  noteMissingCatalogEfforts,
  noteMissingContextWindow,
  resetCatalogForTests,
  isLocalProvider,
  _refreshRetryDelay,
  isModelPricingDisabled,
  resolveCatalogProvider,
  rowToPrice,
} = await import('./modelPricingCatalog.js')

let passed = 0
let failed = 0

function test(name: string, fn: () => void): void {
  resetCatalogForTests(null)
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

const NOW = 1_700_000_000_000

console.log('model pricing catalogue:')

// ─── provider mapping ────────────────────────────────────────────────

test('prices a dotted provider id against a dashed catalogue id', () => {
  // models.dev lists DashScope's `qwen2.5-72b-instruct` as
  // `qwen2-5-72b-instruct`. Without the fallback the model runs unpriced.
  resetCatalogForTests({
    version: 2,
    fetchedAt: NOW,
    providers: { alibaba: { 'qwen2-5-72b-instruct': [1.4, 5.6, null, null] } },
  })
  const price = lookupCatalogPrice('alibaba', 'qwen2.5-72b-instruct')
  assert(price?.inputTokens === 1.4, 'dotted id found the dashed row')
})

test('keeps the two Alibaba regions on separate price tables', () => {
  // Beijing bills roughly a third of the international rate for the same id,
  // so borrowing one table for the other would be off by 3x.
  resetCatalogForTests({
    version: 2,
    fetchedAt: NOW,
    providers: {
      alibaba: { 'qwen3-coder-flash': [0.3, 1.5, null, null] },
      'alibaba-cn': { 'qwen3-coder-flash': [0.144, 0.574, null, null] },
    },
  })
  assert(
    lookupCatalogPrice('alibaba', 'qwen3-coder-flash')?.inputTokens === 0.3,
    'international rate',
  )
  assert(
    lookupCatalogPrice('alibaba-cn', 'qwen3-coder-flash')?.inputTokens === 0.144,
    'Beijing rate',
  )
})

test('maps Tau provider ids onto models.dev ids', () => {
  const cases: [string, string][] = [
    ['deepseek', 'deepseek'],
    ['openrouter', 'openrouter'],
    ['glm', 'zhipuai'],
    ['moonshot', 'moonshotai'],
    ['firstParty', 'anthropic'],
    ['gemini', 'google'],
    ['vertex', 'google-vertex'],
    ['fireworks', 'fireworks-ai'],
    ['together', 'togetherai'],
    ['nim', 'nvidia'],
    ['mimo', 'xiaomi'],
    ['kilocode', 'kilo'],
    ['copilot', 'github-copilot'],
    ['clinepass', 'cline-pass'],
  ]
  for (const [tau, expected] of cases) {
    assert(
      resolveCatalogProvider(tau) === expected,
      `${tau} should map to ${expected}, got ${resolveCatalogProvider(tau)}`,
    )
  }
})

test('refuses to price local runtimes', () => {
  // Inference on your own machine is free; a catalogue rate would be fiction.
  for (const provider of ['ollama', 'lmstudio']) {
    assert(
      resolveCatalogProvider(provider) === null,
      `${provider} runs locally and must not be priced`,
    )
  }
})

test('still resolves flat-fee providers, for an API-equivalent figure', () => {
  // A subscription has no per-token bill, but pricing the same usage at
  // published rates answers "what is this worth?" where no quota is visible.
  // The caller is responsible for labelling it as an estimate, not an invoice.
  for (const provider of ['copilot', 'kilocode', 'clinepass']) {
    assert(
      resolveCatalogProvider(provider) !== null,
      `${provider} should resolve so its usage can be valued`,
    )
  }
})

test('separates "runs locally" from "absent from the catalogue"', () => {
  // Local inference is genuinely free, so no money may be shown against it.
  // A provider merely missing from the catalogue may still cost real money
  // that simply is not published, so the two must not be conflated.
  for (const provider of ['ollama', 'lmstudio']) {
    assert(isLocalProvider(provider), `${provider} runs locally`)
  }
  for (const provider of ['antigravity', 'kiro', 'lxd', 'deepseek']) {
    assert(!isLocalProvider(provider), `${provider} is remote, priced or not`)
  }
})

// ─── deriving the table ──────────────────────────────────────────────

const PAYLOAD = {
  deepseek: {
    id: 'deepseek',
    models: {
      'deepseek-v4-flash': {
        id: 'deepseek-v4-flash',
        cost: { input: 0.14, output: 0.28, reasoning: 0.28, cache_read: 0.0028 },
      },
      'half-specified': { id: 'half-specified', cost: { input: 1 } },
      'no-cost': { id: 'no-cost' },
    },
  },
  'nothing-priced': { id: 'nothing-priced', models: { a: { id: 'a' } } },
  malformed: null,
}

test('keeps only models quoting both an input and an output rate', () => {
  const table = deriveTable(PAYLOAD, NOW)
  const rows = table.providers.deepseek!
  assert(rows['deepseek-v4-flash'] !== undefined, 'a fully priced model is kept')
  assert(rows['half-specified'] === undefined, 'input without output cannot price')
  assert(rows['no-cost'] === undefined, 'a model with no cost block is skipped')
})

test('drops providers with nothing priced, and survives malformed entries', () => {
  const table = deriveTable(PAYLOAD, NOW)
  assert(table.providers['nothing-priced'] === undefined, 'empty provider dropped')
  assert(table.providers.malformed === undefined, 'null provider ignored')
  assert(table.fetchedAt === NOW, 'fetch time recorded')
})

test('tolerates a payload that is not an object at all', () => {
  for (const junk of [null, undefined, 'text', 42]) {
    const table = deriveTable(junk, NOW)
    assert(
      Object.keys(table.providers).length === 0,
      `${JSON.stringify(junk)} should derive an empty table, not throw`,
    )
  }
})

// ─── converting a row to a price ─────────────────────────────────────

test('converts a row to per-Mtok costs', () => {
  const price = rowToPrice([0.14, 0.28, 0.0028, 0.14])
  assert(price.inputTokens === 0.14, 'input rate')
  assert(price.outputTokens === 0.28, 'output rate')
  assert(price.promptCacheReadTokens === 0.0028, 'cache read rate')
  assert(price.promptCacheWriteTokens === 0.14, 'cache write rate')
  assert(price.webSearchRequests === 0, 'web search is not quoted, so uncharged')
})

test('falls back to the input rate when a cache rate is unquoted', () => {
  // Treating an unstated cache read as free would understate a long session,
  // where cached tokens are most of the prompt.
  const price = rowToPrice([2, 8, null, null])
  assert(price.promptCacheReadTokens === 2, 'cache read falls back to input')
  assert(price.promptCacheWriteTokens === 2, 'cache write falls back to input')
})

// ─── long-context tiers ──────────────────────────────────────────────

// gpt-5.5's real shape: a `tiers` entry at 272k AND a `context_over_200k`
// block at 200k, both describing the same premium.
const TIERED_PAYLOAD = {
  'hpc-ai': {
    id: 'hpc-ai',
    models: {
      'openai/gpt-5.5': {
        id: 'openai/gpt-5.5',
        cost: {
          input: 5,
          output: 30,
          cache_read: 0.5,
          tiers: [
            {
              input: 10,
              output: 45,
              cache_read: 1,
              tier: { type: 'context', size: 272_000 },
            },
          ],
          context_over_200k: { input: 10, output: 45, cache_read: 1 },
        },
      },
    },
  },
}

function gpt55Row() {
  return deriveTable(TIERED_PAYLOAD, NOW).providers['hpc-ai']!['openai/gpt-5.5']!
}

test('keeps both spellings of a long-context threshold', () => {
  const tiers = gpt55Row()[4]
  assert(tiers !== undefined, 'tiers should be stored')
  assert(tiers.length === 2, `expected 200k and 272k, got ${tiers.length}`)
  assert(tiers[0]![0] === 200_000, 'cheapest threshold first')
  assert(tiers[1]![0] === 272_000, 'then the higher one')
})

test('charges base rates below every threshold', () => {
  const price = rowToPrice(gpt55Row(), 150_000)
  assert(price.inputTokens === 5, `expected base input, got ${price.inputTokens}`)
  assert(price.outputTokens === 30, `expected base output, got ${price.outputTokens}`)
})

test('charges the premium above a threshold', () => {
  // The whole point: this was billed at base rates before, halving the figure.
  const price = rowToPrice(gpt55Row(), 300_000)
  assert(price.inputTokens === 10, `expected tier input, got ${price.inputTokens}`)
  assert(price.outputTokens === 45, `expected tier output, got ${price.outputTokens}`)
  assert(price.promptCacheReadTokens === 1, 'the tier cache rate applies too')
})

test('applies the lower threshold in the band between two of them', () => {
  // 250k exceeds 200k but not 272k. Charging the premium there matches
  // opencode and errs toward reporting the cost rather than hiding it.
  const price = rowToPrice(gpt55Row(), 250_000)
  assert(price.inputTokens === 10, `expected the 200k tier, got ${price.inputTokens}`)
})

test('treats a threshold as strictly exceeded, never merely reached', () => {
  assert(rowToPrice(gpt55Row(), 200_000).inputTokens === 5, 'exactly 200k is base')
  assert(rowToPrice(gpt55Row(), 200_001).inputTokens === 10, 'one over is premium')
})

test('an unknown context falls back to base rates rather than guessing', () => {
  assert(rowToPrice(gpt55Row()).inputTokens === 5, 'no context given')
  assert(rowToPrice(gpt55Row(), 0).inputTokens === 5, 'zero context')
  assert(rowToPrice(gpt55Row(), Number.NaN).inputTokens === 5, 'unusable context')
})

test('ignores malformed tiers instead of dropping the model', () => {
  const table = deriveTable(
    {
      p: {
        models: {
          m: {
            cost: {
              input: 1,
              output: 2,
              tiers: [
                { input: 9, output: 9, tier: { type: 'output', size: 100 } },
                { input: 9, output: 9, tier: { type: 'context' } },
                { input: 'x', output: 9, tier: { type: 'context', size: 100 } },
              ],
            },
          },
        },
      },
    },
    NOW,
  )
  const row = table.providers.p!.m!
  assert(row[0] === 1 && row[1] === 2, 'the model is still priced')
  assert(row[4] === undefined, 'no usable tier survived')
})

// ─── lookup ──────────────────────────────────────────────────────────

const TABLE: CatalogTable = {
  version: 1,
  fetchedAt: NOW,
  providers: {
    deepseek: { 'deepseek-v4-flash': [0.14, 0.28, 0.0028, null] },
    zhipuai: { 'glm-4.6': [0.6, 2.2, null, null] },
  },
}

test('prices a model on an exact provider and id match', () => {
  resetCatalogForTests(TABLE)
  const price = lookupCatalogPrice('deepseek', 'deepseek-v4-flash')
  assert(price?.inputTokens === 0.14, `expected 0.14, got ${price?.inputTokens}`)
})

test('prices through a provider alias', () => {
  resetCatalogForTests(TABLE)
  const price = lookupCatalogPrice('glm', 'glm-4.6')
  assert(price?.outputTokens === 2.2, 'glm resolves to zhipuai')
})

test('never borrows another provider\'s rate for the same model id', () => {
  resetCatalogForTests(TABLE)
  assert(
    lookupCatalogPrice('openrouter', 'deepseek-v4-flash') === null,
    'a model served elsewhere must not inherit deepseek pricing',
  )
})

test('returns null for an unknown model rather than a neighbouring one', () => {
  resetCatalogForTests(TABLE)
  assert(lookupCatalogPrice('deepseek', 'deepseek-v9') === null, 'no fuzzy match')
})

test('returns null for a never-priced provider even if the id exists', () => {
  resetCatalogForTests({
    ...TABLE,
    providers: { ...TABLE.providers, ollama: { 'deepseek-v4-flash': [9, 9, null, null] } },
  })
  assert(
    lookupCatalogPrice('ollama', 'deepseek-v4-flash') === null,
    'local inference stays unpriced regardless of catalogue contents',
  )
})

test('opting out stops pricing even with a table already loaded', () => {
  // Off must mean off. Otherwise someone who disabled the catalogue keeps
  // getting prices from a file they were never told existed.
  resetCatalogForTests(TABLE)
  assert(
    lookupCatalogPrice('deepseek', 'deepseek-v4-flash') !== null,
    'precondition: priced while enabled',
  )

  process.env.CLAUDEX_DISABLE_MODEL_PRICING = '1'
  try {
    assert(isModelPricingDisabled(), 'the flag should read as disabled')
    assert(
      lookupCatalogPrice('deepseek', 'deepseek-v4-flash') === null,
      'a disabled catalogue must price nothing',
    )
  } finally {
    delete process.env.CLAUDEX_DISABLE_MODEL_PRICING
  }

  assert(
    lookupCatalogPrice('deepseek', 'deepseek-v4-flash') !== null,
    'and pricing resumes once re-enabled',
  )
})

test('only explicit opt-out values disable the catalogue', () => {
  for (const value of ['1', 'true', 'YES', 'On']) {
    process.env.CLAUDEX_DISABLE_MODEL_PRICING = value
    assert(isModelPricingDisabled(), `${value} should disable`)
  }
  for (const value of ['0', 'false', 'no', '', 'maybe']) {
    process.env.CLAUDEX_DISABLE_MODEL_PRICING = value
    assert(!isModelPricingDisabled(), `${value} should not disable`)
  }
  delete process.env.CLAUDEX_DISABLE_MODEL_PRICING
  assert(!isModelPricingDisabled(), 'unset means enabled')
})

test('backs off failed refreshes instead of re-downloading 4MB each time', () => {
  // A null table can never satisfy the freshness check, so without a failure
  // backoff an offline session restarts the download on every unpriced
  // message. The delay grows and is capped.
  assert(_refreshRetryDelay(1) === 5 * 60_000, '1st retry after 5min')
  assert(_refreshRetryDelay(2) === 10 * 60_000, '2nd after 10min')
  assert(_refreshRetryDelay(3) === 20 * 60_000, '3rd after 20min')
  assert(_refreshRetryDelay(9) === 60 * 60_000, 'capped at an hour')
  assert(_refreshRetryDelay(0) === 5 * 60_000, 'a zero count still delays')
})

test('returns null when no table has been loaded', () => {
  resetCatalogForTests(null)
  assert(
    lookupCatalogPrice('deepseek', 'deepseek-v4-flash') === null,
    'no catalogue means unpriced, never a guess',
  )
})

// ─── context windows ─────────────────────────────────────────────────

// Shaped like models.dev: Copilot states a prompt ceiling below the whole
// window, OpenCode Zen only the window, and neither prices every row.
const WINDOW_PAYLOAD = {
  'github-copilot': {
    models: {
      'gpt-4.1': { limit: { context: 128_000, input: 128_000, output: 16_384 } },
      'claude-opus-4.7': {
        cost: { input: 5, output: 25 },
        limit: { context: 200_000, input: 168_000, output: 32_000 },
      },
      'no-limit': { cost: { input: 1, output: 2 } },
      'junk-limit': { limit: { context: 'large', input: -1 } },
    },
  },
  opencode: {
    models: {
      'claude-fable-5-1': { limit: { context: 1_000_000, output: 128_000 } },
      'Qwen3-Coder': { limit: { context: 262_144 } },
    },
  },
  lmstudio: { models: { 'qwen3-8b': { limit: { context: 32_768 } } } },
}

function windowTable(): CatalogTable {
  return deriveTable(WINDOW_PAYLOAD, NOW)
}

test('stores a window for every model that states one, priced or not', () => {
  const limits = windowTable().limits!
  assert(
    limits.opencode?.['claude-fable-5-1'] === 1_000_000,
    'an unpriced model still has its window',
  )
  assert(limits['github-copilot']?.['gpt-4.1'] === 128_000, 'kept per host')
})

test('prefers the prompt ceiling a host enforces over its whole window', () => {
  // Copilot rejects an Opus 4.7 prompt past 168K although the window is 200K.
  const window = windowTable().limits!['github-copilot']?.['claude-opus-4.7']
  assert(window === 168_000, `expected the 168K ceiling, got ${window}`)
})

test('skips missing and malformed limits', () => {
  const copilot = windowTable().limits!['github-copilot']!
  assert(copilot['no-limit'] === undefined, 'no limit block, no window')
  assert(copilot['junk-limit'] === undefined, 'non-numeric and negative limits are ignored')
})

test('answers through the provider alias, case-insensitively', () => {
  resetCatalogForTests(windowTable())
  assert(
    lookupCatalogContextWindow('copilot', ['gpt-4.1']) === 128_000,
    'copilot resolves to github-copilot',
  )
  assert(
    lookupCatalogContextWindow('opencode', ['QWEN3-coder']) === 262_144,
    'ids match regardless of case',
  )
})

test('tries each candidate spelling in order', () => {
  resetCatalogForTests(windowTable())
  const window = lookupCatalogContextWindow('opencode', [
    'claude-fable-5-1-high',
    'claude-fable-5-1',
  ])
  assert(window === 1_000_000, `expected the base id's window, got ${window}`)
})

test("never borrows another host's window for the same id", () => {
  resetCatalogForTests(windowTable())
  assert(
    lookupCatalogContextWindow('openrouter', ['gpt-4.1']) === undefined,
    "Copilot's 128K is not OpenRouter's",
  )
})

test('states no window for a local runtime', () => {
  // Its window is whatever the running instance was started with.
  resetCatalogForTests(windowTable())
  assert(
    lookupCatalogContextWindow('lmstudio', ['qwen3-8b']) === undefined,
    'a local window is not catalogue data',
  )
})

test('a table from before windows were stored answers nothing', () => {
  resetCatalogForTests(TABLE)
  assert(
    lookupCatalogContextWindow('deepseek', ['deepseek-v4-flash']) === undefined,
    'no limits block, no answer',
  )
})

test('opting out stops context windows too', () => {
  resetCatalogForTests(windowTable())
  process.env.CLAUDEX_DISABLE_MODEL_PRICING = '1'
  try {
    assert(
      lookupCatalogContextWindow('copilot', ['gpt-4.1']) === undefined,
      'a disabled catalogue answers nothing',
    )
    assert(
      lookupCatalogPromptCeiling('copilot', ['claude-opus-4.7']) === undefined,
      'nor any ceiling',
    )
  } finally {
    delete process.env.CLAUDEX_DISABLE_MODEL_PRICING
  }
})

test('keeps a ceiling only where a host states one below the window', () => {
  const ceilings = windowTable().ceilings!
  assert(
    ceilings['github-copilot']?.['claude-opus-4.7'] === 168_000,
    "Opus 4.7's 168K of 200K is a ceiling",
  )
  assert(
    ceilings['github-copilot']?.['gpt-4.1'] === undefined,
    'an input equal to the window is not a ceiling',
  )
  assert(ceilings.opencode === undefined, 'a host stating whole windows only has none')
})

test('answers the prompt ceiling through the provider alias', () => {
  resetCatalogForTests(windowTable())
  assert(
    lookupCatalogPromptCeiling('copilot', ['claude-opus-4.7']) === 168_000,
    'the ceiling Copilot states',
  )
  assert(
    lookupCatalogPromptCeiling('copilot', ['gpt-4.1']) === undefined,
    'no ceiling where none is stated',
  )
})

// ─── refreshing for a missing window ─────────────────────────────────

/**
 * Count download attempts without ever completing one: a failed response
 * leaves the table, and the file on disk, untouched.
 */
function countFailedDownloads(): { calls: () => number; restore: () => void } {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async () => {
    calls += 1
    return new Response('unavailable', { status: 503 })
  }) as unknown as typeof fetch
  return {
    calls: () => calls,
    restore: () => {
      globalThis.fetch = original
    },
  }
}

/** An old table for a host it does describe - where a miss may refresh. */
function staleWindowTable(): CatalogTable {
  return { ...windowTable(), fetchedAt: 0 }
}

test('a window miss on a described host refreshes a stale catalogue', () => {
  resetCatalogForTests(staleWindowTable())
  const downloads = countFailedDownloads()
  try {
    noteMissingContextWindow('copilot')
    assert(downloads.calls() === 1, `expected one download, got ${downloads.calls()}`)
  } finally {
    downloads.restore()
  }
})

test('never downloads for a window while nonessential traffic is disabled', () => {
  resetCatalogForTests(staleWindowTable())
  const downloads = countFailedDownloads()
  process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
  try {
    noteMissingContextWindow('copilot')
    assert(downloads.calls() === 0, `expected no download, got ${downloads.calls()}`)
  } finally {
    delete process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
    downloads.restore()
  }
})

test('a table that does not describe the host is not downloaded again for it', () => {
  // Antigravity is absent from models.dev; a fresh copy would not change that.
  resetCatalogForTests(staleWindowTable())
  const downloads = countFailedDownloads()
  try {
    noteMissingContextWindow('antigravity')
    assert(downloads.calls() === 0, `expected no download, got ${downloads.calls()}`)
  } finally {
    downloads.restore()
  }
})

const EFFORT_PAYLOAD = {
  'fireworks-ai': {
    models: {
      'accounts/fireworks/models/ember-1': {
        reasoning: true,
        reasoning_options: [
          { type: 'toggle' },
          { type: 'effort', values: ['low', 'medium', 'high', 'max'] },
          { type: 'budget_tokens', min: 1024 },
        ],
      },
      'accounts/fireworks/models/glm-5p3': {
        reasoning: true,
        reasoning_options: [{ type: 'effort', values: ['max', 'low', 'high'] }],
      },
      'accounts/fireworks/models/nemotron-lightning-3p5-30b-a3b': {
        reasoning: true,
        reasoning_options: [{ type: 'toggle' }],
      },
      'accounts/fireworks/models/plain-chat': { reasoning: false },
      'accounts/fireworks/models/unstated': { reasoning: true },
    },
  },
  openrouter: {
    models: {
      'z-ai/glm-5.3': { reasoning: true, reasoning_options: [{ type: 'effort', values: ['low'] }] },
    },
  },
}

test('keeps the thinking values a Fireworks row accepts, off first and least effort first', () => {
  const table = deriveTable(EFFORT_PAYLOAD, NOW)
  resetCatalogForTests(table)
  const ladder = (id: string) =>
    JSON.stringify(lookupCatalogEfforts('fireworks', [`accounts/fireworks/models/${id}`]) ?? null)
  assert(ladder('ember-1') === '["none","low","medium","high","max"]', `ember-1: ${ladder('ember-1')}`)
  assert(ladder('glm-5p3') === '["low","high","max"]', `glm-5p3: ${ladder('glm-5p3')}`)
  assert(
    ladder('nemotron-lightning-3p5-30b-a3b') === '["none"]',
    `a bare toggle: ${ladder('nemotron-lightning-3p5-30b-a3b')}`,
  )
  assert(ladder('plain-chat') === 'null', 'a model that does not reason has no values')
  assert(ladder('unstated') === 'null', 'no stated options is no answer')
  assert(table.efforts?.openrouter === undefined, 'only hosts that draw their picker from the table are kept')
})

test('a table from before thinking values were stored is refreshed for them', () => {
  const table = windowTable()
  delete table.efforts
  resetCatalogForTests(table)
  const downloads = countFailedDownloads()
  try {
    noteMissingCatalogEfforts()
    assert(downloads.calls() === 1, `expected one download, got ${downloads.calls()}`)
  } finally {
    downloads.restore()
  }
})

test('a current table is not downloaded again for thinking values', () => {
  resetCatalogForTests(windowTable())
  const downloads = countFailedDownloads()
  try {
    noteMissingCatalogEfforts()
    assert(downloads.calls() === 0, `expected no download, got ${downloads.calls()}`)
  } finally {
    downloads.restore()
  }
})

for (const [key, value] of Object.entries(previousHome)) {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}
rmSync(home, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
