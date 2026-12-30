/**
 * AgentRouter transformer (https://agentrouter.org).
 *
 * Independent OpenRouter-style gateway. Speaks the OpenAI Chat
 * Completions wire format. The picker lists what `/v1/models` returns for
 * the key, since the gateway's line-up moves: on 2026-12-29 it served none
 * of the five models models.dev lists for it. The curated catalog below, that
 * day's agentrouter.org/pricing, answers whenever that call fails.
 *
 * cache_control: passed through with `last-only` placement for the
 * Claude rows so the upstream Anthropic gateway sees the rolling
 * 3-breakpoint cache anchor (system + last two user/tool turns) and
 * actually hits the prefix cache instead of cold-writing every turn.
 * For GLM and DeepSeek rows the field is stripped — those upstreams
 * don't honor Anthropic-style cache_control and may 400 on unknown
 * fields. Their server-side implicit caches still work without it.
 *
 * prompt_cache_key: stamped from the stable claudex sessionId on Claude
 * rows. Without it the gateway free-routes each turn to a different
 * upstream Anthropic backend, so the cache_control breakpoints land on
 * a cold prefix every time — visible as both ~100% cache-write usage
 * and the ~1-minute prefill latency users see on long sessions. The
 * key alone gives the gateway enough affinity hint to keep a session
 * pinned to the same backend, which is where the markers actually hit.
 */

import type { Transformer, TransformContext } from './base.js'
import { getCompatRequestEffort } from '../../../utils/model/compatEffort.js'
import type { OpenAIChatRequest } from './shared_types.js'

const AGENTROUTER_MODELS: Array<{ id: string; name: string }> = [
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
  { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
]

/** Image, speech and embedding rows a chat picker has no use for. */
const AGENTROUTER_NON_CHAT = /(?:embed|rerank|moderation|whisper|tts|speech|audio|dall-e|image|video)/i

function isClaudeModel(model: string): boolean {
  return model.toLowerCase().startsWith('claude-')
}

export const agentrouterTransformer: Transformer = {
  id: 'agentrouter',
  displayName: 'AgentRouter',
  defaultBaseUrl: 'https://agentrouter.org/v1',

  supportsStrictMode: () => true,

  clampMaxTokens(requested: number): number {
    return requested > 8192 ? 8192 : requested
  },

  transformRequest(body: OpenAIChatRequest, ctx: TransformContext): OpenAIChatRequest {
    // Anchor the gateway to the same upstream backend across turns.
    // Only Claude rows benefit (cache_control breakpoints are Claude-only
    // here); the other families either implicit-cache server-side or
    // don't cache at all. Field is silently ignored on backends that
    // don't recognize it, so adding it for non-Claude rows is harmless
    // but unnecessary.
    if (ctx.sessionId && isClaudeModel(body.model)) {
      body.prompt_cache_key = ctx.sessionId
    }
    const effort = getCompatRequestEffort('agentrouter', body.model, ctx.effortValue)
    if (effort) body.reasoning = { effort }
    else delete body.reasoning
    return body
  },

  schemaDropList(): Set<string> {
    return new Set(['$schema', '$id', '$ref', '$comment'])
  },

  contextExceededMarkers(): string[] {
    return ['context length', 'context_length_exceeded', 'prompt is too long', 'maximum context']
  },

  preferredEditFormat(model: string): 'apply_patch' | 'edit_block' | 'str_replace' {
    if (isClaudeModel(model)) return 'apply_patch'
    return 'edit_block'
  },

  smallFastModel(_model: string): string | null {
    // The one row every key group can call.
    return 'deepseek-v4.1-flash'
  },

  cacheControlMode(model: string): 'none' | 'passthrough' | 'last-only' {
    if (isClaudeModel(model)) return 'last-only'
    return 'none'
  },

  staticCatalog(): Array<{ id: string; name: string }> {
    return AGENTROUTER_MODELS.map(m => ({ ...m }))
  },

  preferLiveModelCatalog(): boolean {
    return true
  },

  filterModelCatalog(models) {
    return models.filter(model => !AGENTROUTER_NON_CHAT.test(model.id))
  },
}
