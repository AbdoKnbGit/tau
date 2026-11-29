import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { onLocalModelNotice, resetLocalModelNoticesForTests } from '../../utils/model/localModelNotices.js'
import {
  beginLocalPreload,
  capLocalOutputTokens,
  checkOllamaGpuFit,
  chooseOllamaNumCtx,
  chooseOllamaThink,
  isLocalThinkingFieldRefusal,
  isThinkRefusal,
  lmStudioReasoningEffort,
  localServerRefusesThinkingFields,
  localThinkingSetting,
  localThinkingWanted,
  otherLocalThinkingFields,
  rememberLocalServerRefusesThinkingFields,
  fitLocalOutputTokens,
  growOllamaNumCtx,
  isLocalModelRequest,
  isOllamaCloudModel,
  isStreamOptionsRefusal,
  localAnswerRoom,
  localConversationReached,
  localPreloadKey,
  noteLocalConversationRequest,
  waitForLocalPreload,
  ollamaContextSetting,
  ollamaKeepAlive,
  ollamaCpuShareNotice,
  ollamaOverflowAdvice,
  ollamaOwnContext,
  ollamaTruncateFields,
  parseOllamaContextOverflow,
  resetLocalModelSettingsForTests,
  resolveLocalSampling,
  answerRoomAfterRefusal,
  llamaCppPropsFacts,
  lmStudioListingAbsent,
  localServerModelFacts,
  localServerName,
  localServerOverflowMessage,
  localThinkingBudget,
  parseLocalServerContextRefusal,
  readLocalServerFacts,
  rememberLmStudioListingAbsent,
  thinkingBudgetField,
} from './local_model_settings.js'
import { noteLocalFixedPrompt } from '../../utils/model/localModelContext.js'

const ENV_KEYS = [
  'OLLAMA_NUM_CTX',
  'OLLAMA_NUM_CTX_MAX',
  'OLLAMA_KEEP_ALIVE',
  'OLLAMA_TRUNCATE',
  'TAU_LOCAL_MAX_OUTPUT_TOKENS',
  'TAU_LOCAL_TEMPERATURE',
  'TAU_LOCAL_TOP_P',
  'TAU_LOCAL_TOP_K',
  'TAU_LOCAL_THINKING',
  'TAU_LOCAL_THINKING_BUDGET',
]
const saved = new Map<string, string | undefined>()

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key])
    delete process.env[key]
  }
  resetLocalModelSettingsForTests()
  resetLocalModelNoticesForTests()
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('which requests are local', () => {
  test('Ollama and LM Studio count wherever they run; other servers only on loopback', () => {
    expect(isLocalModelRequest('ollama', 'qwen3:4b', true)).toBe(true)
    expect(isLocalModelRequest('ollama', 'qwen3:4b', false)).toBe(true)
    expect(isLocalModelRequest('lmstudio', 'local-model', false)).toBe(true)
    expect(isLocalModelRequest('generic', 'llama', true)).toBe(true)
    expect(isLocalModelRequest('generic', 'llama', false)).toBe(false)
  })

  test('hosted providers never count, even behind a local proxy', () => {
    for (const provider of ['deepseek', 'openrouter', 'mistral', 'glm', 'groq', 'nim', 'opencode']) {
      expect(isLocalModelRequest(provider, 'some-model', true)).toBe(false)
    }
  })

  test("Ollama's cloud models are not local", () => {
    expect(isOllamaCloudModel('glm-5.1:cloud')).toBe(true)
    expect(isOllamaCloudModel('gpt-oss:120b-cloud')).toBe(true)
    expect(isOllamaCloudModel('qwen3:4b')).toBe(false)
    expect(isLocalModelRequest('ollama', 'minimax-m2.7:cloud', true)).toBe(false)
  })
})

describe('sampling', () => {
  test("no setting and Tau's default temperatures leave the model's own sampling", () => {
    expect(resolveLocalSampling(undefined)).toEqual({})
    expect(resolveLocalSampling(1)).toEqual({})
  })

  test('a deliberate caller temperature is kept', () => {
    expect(resolveLocalSampling(0)).toEqual({ temperature: 0 })
    expect(resolveLocalSampling(0.3)).toEqual({ temperature: 0.3 })
  })

  test('user settings win, and invalid ones are ignored', () => {
    process.env.TAU_LOCAL_TEMPERATURE = '0.6'
    process.env.TAU_LOCAL_TOP_P = '0.95'
    process.env.TAU_LOCAL_TOP_K = '20'
    expect(resolveLocalSampling(0)).toEqual({ temperature: 0.6, top_p: 0.95, top_k: 20 })
    process.env.TAU_LOCAL_TEMPERATURE = 'hot'
    process.env.TAU_LOCAL_TOP_P = '1.5'
    process.env.TAU_LOCAL_TOP_K = '-3'
    expect(resolveLocalSampling(undefined)).toEqual({})
  })
})

describe('answer limits', () => {
  test('TAU_LOCAL_MAX_OUTPUT_TOKENS caps the request', () => {
    expect(capLocalOutputTokens(32_000)).toBe(32_000)
    process.env.TAU_LOCAL_MAX_OUTPUT_TOKENS = '4096'
    expect(capLocalOutputTokens(32_000)).toBe(4096)
    expect(capLocalOutputTokens(512)).toBe(512)
  })

  test('the limit fits the room the context leaves, with a floor, never above the request', () => {
    expect(fitLocalOutputTokens(32_000, 32_768, 18_000)).toBe(14_768)
    expect(fitLocalOutputTokens(32_000, 16_384, 16_200)).toBe(1024)
    expect(fitLocalOutputTokens(512, 16_384, 16_200)).toBe(512)
    expect(fitLocalOutputTokens(32_000, undefined, 18_000)).toBe(32_000)
    expect(fitLocalOutputTokens(undefined, 32_768, 18_000)).toBeUndefined()
  })

  test('answer room is 8K, a smaller request, or the user cap', () => {
    expect(localAnswerRoom(32_000)).toBe(8192)
    expect(localAnswerRoom(2000)).toBe(2000)
    process.env.TAU_LOCAL_MAX_OUTPUT_TOKENS = '16000'
    expect(localAnswerRoom(32_000)).toBe(16_000)
  })
})

