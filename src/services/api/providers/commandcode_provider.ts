/**
 * Command Code through its documented Provider API
 * (https://commandcode.ai/docs/provider). Each model goes to the route
 * Command Code's model list names for it (`supported_endpoints`):
 *
 *   /messages          Claude, on the Anthropic Messages wire
 *   /responses         OpenAI's models and most open models, on the OpenAI
 *                      Responses wire, with `prompt_cache_key` set to the
 *                      conversation: Command Code forwards that key to the
 *                      upstream cache on this route and ignores it on chat
 *   /chat/completions  every other model
 *
 * A request carries the key as `Authorization: Bearer`, plus Command Code's
 * documented `x-cmd-zdr: 1` when the user opts in to zero data retention
 * (CMD_ZDR=1). Nothing else: no Command Code CLI identity and no project
 * envelope. `/alpha/generate` is the internal route of Command Code's own
 * apps; since 2026-12-15 it refuses other clients with 403. An account whose
 * plan has no API access (the Go plan) gets `403 upgrade_required` on every
 * route here, and Tau says so instead of trying another route.
 */
import { randomUUID } from 'node:crypto'
import {
  buildProviderStreamResult,
  type AnthropicContentBlock,
  type AnthropicMessage,
  type AnthropicStreamEvent,
  type ModelInfo,
  type ProviderConfig,
  type ProviderContentBlock,
  type ProviderMessage,
  type ProviderRequestParams,
  type ProviderStreamResult,
  type ProviderTool,
  type SystemBlock,
} from './base_provider.js'
import { OpenAIProvider } from './openai_provider.js'
import type {
  OpenAIChatCompletion,
  OpenAIChatCompletionChunk,
} from '../adapters/openai_to_anthropic.js'
import { readCommandCodeUsage } from './commandcode_usage.js'
import { getProviderModelSet } from '../../../utils/model/configs.js'
import {
  commandCodeAnthropicBudgetForEffort,
  getCommandCodeModelDisplayName,
  getCommandCodeRequestEffort,
  inferCommandCodeUpstreamProvider,
  isCommandCodeClaudeModel,
  supportsCommandCodeEffortSelection,
  type CommandCodeWireEffort,
} from '../../../utils/model/commandCodeThinking.js'
import { getCommandCodeCatalogContextWindow } from '../../../utils/model/commandCodeCatalog.js'
import {
  commandCodeRegistryContextWindow,
  commandCodeRegistryEndpoints,
  recordCommandCodeCatalog,
} from '../../../utils/model/commandCodeRegistry.js'
import { getSessionId } from '../../../bootstrap/state.js'
import { trackedFetch } from '../requestActivity.js'
import { toCodexToolParameters } from '../../../lanes/codex/tool_schema.js'
import { OpenCodeResponsesStream } from '../../../lanes/openai-compat/opencode_responses.js'
import { isOpenAIReasoningModel } from '../../../lanes/openai-compat/opencode_anthropic_route.js'
import { readSseDataPayloads } from '../../../lanes/openai-compat/sse_payloads.js'
import { isMediaBlock } from '../../../lanes/shared/media_blocks.js'
import { prefetchMediaText, renderMediaForTextLane } from '../../../lanes/shared/media_extract.js'
import { decideImageSupport, prepareImageSupport } from '../../../lanes/shared/vision_capability.js'
import { ProviderHttpError, saysConversationTooLong } from '../transport_error.js'

const COMMAND_CODE_PROVIDER_BASE_URL = 'https://api.commandcode.ai/provider/v1'
// Overflow wording relayed from the upstreams: the OpenRouter transformer's
// markers (another router), the Kimi/MiniMax and Qwen phrasings, and OpenAI's
// Responses wording.
const COMMAND_CODE_CONTEXT_EXCEEDED_MARKERS = [
  'context length',
  'context_length_exceeded',
  'prompt is too long',
  'maximum context',
  'exceeded model token limit',
  'range of input length',
  'exceeds the context window',
] as const

const COMMAND_CODE_API_ACCESS_MESSAGE =
  'Command Code API error 403 (upgrade_required): this account has no Provider API access.\n'
  + "The Go plan works only in Command Code's own apps. Tau needs a plan that includes API access "
  + '(GOAT, Pro, Max or Team) or pay-as-you-go credits. If you changed accounts, run /login again. '
  + 'See https://commandcode.ai/docs/provider.'
const COMMAND_CODE_MODEL_NOT_IN_PLAN_MESSAGE =
  'Command Code API error 403 (MODEL_NOT_IN_PLAN): your plan does not include this model.\n'
  + 'Pick another model with /model, or check which models your plan includes in Command Code.'

const COMMAND_CODE_OPEN_MODEL_IDS = [
  'moonshotai/Kimi-K3',
  'moonshotai/Kimi-K2.6',
  'moonshotai/Kimi-K2.5',
  'Qwen/Qwen3.7-Max',
  'Qwen/Qwen3.7-Plus',
  'Qwen/Qwen3.7-Max-Free',
  'MiniMaxAI/MiniMax-M3',
  'MiniMaxAI/MiniMax-M2.7',
  'MiniMaxAI/MiniMax-M2.5',
  'deepseek/deepseek-v4-pro',
  'deepseek/deepseek-v4-flash',
  'zai-org/GLM-5.1',
  'zai-org/GLM-5',
] as const

const COMMAND_CODE_FALLBACK_MODEL_IDS = [
  ...COMMAND_CODE_OPEN_MODEL_IDS,
  'gpt-5.6-luna',
  'gpt-6-luna',
  'gpt-5.3-codex',
  'gpt-5.4-mini',
  'claude-sonnet-4-6',
  'claude-opus-4-6',
  'claude-haiku-4-5',
] as const

