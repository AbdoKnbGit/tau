/** Run: bun run src/services/api/withRetry_provider_budget.test.ts */
import assert from 'node:assert/strict'
import { mock } from 'bun:test'
import { fileURLToPath } from 'node:url'
import type { ProviderRetryBudget } from './providerRetryBudget.js'
import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from '@anthropic-ai/sdk'

// Exercise the real retry controller, async-local scope, and error
// classification without loading unrelated UI, analytics, or credentials.
const stubs: Array<[string, string[]]> = [
  ['../../utils/aws.js', ['isAwsCredentialsProviderError']],
  ['../../utils/debug.js', ['logForDebugging']],
  ['../../utils/log.js', ['logError']],
  ['../../utils/messages.js', ['createSystemAPIErrorMessage']],
  ['../../utils/model/contextWindows.js', ['recordProviderModelContextWindows']],
  ['../../utils/auth.js', ['clearApiKeyHelperCache', 'clearAwsCredentialsCache', 'clearGcpCredentialsCache', 'getClaudeAIOAuthTokens', 'handleOAuth401Error', 'isClaudeAISubscriber', 'isEnterpriseSubscriber']],
  ['../../utils/model/model.js', ['isNonCustomOpusModel']],
  ['../../utils/proxy.js', ['disableKeepAlive']],
  ['../analytics/growthbook.js', ['getFeatureValue_CACHED_MAY_BE_STALE']],
  ['../analytics/index.js', ['logEvent']],
  ['../rateLimitMocking.js', ['checkMockRateLimitError', 'isMockRateLimitError']],
]
for (const [path, names] of stubs) {
  mock.module(fileURLToPath(new URL(path, import.meta.url)), () =>
    Object.fromEntries(names.map(name => [name, () => false])))
}
let provider = 'antigravity'
mock.module(fileURLToPath(new URL('../../utils/model/providers.js', import.meta.url)), () => ({
  getAPIProvider: () => provider,
  getAPIProviderForStatsig: () => provider,
  isThirdPartyProvider: () => false,
}))
let unattendedRetry = false
mock.module('bun:bundle', () => ({ feature: (name: string) => name === 'UNATTENDED_RETRY' && unattendedRetry }))
mock.module('./errors.js', () => ({ REPEATED_529_ERROR_MESSAGE: 'overloaded' }))
mock.module('../../utils/errors.js', () => ({ errorMessage: (error: Error) => error.message }))
const sleeps: number[] = []
let cooldowns = 0
mock.module('../../utils/sleep.js', () => ({ sleep: async (ms: number) => { sleeps.push(ms) } }))
mock.module('../../utils/fastMode.js', () => ({
  isFastModeEnabled: () => true,
  isFastModeCooldown: () => false,
  triggerFastModeCooldown: () => { cooldowns++ },
  handleFastModeOverageRejection: () => {},
  handleFastModeRejectedByAPI: () => {},
}))

const { withRetry, CannotRetryError, noteProviderAnswered } = await import('./withRetry.js')
const { getProviderRetryBudget, getProviderSetupWindow, ProviderSetupTimeoutError } = await import('./providerRetryBudget.js')
const { markAntigravityRetryHandled } = await import('../../lanes/gemini/antigravity_retry.js')
const previousUnattended = process.env.CLAUDE_CODE_UNATTENDED_RETRY

const MODEL = 'gemini-3.8-flash-high'
const BUDGET_KEY = `antigravity-quota:${MODEL}`
const options = {
  model: MODEL,
  thinkingConfig: { type: 'disabled' } as const,
  maxRetries: 2,
}
const getClient = async () => ({} as any)
let passed = 0

function quota(retryAfterMs?: number): Error {
  return Object.assign(new Error('Gemini API error 429: RESOURCE_EXHAUSTED'), {
    status: 429,
    isRetryable: true,
    retryAfterMs,
  })
}