describe('Ollama context', () => {
  test('auto by default with no ceiling of its own; a number is fixed; auto and junk mean auto', () => {
    expect(ollamaContextSetting()).toEqual({ kind: 'auto' })
    process.env.OLLAMA_NUM_CTX = '20000'
    expect(ollamaContextSetting()).toEqual({ kind: 'fixed', numCtx: 20_000 })
    process.env.OLLAMA_NUM_CTX = 'auto'
    process.env.OLLAMA_NUM_CTX_MAX = '65536'
    expect(ollamaContextSetting()).toEqual({ kind: 'auto', max: 65_536 })
    process.env.OLLAMA_NUM_CTX = 'lots'
    expect(ollamaContextSetting()).toEqual({ kind: 'auto', max: 65_536 })
  })

  const auto = { kind: 'auto' } as const

  test('with OLLAMA_NUM_CTX_MAX, a small request keeps 16K, as Tau always sent', () => {
    expect(chooseOllamaNumCtx({ key: 'a', promptTokens: 4000, answerRoom: 8192, setting: { kind: 'auto', max: 32_768 } })).toBe(16_384)
  })

  test("without it, a small request gets the bottom of auto's range, so the conversation does not reload the model", () => {
    expect(chooseOllamaNumCtx({ key: 'a2', promptTokens: 4000, answerRoom: 8192, setting: auto, range: { floor: 32_768, ceiling: 40_960 } })).toBe(32_768)
  })

  test("auto fits Tau's 16K-token prompt with room for the answer", () => {
    expect(chooseOllamaNumCtx({ key: 'b', promptTokens: 18_700, answerRoom: 8192, setting: auto, range: { floor: 32_768, ceiling: 40_960 } })).toBe(32_768)
  })

  test('auto takes the context Ollama gives the model when it holds the request, so nothing reloads', () => {
    // A 48 GB machine: Ollama loads the model at 256K on its own.
    expect(chooseOllamaNumCtx({ key: 'big', promptTokens: 18_700, answerRoom: 8192, setting: auto, range: { floor: 262_144, ceiling: 262_144 } })).toBe(262_144)
    // An 8 GB machine: Ollama's own 4K cannot hold Tau's prompt, so the range starts at what Tau needs.
    expect(chooseOllamaNumCtx({ key: 'small', promptTokens: 18_700, answerRoom: 8192, setting: auto, range: { floor: 32_768, ceiling: 32_768 } })).toBe(32_768)
  })

  test("auto without OLLAMA_NUM_CTX_MAX stops at the top of its range and at the model's limit", () => {
    expect(chooseOllamaNumCtx({ key: 'c', promptTokens: 60_000, answerRoom: 8192, setting: auto, range: { floor: 32_768, ceiling: 32_768 } })).toBe(32_768)
    expect(chooseOllamaNumCtx({ key: 'd', promptTokens: 18_000, answerRoom: 8192, modelMax: 8192, setting: auto, range: { floor: 32_768, ceiling: 32_768 } })).toBe(8192)
  })

  test("OLLAMA_NUM_CTX_MAX lets auto grow to it, and the model's limit still caps it", () => {
    const setting = { kind: 'auto', max: 1_048_576 } as const
    expect(chooseOllamaNumCtx({ key: 'm', promptTokens: 300_000, answerRoom: 8192, setting })).toBe(311_296)
    expect(chooseOllamaNumCtx({ key: 'n', promptTokens: 300_000, answerRoom: 8192, modelMax: 131_072, setting })).toBe(131_072)
  })

  test('auto grows by doubling, because every change reloads the model', () => {
    const setting = { kind: 'auto', max: 1_048_576 } as const
    expect(chooseOllamaNumCtx({ key: 'g2', promptTokens: 20_000, answerRoom: 8192, setting })).toBe(32_768)
    expect(chooseOllamaNumCtx({ key: 'g2', promptTokens: 30_000, answerRoom: 8192, setting })).toBe(65_536)
    expect(chooseOllamaNumCtx({ key: 'g2', promptTokens: 70_000, answerRoom: 8192, setting })).toBe(131_072)
    // The ceiling still wins over a doubling.
    expect(chooseOllamaNumCtx({ key: 'g3', promptTokens: 20_000, answerRoom: 8192, setting: { kind: 'auto', max: 40_960 } })).toBe(32_768)
    expect(chooseOllamaNumCtx({ key: 'g3', promptTokens: 30_000, answerRoom: 8192, setting: { kind: 'auto', max: 40_960 } })).toBe(40_960)
  })

  test('auto never shrinks for the same model, so Ollama does not reload it', () => {
    const setting = { kind: 'auto', max: 65_536 } as const
    expect(chooseOllamaNumCtx({ key: 'e', promptTokens: 30_000, answerRoom: 8192, setting })).toBe(40_960)
    expect(chooseOllamaNumCtx({ key: 'e', promptTokens: 2000, answerRoom: 1024, setting })).toBe(40_960)
    expect(chooseOllamaNumCtx({ key: 'other', promptTokens: 2000, answerRoom: 1024, setting })).toBe(16_384)
  })

  test('a fixed context is used as given', () => {
    expect(chooseOllamaNumCtx({ key: 'f', promptTokens: 60_000, answerRoom: 8192, range: { floor: 262_144, ceiling: 262_144 }, setting: { kind: 'fixed', numCtx: 12_000 } })).toBe(12_000)
  })

  test("growing after Ollama's refusal uses the exact size, up to the ceiling", () => {
    const setting = { kind: 'auto', max: 32_768 } as const
    expect(growOllamaNumCtx({ key: 'g', requestTokens: 18_000, answerRoom: 8192, setting, current: 16_384 })).toBe(32_768)
    // The answer room no longer fits, but the request does with a short answer.
    expect(growOllamaNumCtx({ key: 'h', requestTokens: 30_000, answerRoom: 8192, setting, current: 16_384 })).toBe(32_768)
    // Nothing larger to try.
    expect(growOllamaNumCtx({ key: 'i', requestTokens: 40_000, answerRoom: 8192, setting, current: 32_768 })).toBeUndefined()
    expect(growOllamaNumCtx({ key: 'j', requestTokens: 18_000, answerRoom: 8192, setting: { kind: 'fixed', numCtx: 16_384 }, current: 16_384 })).toBeUndefined()
    // Without OLLAMA_NUM_CTX_MAX the ceiling is the top of auto's range.
    const range = { floor: 32_768, ceiling: 40_960 }
    expect(growOllamaNumCtx({ key: 'l', requestTokens: 30_000, answerRoom: 8192, setting: auto, range, current: 32_768 })).toBe(40_960)
    expect(growOllamaNumCtx({ key: 'l2', requestTokens: 40_000, answerRoom: 8192, setting: auto, range, current: 40_960 })).toBeUndefined()
  })

  test('a grown context is kept for the next request', () => {
    const setting = { kind: 'auto', max: 65_536 } as const
    expect(growOllamaNumCtx({ key: 'k', requestTokens: 20_000, answerRoom: 8192, setting, current: 16_384 })).toBe(32_768)
    expect(chooseOllamaNumCtx({ key: 'k', promptTokens: 1000, answerRoom: 1024, setting })).toBe(32_768)
  })

  test("Ollama's refusal is read with its exact token counts", () => {
    const text = '{"error":"request (1520 tokens) exceeds the available context size (512 tokens), try increasing it"}'
    expect(parseOllamaContextOverflow(text)).toEqual({ requestTokens: 1520, contextTokens: 512 })
    expect(parseOllamaContextOverflow('{"error":"model not found"}')).toBeUndefined()
  })

  test('the advice names the setting that applies', () => {
    const overflow = { requestTokens: 40_000, contextTokens: 32_768 }
    expect(ollamaOverflowAdvice(overflow, { kind: 'auto', max: 32_768 })).toContain('OLLAMA_NUM_CTX_MAX (now 32768)')
    expect(ollamaOverflowAdvice(overflow, { kind: 'fixed', numCtx: 16_384 })).toContain('OLLAMA_NUM_CTX (now 16384)')
    expect(ollamaOverflowAdvice(overflow, auto)).toContain('set OLLAMA_NUM_CTX_MAX to let Tau ask for more')
    // The model's own limit is what blocks once the context reached it.
    expect(ollamaOverflowAdvice(overflow, { kind: 'auto', max: 32_768 }, 8192)).toContain('This model takes at most 8192 tokens')
    expect(ollamaOverflowAdvice(overflow, auto, 32_768)).toContain('This model takes at most 32768 tokens')
    expect(ollamaOverflowAdvice(overflow, { kind: 'auto', max: 32_768 }, 262_144)).toContain('OLLAMA_NUM_CTX_MAX (now 32768)')
  })

  test('truncate: false unless OLLAMA_TRUNCATE asks for silent truncation', () => {
    expect(ollamaTruncateFields()).toEqual({ truncate: false })
    process.env.OLLAMA_TRUNCATE = '1'
    expect(ollamaTruncateFields()).toEqual({})
  })

  test('TAU_LOCAL_THINKING: off, on and the levels; anything else is ignored', () => {
    expect(localThinkingSetting()).toBeUndefined()
    for (const [text, value] of [['off', false], ['false', false], ['on', true], ['TRUE', true], ['low', 'low'], ['high', 'high'], ['maybe', undefined]] as const) {
      process.env.TAU_LOCAL_THINKING = text
      expect(localThinkingSetting()).toBe(value)
    }
  })

  test('think is sent only when asked for, and only to a model that lists thinking', () => {
    const thinks = ['completion', 'tools', 'thinking']
    // Tau's thinking off and no setting: the model keeps its own default.
    expect(chooseOllamaThink({ setting: undefined, tauThinkingOn: false, capabilities: thinks })).toBeUndefined()
    expect(chooseOllamaThink({ setting: undefined, tauThinkingOn: true, capabilities: thinks })).toBe(true)
    expect(chooseOllamaThink({ setting: false, tauThinkingOn: true, capabilities: thinks })).toBe(false)
    expect(chooseOllamaThink({ setting: 'low', tauThinkingOn: false, capabilities: thinks })).toBe('low')
    // A model that does not list thinking, or an Ollama that says nothing.
    expect(chooseOllamaThink({ setting: true, tauThinkingOn: true, capabilities: ['completion', 'tools'] })).toBeUndefined()
    expect(chooseOllamaThink({ setting: true, tauThinkingOn: true, capabilities: undefined })).toBeUndefined()
  })

  test("a server's refusal of think is recognized; other errors are not", () => {
    expect(isThinkRefusal(400, '{"error":"\\"llama3:8b\\" does not support thinking"}')).toBe(true)
    expect(isThinkRefusal(400, '{"error":"invalid think value"}')).toBe(true)
    expect(isThinkRefusal(400, 'request (20000 tokens) exceeds the available context size (8192 tokens)')).toBe(false)
    expect(isThinkRefusal(500, 'does not support thinking')).toBe(false)
  })

  test('what was asked for: the setting first, else Tau thinking on, else nothing', () => {
    expect(localThinkingWanted(undefined, false)).toBeUndefined()
    expect(localThinkingWanted(undefined, true)).toBe(true)
    expect(localThinkingWanted(false, true)).toBe(false)
    expect(localThinkingWanted('high', false)).toBe('high')
  })

  test('LM Studio gets reasoning_effort only within the options it lists for the model', () => {
    const onByDefault = { allowed: ['off', 'on'], default: 'on' }
    const offByDefault = { allowed: ['off', 'on'], default: 'off' }
    const levels = { allowed: ['low', 'medium', 'high'], default: 'medium' }
    // Nothing asked: nothing sent, whatever the model.
    expect(lmStudioReasoningEffort(undefined, onByDefault)).toBeUndefined()
    // Off: `none`, only where off is allowed.
    expect(lmStudioReasoningEffort(false, onByDefault)).toBe('none')
    expect(lmStudioReasoningEffort(false, offByDefault)).toBe('none')
    expect(lmStudioReasoningEffort(false, levels)).toBeUndefined()
    // On or a level for an on/off model: only needed when it starts off.
    expect(lmStudioReasoningEffort(true, onByDefault)).toBeUndefined()
    expect(lmStudioReasoningEffort('low', onByDefault)).toBeUndefined()
    expect(lmStudioReasoningEffort(true, offByDefault)).toBe('medium')
    expect(lmStudioReasoningEffort('high', offByDefault)).toBe('medium')
    // A level the model lists goes as is.
    expect(lmStudioReasoningEffort('high', levels)).toBe('high')
    expect(lmStudioReasoningEffort(true, levels)).toBeUndefined()
    // A model with no thinking options.
    expect(lmStudioReasoningEffort(false, undefined)).toBeUndefined()
    expect(lmStudioReasoningEffort(true, { allowed: [] })).toBeUndefined()
  })

  test('any other local server gets the fields such servers take, for what was asked', () => {
    expect(otherLocalThinkingFields(undefined)).toBeUndefined()
    expect(otherLocalThinkingFields(false)).toEqual({ chat_template_kwargs: { enable_thinking: false } })
    expect(otherLocalThinkingFields(true)).toEqual({ chat_template_kwargs: { enable_thinking: true } })
    expect(otherLocalThinkingFields('high')).toEqual({ reasoning_effort: 'high' })
  })

  test("a server's refusal of a thinking field is recognized and remembered per server and model", () => {
    expect(isLocalThinkingFieldRefusal(400, "Invalid 'reasoning_effort' value: 'off'. Supported values: none, low")).toBe(true)
    expect(isLocalThinkingFieldRefusal(422, '{"detail":[{"loc":["body","chat_template_kwargs"],"msg":"Extra inputs are not permitted"}]}')).toBe(true)
    expect(isLocalThinkingFieldRefusal(400, 'context length exceeded')).toBe(false)
    expect(isLocalThinkingFieldRefusal(500, 'reasoning_effort')).toBe(false)

    const server = 'http://localhost:8080/v1'
    expect(localServerRefusesThinkingFields(server, 'model-a')).toBe(false)
    rememberLocalServerRefusesThinkingFields(server, 'model-a')
    expect(localServerRefusesThinkingFields(server, 'model-a')).toBe(true)
    expect(localServerRefusesThinkingFields(server, 'model-b')).toBe(false)
    expect(localServerRefusesThinkingFields('http://localhost:8081/v1', 'model-a')).toBe(false)
    resetLocalModelSettingsForTests()
    expect(localServerRefusesThinkingFields(server, 'model-a')).toBe(false)
  })

  test("a server's refusal of stream_options is recognized; other errors are not", () => {
    expect(isStreamOptionsRefusal(400, "Unrecognized key 'stream_options'")).toBe(true)
    expect(isStreamOptionsRefusal(422, '{"detail":[{"loc":["body","stream_options","include_usage"]}]}')).toBe(true)
    expect(isStreamOptionsRefusal(400, 'context length exceeded')).toBe(false)
    expect(isStreamOptionsRefusal(500, 'stream_options')).toBe(false)
  })

  test('keep-alive defaults to 30 minutes', () => {
    expect(ollamaKeepAlive()).toBe('30m')
    process.env.OLLAMA_KEEP_ALIVE = '2h'
    expect(ollamaKeepAlive()).toBe('2h')
  })
})