/**
 * Per-model fixes for the Responses route, each one seen failing live there.
 * GLM-5.3 rejects an input item without `type: "message"`; it and Mistral
 * Large 4 reject `reasoning.effort: "none"`, so Off sends no reasoning setting.
 */
const COMMAND_CODE_RESPONSES_REPAIRS: Readonly<Record<string, { messageItemType?: true; dropNoneEffort?: true }>> = {
  'zai-org/glm-5.3': { messageItemType: true, dropNoneEffort: true },
  'mistral/mistral-large-4': { dropNoneEffort: true },
}

type RawCommandCodeModel = Record<string, unknown>
type CommandCodeWire = 'messages' | 'responses' | 'chat'
type ChatUsage = NonNullable<OpenAIChatCompletionChunk['usage']>

let fallbackCommandCodeSessionId: string | null = null

/**
 * Each model's route, decided at its first request and kept for the process.
 * A catalog that arrives mid-conversation must not move the conversation to a
 * route whose request shape misses the cache the earlier turns built.
 */
const commandCodeWires = new Map<string, CommandCodeWire>()

export class CommandCodeProvider extends OpenAIProvider {
  readonly name = 'commandcode'

  constructor(config: ProviderConfig) {
    super({
      ...config,
      baseUrl: normalizeCommandCodeBaseUrl(config.baseUrl),
    })
    // The whole system prompt and tool list, as on the other open-model
    // lanes. The base class trims both, which is meant for small local models.
    this.optimizePayload = false
  }

  protected override _headers(model?: string): Record<string, string> {
    return { ...super._headers(model), ...commandCodeZdrHeaders() }
  }

  protected override finalizeChatCompletionsBody(
    body: Record<string, unknown>, model: string, params: ProviderRequestParams,
  ): void {
    const effort = getCommandCodeRequestEffort(model, params.effortValue)
    if (effort) body.reasoning_effort = effort
    else delete body.reasoning_effort
  }

  protected override transformChatCompletionStream(
    stream: AsyncIterable<OpenAIChatCompletionChunk>,
    _params: ProviderRequestParams,
  ): AsyncIterable<OpenAIChatCompletionChunk> {
    return withCommandCodeChatUsage(stream)
  }

  protected override transformChatCompletionResponse(
    response: OpenAIChatCompletion,
    _params: ProviderRequestParams,
  ): OpenAIChatCompletion {
    return response.usage
      ? { ...response, usage: commandCodeChatUsage(response.usage) as OpenAIChatCompletion['usage'] }
      : response
  }

  async stream(params: ProviderRequestParams): Promise<ProviderStreamResult> {
    const model = this.resolveModel(params.model)
    const wire = commandCodeWireForModel(model)
    if (wire === 'messages') return this._streamAnthropicMessages(params, model)
    if (wire === 'responses') return this._streamCommandCodeResponses(params, model)
    return super.stream(await this._chatParams(params, model))
  }

  async create(params: ProviderRequestParams): Promise<AnthropicMessage> {
    const model = this.resolveModel(params.model)
    const wire = commandCodeWireForModel(model)
    if (wire === 'messages') return this._createAnthropicMessage(params, model)
    if (wire === 'responses') return collectCommandCodeMessage(await this._streamCommandCodeResponses(params, model))
    return super.create(await this._chatParams(params, model))
  }

  async listModels(): Promise<ModelInfo[]> {
    try {
      // The client view is the catalog Command Code's own CLI reads: the
      // /models rows plus hidden ones, each with its prices, image input and
      // aliases. Only the plain list names the routes each model answers on,
      // so both are read and the routes joined onto the client rows. The
      // picker keeps to the rows /models lists.
      const [client, plain] = await Promise.all([
        this._fetchModelRows('?view=client'),
        // A gateway in front of Command Code may serve only the plain list.
        this._fetchModelRows(''),
      ])
      if (client) {
        const rows = withCommandCodeRoutes(client, plain)
        recordCommandCodeCatalog(rows)
        const models = rows
          .filter(raw => raw.hidden !== true)
          .map(toCommandCodeModelInfo)
          .filter((model): model is ModelInfo => model !== null)
        if (models.length > 0) return mergeCommandCodeModels(models)
      } else if (plain) {
        const models = plain
          .map(toCommandCodeModelInfo)
          .filter((model): model is ModelInfo => model !== null)
        if (models.length > 0) return mergeCommandCodeModels(models)
      }
    } catch {
      // Use the fallback catalog if the live list is unreachable.
    }

    return fallbackModels()
  }

  private async _fetchModelRows(query: string): Promise<RawCommandCodeModel[] | null> {
    try {
      const response = await fetch(`${this.baseUrl}/models${query}`, {
        headers: this._headers(),
        signal: AbortSignal.timeout(8_000),
      })
      if (!response.ok) {
        await response.body?.cancel()
        return null
      }
      return extractModelRows(await response.json())
    } catch {
      return null
    }
  }

  resolveModel(model: string): string {
    const raw = model.trim()
    if (!raw.toLowerCase().includes('claude')) return raw

    const leaf = raw.split('/').pop() ?? raw
    if (/^claude-[a-z0-9-]+-\d/i.test(leaf)) {
      return leaf
    }

    const models = getProviderModelSet(this.name)
    const lower = raw.toLowerCase()
    if (lower.includes('opus')) return models.opus
    if (lower.includes('haiku')) return models.haiku
    return models.sonnet
  }

