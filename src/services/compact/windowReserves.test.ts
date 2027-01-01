/**
 * What Tau keeps free of a hosted model's window, through the real window,
 * threshold and answer-size functions: a small window gets its share, one of
 * 128K or more keeps what it had, and so does a model on the user's machine.
 *
 * Run: bun test src/services/compact/windowReserves.test.ts
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const WINDOWS = [32_768, 40_960, 49_152, 65_536, 81_920, 100_000, 127_999, 128_000, 131_072, 200_000, 262_144, 1_048_576]
const SMALL = WINDOWS.filter(window => window < 128_000), LARGE = WINDOWS.filter(window => window >= 128_000)

const configDir = mkdtempSync(join(tmpdir(), 'tau-window-reserves-'))
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR
process.env.CLAUDE_CONFIG_DIR = configDir
// What Tau remembers of a provider's model list: each model's window.
const models = Object.fromEntries(WINDOWS.map(window => [`test/${window}`, window]))
mkdirSync(join(configDir, 'cache'))
writeFileSync(join(configDir, 'cache', 'model-context-windows.json'), JSON.stringify({
  version: 1,
  providers: Object.fromEntries(['openrouter', 'gemini', 'openai'].map(provider => [provider, { updatedAt: Date.now(), models }])),
}))

const { runWithForcedProvider } = await import('../../utils/forcedProvider.js')
const { getContextWindowForModel, getModelMaxOutputTokens } = await import('../../utils/context.js')
const { getMaxOutputTokensForModel } = await import('../api/claude.js')
const { createUserMessage } = await import('../../utils/messages.js')
const { calculateTokenWarningState, getAutoCompactThreshold, getEffectiveContextWindowSize } = await import('./autoCompact.js')
const { restoreBudgetsFor, summaryAnswerRoom, summaryReserve } = await import('./windowReserves.js')

const ENV = ['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS']
const savedEnv = new Map(ENV.map(key => [key, process.env[key]]))
const restore = (key: string, value: string | undefined) => {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}
beforeEach(() => ENV.forEach(key => delete process.env[key]))
afterAll(() => {
  savedEnv.forEach((value, key) => restore(key, value))
  restore('CLAUDE_CONFIG_DIR', savedConfigDir)
  rmSync(configDir, { recursive: true, force: true })
})

const as = <T>(provider: string, fn: () => T): T => runWithForcedProvider({ provider: provider as never }, fn)
const hosted = <T>(window: number, fn: (model: string) => T): T => as('openrouter', () => {
  const model = `test/${window}`
  expect(getContextWindowForModel(model)).toBe(window)
  return fn(model)
})

/** A conversation the provider counted at `tokens`, and what came after its last answer. */
function counted(tokens: number, after = '') {
  const answer = {
    type: 'assistant', uuid: 'a', timestamp: '',
    message: { id: 'm', role: 'assistant', model: 'test', content: [], usage: { input_tokens: tokens, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  }
  return [answer, ...(after ? [createUserMessage({ content: after })] : [])] as never[]
}

describe('a hosted model with a small window', () => {
  for (const window of SMALL) {
    test(`${window} tokens`, () => hosted(window, model => {
      const limit = getAutoCompactThreshold(model), answer = getMaxOutputTokensForModel(model)
      // A full chat and the longest answer fit together, as on a large window.
      expect(limit + answer).toBeLessThanOrEqual(window)
      // The same three quarters of the window that 128K gives the chat.
      expect(limit / window).toBeCloseTo(95_000 / 128_000, 3)
      // Tau never refuses a request before a summary was due.
      expect(calculateTokenWarningState(limit, model).isAtBlockingLimit).toBe(false)
      expect(calculateTokenWarningState(window - summaryReserve(model), model).isAtBlockingLimit).toBe(true)
      expect(calculateTokenWarningState(limit - Math.ceil(window / 5), model).isAboveWarningThreshold).toBe(false)
    }))
  }

  test('64K leaves the chat more than half as much again beside the 30K Tau takes itself', () => {
    hosted(65_536, model => expect(getAutoCompactThreshold(model)).toBe(48_640))
  })

  test('a larger window never leaves less', () => {
    const limits = WINDOWS.map(window => hosted(window, getAutoCompactThreshold))
    expect(limits).toEqual([...limits].sort((a, b) => a - b))
    const answers = WINDOWS.map(window => hosted(window, getMaxOutputTokensForModel))
    expect(answers).toEqual([...answers].sort((a, b) => a - b))
  })

  test('an answer size the user set is used as it is', () => {
    process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = '3000'
    hosted(65_536, model => {
      expect(getMaxOutputTokensForModel(model)).toBe(3_000)
      expect(summaryReserve(model)).toBe(3_000)
    })
  })
})

describe('a window of 128K or more keeps what it had', () => {
  for (const window of LARGE) {
    test(`${window} tokens`, () => hosted(window, model => {
      expect(getAutoCompactThreshold(model)).toBe(window - 33_000)
      expect(getEffectiveContextWindowSize(model)).toBe(window - 20_000)
      expect(getMaxOutputTokensForModel(model)).toBe(32_000)
      expect(restoreBudgetsFor(model, () => { throw new Error('not needed') })).toBeUndefined()
      const { isAtBlockingLimit } = calculateTokenWarningState(window - 23_000, model)
      expect([isAtBlockingLimit, calculateTokenWarningState(window - 23_001, model).isAtBlockingLimit]).toEqual([true, false])
      expect(calculateTokenWarningState(window - 53_000, model).isAboveWarningThreshold).toBe(true)
      expect(calculateTokenWarningState(window - 53_001, model).isAboveWarningThreshold).toBe(false)
    }))
  }

  test("also with a limit of the user's own below 128K", () => {
    process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '100000'
    hosted(1_048_576, model => {
      expect(getAutoCompactThreshold(model)).toBe(67_000)
      expect(getMaxOutputTokensForModel(model)).toBe(32_000)
    })
  })
})

test("a model on the user's own machine keeps its answer size: its lane fits it", () => {
  for (const provider of ['ollama', 'lmstudio']) {
    as(provider, () => expect(getModelMaxOutputTokens('test/32768').default).toBe(32_000))
  }
})

describe('the answer a request for a summary asks for', () => {
  const asked = (window: number, tokens: number, after?: string) =>
    hosted(window, model => Math.min(getMaxOutputTokensForModel(model), summaryAnswerRoom(counted(tokens, after), model)!))

  test('what is kept for it, once the chat is full', () => {
    for (const window of WINDOWS) {
      const [limit, reserve] = hosted(window, model => [getAutoCompactThreshold(model), summaryReserve(model)])
      expect(asked(window, limit)).toBe(reserve)
      // The room behind the limit holds it, and the request itself.
      expect(limit + 1_500 + reserve).toBeLessThanOrEqual(window)
    }
    expect([asked(65_536, 48_640), asked(200_000, 167_000)]).toEqual([10_240, 20_000])
  })

  test('the usual size, while there is room for it', () => {
    expect([asked(65_536, 30_000), asked(200_000, 100_000), asked(1_048_576, 900_000)]).toEqual([16_384, 32_000, 32_000])
  })

  test('in between, what is left without the buffer: what came last is only estimated', () => {
    expect(asked(200_000, 161_000)).toBe(26_000)
    expect(asked(200_000, 157_000, 'x'.repeat(16_000))).toBe(26_000)
  })

  test('nothing of it for a provider that says itself what fits, or whose thinking follows the size', () => {
    for (const provider of ['firstParty', 'bedrock', 'vertex', 'foundry', 'gemini', 'antigravity', 'ollama', 'lmstudio']) {
      as(provider, () => expect(summaryAnswerRoom(counted(195_000), 'test/200000')).toBeUndefined())
    }
    for (const provider of ['openrouter', 'vercel', 'requesty', 'kilocode', 'opencode']) {
      for (const model of ['anthropic/claude-sonnet-4.5', 'claude-haiku-4-5', 'google/gemini-2.5-pro']) {
        as(provider, () => expect(summaryAnswerRoom(counted(195_000), model)).toBeUndefined())
      }
    }
  })
})

describe('what may come back after a summary', () => {
  const budgets = (window: number, taken?: () => number) => hosted(window, model => restoreBudgetsFor(model, taken))

  test('is a part of the room that is left', () => {
    expect(budgets(65_536, () => 30_000)).toEqual({ fileRestoreBudget: 4_660, skillRestoreBudget: 2_330 })
    expect(budgets(65_536, () => 48_000)).toEqual({ fileRestoreBudget: 160, skillRestoreBudget: 80 })
    expect(budgets(65_536, () => 60_000)).toEqual({ fileRestoreBudget: 0, skillRestoreBudget: 0 })
  })

  test('and never more than a local model of that size gets', () => {
    expect(budgets(65_536)).toEqual({ fileRestoreBudget: 6_553, skillRestoreBudget: 3_276 })
    expect(budgets(100_000, () => 5_000)).toEqual({ fileRestoreBudget: 10_000, skillRestoreBudget: 5_000 })
  })
})