describe('preload coordination', () => {
  const server = 'http://127.0.0.1:11434/v1'

  test('a request waits for a preload of the same model on the same server, and only that one', async () => {
    const key = localPreloadKey('ollama', server, 'model-a')
    const finish = beginLocalPreload(key)
    let waited = false
    const waiting = waitForLocalPreload(key).then(() => { waited = true })
    // Another model, or another server: nothing to wait for.
    await waitForLocalPreload(localPreloadKey('ollama', server, 'model-b'))
    await waitForLocalPreload(localPreloadKey('ollama', 'http://127.0.0.1:11435/v1', 'model-a'))
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(waited).toBe(false)
    finish()
    await waiting
    expect(waited).toBe(true)
    // Ended: no wait.
    await waitForLocalPreload(key)
  })

  test('an abort ends the wait', async () => {
    const key = localPreloadKey('lmstudio', 'http://127.0.0.1:1234/v1', 'model-a')
    beginLocalPreload(key)
    const controller = new AbortController()
    const waiting = waitForLocalPreload(key, controller.signal)
    controller.abort()
    await waiting
    const aborted = new AbortController()
    aborted.abort()
    await waitForLocalPreload(key, aborted.signal)
  })

  test('the conversation reaching a model is remembered per server and model', () => {
    const key = localPreloadKey('ollama', server, 'model-a')
    expect(localConversationReached(key)).toBe(false)
    noteLocalConversationRequest(key)
    expect(localConversationReached(key)).toBe(true)
    expect(localConversationReached(localPreloadKey('ollama', server, 'model-b'))).toBe(false)
    resetLocalModelSettingsForTests()
    expect(localConversationReached(key)).toBe(false)
  })
})