  protected formatAPIError(status: number, body: string, headers?: Headers): Error {
    const detail = extractErrorDetail(body)
    if (status === 403 && /upgrade_required|pro plan|pro or higher/i.test(detail)) {
      return new ProviderHttpError(this.name, status, body, headers, COMMAND_CODE_API_ACCESS_MESSAGE)
    }
    if (status === 403 && /MODEL_NOT_IN_PLAN/.test(detail)) {
      return new ProviderHttpError(this.name, status, body, headers, COMMAND_CODE_MODEL_NOT_IN_PLAN_MESSAGE)
    }
    if (/insufficient credits/i.test(detail)) {
      return new ProviderHttpError(this.name, status, body, headers,
        `Command Code API error ${status}: the account has no credits for this request.\n`
        + 'Add credits, or a plan that includes API access (GOAT, Pro, Max or Team), in Command Code Studio, then retry.')
    }
    if (isCommandCodeContextOverflow(detail)) {
      return new ProviderHttpError(this.name, status, body, headers,
        `Prompt is too long (commandcode ${status}): ${detail}`)
    }
    if (status === 400 && /wrong endpoint|\/messages|chat\/completions|unsupported_model/i.test(detail)) {
      return new ProviderHttpError(this.name, status, body, headers,
        'Command Code API error: the selected model must use the matching Command Code endpoint.\n'
        + `${detail || 'Claude models use /provider/v1/messages; other models use /provider/v1/responses or /provider/v1/chat/completions, as /provider/v1/models lists for each.'}`)
    }
    return super.formatAPIError(status, body, headers)
  }

  /**
   * Fetch the text that stands in for each attachment the model will not get
   * as it is (a document's OCR, an image's description for a model that cannot
   * see), and say whether this model gets images as image parts. Asked only
   * once an image is present, then frozen like every lane's answer.
   */
  private async _imageSupport(params: ProviderRequestParams, model: string): Promise<boolean> {
    if (!params.messages.some(carriesMedia)) return false
    let imageSupport: boolean | undefined
    const canSeeImages = (): boolean => (imageSupport ??= decideImageSupport(this.name, model))
    await prepareImageSupport(this.name, model, params.messages, params.signal)
    await prefetchMediaText(params.messages, {
      includeImages: () => !canSeeImages(),
      signal: params.signal,
    })
    return params.messages.some(carriesImage) && canSeeImages()
  }

  private async _chatParams(
    params: ProviderRequestParams,
    model: string,
  ): Promise<ProviderRequestParams> {
    const canSeeImages = await this._imageSupport(params, model)
    const messages = commandCodeChatMedia(params.messages, canSeeImages)
    return messages === params.messages ? params : { ...params, messages }
  }

  private async _streamCommandCodeResponses(
    params: ProviderRequestParams,
    model: string,
  ): Promise<ProviderStreamResult> {
    const body = await this._commandCodeResponsesBody(params, model)
    const ac = new AbortController()
    const response = await trackedFetch(`${this.baseUrl}/responses`, {
      method: 'POST',
      headers: this._headers(model),
      body: JSON.stringify(body),
      signal: endedBy(ac, params),
    }, params.activity)

    if (!response.ok) {
      const errText = await response.text().catch(() => '')
      throw this.formatAPIError(response.status, errText, response.headers)
    }

    if (!response.body) {
      throw new Error('Command Code returned no response body for streaming request')
    }

    this._extractRateLimits(response.headers)
    return buildProviderStreamResult(parseCommandCodeResponsesStream(response.body, model, params.activity), ac)
  }

  /**
   * The Responses body, the way a client known to work on every model of this
   * route sends it: the system prompt as the first input item with role
   * `system`, `store: false`, and the conversation's session as
   * `prompt_cache_key`, which keeps every turn on the upstream cache that
   * holds its prefix. Reasoning is not replayed, so the input prefix stays
   * the same from turn to turn.
   */
  private async _commandCodeResponsesBody(
    params: ProviderRequestParams,
    model: string,
  ): Promise<Record<string, unknown>> {
    const canSeeImages = await this._imageSupport(params, model)
    const repairKey = model.trim().toLowerCase()
    const repair = Object.hasOwn(COMMAND_CODE_RESPONSES_REPAIRS, repairKey)
      ? COMMAND_CODE_RESPONSES_REPAIRS[repairKey]
      : undefined
    const system = commandCodeSystemToText(params.system)
    const input = [
      ...(system ? [{ role: 'system', content: system }] : []),
      ...toCommandCodeResponsesInput(params.messages, canSeeImages),
    ].map(item => (repair?.messageItemType && !('type' in item) ? { type: 'message', ...item } : item))

    const effort = getCommandCodeRequestEffort(model, params.effortValue)
    const reasoning = !effort
      ? undefined
      : effort !== 'none'
        ? { effort, summary: 'auto' }
        : repair?.dropNoneEffort ? undefined : { effort }
    const tools = params.tools ?? []
    const leaf = (model.split('/').pop() ?? model).toLowerCase()

    return {
      model,
      input,
      ...(tools.length > 0 && { tools: tools.map(toCommandCodeResponsesTool) }),
      ...(reasoning && { reasoning }),
      ...(params.temperature !== undefined && !isOpenAIReasoningModel(leaf) && {
        temperature: params.temperature,
      }),
      max_output_tokens: params.max_tokens,
      store: false,
      prompt_cache_key: commandCodeCacheKey(params),
      stream: true,
    }
  }

  private async _streamAnthropicMessages(
    params: ProviderRequestParams,
    model: string,
  ): Promise<ProviderStreamResult> {
    const body = this._anthropicBody(params, model, true)
    const ac = new AbortController()
    const response = await trackedFetch(this._messagesUrl(), {
      method: 'POST',
      headers: this._anthropicHeaders(),
      body: JSON.stringify(body),
      signal: endedBy(ac, params),
    }, params.activity)

    if (!response.ok) {
      const errText = await response.text().catch(() => '')
      throw this.formatAPIError(response.status, errText, response.headers)
    }

    if (!response.body) {
      throw new Error('Command Code returned no response body for streaming request')
    }

    this._extractRateLimits(response.headers)
    return buildProviderStreamResult(this._parseAnthropicSSE(response.body, params.activity), ac)
  }

