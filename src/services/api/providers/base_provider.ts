/**
 * Abstract base class for all third-party LLM providers.
 *
 * Each provider must normalize its responses into Anthropic-compatible
 * BetaRawMessageStreamEvent / BetaMessage format so the existing agent
 * loop, MCP tools, and streaming renderer work unchanged.
 */

import type { QuerySource } from '../../../constants/querySource.js'
import type { OpenRouterReasoning } from '../../../lanes/openai-compat/openrouter_reasoning.js'
import type { CodexReasoningState } from '../../../lanes/codex/reasoning.js'
import type { WordingChange } from '../../../utils/plugins/mods/heldAnswers.js'
import type { RequestActivity } from '../requestActivity.js'

export interface ProviderStreamResult {
  [Symbol.asyncIterator](): AsyncIterator<AnthropicStreamEvent>
  /** Collect all events and return the final assembled message */
  finalMessage(): Promise<AnthropicMessage>
  /** Register a callback for the final message */
  on(event: 'message', cb: (msg: AnthropicMessage) => void): this
  /** Abort the in-flight request */
  abort(): void
}

// ─── Anthropic-compatible types (subset we need for normalization) ──

export interface AnthropicContentBlock {
  type: 'text' | 'tool_use' | 'thinking'
  // text block
  text?: string
  // tool_use block
  id?: string
  name?: string
  input?: Record<string, unknown>
  // thinking block (Gemini thought / Anthropic thinking)
  thinking?: string
  signature?: string
  // Gemini round-trip: thought_signature on functionCall parts
  _gemini_thought_signature?: string
  _openrouter_reasoning?: OpenRouterReasoning
  _codex_reasoning?: CodexReasoningState
  _openrouter_tool_call_id?: string
  // Set by a lane decoder when this call's streamed arguments could not be
  // decoded. On the block, not in `input`, because native adaptation
  // rebuilds `input`. See services/mcp/decodeStatus.ts.
  _tau_decode_status?: { category: string; fragmentLength?: number }
  // Set by a lane on text that reports a failed request rather than a reply.
  // See lanes/shared/provider_failure.ts.
  _tau_provider_failure?: true
}

export interface AnthropicMessage {
  id: string
  type: 'message'
  role: 'assistant'
  content: AnthropicContentBlock[]
  model: string
  stop_reason: 'end_turn' | 'tool_use' | 'max_tokens' | null
  stop_sequence: string | null
  usage: {
    input_tokens: number
    output_tokens: number
    /**
     * Optional cache accounting fields. Third-party providers that
     * support prompt caching (currently Gemini 2.5+ via cachedContents)
     * populate these so Tau's existing cost tracker treats them
     * like Anthropic cache hits.
     */
    cache_read_input_tokens?: number
    cache_creation_input_tokens?: number
  }
}

export interface AnthropicStreamEvent {
  type: string
  // message_start
  message?: AnthropicMessage
  // content_block_start
  index?: number
  content_block?: AnthropicContentBlock
  // content_block_delta
  delta?: {
    type?: string
    text?: string
    partial_json?: string
    thinking?: string
    stop_reason?: string
    stop_sequence?: string | null
  }
  // message_delta — Anthropic's IR only carries output_tokens here, but we
  // widen it so third-party lanes whose usage only lands at end-of-stream
  // (OpenAI Responses `response.completed`, OpenAI Chat's final chunk,
  // DeepSeek etc.) can surface cache stats without needing a second
  // message_start. claude.ts's updateUsage() already folds these fields
  // from message_delta, and provider-bridge's assembler does the same.
  usage?: {
    output_tokens: number
    input_tokens?: number
    cache_read_input_tokens?: number
    cache_creation_input_tokens?: number
  }
}

export interface ProviderConfig {
  apiKey: string
  baseUrl?: string
  extraHeaders?: Record<string, string>
  /** OpenAI session token for ChatGPT backend API (Codex models) */
  sessionToken?: string
}

export interface ModelInfo {
  id: string
  name: string
  /** Upstream organization/provider used for grouped model catalogs. */
  provider?: string
  contextWindow?: number
  supportsToolCalling?: boolean
  tags?: readonly string[]
}

export abstract class BaseProvider {
  abstract readonly name: string

  /**
   * Send a streaming request and return an async iterator of
   * Anthropic-normalized stream events.
   */
  abstract stream(params: ProviderRequestParams): Promise<ProviderStreamResult>

  /**
   * Send a non-streaming request and return a single
   * Anthropic-normalized message.
   */
  abstract create(params: ProviderRequestParams): Promise<AnthropicMessage>

  /**
   * List available models from this provider.
   */
  abstract listModels(): Promise<ModelInfo[]>

  /**
   * Map a Claude model name (e.g. 'claude-opus-4-6') to the
   * provider's equivalent model ID.
   */
  abstract resolveModel(claudeModel: string): string
}

// ─── Common request params (Anthropic-format, pre-adapter) ──────────