async function complete<T>(generator: AsyncGenerator<unknown, T>): Promise<T> {
  const result = await generator.next()
  assert.equal(result.done, true, 'internal third-party recovery exposed a retry notice')
  return result.value as T
}

async function test(name: string, run: () => Promise<void>): Promise<void> {
  sleeps.length = 0
  cooldowns = 0
  await run()
  passed++
  console.log(`  ok ${name}`)
}

try {
  for (const fastMode of [false, true]) {
    for (const persistent of [false, true]) {
      await test(`native Antigravity exhaustion never restarts or emits notices (fast=${fastMode}, persistent=${persistent})`, async () => {
        unattendedRetry = persistent
        process.env.CLAUDE_CODE_UNATTENDED_RETRY = persistent ? '1' : '0'
        for (const failure of [
          quota(),
          quota(60_000),
          Object.assign(new Error('Gemini API error 400: invalid request'), { status: 400 }),
          new APIConnectionError({ message: 'fetch failed', cause: new Error('ECONNRESET') }),
        ]) {
          markAntigravityRetryHandled(failure)
          let attempts = 0
          await assert.rejects(complete(withRetry(getClient, async () => {
            attempts++
            throw failure
          }, { ...options, fastMode, maxRetries: 10 })), error =>
            error instanceof CannotRetryError && error.originalError === failure)
          assert.equal(attempts, 1, 'outer layer replayed native recovery')
          assert.deepEqual(sleeps, [])
          assert.equal(cooldowns, 0, 'native recovery changed speed/model')
        }
        unattendedRetry = false
        process.env.CLAUDE_CODE_UNATTENDED_RETRY = '0'
      })
    }
  }

  await test('cancellation still takes precedence over an exhausted native retry', async () => {
    const controller = new AbortController()
    const failure = quota()
    markAntigravityRetryHandled(failure)
    await assert.rejects(complete(withRetry(getClient, async () => {
      controller.abort()
      throw failure
    }, { ...options, signal: controller.signal })), error => error instanceof APIUserAbortError)
    assert.deepEqual(sleeps, [])
  })

  for (const scenario of [
    { name: 'standard retry', fastMode: false, retryAfterMs: undefined, cooldowns: 0 },
    { name: 'fast mode with short wait', fastMode: true, retryAfterMs: 10, cooldowns: 0 },
    { name: 'fast mode falling back after long wait', fastMode: true, retryAfterMs: 60_000, cooldowns: 1 },
  ]) {
    await test(`${scenario.name}: three outer invocations share one fast-retry allowance`, async () => {
      const seen: ProviderRetryBudget[] = []
      const remaining: number[] = []
      const fastModes: Array<boolean | undefined> = []
      let fastRetries = 0
      const result = await complete(withRetry(getClient, async (_client, attempt, context) => {
        // Native stream setup discovers the budget after asynchronous auth
        // and preprocessing; the scope must survive that boundary.
        await Promise.resolve()
        const budget = getProviderRetryBudget(BUDGET_KEY, 3)
        seen.push(budget)
        remaining.push(budget.remaining)
        fastModes.push(context.fastMode)
        while (budget.remaining > 0) {
          budget.remaining--
          fastRetries++
          await Promise.resolve()
        }
        if (attempt < 3) throw quota(scenario.retryAfterMs)
        return 'recovered'
      }, { ...options, fastMode: scenario.fastMode }))

      assert.equal(result, 'recovered', 'sharing the budget removed ordinary outer recovery')
      assert.equal(seen.length, 3)
      assert.deepEqual(remaining, [3, 0, 0], 'outer retry replenished inline retries')
      assert.equal(fastRetries, 3)
      assert.ok(seen.every(budget => budget === seen[0]), 'outer attempts used different budget objects')
      assert.equal(cooldowns, scenario.cooldowns)
      if (scenario.retryAfterMs === 10) {
        assert.deepEqual(sleeps, [10, 10], 'short-wait fast-mode path was not exercised')
        assert.deepEqual(fastModes, [true, true, true])
      } else if (scenario.cooldowns === 1) {
        assert.deepEqual(fastModes, [true, false, false], 'standard-speed fallback was not exercised')
      }
    })
  }

  await test('concurrent outer controllers retain independent budgets across interleaved retries', async () => {
    let release!: () => void
    const bothStarted = new Promise<void>(resolve => { release = resolve })
    let started = 0
    const seen: ProviderRetryBudget[][] = [[], []]
    const remaining: number[][] = [[], []]

    const run = (index: number) => complete(withRetry(getClient, async (_client, attempt) => {
      const budget = getProviderRetryBudget(BUDGET_KEY, 3)
      seen[index]!.push(budget)
      remaining[index]!.push(budget.remaining)
      budget.remaining--
      if (attempt === 1) {
        started++
        if (started === 2) release()
        await bothStarted
      }
      await Promise.resolve()
      assert.equal(getProviderRetryBudget(BUDGET_KEY, 3), budget, 'async continuation inherited another operation scope')
      if (attempt < 3) throw quota()
      return `request-${index}`
    }, options))

    assert.deepEqual(await Promise.all([run(0), run(1)]), ['request-0', 'request-1'])
    assert.notEqual(seen[0]![0], seen[1]![0], 'concurrent requests shared an allowance')
    for (let index = 0; index < 2; index++) {
      assert.deepEqual(remaining[index], [3, 2, 1])
      assert.ok(seen[index]!.every(budget => budget === seen[index]![0]))
      assert.equal(seen[index]![0]!.remaining, 0)
    }
  })

  await test('a later user operation gets a fresh budget after the earlier operation exhausts retries', async () => {
    let exhausted: ProviderRetryBudget | undefined
    let attempts = 0
    await assert.rejects(complete(withRetry(getClient, async () => {
      attempts++
      const budget = getProviderRetryBudget(BUDGET_KEY, 3)
      exhausted ??= budget
      assert.equal(budget, exhausted)
      budget.remaining = 0
      throw quota()
    }, options)), error => error instanceof CannotRetryError)
    assert.equal(attempts, 3, 'ordinary exhausted-request retry limit changed')

    const fresh = await complete(withRetry(getClient, async () => {
      await Promise.resolve()
      return getProviderRetryBudget(BUDGET_KEY, 3)
    }, options))
    assert.notEqual(fresh, exhausted)
    assert.equal(fresh.remaining, 3, 'completed operation leaked its exhausted budget')
  })

  await test('different model keys remain independent inside one operation', async () => {
    const otherKey = 'antigravity-quota:gemini-3.7-flash-high'
    let other: ProviderRetryBudget | undefined
    await complete(withRetry(getClient, async (_client, attempt) => {
      getProviderRetryBudget(BUDGET_KEY, 3).remaining = 0
      const budget = getProviderRetryBudget(otherKey, 3)
      if (attempt === 1) {
        other = budget
        budget.remaining--
        throw quota()
      }
      assert.equal(budget, other)
      assert.equal(budget.remaining, 2, 'another model consumed this model allowance')
      return 'recovered'
    }, options))
  })

  await test('direct calls outside an outer retry operation do not share global state', async () => {
    const first = getProviderRetryBudget(BUDGET_KEY, 3)
    first.remaining = 0
    await Promise.resolve()
    const next = getProviderRetryBudget(BUDGET_KEY, 3)
    assert.notEqual(first, next)
    assert.equal(next.remaining, 3)
  })

  await test('setup deadline survives outer retries and is fresh for the next operation', async () => {
    const windows: Array<{ deadlineAt: number; timeoutMs: number }> = []
    await complete(withRetry(getClient, async (_client, attempt) => {
      windows.push(getProviderSetupWindow('antigravity-gemini', 300000))
      if (attempt < 3) throw quota()
    }, options))
    assert.equal(windows.length, 3)
    assert.ok(windows.every(window => window === windows[0]))
    const fresh = await complete(withRetry(getClient, async () => getProviderSetupWindow('antigravity-gemini', 300000), options))
    assert.notEqual(fresh, windows[0], 'new operation reused the earlier setup deadline')
  })

  for (const fastMode of [false, true]) {
    await test(`setup timeout stops the real outer controller without a new window (fast=${fastMode})`, async () => {
      let attempts = 0
      await assert.rejects(complete(withRetry(getClient, async () => {
        attempts++
        throw new ProviderSetupTimeoutError('Antigravity Gemini', 300000)
      }, { ...options, fastMode, maxRetries: 10 })), error => error instanceof CannotRetryError)
      assert.equal(attempts, 1, 'shared setup timeout restarted native generation')
      assert.deepEqual(sleeps, [])
      assert.equal(cooldowns, 0, 'local timeout triggered a quota/model fallback')
    })
  }

  await test('unrelated provider retries retain their success and terminal-error behavior', async () => {
    let attempts = 0
    const result = await complete(withRetry(getClient, async () => {
      attempts++
      if (attempts === 1) {
        throw Object.assign(new Error('OpenAI API error 503: temporarily unavailable'), {
          status: 503,
          isRetryable: true,
        })
      }
      return 'openai success'
    }, { ...options, model: 'openai-test-model' }))
    assert.equal(result, 'openai success')
    assert.equal(attempts, 2)
    assert.equal(sleeps.length, 1)

    attempts = 0
    await assert.rejects(complete(withRetry(getClient, async () => {
      attempts++
      throw Object.assign(new Error('OpenAI API error 400: invalid request'), {
        status: 400,
        isRetryable: false,
      })
    }, { ...options, model: 'openai-test-model' })), error => error instanceof CannotRetryError)
    assert.equal(attempts, 1, 'provider budget caused a terminal error to retry')
    assert.equal(sleeps.length, 1)
  })

  // Waiting for the network past the usual retries.
  const connectFailure = (code = 'ENOTFOUND'): APIConnectionError => new APIConnectionError({
    message: 'Codex API connection error: fetch failed',
    cause: new TypeError('fetch failed', { cause: Object.assign(new Error(`getaddrinfo ${code} chatgpt.com`), { code }) }),
  })
  // createSystemAPIErrorMessage is stubbed to return false: a notice is
  // `false`, or `{ waitingForNetwork: true }` while waiting for the network.
  async function drive<T>(generator: AsyncGenerator<unknown, T>): Promise<{ value: T; notices: unknown[] }> {
    const notices: unknown[] = []
    for (;;) {
      const step = await generator.next()
      if (step.done) return { value: step.value as T, notices }
      notices.push(step.value)
    }
  }
  const conversation = { ...options, model: 'gpt-6-luna', querySource: 'repl_main_thread' as const, maxRetries: 2 }

  await test('a conversation request that cannot connect waits past the usual retries, then goes on', async () => {
    let attempts = 0
    const { value, notices } = await drive(withRetry(getClient, async () => {
      attempts++
      if (attempts <= 8) throw connectFailure(attempts % 2 ? 'ENOTFOUND' : 'ECONNREFUSED')
      return 'reconnected'
    }, conversation))
    assert.equal(value, 'reconnected')
    assert.equal(attempts, 9)
    assert.equal(sleeps.length, 8)
    assert.ok(sleeps[0]! < 1_000 && sleeps[1]! < 2_000, `the usual retries kept their timing: ${sleeps}`)
    assert.deepEqual(sleeps.slice(2), [5_000, 10_000, 20_000, 40_000, 60_000, 60_000])
    assert.deepEqual(notices.slice(0, 2), [false, false], 'the usual notices are unchanged')
    assert.deepEqual(notices.slice(2), Array(6).fill({ waitingForNetwork: true }))
  })

  await test('the conversation, -p, subagents and compaction wait; helpers keep the limit', async () => {
    for (const querySource of ['repl_main_thread', 'repl_main_thread:outputStyle:custom', 'sdk', 'agent:custom', 'agent:builtin:general-purpose', 'agent:builtin:fork', 'compact']) {
      let attempts = 0
      const { value } = await drive(withRetry(getClient, async () => {
        if (++attempts <= 5) throw connectFailure()
        return querySource
      }, { ...conversation, querySource: querySource as any, maxRetries: 1 }))
      assert.equal(value, querySource)
      assert.equal(attempts, 6, querySource)
    }
    for (const querySource of ['generate_session_title', 'prompt_suggestion', 'auto_mode', 'hook_prompt', 'away_summary', undefined]) {
      let attempts = 0
      await assert.rejects(drive(withRetry(getClient, async () => {
        if (++attempts > 20) throw new Error('kept retrying')
        throw connectFailure()
      }, { ...conversation, querySource: querySource as any })), error => error instanceof CannotRetryError)
      assert.equal(attempts, 3, `${querySource} must keep the usual limit`)
    }
  })

  await test('TAU_WAIT_FOR_NETWORK=0 keeps the usual limit', async () => {
    const previous = process.env.TAU_WAIT_FOR_NETWORK
    process.env.TAU_WAIT_FOR_NETWORK = '0'
    try {
      let attempts = 0
      await assert.rejects(drive(withRetry(getClient, async () => {
        if (++attempts > 20) throw new Error('kept retrying')
        throw connectFailure()
      }, conversation)), error => error instanceof CannotRetryError)
      assert.equal(attempts, 3)
    } finally {
      if (previous === undefined) delete process.env.TAU_WAIT_FOR_NETWORK
      else process.env.TAU_WAIT_FOR_NETWORK = previous
    }
  })

  await test('a failure after connecting, a timeout, a TLS error or a stall keeps the usual limit', async () => {
    for (const failure of [
      new APIConnectionError({ message: 'fetch failed', cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) }),
      new APIConnectionTimeoutError(),
      new APIConnectionError({ message: 'fetch failed', cause: Object.assign(new Error('bad record mac'), { code: 'ERR_SSL_BAD_RECORD_MAC' }) }),
      new APIConnectionError({ message: 'Native provider stream setup timed out', cause: new Error('Stream idle timeout - no chunks received for 300000ms') }),
      new APIError(503, undefined, 'Service unavailable', new Headers()),
    ]) {
      let attempts = 0
      await assert.rejects(drive(withRetry(getClient, async () => {
        if (++attempts > 20) throw new Error('kept retrying')
        throw failure
      }, conversation)), error => error instanceof CannotRetryError)
      assert.equal(attempts, 3, failure.message)
    }
  })

  // A refused certificate as fetch reports it, as the SDK or a lane passes it
  // on, and behind a proxy, which puts its own code in front.
  const refused = (code: string) => new TypeError('fetch failed', { cause: Object.assign(new Error('certificate'), { code }) })
  const refusals = [
    refused('DEPTH_ZERO_SELF_SIGNED_CERT'),
    new APIConnectionError({ message: 'deepseek API connection error: fetch failed', cause: refused('SELF_SIGNED_CERT_IN_CHAIN') }),
    new APIConnectionError({ message: 'Connection error.', cause: refused('CERT_HAS_EXPIRED') }),
    new APIConnectionError({
      message: 'fetch failed',
      cause: new TypeError('fetch failed', { cause: Object.assign(new Error('Proxy TLS'), { code: 'UND_ERR_PRX_TLS', cause: refused('UNABLE_TO_VERIFY_LEAF_SIGNATURE').cause }) }),
    }),
  ]

  await test('a certificate that was never accepted ends the request at once', async () => {
    provider = 'behind-a-proxy'
    for (const failure of refusals) {
      let attempts = 0
      await assert.rejects(complete(withRetry(getClient, async () => {
        attempts++
        throw failure
      }, { ...conversation, maxRetries: 10 })), error =>
        // The message the user reads is made from a connection error's cause.
        error instanceof CannotRetryError && error.originalError instanceof APIConnectionError &&
        (error.originalError === failure || error.originalError.cause === failure))
      assert.equal(attempts, 1, failure.message)
      assert.deepEqual(sleeps, [])
    }
  })

  await test('a certificate refused after an answer is retried like a lost connection', async () => {
    provider = 'behind-a-wifi-login'
    // A lane can hand over its stream before it has connected. That is no answer.
    await complete(withRetry(getClient, async () => 'a stream', conversation))
    await assert.rejects(complete(withRetry(getClient, async () => { throw refusals[1] }, conversation)), error => error instanceof CannotRetryError)
    noteProviderAnswered(provider)
    for (const failure of refusals) {
      let attempts = 0
      const { value } = await drive(withRetry(getClient, async () => {
        if (++attempts <= 2) throw failure
        return 'back'
      }, conversation))
      assert.equal(value, 'back')
      attempts = 0
      await assert.rejects(drive(withRetry(getClient, async () => {
        if (++attempts > 20) throw new Error('kept retrying')
        throw failure
      }, conversation)), error => error instanceof CannotRetryError)
      assert.equal(attempts, 3, 'the usual limit')
    }
    // The answer of one provider says nothing about another.
    provider = 'just-set-up'
    let attempts = 0
    await assert.rejects(complete(withRetry(getClient, async () => {
      attempts++
      throw refusals[1]
    }, conversation)), error => error instanceof CannotRetryError)
    assert.equal(attempts, 1)
  })

  await test('a connection back with a server error gets the usual retries again', async () => {
    let attempts = 0
    const { value } = await drive(withRetry(getClient, async () => {
      attempts++
      if (attempts <= 4) throw connectFailure()
      if (attempts <= 6) throw new APIError(503, undefined, 'Service unavailable', new Headers())
      return 'answered'
    }, conversation))
    assert.equal(value, 'answered')
    assert.equal(attempts, 7, 'the server error must not inherit the spent count')
  })

  await test('Esc while waiting for the network ends the turn as an interruption', async () => {
    const controller = new AbortController()
    let attempts = 0
    await assert.rejects(drive(withRetry(getClient, async () => {
      if (++attempts === 5) controller.abort()
      throw connectFailure()
    }, { ...conversation, signal: controller.signal })), error => error instanceof APIUserAbortError)
    assert.equal(attempts, 5)
  })

  await test('a connect failure Antigravity already handled still ends at once', async () => {
    const failure = connectFailure()
    markAntigravityRetryHandled(failure)
    let attempts = 0
    await assert.rejects(drive(withRetry(getClient, async () => {
      attempts++
      throw failure
    }, conversation)), error => error instanceof CannotRetryError && error.originalError === failure)
    assert.equal(attempts, 1)
    assert.deepEqual(sleeps, [])
  })

  await test('a raw fetch failure from a provider without the SDK waits the same way, with no notice', async () => {
    let attempts = 0
    const result = await complete(withRetry(getClient, async () => {
      if (++attempts <= 4) throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo EAI_AGAIN api.example'), { code: 'EAI_AGAIN' }) })
      return 'raw reconnected'
    }, { ...conversation, maxRetries: 1 }))
    assert.equal(result, 'raw reconnected')
    assert.deepEqual(sleeps.slice(1), [5_000, 10_000, 20_000])
  })

  console.log(`Provider retry budget: ${passed} cases passed`)
} finally {
  if (previousUnattended === undefined) delete process.env.CLAUDE_CODE_UNATTENDED_RETRY
  else process.env.CLAUDE_CODE_UNATTENDED_RETRY = previousUnattended
  mock.restore()
}
