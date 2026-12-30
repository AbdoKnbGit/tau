import type { BetaUsage as Usage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from 'src/services/analytics/index.js'
import { logEvent } from 'src/services/analytics/index.js'
import { recordUnpricedModel } from '../bootstrap/state.js'
import { isFastModeEnabled } from './fastMode.js'
import {
  CLAUDE_3_5_HAIKU_CONFIG,
  CLAUDE_3_5_V2_SONNET_CONFIG,
  CLAUDE_3_7_SONNET_CONFIG,
  CLAUDE_HAIKU_4_5_CONFIG,
  CLAUDE_OPUS_4_1_CONFIG,
  CLAUDE_OPUS_4_5_CONFIG,
  CLAUDE_OPUS_4_6_CONFIG,
  CLAUDE_OPUS_4_7_CONFIG,
  CLAUDE_OPUS_4_8_CONFIG,
  CLAUDE_OPUS_4_CONFIG,
  CLAUDE_FABLE_5_1_CONFIG,
  CLAUDE_FABLE_5_2_CONFIG,
  CLAUDE_FABLE_5_CONFIG,
  CLAUDE_HAIKU_5_5_CONFIG,
  CLAUDE_OPUS_5_CONFIG,
  CLAUDE_OPUS_5_5_CONFIG,
  CLAUDE_OPUS_5_6_CONFIG,
  CLAUDE_SONNET_4_5_CONFIG,
  CLAUDE_SONNET_4_6_CONFIG,
  CLAUDE_SONNET_4_CONFIG,
  CLAUDE_SONNET_5_5_CONFIG,
  CLAUDE_SONNET_5_6_CONFIG,
  CLAUDE_SONNET_5_CONFIG,
} from './model/configs.js'
import {
  firstPartyNameToCanonical,
  getCanonicalName,
  type ModelShortName,
} from './model/model.js'
import { getAPIProvider } from './model/providers.js'
import { alibabaCatalogProviderId } from './model/alibabaCatalog.js'
import { parseAntigravityClaudeTier } from './model/antigravityClaudeTiers.js'
import {
  ensureModelPricesFresh,
  lookupCatalogPrice,
} from './modelPricingCatalog.js'
import { getProviderModelSet } from './model/configs.js'
import { getCommandCodeCatalogCosts } from './model/commandCodeCatalog.js'
import { commandCodeRegistryPrice } from './model/commandCodeRegistry.js'
import { FIREWORKS_AUTO_MODEL, FIREWORKS_MODEL_PREFIX } from './model/fireworksCatalog.js'
import { getXaiCatalogPrice } from './model/xaiCatalog.js'
import { getMetaCatalogPrice } from './model/metaCatalog.js'
import { getTogetherModelMeta } from './model/togetherCatalog.js'
import { lookupGatewayListPrice } from './model/gatewayListPrices.js'
import { isOllamaCloudModel } from './model/localModelContext.js'
import { ollamaCloudCosts } from './model/ollamaCloudCatalog.js'

// @see https://platform.claude.com/docs/en/about-claude/pricing
export type ModelCosts = {
  inputTokens: number
  outputTokens: number
  promptCacheWriteTokens: number
  promptCacheReadTokens: number
  webSearchRequests: number
}

// Standard pricing tier for Sonnet models: $3 input / $15 output per Mtok
export const COST_TIER_3_15 = {
  inputTokens: 3,
  outputTokens: 15,
  promptCacheWriteTokens: 3.75,
  promptCacheReadTokens: 0.3,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for Opus 4/4.1: $15 input / $75 output per Mtok
export const COST_TIER_15_75 = {
  inputTokens: 15,
  outputTokens: 75,
  promptCacheWriteTokens: 18.75,
  promptCacheReadTokens: 1.5,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for Opus 4.5: $5 input / $25 output per Mtok
export const COST_TIER_5_25 = {
  inputTokens: 5,
  outputTokens: 25,
  promptCacheWriteTokens: 6.25,
  promptCacheReadTokens: 0.5,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for Opus 5.5 and 5.6: $4 input / $20 output per Mtok
export const COST_TIER_4_20 = {
  inputTokens: 4,
  outputTokens: 20,
  promptCacheWriteTokens: 5,
  promptCacheReadTokens: 0.2,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for Sonnet 5, also used for Antigravity's Sonnet 5.5: $2 input
// / $10 output per Mtok
export const COST_TIER_2_10 = {
  inputTokens: 2,
  outputTokens: 10,
  promptCacheWriteTokens: 2.5,
  promptCacheReadTokens: 0.2,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Sonnet 5.5 and 5.6: Sonnet 5's rates with cache reads at half the price
export const COST_SONNET_55 = {
  ...COST_TIER_2_10,
  promptCacheReadTokens: 0.1,
} as const satisfies ModelCosts

// Haiku 5.5: $0.10 input / $0.50 output per Mtok, five times that for a
// request whose whole prompt, cached tokens included, is over 100K tokens
export const COST_HAIKU_55 = {
  inputTokens: 0.1,
  outputTokens: 0.5,
  promptCacheWriteTokens: 0.125,
  promptCacheReadTokens: 0.01,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts
const HAIKU_55_LONG_PROMPT_TOKENS = 100_000
const COST_HAIKU_55_LONG_PROMPT = {
  inputTokens: 0.5,
  outputTokens: 2.5,
  promptCacheWriteTokens: 0.625,
  promptCacheReadTokens: 0.05,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Fable 5.2: $8 input / $40 output per Mtok
const COST_FABLE_52 = {
  inputTokens: 8,
  outputTokens: 40,
  promptCacheWriteTokens: 10,
  promptCacheReadTokens: 0.2,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Fable 5 and 5.1: $10 input / $50 output per Mtok, at different cache reads
const COST_FABLE_5 = {
  inputTokens: 10,
  outputTokens: 50,
  promptCacheWriteTokens: 12.5,
  promptCacheReadTokens: 1,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts
const COST_FABLE_51 = {
  ...COST_FABLE_5,
  promptCacheReadTokens: 0.25,
} as const satisfies ModelCosts

// Opus 5.5 in fast mode: twice its standard rates
export const COST_OPUS_55_FAST = {
  inputTokens: 8,
  outputTokens: 40,
  promptCacheWriteTokens: 10,
  promptCacheReadTokens: 0.4,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Fast mode pricing for Opus 4.6: $30 input / $150 output per Mtok
export const COST_TIER_30_150 = {
  inputTokens: 30,
  outputTokens: 150,
  promptCacheWriteTokens: 37.5,
  promptCacheReadTokens: 3,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing for Haiku 3.5: $0.80 input / $4 output per Mtok
export const COST_HAIKU_35 = {
  inputTokens: 0.8,
  outputTokens: 4,
  promptCacheWriteTokens: 1,
  promptCacheReadTokens: 0.08,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing for Haiku 4.5: $1 input / $5 output per Mtok
export const COST_HAIKU_45 = {
  inputTokens: 1,
  outputTokens: 5,
  promptCacheWriteTokens: 1.25,
  promptCacheReadTokens: 0.1,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// ─── Gemini cost tiers ──────────────────────────────────────────────
// Google Gemini pricing (per Mtok). Cache reads are 25% of input cost,
// cache writes are the same as input cost. Web search not applicable.

/** Gemini 2.5 Flash / 3.x Flash: cheapest tier. */
const COST_GEMINI_FLASH: ModelCosts = {
  inputTokens: 0.15,
  outputTokens: 0.6,
  promptCacheWriteTokens: 0.15,
  promptCacheReadTokens: 0.0375,
  webSearchRequests: 0,
}

/** Gemini 2.5 Flash Lite / 3.x Flash Lite: ultra-cheap. */
const COST_GEMINI_FLASH_LITE: ModelCosts = {
  inputTokens: 0.075,
  outputTokens: 0.3,
  promptCacheWriteTokens: 0.075,
  promptCacheReadTokens: 0.01875,
  webSearchRequests: 0,
}

/** Gemini 2.5 Pro / 3.x Pro: premium tier. */
const COST_GEMINI_PRO: ModelCosts = {
  inputTokens: 1.25,
  outputTokens: 10,
  promptCacheWriteTokens: 1.25,
  promptCacheReadTokens: 0.3125,
  webSearchRequests: 0,
}

/** Free OAuth tier — cost is zero (quota-limited instead). */
const COST_GEMINI_FREE: ModelCosts = {
  inputTokens: 0,
  outputTokens: 0,
  promptCacheWriteTokens: 0,
  promptCacheReadTokens: 0,
  webSearchRequests: 0,
}

/**
 * The whole prompt a request occupied, which decides a long-context tier.
 * Tau's buckets are additive: input_tokens excludes the cached ones.
 */
function promptTokensOf(usage: Usage): number {
  return (
    (usage.input_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0)
  )
}

/**
 * Hosts whose models.dev row prices a model ahead of the vendor tables below.
 * Each publishes what it bills under its own spelling of the id, which the
 * tables misread: a dotted `claude-opus-4.8` as Opus 4 ($15/$75 for $5/$25),
 * Opus 5.5 at Opus 5's $5/$25 for $4/$20, every Gemini 3.x and 4 model at the
 * table's $0.15/$0.60 Flash rate (Gemini 4 Carbon is $4/$20), and no `-fast`
 * or long-context premium. Everywhere else the tables still answer first.
 */
const HOST_ROW_FIRST_PROVIDERS: ReadonlySet<string> = new Set([
  'gemini',
  'copilot',
  'opencode',
  'opencodego',
  'vercel',
  'kilocode',
])

/**
 * What the host itself publishes for this exact id: a gateway's own model
 * list (Cline, Kilo, Requesty), else its models.dev row on the hosts above.
 */
function getHostPublishedCosts(model: string, usage: Usage): ModelCosts | null {
  const provider = getAPIProvider()
  const promptTokens = promptTokensOf(usage)
  // Ollama Cloud bills per token at the rates ollama.com publishes; a model
  // on the user's machine stays unpriced.
  if (provider === 'ollama' && isOllamaCloudModel(model)) {
    const cloud = ollamaCloudCosts(model, promptTokens)
    if (cloud) return cloud
  }
  return lookupGatewayListPrice(provider, model, promptTokens)
    ?? (HOST_ROW_FIRST_PROVIDERS.has(provider)
      ? lookupCatalogPrice(provider, model, promptTokens)
      : null)
}

/**
 * Resolve Gemini model cost by prefix matching. Handles two cases:
 *   1. Model is already a Gemini name (e.g. "gemini-2.5-flash")
 *   2. Model is a Claude name (e.g. "claude-opus-4-6") but the active
 *      provider is Gemini — resolve to the mapped Gemini model first
 *
 * Returns null if neither case applies.
 */
function getGeminiModelCosts(model: string, usage: Usage): ModelCosts | null {
  let m = model.toLowerCase()

  // If the model is a Claude name but we're using Gemini provider,
  // resolve it to the actual Gemini model name for cost lookup.
  if (!m.startsWith('gemini-')) {
    try {
      const provider = getAPIProvider()
      if (provider !== 'gemini') return null
      const models = getProviderModelSet('gemini')
      if (m.includes('opus'))       m = models.opus.toLowerCase()
      else if (m.includes('haiku')) m = models.haiku.toLowerCase()
      else                          m = models.sonnet.toLowerCase()
    } catch {
      return null
    }
    // That model's own published rate, as for any id Gemini runs.
    const published = lookupCatalogPrice('gemini', m, promptTokensOf(usage))
    if (published) return published
  }

  if (!m.startsWith('gemini-')) return null

  // Flash Lite variants (cheapest)
  if (m.includes('flash-lite') || m.includes('flash_lite')) {
    return COST_GEMINI_FLASH_LITE
  }
  // Flash variants
  if (m.includes('flash')) {
    return COST_GEMINI_FLASH
  }
  // Pro variants
  if (m.includes('pro')) {
    return COST_GEMINI_PRO
  }
  // Fallback for unrecognized Gemini models → flash pricing (conservative)
  return COST_GEMINI_FLASH
}

/**
 * Anthropic's list price for Antigravity's per-level Claude 5.5 ids, whose
 * canonical name off the Anthropic providers is the generic 'claude-opus' /
 * 'claude-sonnet' reading and so does not reach their price.
 */
function getAntigravityClaudeTierCosts(model: string): ModelCosts | null {
  if (getAPIProvider() !== 'antigravity') return null
  switch (parseAntigravityClaudeTier(model)?.model.id) {
    case 'claude-opus-5-5':
      return COST_TIER_4_20
    case 'claude-sonnet-5-5':
      return COST_TIER_2_10
    default:
      return null
  }
}

/** A `:free` variant no catalog prices: every one Command Code lists is free. */
const COMMAND_CODE_FREE = {
  inputTokens: 0,
  outputTokens: 0,
  promptCacheReadTokens: 0,
  promptCacheWriteTokens: 0,
  webSearchRequests: 0,
} as const satisfies ModelCosts

/**
 * Command Code's published rates, by exact id. Its own catalog answers first
 * (the copy listModels last fetched, else the one bundled at build time), then
 * models.dev's `commandcode` rows, then Tau's table. A model none of them
 * lists stays unpriced: matching on the nearest name billed Kimi K3.1 Pro at
 * Kimi K3's rate. Long-context tiers apply to the whole prompt the request
 * occupied, cached tokens included.
 */
function getCommandCodeModelCosts(model: string, usage: Usage): ModelCosts | null {
  if (getAPIProvider() !== 'commandcode') return null
  const promptTokens = promptTokensOf(usage)
  return commandCodeRegistryPrice(model, promptTokens)
    ?? lookupCatalogPrice('commandcode', model, promptTokens)
    ?? getCommandCodeCatalogCosts(model)
    ?? (/:free$/i.test(model.trim()) ? COMMAND_CODE_FREE : null)
}

/**
 * The model a response is priced at. Fireworks' Nexus Auto (`auto`) picks a
 * model for each turn, names it in the response, and bills the turn at that
 * model's rate; every other response is priced as requested.
 */
export function pricedModel(requested: string, served: string | undefined): string {
  return getAPIProvider() === 'fireworks'
    && requested.trim() === FIREWORKS_AUTO_MODEL
    && typeof served === 'string' && served.trim()
    ? served.trim()
    : requested
}

/**
 * Rates for a model Nexus Auto served, which responses name by bare id. A
 * Fireworks model or router (`glm-5p3`, `kimi-k3-fast`) bills at its
 * serverless rate. A closed model (`claude-opus-5-5`, `gpt-6.1-sol`) bills to
 * the Anthropic or OpenAI key connected to the Fireworks account, at that
 * vendor's own rate.
 */
function getFireworksServedModelCosts(model: string, usage: Usage): ModelCosts | null {
  const id = model.trim()
  if (getAPIProvider() !== 'fireworks' || !id || id.includes('/')) return null
  const promptTokens = promptTokensOf(usage)
  return lookupCatalogPrice('fireworks', `${FIREWORKS_MODEL_PREFIX}${id}`, promptTokens)
    ?? lookupCatalogPrice('fireworks', `accounts/fireworks/routers/${id}`, promptTokens)
    ?? lookupCatalogPrice('firstParty', id, promptTokens)
    ?? lookupCatalogPrice('openai', id, promptTokens)
}

/**
 * xAI's published rates, live from /v1/models when recorded. A request whose
 * prompt reaches the long-context threshold (200k) is billed at the higher
 * rate for every token, and the US regional endpoint at 1.1x. xAI has no
 * cache-write charge: an uncached prompt token is a plain input token.
 */
function getXaiModelCosts(model: string, usage: Usage): ModelCosts | null {
  if (getAPIProvider() !== 'xai') return null
  const price = getXaiCatalogPrice(model, promptTokensOf(usage), process.env.XAI_BASE_URL)
  if (!price) return null
  return {
    inputTokens: price.input,
    outputTokens: price.output,
    promptCacheReadTokens: price.cachedInput,
    promptCacheWriteTokens: price.input,
    webSearchRequests: 0,
  }
}

/**
 * Meta's published rates (models.dev, checked against dev.meta.ai's pricing
 * page), with no regional premium and no cache-write charge, so an uncached
 * prompt token is a plain input token. Muse Ember bills a prompt over 200K
 * tokens, cached ones included, wholly at its long-context rate. Contributor
 * ids are their own rows at their own rates.
 */
function getMetaModelCosts(model: string, usage: Usage): ModelCosts | null {
  if (getAPIProvider() !== 'meta') return null
  const price = getMetaCatalogPrice(model, promptTokensOf(usage))
  if (!price) return null
  return {
    inputTokens: price.input,
    outputTokens: price.output,
    promptCacheReadTokens: price.cachedInput,
    promptCacheWriteTokens: price.input,
    webSearchRequests: 0,
  }
}

/**
 * Together's own list price, for a model the models.dev catalogue has not
 * priced: before its first download, or where it does not list the model.
 * Together does not charge for cache writes.
 */
function getTogetherListedCosts(model: string): ModelCosts | null {
  if (getAPIProvider() !== 'together') return null
  const price = getTogetherModelMeta(model)?.price
  if (!price) return null
  const [inputTokens, promptCacheReadTokens, outputTokens] = price
  return {
    inputTokens,
    outputTokens,
    promptCacheReadTokens,
    promptCacheWriteTokens: inputTokens,
    webSearchRequests: 0,
  }
}

/**
 * Get the cost tier for Opus 4.6 based on fast mode.
 */
export function getOpus46CostTier(fastMode: boolean): ModelCosts {
  if (isFastModeEnabled() && fastMode) {
    return COST_TIER_30_150
  }
  return COST_TIER_5_25
}

/** What a model costs in fast mode, or undefined when Tau has none for it. */
export function getFastModeCosts(model: string): ModelCosts | undefined {
  return getCanonicalName(model) === 'claude-opus-5-5'
    ? COST_OPUS_55_FAST
    : undefined
}

// @[MODEL LAUNCH]: Add a pricing entry for the new model below.
// Costs from https://platform.claude.com/docs/en/about-claude/pricing
// Web search cost: $10 per 1000 requests = $0.01 per request
export const MODEL_COSTS: Record<ModelShortName, ModelCosts> = {
  [firstPartyNameToCanonical(CLAUDE_3_5_HAIKU_CONFIG.firstParty)]:
    COST_HAIKU_35,
  [firstPartyNameToCanonical(CLAUDE_HAIKU_4_5_CONFIG.firstParty)]:
    COST_HAIKU_45,
  [firstPartyNameToCanonical(CLAUDE_3_5_V2_SONNET_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_3_7_SONNET_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_SONNET_4_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_SONNET_4_5_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_SONNET_4_6_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_CONFIG.firstParty)]: COST_TIER_15_75,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_1_CONFIG.firstParty)]:
    COST_TIER_15_75,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_5_CONFIG.firstParty)]:
    COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_6_CONFIG.firstParty)]:
    COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_7_CONFIG.firstParty)]:
    COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_8_CONFIG.firstParty)]:
    COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_OPUS_5_CONFIG.firstParty)]: COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_OPUS_5_5_CONFIG.firstParty)]: COST_TIER_4_20,
  [firstPartyNameToCanonical(CLAUDE_OPUS_5_6_CONFIG.firstParty)]: COST_TIER_4_20,
  [firstPartyNameToCanonical(CLAUDE_SONNET_5_CONFIG.firstParty)]:
    COST_TIER_2_10,
  [firstPartyNameToCanonical(CLAUDE_SONNET_5_5_CONFIG.firstParty)]:
    COST_SONNET_55,
  [firstPartyNameToCanonical(CLAUDE_SONNET_5_6_CONFIG.firstParty)]:
    COST_SONNET_55,
  [firstPartyNameToCanonical(CLAUDE_HAIKU_5_5_CONFIG.firstParty)]:
    COST_HAIKU_55,
  [firstPartyNameToCanonical(CLAUDE_FABLE_5_CONFIG.firstParty)]: COST_FABLE_5,
  [firstPartyNameToCanonical(CLAUDE_FABLE_5_1_CONFIG.firstParty)]:
    COST_FABLE_51,
  [firstPartyNameToCanonical(CLAUDE_FABLE_5_2_CONFIG.firstParty)]:
    COST_FABLE_52,
  // Off the Anthropic providers Claude 5 ids keep their earlier reading,
  // 'claude-opus' (see getCanonicalName), and the price it had before.
  [firstPartyNameToCanonical(CLAUDE_OPUS_5_CONFIG.firstParty, false)]:
    COST_TIER_5_25,
}