  private async _createAnthropicMessage(
    params: ProviderRequestParams,
    model: string,
  ): Promise<AnthropicMessage> {
    const response = await trackedFetch(this._messagesUrl(), {
      method: 'POST',
      headers: this._anthropicHeaders(),
      body: JSON.stringify(this._anthropicBody(params, model, false)),
      signal: params.signal,
    }, params.activity)

    if (!response.ok) {
      const errText = await response.text().catch(() => '')
      throw this.formatAPIError(response.status, errText, response.headers)
    }

    this._extractRateLimits(response.headers)
    return await response.json() as AnthropicMessage
  }

  private _messagesUrl(): string {
    return `${this.baseUrl.replace(/\/+$/, '')}/messages`
  }

  private _anthropicHeaders(): Record<string, string> {
    return {
      ...this._headers(),
      'anthropic-version': '2023-06-01',
    }
  }

  /**
   * A picked effort on a current Claude model is adaptive thinking at that
   * effort: from Opus 4.7, Sonnet 5, Haiku 5.5 and every Fable a thinking
   * budget is a 400. Off disables thinking where the model allows it, and
   * runs it at the lowest effort where it cannot be turned off (Opus 5.5,
   * Sonnet 5.5, Fable). Haiku 4.5 and older keep the budget. Temperature goes
   * only to models that still take sampling settings, and only without
   * thinking. With no effort picked the model runs at its own default.
   */
  private _anthropicBody(
    params: ProviderRequestParams,
    model: string,
    stream: boolean,
  ): Record<string, unknown> {
    const effort = getCommandCodeRequestEffort(model, params.effortValue)
    const claude = commandCodeClaudeRules(model)
    const body: Record<string, unknown> = {
      model,
      max_tokens: params.max_tokens,
      messages: params.messages,
    }

    if (stream) body.stream = true
    if (params.system) body.system = params.system
    if (params.tools && params.tools.length > 0) body.tools = params.tools
    if (params.stop_sequences) body.stop_sequences = params.stop_sequences

    let thinking = false
    if (effort && claude?.adaptive) {
      if (effort !== 'none') {
        body.thinking = { type: 'adaptive' }
        body.output_config = { effort: claudeEffort(effort, claude) }
        thinking = true
      } else if (claude.canDisable) {
        body.thinking = { type: 'disabled' }
      } else {
        body.output_config = { effort: 'low' }
        thinking = true
      }
    } else if (effort && effort !== 'none' && claude) {
      const budget = commandCodeAnthropicBudgetForEffort(effort)
      const maxTokens = Math.max(params.max_tokens, budget + 1)
      body.max_tokens = maxTokens
      body.thinking = {
        type: 'enabled',
        budget_tokens: Math.min(budget, maxTokens - 1),
      }
      thinking = true
    }
    if (!thinking && params.temperature !== undefined && (claude?.sampling ?? true)) {
      body.temperature = params.temperature
    }

    return body
  }

  private async *_parseAnthropicSSE(
    body: ReadableStream<Uint8Array>,
    activity: ProviderRequestParams['activity'],
  ): AsyncGenerator<AnthropicStreamEvent> {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        activity?.heard(value)

        buffer += decoder.decode(value, { stream: true })
        let boundary: number
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const event = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          const parsed = this._parseAnthropicSSEEvent(event)
          if (parsed) yield parsed
        }
      }

      if (buffer.trim()) {
        const parsed = this._parseAnthropicSSEEvent(buffer)
        if (parsed) yield parsed
      }
    } finally {
      reader.releaseLock()
    }
  }

  private _parseAnthropicSSEEvent(event: string): AnthropicStreamEvent | null {
    const data: string[] = []
    for (const rawLine of event.split('\n')) {
      const line = rawLine.replace(/\r$/, '')
      if (line.startsWith('data:')) {
        data.push(line.slice(5).trimStart())
      }
    }

    const json = data.join('\n').trim()
    if (!json || json === '[DONE]') return null

    try {
      const parsed = JSON.parse(json) as AnthropicStreamEvent & {
        error?: { message?: string; type?: string }
      }
      if (parsed.type === 'error') {
        const detail = parsed.error?.message ?? parsed.error?.type ?? json
        throw commandCodeStreamError(detail)
      }
      return parsed
    } catch (error) {
      if (error instanceof Error && error.message.includes('Command Code API stream error')) {
        throw error
      }
      return null
    }
  }
}

/** A request ends with its stream, and before that when its caller gives it up. */
function endedBy(stream: AbortController, params: ProviderRequestParams): AbortSignal {
  return params.signal ? AbortSignal.any([stream.signal, params.signal]) : stream.signal
}

/** The route this process sends the model to; see commandCodeWires. */
export function commandCodeWireForModel(model: string): CommandCodeWire {
  const key = model.trim().toLowerCase()
  let wire = commandCodeWires.get(key)
  if (!wire) {
    wire = catalogWireForModel(model)
    commandCodeWires.set(key, wire)
  }
  return wire
}

/** Test seam: forget the routes decided so far. */
export function _resetCommandCodeWiresForTest(): void {
  commandCodeWires.clear()
}

function catalogWireForModel(model: string): CommandCodeWire {
  if (isCommandCodeClaudeModel(model)) return 'messages'
  const endpoints = commandCodeRegistryEndpoints(model)
  if (!endpoints) {
    // A model the catalog does not list yet. Chat Completions serves every
    // model but Claude; each of OpenAI's models also answers on Responses.
    return isCommandCodeOpenAIModel(model) ? 'responses' : 'chat'
  }
  if (endpoints.includes('/responses')) return 'responses'
  if (endpoints.includes('/chat/completions')) return 'chat'
  return endpoints.includes('/messages') ? 'messages' : 'chat'
}

function isCommandCodeOpenAIModel(model: string): boolean {
  const leaf = (model.trim().toLowerCase().split('/').pop() ?? '')
  return leaf.startsWith('gpt-') || /^o\d/.test(leaf) || leaf.includes('codex')
}