describe("the context Ollama gives a model on this machine", () => {
  const ROOT = 'http://127.0.0.1:11434'
  type Call = { path: string; method: string; body: any }

  async function withServer(
    answer: (path: string, calls: Call[]) => Response,
    fn: (calls: Call[]) => Promise<void>,
  ): Promise<void> {
    const calls: Call[] = []
    const oldFetch = globalThis.fetch
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(url)).pathname
      calls.push({ path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined })
      return answer(path, calls)
    }) as typeof fetch
    try {
      await fn(calls)
    } finally {
      globalThis.fetch = oldFetch
    }
  }

  const ps = (models: unknown[]) => Response.json({ models })

  test('a loaded model: its context, without loading anything', async () => {
    await withServer(() => ps([{ name: 'qwen3:4b', model: 'qwen3:4b', context_length: 65_536 }]), async calls => {
      expect(await ollamaOwnContext(ROOT, 'qwen3:4b', '')).toBe(65_536)
      expect(calls.map(call => call.path)).toEqual(['/api/ps'])
    })
  })

  test('not loaded: Ollama loads it with no options, and Tau reads the context it chose', async () => {
    let loaded = false
    await withServer(path => {
      if (path === '/api/generate') { loaded = true; return Response.json({ done: true, done_reason: 'load' }) }
      return ps(loaded ? [{ name: 'qwen3:4b', model: 'qwen3:4b', context_length: 4096 }] : [])
    }, async calls => {
      expect(await ollamaOwnContext(ROOT, 'qwen3:4b', '')).toBe(4096)
      expect(calls.map(call => `${call.method} ${call.path}`)).toEqual(['GET /api/ps', 'POST /api/generate', 'GET /api/ps'])
      expect(calls[1]!.body).toEqual({ model: 'qwen3:4b', keep_alive: '30m', stream: false })
      // Asked once per model.
      expect(await ollamaOwnContext(ROOT, 'qwen3:4b', '')).toBe(4096)
      expect(calls).toHaveLength(3)
    })
  })

  test('a model named without a tag is found under :latest', async () => {
    await withServer(() => ps([{ name: 'llama3:latest', model: 'llama3:latest', context_length: 8192 }]), async () => {
      expect(await ollamaOwnContext(ROOT, 'llama3', '')).toBe(8192)
    })
  })

  test('a server without /api/ps or context_length says nothing, gets no load request, and is not asked again', async () => {
    await withServer(() => new Response('not found', { status: 404 }), async calls => {
      expect(await ollamaOwnContext(ROOT, 'a:1b', '')).toBeUndefined()
      expect(await ollamaOwnContext(ROOT, 'a:1b', '')).toBeUndefined()
      expect(calls.map(call => call.path)).toEqual(['/api/ps'])
    })
    await withServer(() => ps([{ name: 'b:1b', model: 'b:1b' }]), async calls => {
      expect(await ollamaOwnContext(ROOT, 'b:1b', '')).toBeUndefined()
      expect(calls.map(call => call.path)).toEqual(['/api/ps'])
    })
  })

  test('the GPU check: a new context is checked again, an unreachable server is quiet', async () => {
    const notices: string[] = []
    const stop = onLocalModelNotice(notice => notices.push(notice.text))
    try {
      const share = (context: number) => ps([{ name: 'gpu:4b', model: 'gpu:4b', context_length: context, size: 1000, size_vram: 750 }])
      let context = 32_768
      await withServer(() => share(context), async calls => {
        await checkOllamaGpuFit(ROOT, 'gpu:4b', '', 32_768)
        await checkOllamaGpuFit(ROOT, 'gpu:4b', '', 32_768)
        context = 65_536
        await checkOllamaGpuFit(ROOT, 'gpu:4b', '', 65_536)
        expect(calls.map(call => call.path)).toEqual(['/api/ps', '/api/ps'])
      })
      expect(notices).toEqual([ollamaCpuShareNotice('gpu:4b', 25, 32_768), ollamaCpuShareNotice('gpu:4b', 25, 65_536)])
      expect(notices[0]).toStartWith('gpu:4b runs 25% on the CPU at 32,768 context, so slower · ')
      await withServer(() => { throw new TypeError('fetch failed') }, async () => {
        await checkOllamaGpuFit(ROOT, 'away:1b', '', 32_768)
      })
      expect(notices).toHaveLength(2)
    } finally {
      stop()
    }
  })

  test('an unreachable server gets no load request and is asked again next time', async () => {
    await withServer(() => { throw new TypeError('fetch failed') }, async calls => {
      expect(await ollamaOwnContext(ROOT, 'c:1b', '')).toBeUndefined()
      expect(await ollamaOwnContext(ROOT, 'c:1b', '')).toBeUndefined()
      expect(calls.map(call => `${call.method} ${call.path}`)).toEqual(['GET /api/ps', 'GET /api/ps'])
    })
  })
})