/** The table's price for a model at a prompt of this many tokens. */
export function getTableModelCosts(
  model: string,
  promptTokens: number,
): ModelCosts | undefined {
  const costs = MODEL_COSTS[getCanonicalName(model)]
  return costs === COST_HAIKU_55 && promptTokens > HAIKU_55_LONG_PROMPT_TOKENS
    ? COST_HAIKU_55_LONG_PROMPT
    : costs
}

/**
 * What cache writes kept for an hour cost on top of the five-minute rate the
 * tables hold: Anthropic bills them at twice the input price. Counted for the
 * Claude API only, where Tau asks for the hour (see getCacheControl).
 */
function hourCacheWriteSurcharge(modelCosts: ModelCosts, usage: Usage): number {
  if (getAPIProvider() !== 'firstParty') return 0
  const tokens = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0
  return (
    (tokens / 1_000_000) *
    (modelCosts.inputTokens * 2 - modelCosts.promptCacheWriteTokens)
  )
}

/**
 * Calculates the USD cost based on token usage and model cost configuration
 */
function tokensToUSDCost(modelCosts: ModelCosts, usage: Usage): number {
  return (
    (usage.input_tokens / 1_000_000) * modelCosts.inputTokens +
    (usage.output_tokens / 1_000_000) * modelCosts.outputTokens +
    ((usage.cache_read_input_tokens ?? 0) / 1_000_000) *
      modelCosts.promptCacheReadTokens +
    ((usage.cache_creation_input_tokens ?? 0) / 1_000_000) *
      modelCosts.promptCacheWriteTokens +
    hourCacheWriteSurcharge(modelCosts, usage) +
    (usage.server_tool_use?.web_search_requests ?? 0) *
      modelCosts.webSearchRequests
  )
}