export interface ProviderRequestParams {
  model: string
  messages: ProviderMessage[]
  system?: string | SystemBlock[]
  tools?: ProviderTool[]
  max_tokens: number
  temperature?: number
  stop_sequences?: string[]
  stream?: boolean
  /** Cancels request setup as well as iteration of a streaming response. */
  signal?: AbortSignal
  /** Where the transport reports what the request is doing (requestActivity.ts). Never part of a body. */
  activity?: RequestActivity
  /** Provider-side cache/session affinity key. Used by native lanes that can
   * route repeated requests to the same prompt-cache backend. */
  sessionId?: string
  /** Internal OpenAI routing lifetime: shared by tool rounds of one query chain. */
  turnId?: string
  /** Caller source used by lane bridges to derive an isolated cache key when
   * no explicit provider-side sessionId is present. */
  querySource?: QuerySource | string
  /**
   * Anthropic-format thinking param. Individual providers translate this
   * into their native reasoning/thinking flag (OpenAI `reasoning_effort`,
   * Gemini `thinkingConfig`, NIM `nvext.budget_tokens`, OpenRouter
   * `reasoning`, Ollama `enable_thinking`, etc.). When absent, no thinking
   * is requested.
   */
  thinking?:
    | { type: 'enabled'; budget_tokens: number }
    | { type: 'adaptive' }
    | { type: 'disabled' }
  /** Request-scoped OpenAI effort. null explicitly selects the model default;
   * undefined lets standalone provider calls inherit the session/settings. */
  effortValue?: import('../../../utils/effort.js').EffortValue | null
  /** The requesting agent's prompt-cache lifetime (`experimental.cacheTtl`).
   * Lanes with that control apply it; every other path ignores it. */
  promptCacheTtl?: '5m' | '1h'
}

export interface SystemBlock {
  type: 'text'
  text: string
}

export interface ProviderMessage {
  role: 'user' | 'assistant'
  content: string | ProviderContentBlock[]
}

export interface ProviderContentBlock {
  type: 'text' | 'tool_use' | 'tool_result' | 'image' | 'thinking' | 'redacted_thinking'
  // text
  text?: string
  // tool_use
  id?: string
  name?: string
  input?: Record<string, unknown>
  // tool_result
  tool_use_id?: string
  content?: string | ProviderContentBlock[]
  is_error?: boolean
  // image
  source?: { type: string; media_type: string; data: string }
  // thinking block
  thinking?: string
  signature?: string
  // Gemini round-trip: thought_signature on tool_use blocks
  _gemini_thought_signature?: string
  _openrouter_reasoning?: OpenRouterReasoning
  _codex_reasoning?: CodexReasoningState
  _openrouter_tool_call_id?: string
  // See services/mcp/decodeStatus.ts.
  _tau_decode_status?: { category: string; fragmentLength?: number }
}

export interface ProviderTool {
  name: string
  description?: string
  input_schema: Record<string, unknown>
  /**
   * Tau-internal, non-enumerable marker added while building provider tool
   * schemas. Native lanes can use it for provider-specific lazy-loading
   * decisions without serializing the marker onto the wire.
   */
  __tau_should_defer?: boolean
  /**
   * Tau-internal, non-enumerable: the tool's advisory input fields
   * (Tool.advisoryInputFields). Shared tool execution drops a malformed one
   * instead of rejecting the call, so lane-side argument checks must ignore
   * them too.
   */
  __tau_advisory_fields?: readonly string[]
  /**
   * Tau-internal, non-enumerable, only on a tool whose description a mod's
   * `tool.describe` changed: a lane that words the tool itself applies the
   * change to its own text (applyWordingChange).
   */
  __tau_wording?: WordingChange
}

// ─── Helper: Build a ProviderStreamResult from an async iterable ────

export function buildProviderStreamResult(
  events: AsyncIterable<AnthropicStreamEvent>,
  fetchAbortController?: AbortController,
): ProviderStreamResult {
  let finalMsg: AnthropicMessage | null = null
  const messageCallbacks: Array<(msg: AnthropicMessage) => void> = []
  let aborted = false

  const collected: AnthropicStreamEvent[] = []

  const iteratorPromise = (async function* () {
    try {
      for await (const event of events) {
        if (aborted) break
        collected.push(event)
        if (event.type === 'message_start' && event.message) {
          finalMsg = event.message
        }
        // Fold final usage from message_delta into finalMsg. Lanes whose
        // usage only lands at end-of-stream (OpenAI Responses, OpenAI
        // Chat final chunk, etc.) emit input/cache tokens here; without
        // this merge the finalMessage() consumer sees the zero'd values
        // that were placeholder on message_start.
        if (event.type === 'message_delta' && finalMsg && event.usage) {
          const u = event.usage
          if (typeof u.output_tokens === 'number') {
            finalMsg.usage.output_tokens = u.output_tokens
          }
          if (typeof u.input_tokens === 'number' && u.input_tokens > 0) {
            finalMsg.usage.input_tokens = u.input_tokens
          }
          if (typeof u.cache_read_input_tokens === 'number' && u.cache_read_input_tokens > 0) {
            finalMsg.usage.cache_read_input_tokens = u.cache_read_input_tokens
          }
          if (typeof u.cache_creation_input_tokens === 'number' && u.cache_creation_input_tokens > 0) {
            finalMsg.usage.cache_creation_input_tokens = u.cache_creation_input_tokens
          }
        }
        if (event.type === 'message_stop' && finalMsg) {
          messageCallbacks.forEach(cb => cb(finalMsg!))
        }
        yield event
      }
    } catch (err: any) {
      // Swallow AbortError — the user cancelled the request via Escape.
      // Re-throw anything else so real errors surface.
      if (err?.name === 'AbortError') return
      throw err
    }
  })()

  const result: ProviderStreamResult = {
    [Symbol.asyncIterator]() {
      return iteratorPromise[Symbol.asyncIterator]()
    },
    async finalMessage() {
      // Drain the iterator if not yet consumed
      if (!finalMsg) {
        for await (const _ of iteratorPromise) {
          if (aborted) break
        }
      }
      if (!finalMsg) {
        throw new Error('Stream ended without producing a message')
      }
      return finalMsg
    },
    on(event: string, cb: (msg: AnthropicMessage) => void) {
      if (event === 'message') messageCallbacks.push(cb)
      return result
    },
    abort() {
      aborted = true
      fetchAbortController?.abort()
    },
  }

  return result
}