// The shapes below are what llama.cpp (LM Studio's bundled llama-server,
// build b1-33aeb17) answered on 2026-11-29, trimmed to the fields Tau reads.
const LLAMA_SINGLE_MODELS = {
  object: 'list',
  data: [{
    id: 'qwen3-0.6b-gguf',
    aliases: ['qwen3-0.6b-gguf'],
    object: 'model',
    architecture: { input_modalities: ['text'], output_modalities: ['text'] },
    owned_by: 'llamacpp',
    meta: { n_ctx: 8192, n_ctx_train: 40960, n_params: 751632384 },
  }],
}
const routerEntry = (status: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  data: [{
    id: 'qwen3-0.6b',
    aliases: [],
    object: 'model',
    owned_by: 'llamacpp',
    status,
    architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
    source: 'models_dir',
    context_length: 40960,
    ...extra,
  }],
})
const ROUTER_ARGS = ['llama-server.exe', '--host', '127.0.0.1', '--port', '0', '--alias', 'qwen3-0.6b', '--ctx-size', '8192', '--model', 'Qwen3-0.6B-Q4_K_M.gguf']

describe('other local servers behind the LM Studio provider', () => {
  test('a llama.cpp server: its running context, the trained one, and its image input', () => {
    expect(localServerModelFacts(LLAMA_SINGLE_MODELS, 'qwen3-0.6b-gguf')).toEqual({
      kind: 'llama.cpp',
      id: 'qwen3-0.6b-gguf',
      context: 8192,
      maxContext: 40960,
      vision: false,
      router: false,
      loaded: true,
    })
  })

  test('a llama.cpp router: the context on the command line it lists, until the model is loaded', () => {
    const unloaded = localServerModelFacts(routerEntry({ value: 'unloaded', args: ROUTER_ARGS }), 'qwen3-0.6b')
    expect(unloaded).toMatchObject({ kind: 'llama.cpp', context: 8192, maxContext: 40960, vision: true, router: true, loaded: false })
    // No context setting, or 0, is llama-server's default: the model's own.
    const noSetting = ROUTER_ARGS.filter(arg => arg !== '--ctx-size' && arg !== '8192')
    expect(localServerModelFacts(routerEntry({ value: 'unloaded', args: noSetting }), 'qwen3-0.6b')?.context).toBe(40960)
    expect(localServerModelFacts(routerEntry({ value: 'unloaded', args: [...noSetting, '-c', '0'] }), 'qwen3-0.6b')?.context).toBe(40960)
    expect(localServerModelFacts(routerEntry({ value: 'unloaded', args: [...noSetting, '--ctx-size=16384'] }), 'qwen3-0.6b')?.context).toBe(16384)
    // Loaded, the running context wins.
    const loaded = localServerModelFacts(
      routerEntry({ value: 'loaded', args: ROUTER_ARGS }, { meta: { n_ctx: 12288, n_ctx_train: 40960 } }),
      'qwen3-0.6b',
    )
    expect(loaded).toMatchObject({ context: 12288, router: true, loaded: true })
    // A sleeping model is not asked anything (that would wake it).
    expect(localServerModelFacts(routerEntry({ value: 'sleeping', args: ROUTER_ARGS }), 'qwen3-0.6b')?.loaded).toBe(false)
  })

  test('vLLM and SGLang: max_model_len, which the prompt and the answer limit must fit together', () => {
    const vllm = { object: 'list', data: [{ id: 'Qwen/Qwen3-8B', object: 'model', owned_by: 'vllm', root: 'Qwen/Qwen3-8B', max_model_len: 40960 }] }
    expect(localServerModelFacts(vllm, 'Qwen/Qwen3-8B')).toEqual({
      kind: 'vLLM', id: 'Qwen/Qwen3-8B', context: 40960, router: false, loaded: true,
    })
    const sglang = { data: [{ id: 'qwen3-8b', object: 'model', owned_by: 'sglang', max_model_len: 32768 }] }
    expect(localServerModelFacts(sglang, 'qwen3-8b')?.kind).toBe('SGLang')
    const other = { data: [{ id: 'm', object: 'model', owned_by: 'someone', max_model_len: 16384 }] }
    expect(localServerModelFacts(other, 'm')).toMatchObject({ kind: 'server', context: 16384 })
  })

  test('a server that states no context, a model it does not list, or no list: nothing known', () => {
    // LM Studio's and Ollama's OpenAI-style lists carry no context.
    expect(localServerModelFacts({ data: [{ id: 'qwen3-0.6b', object: 'model', owned_by: 'organization_owner' }] }, 'qwen3-0.6b')).toBeUndefined()
    expect(localServerModelFacts({ data: [{ id: 'qwen3:4b', object: 'model', owned_by: 'library' }] }, 'qwen3:4b')).toBeUndefined()
    expect(localServerModelFacts(routerEntry({ value: 'loaded', args: ROUTER_ARGS }), 'another-model')).toBeUndefined()
    expect(localServerModelFacts({ data: [{ id: 'm', owned_by: 'vllm', max_model_len: 40960 }] }, 'another-model')).toBeUndefined()
    expect(localServerModelFacts(undefined, 'm')).toBeUndefined()
    expect(localServerModelFacts({ error: 'nope' }, 'm')).toBeUndefined()
  })

  test('a model named by an alias or in other letter case is found', () => {
    const aliased = { data: [{ ...LLAMA_SINGLE_MODELS.data[0], id: 'main', aliases: ['qwen-small'] }] }
    expect(localServerModelFacts(aliased, 'qwen-small')?.id).toBe('main')
    expect(localServerModelFacts(LLAMA_SINGLE_MODELS, 'Qwen3-0.6B-GGUF')?.context).toBe(8192)
  })

  test('a llama-server with one model answers to any name, so that model is the one', () => {
    expect(localServerModelFacts(LLAMA_SINGLE_MODELS, 'whatever-name')).toMatchObject({ id: 'qwen3-0.6b-gguf', context: 8192 })
    const two = { data: [LLAMA_SINGLE_MODELS.data[0], { ...LLAMA_SINGLE_MODELS.data[0], id: 'second', aliases: ['second'] }] }
    expect(localServerModelFacts(two, 'whatever-name')).toBeUndefined()
  })

  test("llama.cpp's /props: the slot context and image input; a router's own 0 is ignored", () => {
    expect(llamaCppPropsFacts({ default_generation_settings: { n_ctx: 8192 }, total_slots: 4, modalities: { vision: false, audio: false } }))
      .toEqual({ slotContext: 8192, vision: false })
    expect(llamaCppPropsFacts({ role: 'router', default_generation_settings: { params: null, n_ctx: 0 } })).toEqual({})
    expect(llamaCppPropsFacts(undefined)).toEqual({})
  })

  describe('reading them from the server', () => {
    const BASE = 'http://127.0.0.1:8080/v1'
    const ROOT = 'http://127.0.0.1:8080'
    type Call = { url: string; auth?: string }

    async function withServer(answer: (url: URL) => Response, fn: (calls: Call[]) => Promise<void>): Promise<void> {
      const calls: Call[] = []
      const oldFetch = globalThis.fetch
      globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
        const parsed = new URL(String(url))
        calls.push({ url: `${parsed.pathname}${parsed.search}`, auth: (init?.headers as Record<string, string> | undefined)?.Authorization })
        return answer(parsed)
      }) as typeof fetch
      try {
        await fn(calls)
      } finally {
        globalThis.fetch = oldFetch
      }
    }

    test('llama.cpp: its list, then /props, whose slot context wins when smaller', async () => {
      await withServer(url => url.pathname === '/v1/models'
        ? Response.json({ data: [{ ...LLAMA_SINGLE_MODELS.data[0], meta: { n_ctx: 32768, n_ctx_train: 40960 } }] })
        : Response.json({ default_generation_settings: { n_ctx: 8192 }, modalities: { vision: true } }), async calls => {
        const facts = await readLocalServerFacts(BASE, ROOT, 'qwen3-0.6b-gguf', 'secret')
        expect(facts).toMatchObject({ kind: 'llama.cpp', context: 8192, maxContext: 40960, vision: false })
        expect(calls).toEqual([
          { url: '/v1/models', auth: 'Bearer secret' },
          { url: '/props', auth: 'Bearer secret' },
        ])
      })
    })

    test('a llama.cpp router: /props for a loaded model only, and never one that loads it', async () => {
      await withServer(url => url.pathname === '/v1/models'
        ? Response.json(routerEntry({ value: 'loaded', args: ROUTER_ARGS }, { meta: { n_ctx: 8192, n_ctx_train: 40960 } }))
        : Response.json({ default_generation_settings: { n_ctx: 4096 } }), async calls => {
        expect((await readLocalServerFacts(BASE, ROOT, 'qwen3-0.6b', ''))?.context).toBe(4096)
        expect(calls.map(call => call.url)).toEqual(['/v1/models', '/props?model=qwen3-0.6b&autoload=false'])
      })
      await withServer(() => Response.json(routerEntry({ value: 'unloaded', args: ROUTER_ARGS })), async calls => {
        expect((await readLocalServerFacts(BASE, ROOT, 'qwen3-0.6b', ''))?.context).toBe(8192)
        expect(calls.map(call => call.url)).toEqual(['/v1/models'])
      })
    })

    test('vLLM: its list only', async () => {
      await withServer(() => Response.json({ data: [{ id: 'm', owned_by: 'vllm', max_model_len: 40960 }] }), async calls => {
        expect((await readLocalServerFacts(BASE, ROOT, 'm', ''))?.context).toBe(40960)
        expect(calls.map(call => call.url)).toEqual(['/v1/models'])
      })
    })

    test('a server that stops answering keeps what was read last; one that never said anything, nothing', async () => {
      await withServer(() => Response.json({ data: [{ id: 'm', owned_by: 'vllm', max_model_len: 40960 }] }), async () => {
        await readLocalServerFacts(BASE, ROOT, 'm', '')
      })
      await withServer(() => { throw new TypeError('fetch failed') }, async () => {
        expect((await readLocalServerFacts(BASE, ROOT, 'm', ''))?.context).toBe(40960)
        expect(await readLocalServerFacts(BASE, ROOT, 'other', '')).toBeUndefined()
      })
      resetLocalModelSettingsForTests()
      await withServer(() => new Response('busy', { status: 503 }), async () => {
        expect(await readLocalServerFacts(BASE, ROOT, 'm', '')).toBeUndefined()
      })
    })
  })

  test('a base URL whose LM Studio list answered 404 is remembered, per URL', () => {
    expect(lmStudioListingAbsent('http://127.0.0.1:8080/v1')).toBe(false)
    rememberLmStudioListingAbsent('http://127.0.0.1:8080/v1')
    expect(lmStudioListingAbsent('http://127.0.0.1:8080/v1')).toBe(true)
    expect(lmStudioListingAbsent('http://127.0.0.1:1234/v1')).toBe(false)
    resetLocalModelSettingsForTests()
    expect(lmStudioListingAbsent('http://127.0.0.1:8080/v1')).toBe(false)
  })

  test("vLLM's and SGLang's refusals give the context and the prompt's exact size", () => {
    // vLLM before 0.10.
    expect(parseLocalServerContextRefusal(
      "This model's maximum context length is 40960 tokens. However, you requested 49152 tokens (17152 in the messages, 32000 in the completion). Please reduce the length of the messages or completion.",
    )).toEqual({ contextTokens: 40960, promptTokens: 17152 })
    // vLLM: the answer limit, and a prompt that alone is too long.
    expect(parseLocalServerContextRefusal(
      "'max_tokens' or 'max_completion_tokens' is too large: 32000. This model's maximum context length is 40960 tokens and your request has 17152 input tokens (32000 > 40960 - 17152).",
    )).toEqual({ contextTokens: 40960, promptTokens: 17152 })
    expect(parseLocalServerContextRefusal(
      "This model's maximum context length is 40960 tokens. However, your request has 45000 input tokens. Please reduce the length of the input messages.",
    )).toEqual({ contextTokens: 40960, promptTokens: 45000 })
    // vLLM's other wordings: an answer limit past the room, and a prompt longer than the model takes.
    expect(parseLocalServerContextRefusal(
      "This model's maximum context length is 40960 tokens. However, you requested 32000 output tokens and your prompt contains at least 17153 input tokens, for a total of at least 49153 tokens. Please reduce the length of the input prompt or the number of requested output tokens.",
    )).toEqual({ contextTokens: 40960, promptTokens: 17153 })
    expect(parseLocalServerContextRefusal(
      'The decoder prompt (length 45000) is longer than the maximum model length of 40960. Make sure that `max_model_len` is no smaller than the number of text tokens.',
    )).toEqual({ contextTokens: 40960, promptTokens: 45000 })
    // SGLang.
    expect(parseLocalServerContextRefusal(
      "Requested token count exceeds the model's maximum context length of 32768 tokens. You requested a total of 49152 tokens: 17152 tokens from the input messages and 32000 tokens for the completion. Please reduce the number of tokens in the input messages or the completion to fit within the limit.",
    )).toEqual({ contextTokens: 32768, promptTokens: 17152 })
    expect(parseLocalServerContextRefusal(
      "The input (45000 tokens) is longer than the model's context length (32768 tokens).",
    )).toEqual({ contextTokens: 32768, promptTokens: 45000 })
    // llama.cpp says it another way (parseOllamaContextOverflow reads it), and other errors are none.
    expect(parseLocalServerContextRefusal('request (28689 tokens) exceeds the available context size (8192 tokens), try increasing it')).toBeUndefined()
    expect(parseOllamaContextOverflow('request (28689 tokens) exceeds the available context size (8192 tokens), try increasing it'))
      .toEqual({ requestTokens: 28689, contextTokens: 8192 })
    expect(parseLocalServerContextRefusal('rate limit exceeded')).toBeUndefined()
  })

  test('the room a refusal shows becomes the answer limit, one token short, unless it is too small for an answer', () => {
    expect(answerRoomAfterRefusal({ contextTokens: 40960, promptTokens: 17152 })).toBe(23807)
    expect(answerRoomAfterRefusal({ contextTokens: 40960, promptTokens: 40000 })).toBeUndefined()
    expect(answerRoomAfterRefusal({ contextTokens: 40960, promptTokens: 45000 })).toBeUndefined()
  })

  test('a request that does not fit: the sizes, and how to start the server with more', () => {
    const llama = localServerOverflowMessage({ kind: 'llama.cpp', model: 'qwen3-0.6b', requestTokens: 28689, contextTokens: 8192, maxContext: 40960 })
    expect(llama.startsWith('Prompt is too long (llama.cpp): ')).toBe(true)
    expect(llama).toContain('This request is 28,689 tokens, and llama.cpp runs "qwen3-0.6b" with 8,192 tokens of context.')
    expect(llama).toContain('Run /compact, or start llama-server with a larger context, for example -c 40960.')
    // Never more than the model takes, and the least Tau works in when that is larger.
    expect(localServerOverflowMessage({ kind: 'llama.cpp', model: 'm', requestTokens: 9000, contextTokens: 8192, maxContext: 40960 }))
      .toContain('for example -c 24576.')
    noteLocalFixedPrompt('m', 16_000)
    expect(localServerOverflowMessage({ kind: 'llama.cpp', model: 'm', requestTokens: 9000, contextTokens: 8192, maxContext: 40960 }))
      .toContain('for example -c 40960.')
    expect(localServerOverflowMessage({ kind: 'llama.cpp', model: 'x', requestTokens: 45000, contextTokens: 40960, maxContext: 40960 }))
      .toContain('This model takes at most 40,960 tokens: run /compact, or pick a model with a larger context.')
    expect(localServerOverflowMessage({ kind: 'vLLM', model: 'x', requestTokens: 45000, contextTokens: 40960 }))
      .toMatch(/^Prompt is too long \(vLLM\): .* start vLLM with a larger context, for example --max-model-len 57344\.$/)
    expect(localServerOverflowMessage({ kind: 'SGLang', model: 'x', requestTokens: 45000, contextTokens: 40960 }))
      .toContain('--context-length 57344')
    expect(localServerOverflowMessage({ kind: undefined, model: 'x', requestTokens: 45000, contextTokens: 40960 }))
      .toMatch(/^Prompt is too long \(local server\): .*the local server runs "x".*give the model a larger context on the server\.$/)
    expect(localServerName('vLLM')).toBe('vLLM')
    expect(localServerName('server')).toBe('the local server')
  })

  test('the thinking budget field: llama.cpp and vLLM take one, other servers none', () => {
    expect(thinkingBudgetField('llama.cpp')).toBe('thinking_budget_tokens')
    expect(thinkingBudgetField('vLLM')).toBe('thinking_token_budget')
    expect(thinkingBudgetField('SGLang')).toBeUndefined()
    expect(thinkingBudgetField('server')).toBeUndefined()
    expect(thinkingBudgetField(undefined)).toBeUndefined()
  })

  test('a level gets a budget that leaves the answer room; plain on and off get none unless set', () => {
    expect(localThinkingBudget('low', 32_000)).toBe(2_048)
    expect(localThinkingBudget('medium', 32_000)).toBe(8_192)
    expect(localThinkingBudget('high', 32_000)).toBe(16_384)
    expect(localThinkingBudget('high', 10_000)).toBe(8_976)
    expect(localThinkingBudget('low', 1_024)).toBeUndefined()
    expect(localThinkingBudget(true, 32_000)).toBeUndefined()
    expect(localThinkingBudget(false, 32_000)).toBeUndefined()
    expect(localThinkingBudget(undefined, 32_000)).toBeUndefined()
    process.env.TAU_LOCAL_THINKING_BUDGET = '512'
    expect(localThinkingBudget(true, 32_000)).toBe(512)
    expect(localThinkingBudget('high', 32_000)).toBe(512)
    expect(localThinkingBudget(false, 32_000)).toBeUndefined()
    process.env.TAU_LOCAL_THINKING_BUDGET = 'lots'
    expect(localThinkingBudget('low', 32_000)).toBe(2_048)
  })

  test('the budget goes with the thinking fields, never with thinking off', () => {
    const budget = { field: 'thinking_budget_tokens' as const, tokens: 2048 }
    expect(otherLocalThinkingFields('low', budget)).toEqual({ reasoning_effort: 'low', thinking_budget_tokens: 2048 })
    expect(otherLocalThinkingFields(true, budget)).toEqual({ chat_template_kwargs: { enable_thinking: true }, thinking_budget_tokens: 2048 })
    expect(otherLocalThinkingFields(false, budget)).toEqual({ chat_template_kwargs: { enable_thinking: false } })
    expect(otherLocalThinkingFields(undefined, budget)).toBeUndefined()
  })

  test("a server's refusal of a budget field is a thinking-field refusal", () => {
    expect(isLocalThinkingFieldRefusal(400, '{"detail":[{"loc":["body","thinking_token_budget"],"msg":"Extra inputs are not permitted"}]}')).toBe(true)
    expect(isLocalThinkingFieldRefusal(422, "Unknown field 'thinking_budget_tokens'")).toBe(true)
  })
})