/**
 * Published per-token prices for a model, or null when none are known.
 *
 * Null is deliberate and load-bearing. This table covers Claude and Gemini;
 * a third-party model such as `deepseek-v4-flash` or `glm-4` appears in
 * neither, and this previously returned the DEFAULT MODEL's prices for those -
 * quietly billing DeepSeek tokens at Claude rates, off by an order of
 * magnitude in the direction that alarms people. A missing price is not a
 * reason to substitute someone else's.
 */
export function getModelCosts(model: string, usage: Usage): ModelCosts | null {
  // What the host itself publishes for this id comes before the vendor tables.
  const hostCosts = getHostPublishedCosts(model, usage)
  if (hostCosts) return hostCosts

  // Gemini models next — they use prefix matching, not canonical names.
  const geminiCosts = getGeminiModelCosts(model, usage)
  if (geminiCosts) return geminiCosts

  const antigravityClaudeCosts = getAntigravityClaudeTierCosts(model)
  if (antigravityClaudeCosts) return antigravityClaudeCosts

  const commandCodeCosts = getCommandCodeModelCosts(model, usage)
  if (commandCodeCosts) return commandCodeCosts

  const fireworksServedCosts = getFireworksServedModelCosts(model, usage)
  if (fireworksServedCosts) return fireworksServedCosts

  const xaiCosts = getXaiModelCosts(model, usage)
  if (xaiCosts) return xaiCosts

  const metaCosts = getMetaModelCosts(model, usage)
  if (metaCosts) return metaCosts

  const shortName = getCanonicalName(model)

  // Check if this is a current Opus model with fast mode active.
  if (
    shortName === firstPartyNameToCanonical(CLAUDE_OPUS_4_8_CONFIG.firstParty)
    || shortName === firstPartyNameToCanonical(CLAUDE_OPUS_4_7_CONFIG.firstParty)
    || shortName === firstPartyNameToCanonical(CLAUDE_OPUS_4_6_CONFIG.firstParty)
  ) {
    const isFastMode = usage.speed === 'fast'
    return getOpus46CostTier(isFastMode)
  }

  const fastCosts = usage.speed === 'fast' ? getFastModeCosts(model) : undefined
  const costs = fastCosts ?? getTableModelCosts(model, promptTokensOf(usage))
  if (costs) return costs

  // Not a model this build ships prices for. The models.dev catalogue keys
  // entries by provider and by the provider's own model id, so a hit here is
  // an exact match for what this session is actually running.
  // Which long-context tier applies is decided by the whole prompt the
  // provider metered.
  const contextTokens = promptTokensOf(usage)
  // Model Studio bills its Singapore and Beijing endpoints at different rates
  // for the same model id, and they are separate catalogue entries, so the
  // configured endpoint decides which table applies.
  const provider = getAPIProvider()
  const catalogProvider =
    provider === 'alibaba' ? alibabaCatalogProviderId() : provider
  const published = lookupCatalogPrice(catalogProvider, model, contextTokens)
  if (published) return published

  const togetherCosts = getTogetherListedCosts(model)
  if (togetherCosts) {
    ensureModelPricesFresh()
    return togetherCosts
  }

  trackUnknownModelCost(model, shortName, usage)
  return null
}

