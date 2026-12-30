/**
 * Together AI transformer (https://www.together.ai).
 *
 * OpenAI Chat Completions endpoint at https://api.together.ai/v1, Bearer
 * TOGETHER_API_KEY. The picker shows the curated list in
 * utils/model/togetherCatalog.ts; set `TOGETHER_MODELS` (comma-separated ids)
 * to replace it.
 *
 * Cache: automatic, on the rendered prompt. The lane replays Together's
 * history like GLM's, Moonshot's and MiniMax's (direct_history.ts): a stable
 * system message, the environment block frozen for the session, and each
 * assistant turn with the thinking it came with. `prompt_cache_key` sends a
 * conversation to the servers that hold its prefix.
 * https://docs.together.ai/docs/inference/chat/prompt-caching
 */

import type { ModelInfo, ProviderMessage } from '../../../services/api/providers/base_provider.js'
import { compatEffortLevels, getCompatEffort, type CompatEffort } from '../../../utils/model/compatEffort.js'
import { getTogetherModelMeta, TOGETHER_MODELS } from '../../../utils/model/togetherCatalog.js'
import { describeUnsendableMedia } from '../../shared/media_blocks.js'
import type { Transformer, TransformContext } from './base.js'
import type { OpenAIChatRequest } from './shared_types.js'

function buildTogetherCatalog(): ModelInfo[] {
  const override = process.env.TOGETHER_MODELS?.trim()
  if (override) {
    return override
      .split(',')
      .map(part => part.trim())
      .filter(part => part.length > 0)
      .map(id => ({
        id,
        name: id.slice(id.lastIndexOf('/') + 1),
        supportsToolCalling: true,
        provider: 'Together AI',
      }))
  }
  return TOGETHER_MODELS.map(entry => ({
    id: entry.id,
    name: entry.name,
    contextWindow: entry.contextWindow,
    provider: 'Together AI',
    tags: entry.images.length > 0 ? [...entry.tags, 'vision'] : entry.tags,
    supportsToolCalling: true,
  }))
}

/**
 * A level as Together takes it. Models that only switch thinking on and off do
 * it through `reasoning.enabled`; the rest read `reasoning_effort`. Neither is
 * sent without a choice, so the model keeps its own default.
 */
function thinkingFields(
  model: string,
  effort: CompatEffort | undefined,
): Pick<OpenAIChatRequest, 'reasoning' | 'reasoning_effort'> {
  if (effort === undefined) return {}
  const switches = getTogetherModelMeta(model)?.toggle ?? compatEffortLevels('together', model).includes('on')
  if (effort === 'on' || (effort === 'none' && switches)) return { reasoning: { enabled: effort === 'on' } }
  return { reasoning_effort: effort }
}

/**
 * The conversation with each picture of a type the model does not read
 * replaced by a note saying so. The server refuses such a picture, and since
 * the history is sent again on every turn, one would stop the conversation for
 * good. Decided by the picture alone, so an earlier turn never changes.
 */
export function withReadableTogetherImages(
  messages: ProviderMessage[],
  model: string,
): ProviderMessage[] {
  const readable = getTogetherModelMeta(model)?.images
  return readable?.length ? replaceUnreadableImages(messages, readable) : messages
}

/** Walks messages, and tool results inside them. An untouched item, or a whole untouched list, is returned as it is. */
function replaceUnreadableImages<T>(items: T[], readable: readonly string[]): T[] {
  let changed = false
  const out = items.map(item => {
    const { type, source, content } = (item ?? {}) as { type?: string; source?: { media_type?: string }; content?: unknown }
    const mediaType = source?.media_type === 'image/jpg' ? 'image/jpeg' : source?.media_type
    if (type === 'image' && mediaType && !readable.includes(mediaType)) {
      changed = true
      return { type: 'text', text: describeUnsendableMedia(item, 'this model does not read this image type') } as T
    }
    if (!Array.isArray(content)) return item
    const inner = replaceUnreadableImages(content, readable)
    if (inner === content) return item
    changed = true
    return { ...item, content: inner }
  })
  return changed ? out : items
}

export const togetherTransformer: Transformer = {
  id: 'together',
  displayName: 'Together AI',
  defaultBaseUrl: 'https://api.together.ai/v1',

  supportsStrictMode: () => false,

  clampMaxTokens(requested: number): number {
    return requested
  },

  transformRequest(body: OpenAIChatRequest, ctx: TransformContext): OpenAIChatRequest {
    const row = getTogetherModelMeta(body.model)
    // A listed id typed in another letter case goes out as Together spells it.
    if (row) body.model = row.id
    if (ctx.sessionId) body.prompt_cache_key = ctx.sessionId
    // Together refuses a prompt that leaves no room for `max_tokens`. On the
    // 131K models Tau's larger answer limit would not fit above the point
    // where it compacts; a quarter of the window does. Longer windows never
    // reach this.
    if (row && body.max_tokens !== undefined) {
      body.max_tokens = Math.min(body.max_tokens, Math.floor(row.contextWindow / 4))
    }
    Object.assign(body, thinkingFields(body.model, getCompatEffort('together', body.model, ctx.effortValue)))
    // GLM drops the thinking of earlier turns from the prompt unless told to
    // keep it, which moves the prompt under the cache on every new message.
    // https://docs.together.ai/docs/glm-5.3-quickstart#preserve-thinking-across-turns
    if (/^zai-org\/glm-/i.test(body.model)) {
      ;(body as unknown as Record<string, unknown>).chat_template_kwargs = { clear_thinking: false }
    }
    return body
  },

  schemaDropList(): Set<string> {
    return new Set(['$schema', '$id', '$ref', '$comment', 'strict'])
  },

  contextExceededMarkers(): string[] {
    return ['maximum context', 'context length', 'context_length_exceeded', '`inputs` tokens', 'prompt is too long', 'token limit', 'too long']
  },

  preferredEditFormat(_model: string): 'apply_patch' | 'edit_block' | 'str_replace' {
    return 'edit_block'
  },

  smallFastModel(_model: string): string | null {
    return null
  },

  cacheControlMode(): 'none' | 'passthrough' | 'last-only' {
    return 'none'
  },

  staticCatalog(): ModelInfo[] {
    return buildTogetherCatalog()
  },
}
