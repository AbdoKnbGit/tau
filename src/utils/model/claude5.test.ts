/** Run separately: bun test ./src/utils/model/claude5.test.ts */
import { afterAll, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configDir = mkdtempSync(join(tmpdir(), 'tau-claude5-'))
process.env.CLAUDE_CONFIG_DIR = configDir
for (const name of Object.keys(process.env)) {
  if (/^(ANTHROPIC_|CLAUDE_CODE_)/.test(name)) delete process.env[name]
}

const { withoutReleasedBetas } = await import('../betas.js')
const { getContextWindowForModel, getModelMaxOutputTokens } = await import('../context.js')
const { getDefaultEffortForModel, modelSupportsMaxEffort, modelSupportsXHighEffort } = await import('../effort.js')
const { calculateUSDCost, getTableModelCosts } = await import('../modelCost.js')
const { getHelperCallMaxTokens, getHelperCallThinking, refusesBudgetAndSampling } = await import('../thinking.js')
const { getDefaultOpusModel, getDefaultSonnetModel, getMarketingNameForModel } = await import('./model.js')
const { computeSimpleEnvInfo } = await import('../../constants/prompts.js')
const { setActiveProvider } = await import('./providers.js')

beforeEach(() => setActiveProvider('firstParty'))
afterAll(() => rmSync(configDir, { recursive: true, force: true }))

// From Anthropic's model, pricing, effort and thinking pages: dollars per million
// tokens as [input, output, 5-minute cache write, cache read], the effort of a
// request that names none, and whether `thinking: disabled` is accepted.
const MODELS: [id: string, name: string, price: number[], effort: 'medium' | 'high', canStopThinking: boolean][] = [
  ['claude-opus-5-6', 'Opus 5.6', [4, 20, 5, 0.2], 'medium', false],
  ['claude-sonnet-5-6', 'Sonnet 5.6', [2, 10, 2.5, 0.1], 'medium', false],
  ['claude-haiku-5-5', 'Haiku 5.5', [0.1, 0.5, 0.125, 0.01], 'medium', true],
  ['claude-fable-5-2', 'Fable 5.2', [8, 40, 10, 0.2], 'high', false],
  ['claude-opus-5-5', 'Opus 5.5', [4, 20, 5, 0.2], 'medium', false],
  ['claude-sonnet-5-5', 'Sonnet 5.5', [2, 10, 2.5, 0.1], 'high', false],
  ['claude-opus-5', 'Opus 5', [5, 25, 6.25, 0.5], 'high', true],
  ['claude-sonnet-5', 'Sonnet 5', [2, 10, 2.5, 0.2], 'high', true],
  ['claude-fable-5-1', 'Fable 5.1', [10, 50, 12.5, 0.25], 'high', false],
  ['claude-fable-5', 'Fable 5', [10, 50, 12.5, 1], 'high', false],
]

for (const [id, name, price, effort, canStopThinking] of MODELS) {
  test(id, () => {
    expect(getMarketingNameForModel(id)).toContain(name)
    expect(getContextWindowForModel(id)).toBe(1_000_000)
    expect(getModelMaxOutputTokens(id).upperLimit).toBe(128_000)
    // Unset stands for high: that is what the API does with it.
    expect(getDefaultEffortForModel(id) ?? 'high').toBe(effort)
    expect(modelSupportsXHighEffort(id)).toBe(true)
    expect(modelSupportsMaxEffort(id)).toBe(true)
    const costs = getTableModelCosts(id, 10_000)!
    expect([costs.inputTokens, costs.outputTokens, costs.promptCacheWriteTokens, costs.promptCacheReadTokens]).toEqual(price)
    // A helper call wants no thinking. Where that is refused, the thinking gets room of its own.
    expect(getHelperCallThinking(id, 'low')).toEqual(canStopThinking ? { type: 'disabled' } : undefined)
    expect(getHelperCallThinking(id, 'max')).toBeUndefined()
    expect(getHelperCallMaxTokens(id, 1_024, 'low')).toBe(canStopThinking ? 1_024 : 9_024)
    expect(getHelperCallMaxTokens(id, 1, 'low')).toBe(1)
  })
}

test('Haiku 5.5 costs five times as much once the whole prompt is over 100K tokens', () => {
  const cost = (input: number, cached: number) => calculateUSDCost('claude-haiku-5-5', {
    input_tokens: input, cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: 1_000_000,
  } as Parameters<typeof calculateUSDCost>[1])
  expect(cost(10_000, 90_000)).toBeCloseTo(0.001 + 0.0009 + 0.5, 8)
  expect(cost(10_001, 90_000)).toBeCloseTo((0.0010001 + 0.0009 + 0.5) * 5, 8)
})

test('a cache write kept for an hour costs twice the input price, on the Claude API only', () => {
  const written = { ephemeral_1h_input_tokens: 600_000, ephemeral_5m_input_tokens: 400_000 }
  const cost = (cache_creation?: typeof written) => calculateUSDCost('claude-sonnet-5-6', {
    input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 1_000_000, output_tokens: 0, cache_creation,
  } as Parameters<typeof calculateUSDCost>[1])
  expect(cost(written)).toBeCloseTo(0.6 * 4 + 0.4 * 2.5, 8)
  expect(cost()).toBeCloseTo(2.5, 8)
  setActiveProvider('bedrock')
  expect(cost(written)).toBeCloseTo(2.5, 8)
})

test('the Claude API gets no header for features it has released, a gateway still does', () => {
  const kept = ['interleaved-thinking-2025-05-14', 'context-management-2025-06-27']
  const betas = [...kept, 'effort-2025-11-24', 'advanced-tool-use-2025-11-20', 'fast-mode-2026-02-01']
  expect(withoutReleasedBetas(betas)).toEqual(kept)
  process.env.ANTHROPIC_BASE_URL = 'https://gateway.example/anthropic'
  expect(withoutReleasedBetas(betas)).toEqual(betas)
  delete process.env.ANTHROPIC_BASE_URL
  setActiveProvider('agentrouter')
  expect(withoutReleasedBetas(betas)).toEqual(betas)
})

test('older models and other providers keep their helper calls as they were', () => {
  for (const id of ['claude-haiku-4-5-20251001', 'claude-sonnet-4-6', 'claude-opus-4-8']) {
    expect(getHelperCallThinking(id)).toBeUndefined()
    expect(getHelperCallMaxTokens(id, 1_024)).toBe(1_024)
  }
  for (const provider of ['openrouter', 'antigravity', 'deepseek'] as const) {
    setActiveProvider(provider)
    for (const id of ['claude-opus-5-6', 'claude-haiku-5-5', 'anthropic/claude-opus-5.6']) {
      expect(getHelperCallThinking(id)).toBeUndefined()
      expect(getHelperCallMaxTokens(id, 1_024)).toBe(1_024)
    }
  }
})

test('Bedrock, Vertex and Foundry keep the requests they had', async () => {
  expect(getDefaultSonnetModel()).toBe('claude-sonnet-5-6')
  expect(await computeSimpleEnvInfo('claude-sonnet-5')).toContain("Opus 5.6: 'claude-opus-5-6'")
  for (const cloud of ['bedrock', 'vertex', 'foundry'] as const) {
    setActiveProvider(cloud)
    expect(getDefaultSonnetModel()).toContain('claude-sonnet-4-5')
    expect(getDefaultOpusModel()).toContain('claude-opus-4-6')
    for (const id of ['claude-opus-4-8', 'claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-5']) {
      expect(refusesBudgetAndSampling(id)).toBe(false)
      expect(getHelperCallThinking(id, 'low')).toBeUndefined()
      expect(getHelperCallMaxTokens(id, 1_024, 'low')).toBe(1_024)
    }
    const environment = await computeSimpleEnvInfo('claude-sonnet-5')
    expect(environment).toContain('You are powered by the model claude-sonnet-5.')
    expect(environment).toContain('The most recent Claude model family is Claude 4.6/4.7/4.8.')
    expect(environment).toContain('It does NOT switch to a different model.')
  }
})