/** Every token that went unpriced, so the note can quantify the shortfall. */
function totalTokens(usage: Usage): number {
  return (
    (usage.input_tokens ?? 0) +
    (usage.output_tokens ?? 0) +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0)
  )
}

function trackUnknownModelCost(
  model: string,
  shortName: ModelShortName,
  usage: Usage,
): void {
  logEvent('tengu_unknown_model_cost', {
    model: model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    shortName:
      shortName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  recordUnpricedModel(model, totalTokens(usage))
  // Meeting a model we cannot price is the only reason to want the catalogue,
  // so the download is triggered here rather than at startup. A session that
  // only runs models we already price never fetches anything.
  ensureModelPricesFresh()
}

// Calculate the cost of a query in US dollars.
// If the model's costs are not found, use the default model's costs.
export function calculateUSDCost(resolvedModel: string, usage: Usage): number {
  const modelCosts = getModelCosts(resolvedModel, usage)
  // Unpriced usage contributes nothing, so the running total is a floor made
  // only of usage we can actually price. getUnpricedModels() names what was
  // left out - a total presented without that is the misleading half.
  if (!modelCosts) return 0
  return tokensToUSDCost(modelCosts, usage)
}

/**
 * Calculate cost from raw token counts without requiring a full BetaUsage object.
 * Useful for side queries (e.g. classifier) that track token counts independently.
 */
export function calculateCostFromTokens(
  model: string,
  tokens: {
    inputTokens: number
    outputTokens: number
    cacheReadInputTokens: number
    cacheCreationInputTokens: number
  },
): number {
  const usage: Usage = {
    input_tokens: tokens.inputTokens,
    output_tokens: tokens.outputTokens,
    cache_read_input_tokens: tokens.cacheReadInputTokens,
    cache_creation_input_tokens: tokens.cacheCreationInputTokens,
  } as Usage
  return calculateUSDCost(model, usage)
}

function formatPrice(price: number): string {
  // Format price: integers without decimals, others with 2 decimal places
  // e.g., 3 -> "$3", 0.8 -> "$0.80", 22.5 -> "$22.50"
  if (Number.isInteger(price)) {
    return `$${price}`
  }
  return `$${price.toFixed(2)}`
}

/**
 * Format model costs as a pricing string for display
 * e.g., "$3/$15 per Mtok"
 */
export function formatModelPricing(costs: ModelCosts): string {
  return `${formatPrice(costs.inputTokens)}/${formatPrice(costs.outputTokens)} per Mtok`
}

/**
 * Get formatted pricing string for a model
 * Accepts either a short name or full model name
 * Returns undefined if model is not found
 */
export function getModelPricingString(model: string): string | undefined {
  const shortName = getCanonicalName(model)
  const costs = MODEL_COSTS[shortName]
  if (!costs) return undefined
  return formatModelPricing(costs)
}