/** Command Code's documented zero-data-retention opt-in, as its CLI reads it. */
function commandCodeZdrHeaders(): Record<string, string> {
  return process.env.CMD_ZDR === '1' || process.env.COMMANDCODE_ZDR === '1'
    ? { 'x-cmd-zdr': '1' }
    : {}
}

/** The conversation's session, which keys Command Code's prompt cache. */
function commandCodeCacheKey(params: ProviderRequestParams): string {
  const requested = params.sessionId?.trim()
  if (requested) return requested
  try {
    const sessionId = getSessionId()
    if (typeof sessionId === 'string' && sessionId.trim()) return sessionId
  } catch {
    // Fall back below when bootstrap state is unavailable in isolated tests.
  }

  fallbackCommandCodeSessionId ??= randomUUID()
  return fallbackCommandCodeSessionId
}

type ClaudeRules = {
  /** Takes `thinking: {type: "adaptive"}` with `output_config.effort`. */
  adaptive: boolean
  /** Takes `thinking: {type: "disabled"}` at the default effort. */
  canDisable: boolean
  /** Still takes temperature. */
  sampling: boolean
  /** Has the `xhigh` effort. */
  xhigh: boolean
}

/** Anthropic's thinking rules for a Claude id; null for any other model. */
function commandCodeClaudeRules(model: string): ClaudeRules | null {
  const match = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d)(?!\d))?/i.exec(model)
  if (!match) return null
  const family = match[1]!.toLowerCase()
  const version = Number(match[2]) + (match[3] ? Number(match[3]) / 10 : 0)
  if (family === 'fable' || family === 'mythos') {
    return { adaptive: true, canDisable: false, sampling: false, xhigh: true }
  }
  if (family === 'haiku') {
    return version >= 5
      ? { adaptive: true, canDisable: true, sampling: false, xhigh: true }
      : { adaptive: false, canDisable: true, sampling: true, xhigh: false }
  }
  // Opus and Sonnet: adaptive from 4.6; budgets, sampling and the missing
  // xhigh go with Opus 4.7 and Sonnet 5; from 5.5 thinking stays on.
  const current = family === 'opus' ? version >= 4.7 : version >= 5
  return { adaptive: version >= 4.6, canDisable: version < 5.5, sampling: !current, xhigh: current }
}

function claudeEffort(effort: CommandCodeWireEffort, rules: ClaudeRules): string {
  if (effort === 'minimal') return 'low'
  if (effort === 'xhigh' && !rules.xhigh) return 'high'
  return effort
}

function normalizeCommandCodeBaseUrl(raw?: string): string {
  const base = (raw || COMMAND_CODE_PROVIDER_BASE_URL).replace(/\/+$/, '')
  if (/\/provider\/v1$/i.test(base)) return base
  if (/\/provider$/i.test(base)) return `${base}/v1`
  if (/\/v1$/i.test(base)) return `${base.replace(/\/v1$/i, '')}/provider/v1`
  return `${base}/provider/v1`
}

function extractModelRows(data: unknown): RawCommandCodeModel[] {
  if (Array.isArray(data)) return data.filter(isRecord)
  if (!isRecord(data)) return []
  const rows = data.data ?? data.models
  return Array.isArray(rows) ? rows.filter(isRecord) : []
}

/** The client rows, each with the routes the plain list names for it. */
function withCommandCodeRoutes(
  client: RawCommandCodeModel[],
  plain: RawCommandCodeModel[] | null,
): RawCommandCodeModel[] {
  const routes = new Map<string, unknown>()
  for (const row of plain ?? []) {
    if (typeof row.id === 'string' && Array.isArray(row.supported_endpoints)) {
      routes.set(row.id, row.supported_endpoints)
    }
  }
  if (routes.size === 0) return client
  return client.map(row => (
    typeof row.id === 'string' && routes.has(row.id) && row.supported_endpoints === undefined
      ? { ...row, supported_endpoints: routes.get(row.id) }
      : row
  ))
}

function toCommandCodeModelInfo(raw: RawCommandCodeModel): ModelInfo | null {
  const id = firstString(raw.id, raw.model, raw.name)
  if (!id) return null
  const name =
    firstString(raw.display_name, raw.displayName, raw.label)
    ?? getCommandCodeModelDisplayName(id)
    ?? firstString(raw.name)
    ?? id
  const contextWindow = firstNumber(
    raw.context_window,
    raw.contextWindow,
    raw.context_length,
    raw.contextLength,
    raw.max_context_length,
  ) ?? getCommandCodeFallbackContextWindow(id)
  return {
    id,
    name,
    provider: firstString(raw.provider, raw.owned_by, raw.owner)
      ?? inferCommandCodeUpstreamProvider(id),
    ...(contextWindow ? { contextWindow } : {}),
    supportsToolCalling: firstBoolean(
      raw.supports_tool_calling,
      raw.supportsToolCalling,
      raw.tool_calling,
    ) ?? true,
    tags: commandCodeTagsForModel(id),
  }
}

export function getCommandCodeFallbackContextWindow(modelId: string): number {
  const catalogWindow = commandCodeRegistryContextWindow(modelId)
    ?? getCommandCodeCatalogContextWindow(modelId)
  if (catalogWindow !== undefined) return catalogWindow
  const leaf = (modelId.split('/').pop() ?? modelId).toLowerCase()
  if (leaf.includes('kimi-k3')) return 1_000_000
  if (leaf.includes('kimi-k2')) return 256_000
  if (leaf.includes('qwen3.7-max') || leaf.includes('qwen3.8-max') || leaf.includes('qwen3.8-flash')) return 1_000_000
  if (leaf.includes('qwen3.7-plus')) return 1_000_000
  if (leaf.includes('minimax-m3')) return 1_000_000
  if (leaf.includes('minimax-m2.7')) return 204_800
  if (leaf.includes('minimax-m2.5')) return 196_000
  if (leaf.includes('deepseek-v4')) return 1_000_000
  if (leaf.includes('glm-5')) return 200_000
  if (leaf.includes('luna')) return 1_050_000
  if (leaf.includes('codex') || leaf.includes('mini')) return 272_000
  if (leaf.includes('sonnet') || leaf.includes('opus')) return 1_000_000
  if (leaf.includes('haiku')) return 200_000
  return 200_000
}

