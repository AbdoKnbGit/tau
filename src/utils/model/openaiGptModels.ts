import type { ModelInfo } from '../../services/api/providers/base_provider.js'
import type { APIProvider } from './providers.js'

/**
 * The OpenAI (Codex) model catalog, shared by the Codex lane and the legacy
 * OpenAI provider. Ids and windows are models.dev's (GPT-6.2 Sol and Astra
 * checked 2026-12-01, GPT-6.3 Astra 2026-12-17, paid plans only): every
 * listed model has a 1,050,000-token window whose
 * prompt ceiling is 922,000 tokens; contextWindows.ts holds compaction to that
 * ceiling from the same catalog. Every row takes image input (`vision`).
 *
 * Which rows an account can call depends on its ChatGPT plan; the list is the
 * same for everyone, and a row the plan does not include fails on request.
 */
export const OPENAI_CODEX_MODELS: readonly ModelInfo[] = [
  { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 1050000, supportsToolCalling: true, tags: ['reasoning', 'vision'] },
  { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', contextWindow: 1050000, supportsToolCalling: true, tags: ['reasoning', 'vision'] },
  { id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', contextWindow: 1050000, supportsToolCalling: true, tags: ['reasoning', 'vision'] },
  { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', contextWindow: 1050000, supportsToolCalling: true, tags: ['reasoning', 'vision'] },
  { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', contextWindow: 1050000, supportsToolCalling: true, tags: ['reasoning', 'vision'] },
  { id: 'gpt-6-sol', name: 'GPT-6 Sol', contextWindow: 1050000, supportsToolCalling: true, tags: ['recommended', 'reasoning', 'vision'] },
  { id: 'gpt-6-astra', name: 'GPT-6 Astra', contextWindow: 1050000, supportsToolCalling: true, tags: ['reasoning', 'vision'] },
  { id: 'gpt-6-luna', name: 'GPT-6 Luna', contextWindow: 1050000, supportsToolCalling: true, tags: ['fast', 'reasoning', 'vision'] },
  { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', contextWindow: 1050000, supportsToolCalling: true, tags: ['reasoning', 'vision'] },
  { id: 'gpt-5.6-terra', name: 'GPT-5.6 Terra', contextWindow: 1050000, supportsToolCalling: true, tags: ['reasoning', 'vision'] },
  { id: 'gpt-5.6-luna', name: 'GPT-5.6 Luna', contextWindow: 1050000, supportsToolCalling: true, tags: ['fast', 'reasoning', 'vision'] },
]

/**
 * Whether the OpenAI catalog lists a model as taking image input, or
 * undefined for a model it does not list.
 */
export function openAICatalogImageInput(model: string): boolean | undefined {
  const id = model.trim().toLowerCase().replace(/^openai\//, '')
  const row = OPENAI_CODEX_MODELS.find(candidate => candidate.id === id)
  return row ? row.tags?.includes('vision') === true : undefined
}

/**
 * What a tier alias (`haiku`, `sonnet`, `opus`) resolves to on the OpenAI
 * provider: subagents and helper queries. A model ChatGPT accounts can use
 * (`gpt-5.4-mini` is refused there), and one fixed model whatever the parent
 * runs, so a resumed subagent keeps the model, and with it the prompt cache,
 * it started on.
 */
export const OPENAI_AGENT_MODEL = 'gpt-6-luna'

/**
 * Whether OpenAI appends top-level `instructions` after the input for a model,
 * past the cached prefix and at the full input price on every request. True
 * from GPT-6.2 on; there the prompt has to lead the input as a developer
 * message to be cached. An id that does not state a version counts as older.
 */
export function openAIInstructionsFollowInput(model: string): boolean {
  const id = model.trim().toLowerCase().replace(/^openai\//, '')
  // One digit: Azure deployments of GPT-3.5 are called `gpt-35-...`.
  const version = /^gpt-(\d)(?:\.(\d+))?(?![\d.])/.exec(id)
  if (!version) return false
  const major = Number(version[1])
  return major > 6 || (major === 6 && Number(version[2] ?? 0) >= 2)
}

export function isConcreteOpenAIGptModelForProvider(
  value: unknown,
  provider: APIProvider | string,
): value is string {
  if (typeof value !== 'string') return false
  const normalized = value.toLowerCase()
  if (provider === 'openai') {
    return normalized.startsWith('gpt-')
  }
  if (provider === 'openrouter') {
    return normalized.startsWith('openai/gpt-') || normalized.startsWith('gpt-')
  }
  return false
}

export function selectFreshOpenAIGptModelForProvider({
  fallback,
  selected,
  provider,
  renderedMainLoopModel,
}: {
  fallback: string
  selected: unknown
  provider: APIProvider
  renderedMainLoopModel?: string
}): string {
  if (provider !== 'openai' && provider !== 'openrouter') return fallback
  if (renderedMainLoopModel !== undefined && fallback !== renderedMainLoopModel) {
    return fallback
  }
  return isConcreteOpenAIGptModelForProvider(selected, provider)
    ? selected
    : fallback
}