function commandCodeTagsForModel(id: string): readonly string[] {
  const tags = new Set<string>()
  const lower = id.toLowerCase()
  if (supportsCommandCodeEffortSelection(id)) tags.add('reasoning')
  if (lower.includes('mini') || lower.includes('haiku') || lower.includes('flash') || lower.includes('luna')) {
    tags.add('fast')
  }
  if (
    lower.includes('kimi-k3')
    || lower === 'gpt-5.3-codex'
    || lower.includes('sonnet-4-6')
    || lower.includes('kimi-k2.6')
    || lower.includes('qwen3.7-plus')
    || lower.includes('minimax-m3')
    || lower.includes('luna')
  ) {
    tags.add('recommended')
  }
  return Array.from(tags)
}

function mergeCommandCodeModels(apiModels: readonly ModelInfo[]): ModelInfo[] {
  const merged = new Map<string, ModelInfo>()
  for (const model of fallbackModels()) merged.set(model.id, model)
  for (const model of apiModels) merged.set(model.id, model)
  return Array.from(merged.values())
}

function fallbackModels(): ModelInfo[] {
  return COMMAND_CODE_FALLBACK_MODEL_IDS.map(id => ({
    id,
    name: getCommandCodeModelDisplayName(id) ?? id,
    provider: inferCommandCodeUpstreamProvider(id),
    contextWindow: getCommandCodeFallbackContextWindow(id),
    supportsToolCalling: true,
    tags: commandCodeTagsForModel(id),
  }))
}

// ─── Attachments ─────────────────────────────────────────────────────

function carriesMedia(value: unknown): boolean {
  if (isMediaBlock(value)) return true
  const content = isRecord(value) ? value.content : undefined
  return Array.isArray(content) && content.some(carriesMedia)
}

function carriesImage(value: unknown): boolean {
  if (isRecord(value) && value.type === 'image') return true
  const content = isRecord(value) ? value.content : undefined
  return Array.isArray(content) && content.some(carriesImage)
}

/** An image the chat converter can send: it writes base64 sources only. */
function isBase64Image(block: unknown): boolean {
  return isRecord(block) && block.type === 'image' && isRecord(block.source)
    && block.source.type === 'base64' && typeof block.source.data === 'string'
}

/**
 * What the chat converter can carry: text, and base64 images for a model that
 * can see. A document, and an image this model cannot see, become the text
 * that stands in for it. A tool's result becomes one text part, followed by
 * the images the converter attaches after it. Never base64 as text: a
 * stringified screenshot was once billed as 100k+ tokens.
 */
function commandCodeChatMedia(
  messages: ProviderMessage[],
  canSeeImages: boolean,
): ProviderMessage[] {
  if (!messages.some(carriesMedia)) return messages
  return messages.map(message => {
    if (typeof message.content === 'string' || !message.content.some(carriesMedia)) return message
    return {
      ...message,
      content: message.content.map((block, index): ProviderContentBlock => {
        if (block.type === 'tool_result' && Array.isArray(block.content) && block.content.some(isMediaBlock)) {
          const images = canSeeImages ? block.content.filter(isBase64Image) : []
          return {
            ...block,
            content: [
              { type: 'text', text: toolResultText(block.content, images.length > 0 ? isBase64Image : undefined) },
              ...images,
            ],
          }
        }
        if (isMediaBlock(block) && !(canSeeImages && isBase64Image(block))) {
          const text = renderMediaForTextLane(block)
          return { type: 'text', text: index > 0 ? `\n${text}` : text }
        }
        return block
      }),
    }
  })
}

/** An image as a Responses `image_url`, or null when it cannot go as one. */
function responsesImageUrl(block: unknown): string | null {
  if (!isRecord(block) || block.type !== 'image' || !isRecord(block.source)) return null
  const source = block.source
  if (source.type === 'base64' && typeof source.data === 'string') {
    return `data:${typeof source.media_type === 'string' ? source.media_type : 'image/png'};base64,${source.data}`
  }
  return source.type === 'url' && typeof source.url === 'string' ? source.url : null
}

function isResponsesImage(block: unknown): boolean {
  return responsesImageUrl(block) !== null
}

/**
 * A tool's result as text. `sentImage` names the images that travel as image
 * parts after it, which the text marks instead of describing. Never a media
 * block's base64.
 */
function toolResultText(value: unknown, sentImage?: (part: unknown) => boolean): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value.map(part => {
      if (typeof part === 'string') return part
      if (sentImage?.(part)) return '[image attached below]'
      if (isMediaBlock(part)) return renderMediaForTextLane(part)
      return partText(part)
    }).join('\n')
  }
  if (value === null || value === undefined) return ''
  if (isMediaBlock(value)) return renderMediaForTextLane(value)
  return partText(value)
}

function partText(part: unknown): string {
  if (!isRecord(part)) return String(part)
  for (const value of [part.text, part.value, part.content]) {
    if (typeof value === 'string') return value
  }
  return JSON.stringify(part)
}

// ─── Responses route ─────────────────────────────────────────────────

function commandCodeSystemToText(system?: string | SystemBlock[]): string | undefined {
  if (!system) return undefined
  const text = typeof system === 'string'
    ? system
    : system.map(block => block.text).join('\n\n')
  return text.trim() ? text : undefined
}

function toCommandCodeResponsesTool(tool: ProviderTool): Record<string, unknown> {
  return {
    type: 'function',
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    parameters: toCodexToolParameters(tool.input_schema),
    strict: false,
  }
}

function responsesAssistantText(text: string, id: string): Record<string, unknown> {
  return {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
    status: 'completed',
    id,
  }
}

/**
 * Tau's history as Responses input items. Every id is derived from the
 * item's place in the history, so a later turn sends the earlier items byte
 * for byte. Thinking is not replayed. A tool's images follow its result as a
 * user message, as an attached image travels.
 */
function toCommandCodeResponsesInput(
  messages: readonly ProviderMessage[],
  canSeeImages: boolean,
): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = []
  messages.forEach((message, messageIndex) => {
    if (typeof message.content === 'string') {
      if (!message.content) return
      input.push(message.role === 'assistant'
        ? responsesAssistantText(message.content, `msg_${messageIndex}_0`)
        : { role: 'user', content: [{ type: 'input_text', text: message.content }] })
      return
    }

    if (message.role === 'assistant') {
      message.content.forEach((block, blockIndex) => {
        if (block.type === 'text' && block.text) {
          input.push(responsesAssistantText(block.text, `msg_${messageIndex}_${blockIndex}`))
        } else if (block.type === 'tool_use' && block.id && block.name) {
          input.push({
            type: 'function_call',
            call_id: block.id,
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          })
        }
      })
      return
    }

    const parts: Array<Record<string, unknown>> = []
    const toolImages: Array<Record<string, unknown>> = []
    for (const block of message.content) {
      if (block.type === 'tool_result' && block.tool_use_id) {
        const images = canSeeImages && Array.isArray(block.content)
          ? block.content.map(responsesImageUrl).filter((url): url is string => url !== null)
          : []
        input.push({
          type: 'function_call_output',
          call_id: block.tool_use_id,
          output: toolResultText(block.content, images.length > 0 ? isResponsesImage : undefined),
        })
        for (const url of images) toolImages.push({ type: 'input_image', image_url: url })
      } else if (block.type === 'text' && block.text) {
        parts.push({ type: 'input_text', text: block.text })
      } else if (isMediaBlock(block)) {
        const url = canSeeImages ? responsesImageUrl(block) : null
        parts.push(url
          ? { type: 'input_image', image_url: url }
          : { type: 'input_text', text: renderMediaForTextLane(block) })
      }
    }
    if (toolImages.length > 0) {
      input.push({
        role: 'user',
        content: [{ type: 'input_text', text: 'Images from the tool result above:' }, ...toolImages],
      })
    }
    if (parts.length > 0) input.push({ role: 'user', content: parts })
  })
  return input
}

/**
 * Command Code's Responses stream as Anthropic events. A failure, and a stream
 * that ends before the response is complete, are errors: no half-written tool
 * call is ever handed on.
 */
async function* parseCommandCodeResponsesStream(
  body: ReadableStream<Uint8Array>,
  model: string,
  activity: ProviderRequestParams['activity'],
): AsyncGenerator<AnthropicStreamEvent> {
  const translator = new OpenCodeResponsesStream(model, `msg_${randomUUID()}`)
  let complete = false
  try {
    for await (const payload of readSseDataPayloads(body, activity)) {
      let event: unknown
      try {
        event = JSON.parse(payload)
      } catch {
        continue
      }
      if (!isRecord(event)) continue
      const failure = commandCodeResponsesFailure(event)
      if (failure !== null) throw commandCodeStreamError(failure)
      const normalized = normalizeCommandCodeResponsesEvent(event)
      if (normalized.type === 'response.completed' || normalized.type === 'response.incomplete') complete = true
      yield* translator.push(normalized)
    }
  } catch (error) {
    await body.cancel().catch(() => {})
    throw error
  }
  if (!complete) throw commandCodeStreamError('the response ended before Command Code completed it')
  yield* translator.finish()
}

function commandCodeResponsesFailure(event: Record<string, unknown>): string | null {
  if (event.type === 'error') return commandCodeErrorText(event) ?? 'stream error'
  if (event.type !== 'response.failed') return null
  const response = isRecord(event.response) ? event.response : {}
  return commandCodeErrorText(response.error) ?? 'response failed'
}

/** An error's message, and its code when the message does not already say it. */
function commandCodeErrorText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null
  if (!isRecord(value)) return null
  const nested = isRecord(value.error)
  const error = nested ? value.error as Record<string, unknown> : value
  const message = firstString(error.message, value.message)
  // An event's own `type` names the event, not the error.
  const code = firstString(error.code, value.code, nested ? error.type : undefined)
  if (message && code && !message.includes(code)) return `${message} (${code})`
  return message ?? code
}

function normalizeCommandCodeResponsesEvent(
  event: Record<string, unknown>,
): Record<string, unknown> {
  // Command Code streams reasoning as `response.reasoning.delta`; the
  // standard event is `response.reasoning_text.delta`.
  if (event.type === 'response.reasoning.delta' && typeof event.delta === 'string') {
    return { ...event, type: 'response.reasoning_text.delta' }
  }
  if (
    (event.type === 'response.completed' || event.type === 'response.incomplete')
    && isRecord(event.response) && isRecord(event.response.usage)
  ) {
    return { ...event, response: { ...event.response, usage: commandCodeResponsesUsage(event.response.usage) } }
  }
  return event
}

/**
 * Responses usage in OpenAI's shape, whichever names the upstream gave the
 * counts: the whole prompt in input_tokens, the cached part in
 * input_tokens_details.cached_tokens.
 */
function commandCodeResponsesUsage(raw: Record<string, unknown>): Record<string, unknown> {
  const counts = readCommandCodeUsage(raw)
  if (counts.input === undefined && counts.read === undefined) return raw
  const details = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : {}
  return {
    ...raw,
    ...(counts.input !== undefined && { input_tokens: counts.input }),
    ...(counts.output !== undefined && { output_tokens: counts.output }),
    input_tokens_details: { ...details, cached_tokens: counts.read ?? 0 },
  }
}

/** The whole message a stream of Anthropic events describes. */
async function collectCommandCodeMessage(
  events: AsyncIterable<AnthropicStreamEvent>,
): Promise<AnthropicMessage> {
  let message: AnthropicMessage | null = null
  const open = new Map<number, { block: AnthropicContentBlock; json: string }>()
  const blocks: Array<[number, AnthropicContentBlock]> = []
  for await (const event of events) {
    if (event.type === 'message_start' && event.message) {
      message = { ...event.message, content: [], usage: { ...event.message.usage } }
    } else if (event.type === 'content_block_start' && event.index !== undefined && event.content_block) {
      open.set(event.index, { block: { ...event.content_block }, json: '' })
    } else if (event.type === 'content_block_delta' && event.index !== undefined && event.delta) {
      const entry = open.get(event.index)
      if (!entry) continue
      const delta = event.delta
      if (delta.type === 'text_delta') entry.block.text = (entry.block.text ?? '') + (delta.text ?? '')
      else if (delta.type === 'thinking_delta') entry.block.thinking = (entry.block.thinking ?? '') + (delta.thinking ?? '')
      else if (delta.type === 'input_json_delta') entry.json += delta.partial_json ?? ''
    } else if (event.type === 'content_block_stop' && event.index !== undefined) {
      const entry = open.get(event.index)
      if (!entry) continue
      open.delete(event.index)
      if (entry.block.type === 'tool_use' && entry.json) {
        try {
          entry.block.input = JSON.parse(entry.json) as Record<string, unknown>
        } catch {
          // Keep the input the block started with.
        }
      }
      blocks.push([event.index, entry.block])
    } else if (event.type === 'message_delta' && message) {
      if (event.delta?.stop_reason) {
        message.stop_reason = event.delta.stop_reason as AnthropicMessage['stop_reason']
      }
      if (event.usage) message.usage = { ...message.usage, ...event.usage }
    }
  }
  if (!message) throw new Error('Command Code returned no message')
  message.content = blocks.sort((a, b) => a[0] - b[0]).map(([, block]) => block)
  return message
}

// ─── Chat route usage ────────────────────────────────────────────────

/**
 * Chat usage in the shape the shared adapter reads: the whole prompt in
 * prompt_tokens and the cached part in prompt_tokens_details.cached_tokens,
 * whichever names the upstream used (DeepSeek's prompt_cache_hit_tokens,
 * Moonshot's top-level cached_tokens, ...). A report that states no prompt
 * count passes through as it came.
 */
function commandCodeChatUsage(raw: unknown): ChatUsage | null | undefined {
  if (!isRecord(raw)) return raw as null | undefined
  const counts = readCommandCodeUsage(raw)
  if (counts.input === undefined && counts.read === undefined) return raw as ChatUsage
  const details = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : {}
  return {
    ...(raw as ChatUsage),
    ...(counts.input !== undefined && { prompt_tokens: counts.input }),
    ...(counts.output !== undefined && { completion_tokens: counts.output }),
    prompt_tokens_details: { ...details, cached_tokens: counts.read ?? 0 },
  }
}

/**
 * The shared adapter ends the message at the chunk that carries
 * finish_reason. Usage that comes after it, in its own chunk (what
 * `stream_options.include_usage` asks for), would arrive too late and the
 * turn would report no input or cache use. The finishing chunk waits for the
 * next one and takes its usage.
 */
async function* withCommandCodeChatUsage(
  stream: AsyncIterable<OpenAIChatCompletionChunk>,
): AsyncGenerator<OpenAIChatCompletionChunk> {
  let held: OpenAIChatCompletionChunk | null = null
  for await (const raw of stream) {
    const chunk = raw.usage ? { ...raw, usage: commandCodeChatUsage(raw.usage) } : raw
    if (held) {
      const finishing: OpenAIChatCompletionChunk = held
      held = null
      if (!chunk.choices?.length && chunk.usage) {
        yield { ...finishing, usage: chunk.usage }
        continue
      }
      yield finishing
    }
    if (chunk.choices?.[0]?.finish_reason) {
      held = chunk
      continue
    }
    yield chunk
  }
  if (held) yield held
}

// ─── Errors ──────────────────────────────────────────────────────────

function isCommandCodeContextOverflow(detail: string): boolean {
  const lower = detail.toLowerCase()
  return saysConversationTooLong(detail) || COMMAND_CODE_CONTEXT_EXCEEDED_MARKERS.some(marker => lower.includes(marker))
}

/**
 * An `error` event on a Command Code stream. An overflow leads with "Prompt is
 * too long": that is what gets it reported as a context overflow, and what
 * /compact's truncate-and-retry waits for. As a generic stream error the
 * session stays stuck, resending the same oversized history every turn.
 */
function commandCodeStreamError(detail: string): Error {
  const prefix = isCommandCodeContextOverflow(detail) ? 'Prompt is too long (commandcode): ' : ''
  return new Error(`${prefix}Command Code API stream error: ${detail}`)
}

function extractErrorDetail(body: string): string {
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: string; type?: string; code?: string }
      message?: string
      type?: string
      code?: string
    }
    return [
      parsed.error?.message,
      parsed.message,
      parsed.error?.code,
      parsed.code,
      parsed.error?.type,
      parsed.type,
    ].filter(Boolean).join(' ')
  } catch {
    return body
  }
}

// ─── Values ──────────────────────────────────────────────────────────

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

function firstNumber(...values: unknown[]): number | null {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string') {
      const parsed = Number(value)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return null
}

function firstBoolean(...values: unknown[]): boolean | null {
  for (const value of values) {
    if (typeof value === 'boolean') return value
  }
  return null
}

function isRecord(value: unknown): value is RawCommandCodeModel {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
