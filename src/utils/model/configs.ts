import { getMainLoopModelOverride } from '../../bootstrap/state.js'
import { loadOpenCodeApiKeyFromAuthFile } from '../opencodeAuth.js'
import { isConcreteOpenAIGptModelForProvider, OPENAI_AGENT_MODEL } from './openaiGptModels.js'
import type { ModelName } from './model.js'
import type { APIProvider } from './providers.js'
import { alibabaBaseUrl } from './alibabaCatalog.js'

/** Anthropic-native provider keys only (used by Claude model configs) */
export type AnthropicProvider = Extract<APIProvider, 'firstParty' | 'bedrock' | 'vertex' | 'foundry'>

/** Model config mapping for Anthropic-native providers */
export type ModelConfig = Record<AnthropicProvider, ModelName>

// ─── Third-Party Provider Tier System ───────────────────────────────
//
// Each third-party provider offers models at different access tiers:
//   free  — no payment required, rate-limited
//   pro   — requires API key with billing, standard limits
//   plus  — premium tier or enterprise, highest limits
//
// The tier is determined by PROVIDER_TIER env var or auto-detected
// from the API key format / account status.
//
// Model IDs are pinned to confirmed-working identifiers as of 2025-Q4.
// Override any model via env vars (e.g. OPENAI_MODEL_OPUS).

export type ProviderTier = 'free' | 'pro' | 'plus'

const GLM_BASE_URL = process.env.GLM_BASE_URL
  ?? process.env.GLM_API_URL
  ?? process.env.BIGMODEL_BASE_URL
  ?? process.env.ZHIPU_BASE_URL
  ?? process.env.ZAI_BASE_URL
  ?? process.env.Z_AI_BASE_URL
  ?? 'https://open.bigmodel.cn/api/paas/v4'

const MOONSHOT_BASE_URL = process.env.MOONSHOT_BASE_URL
  ?? process.env.MOONSHOT_API_BASE_URL
  ?? 'https://api.moonshot.ai/v1'

const MINIMAX_BASE_URL = process.env.MINIMAX_BASE_URL
  ?? process.env.MINIMAX_API_BASE_URL
  ?? 'https://api.minimax.io/v1'

// Alibaba Model Studio. DASHSCOPE_BASE_URL selects the region, and the region
// selects the price table too, so the one function owns both decisions.
const ALIBABA_BASE_URL = alibabaBaseUrl()

const MISTRAL_BASE_URL = process.env.MISTRAL_BASE_URL
  ?? process.env.MISTRAL_API_BASE_URL
  ?? 'https://api.mistral.ai/v1'

const LMSTUDIO_BASE_URL = process.env.LMSTUDIO_BASE_URL
  ?? process.env.LM_STUDIO_BASE_URL
  ?? 'http://localhost:1234/v1'

const MODELROUTER_BASE_URL = process.env.MODELROUTER_BASE_URL
  ?? process.env.MODEL_ROUTER_BASE_URL
  ?? process.env.LXG2IT_BASE_URL
  ?? 'https://api.lxg2it.com/v1'

const VERCEL_AI_GATEWAY_BASE_URL = process.env.VERCEL_AI_GATEWAY_BASE_URL
  ?? process.env.AI_GATEWAY_BASE_URL
  ?? 'https://ai-gateway.vercel.sh/v1'

const REQUESTY_BASE_URL = process.env.REQUESTY_BASE_URL
  ?? 'https://router.requesty.ai/v1'

const OPENCODE_BASE_URL = process.env.OPENCODE_BASE_URL
  ?? process.env.OPENCODE_ZEN_BASE_URL
  ?? 'https://opencode.ai/zen/v1'

const OPENCODE_GO_BASE_URL = process.env.OPENCODE_GO_BASE_URL
  ?? 'https://opencode.ai/zen/go/v1'

// Default opus/sonnet/haiku mapping for OpenCode Go (real Go models, override
// via OPENCODE_GO_MODEL_*). Used only for subagent/tier resolution — the live
// roster is fetched from /zen/go/v1/models.
const GO_DEFAULT_MODELS = {
  opus:   process.env.OPENCODE_GO_MODEL_OPUS   ?? 'kimi-k3.1-pro',
  sonnet: process.env.OPENCODE_GO_MODEL_SONNET ?? 'glm-5.4',
  haiku:  process.env.OPENCODE_GO_MODEL_HAIKU  ?? 'deepseek-v4.1-flash',
}

const MIMO_BASE_URL = process.env.MIMO_BASE_URL
  ?? process.env.XIAOMI_MIMO_BASE_URL
  ?? 'https://api.xiaomimimo.com/v1'

const LXD_BASE_URL = process.env.LXD_BASE_URL
  ?? process.env.LXDS_BASE_URL
  ?? 'https://api.lxds.org/v1'

const XAI_BASE_URL = process.env.XAI_BASE_URL ?? 'https://api.x.ai/v1'

const META_BASE_URL = process.env.META_BASE_URL?.trim() || 'https://api.meta.ai/v1'

const FIREWORKS_BASE_URL = process.env.FIREWORKS_BASE_URL
  ?? 'https://api.fireworks.ai/inference/v1'

const TOGETHER_BASE_URL = process.env.TOGETHER_BASE_URL
  ?? 'https://api.together.ai/v1'

const COMMANDCODE_BASE_URL = normalizeCommandCodeBaseUrl(
  process.env.COMMANDCODE_BASE_URL
  ?? process.env.COMMAND_CODE_BASE_URL
  ?? process.env.CMD_BASE_URL
  ?? 'https://api.commandcode.ai/provider/v1',
)

const MODELROUTER_DEFAULT_OPUS = 'claude-opus-4-7'
const MODELROUTER_DEFAULT_SONNET = 'claude-sonnet-4-6'
const MODELROUTER_DEFAULT_HAIKU = 'claude-haiku-4-5'

export interface TierModelSet {
  opus: string    // Best reasoning / most capable model
  sonnet: string  // Balanced quality/speed for everyday tasks
  haiku: string   // Fastest / cheapest for simple tasks
}

export interface ProviderModelConfig {
  /** Human-readable provider name */
  displayName: string
  /** Provider API base URL */
  baseUrl: string
  /** Auth header format: 'bearer' for Authorization: Bearer, 'x-api-key' for custom */
  authType: 'bearer' | 'x-api-key'
  /** Env var name for the API key */
  apiKeyEnv: string
  /** Models available at each tier */
  tiers: Record<ProviderTier, TierModelSet>
  /** Which tier to use when none is explicitly set — typically 'pro' for paid keys */
  defaultTier: ProviderTier
  /** Whether the provider supports streaming */
  supportsStreaming: boolean
  /** Whether the provider supports tool/function calling */
  supportsToolCalling: boolean
}

const AGENTROUTER_MODEL_IDS = new Set([
  'deepseek-v4.1-flash',
  'gemini-4-carbon',
  'gemini-4-neon',
  'gpt-6.3-astra',
])

export function isAgentRouterModelId(model: string): boolean {
  const normalized = model.toLowerCase()
  if (AGENTROUTER_MODEL_IDS.has(normalized)) {
    return true
  }
  const configured = getProviderModelSet('agentrouter')
  return Object.values(configured).some(
    value => value.toLowerCase() === normalized,
  )
}

/**
 * Detects the provider tier from env var or falls back to the provider's default.
 *
 * Set PROVIDER_TIER=free|pro|plus to override auto-detection.
 * Provider-specific overrides: OPENAI_TIER, GEMINI_TIER, etc.
 *
 * For OpenRouter specifically, when no override is set, the active main-loop
 * model is sniffed for a `:free` suffix — OpenRouter's free models all carry
 * it, and a user who picked one through `/model` clearly wants subagent
 * spawns to stay in the free pool too. Without this, a free-tier user gets
 * subagents resolved against `defaultTier: 'pro'` (gpt-5.5 etc.), which
 * silently leaves the free credit pool and was the root cause of the
 * "subagents spawn with random models" report — those pro IDs are not all
 * hosted, so OpenRouter routed to whatever it could.
 */
export function getProviderTier(provider: string): ProviderTier {
  // Provider-specific override first
  const providerEnv = process.env[`${provider.toUpperCase()}_TIER`]
  if (providerEnv && isValidTier(providerEnv)) return providerEnv

  // Global override
  const globalTier = process.env.PROVIDER_TIER
  if (globalTier && isValidTier(globalTier)) return globalTier

  // Sticky free-tier inference for OpenRouter based on the user's current
  // main-loop selection. Reads three sources in priority order — the same
  // order getUserSpecifiedModelSetting() uses (session override > env >
  // settings) — so a user who picked a `:free` model via /model at runtime
  // gets free-tier subagents on the very next spawn, not just after
  // restarting with ANTHROPIC_MODEL set.
  //
  // bootstrap/state is safe to import here — it only type-imports model.ts,
  // so no runtime cycle. Settings is read lazily via dynamic require to
  // avoid pulling in the settings module at module-load time (it pulls in
  // file I/O and would slow cold start of every consumer of configs.ts).
  if (provider === 'openrouter') {
    if (looksLikeFreeOpenRouterId(getMainLoopModelOverride())) return 'free'
    if (looksLikeFreeOpenRouterId(process.env.ANTHROPIC_MODEL)) return 'free'
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const settingsMod = require('../settings/settings.js') as { getSettings_DEPRECATED?: () => { model?: unknown } | undefined }
      const settings = settingsMod.getSettings_DEPRECATED?.()
      if (looksLikeFreeOpenRouterId(settings?.model)) return 'free'
    } catch {
      // Settings unavailable (cold-start path) — fall through to default tier.
    }
  }

  if (provider === 'opencode' && !hasOpencodeAccountKey()) {
    return 'free'
  }

  // A Copilot Free login cannot pick the pro tier's Opus; its saved plan says
  // so. Read lazily like the settings above.
  if (provider === 'copilot') {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const account = require('./copilotAccount.js') as { isCopilotFreePlan?: () => boolean }
      if (account.isCopilotFreePlan?.()) return 'free'
    } catch {
      // Plan unknown: the default tier below.
    }
  }

  // Auto-detect from provider config default
  return PROVIDER_CONFIGS[provider]?.defaultTier ?? 'pro'
}

function isValidTier(t: string): t is ProviderTier {
  return ['free', 'pro', 'plus'].includes(t)
}

function looksLikeFreeOpenRouterId(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const normalized = value.toLowerCase()
  return normalized.endsWith(':free')
    || normalized === 'openrouter/free'
    || normalized.startsWith('openrouter/free/')
    || normalized.startsWith('openrouter:free')
}

function hasOpencodeAccountKey(): boolean {
  if (process.env.OPENCODE_API_KEY || process.env.OPENCODE_ZEN_API_KEY) {
    return true
  }
  if (loadOpenCodeApiKeyFromAuthFile()) return true
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const keyManager = require('../../services/api/auth/api_key_manager.js') as {
      loadProviderKey?: (provider: string) => string | null
    }
    return !!keyManager.loadProviderKey?.('opencode')
  } catch {
    return false
  }
}

// ─── Provider Configurations (Updated April 2026) ──────────────────
//
// Model selection rationale per provider (latest confirmed model IDs):
//
// OpenAI (September 2026, Codex catalog in openaiGptModels.ts):
//   free  → gpt-6-luna (cost-efficient, usable from ChatGPT accounts)
//   pro   → gpt-6-sol (coding and agentic workflows, the recommended row)
//   plus  → gpt-6-sol
//   Haiku → gpt-6-luna (the model tier aliases resolve to on this provider)
//
// Gemini (April 2026):
//   free  → gemini-3-flash-preview (free in AI Studio, fast, tools)
//   pro   → gemini-3.1-pro-preview (latest, 1M context, reasoning-first)
//   plus  → gemini-3.1-pro-preview (same — best available)
//   Haiku → gemini-3.1-flash-lite-preview (cost-efficient, high-volume)
//
// OpenRouter (April 2026):
//   free  → poolside/laguna-s-2.1:free / nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free
//   pro   → anthropic/claude-opus-4.7 / openai/gpt-5.5
//   plus  → anthropic/claude-opus-4.7 (best stable Opus on OR)
//
// Groq (April 2026 — all models free with rate limits):
//   free  → deepseek-r1-distill-llama-70b (best reasoning, free)
//   pro   → qwen/qwen3-32b (strong coding, replaced qwq)
//   plus  → openai/gpt-oss-120b (flagship open model on Groq)
//   Haiku → llama-3.3-70b-versatile (proven fast workhorse)
//
// NVIDIA NIM (December 2026, every tier the same, each one calls tools on NIM):
//   Opus   → nvidia/nemotron-3-ultra-550b-a55b (NVIDIA's largest, 1M)
//   Sonnet → nvidia/nemotron-3.5-super-vl-120b-a12b (takes images)
//   Haiku  → nvidia/nemotron-3.5-lightning-30b-a3b (fast)

function normalizeCommandCodeBaseUrl(raw: string): string {
  const trimmed = raw.replace(/\/+$/, '')
  return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`
}

export const PROVIDER_CONFIGS: Record<string, ProviderModelConfig> = {
  openai: {
    displayName: 'OpenAI',
    baseUrl: process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    authType: 'bearer',
    apiKeyEnv: 'OPENAI_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   OPENAI_AGENT_MODEL,
        sonnet: OPENAI_AGENT_MODEL,
        haiku:  OPENAI_AGENT_MODEL,
      },
      pro: {
        opus:   process.env.OPENAI_MODEL_OPUS   ?? 'gpt-6-sol',
        sonnet: process.env.OPENAI_MODEL_SONNET ?? 'gpt-6-sol',
        haiku:  process.env.OPENAI_MODEL_HAIKU  ?? OPENAI_AGENT_MODEL,
      },
      plus: {
        opus:   process.env.OPENAI_MODEL_OPUS   ?? 'gpt-6-sol',
        sonnet: process.env.OPENAI_MODEL_SONNET ?? 'gpt-6-sol',
        haiku:  process.env.OPENAI_MODEL_HAIKU  ?? OPENAI_AGENT_MODEL,
      },
    },
  },

  copilot: {
    displayName: 'GitHub Copilot',
    baseUrl: 'https://api.githubcopilot.com',
    authType: 'bearer',
    apiKeyEnv: 'COPILOT_OAUTH_TOKEN',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    // Copilot answers these on /chat/completions (2026-12-18). Free reaches
    // only the base GPT-4.1 there; gpt-5-mini, claude-opus-4.7 and gpt-5.4
    // are retired.
    tiers: {
      free: {
        opus: 'gpt-4.1',
        sonnet: 'gpt-4.1',
        haiku: 'gpt-4.1',
      },
      pro: {
        opus: process.env.COPILOT_MODEL_OPUS ?? 'claude-opus-5.5',
        sonnet: process.env.COPILOT_MODEL_SONNET ?? 'gpt-4.1',
        haiku: process.env.COPILOT_MODEL_HAIKU ?? 'gpt-4.1',
      },
      plus: {
        opus: process.env.COPILOT_MODEL_OPUS ?? 'claude-opus-5.5',
        sonnet: process.env.COPILOT_MODEL_SONNET ?? 'claude-sonnet-5.5',
        haiku: process.env.COPILOT_MODEL_HAIKU ?? 'gpt-4.1',
      },
    },
  },

  gemini: {
    displayName: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    authType: 'x-api-key',
    apiKeyEnv: 'GEMINI_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   'gemini-3-flash-preview',
        sonnet: 'gemini-3-flash-preview',
        haiku:  'gemini-3.1-flash-lite-preview',
      },
      pro: {
        opus:   process.env.GEMINI_MODEL_OPUS   ?? 'gemini-3.1-pro-preview',
        sonnet: process.env.GEMINI_MODEL_SONNET ?? 'gemini-2.5-pro',
        haiku:  process.env.GEMINI_MODEL_HAIKU  ?? 'gemini-3.1-flash-lite-preview',
      },
      plus: {
        opus:   process.env.GEMINI_MODEL_OPUS   ?? 'gemini-3.1-pro-preview',
        sonnet: process.env.GEMINI_MODEL_SONNET ?? 'gemini-3.1-pro-preview',
        haiku:  process.env.GEMINI_MODEL_HAIKU  ?? 'gemini-2.5-flash-lite',
      },
    },
  },

  openrouter: {
    displayName: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    authType: 'bearer',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        // All three tiers point at confirmed-existing free OpenRouter
        // model IDs (verified against /v1/models pricing.prompt == 0).
        // Subagents pinned to `haiku` (Explore, claudeCodeGuide) used to
        // resolve to `inclusionai/ling-2.6-flash:free`, which OpenRouter
        // doesn't host — the gateway then routed to whatever variant was
        // available, which is the "random model spawn" the user sees.
        // Mapping every tier to a real free model with a consistent ID
        // makes spawn behavior deterministic.
        //
        // Free models come and go: opus/sonnet used to be
        // inclusionai/ling-2.6-1t:free until it stopped being free.
        // Current picks, all 256K+ context:
        //   laguna-s-2.1   — Poolside's coding-agent model; passed both the
        //                    short and the long tool-call check of a live
        //                    free-model audit (2026-09-24)
        //   nemotron-nano  — 30B / 3B-active reasoning model; small + fast
        //
        // Override per-tier via OR_MODEL_OPUS_FREE / OR_MODEL_SONNET_FREE /
        // OR_MODEL_HAIKU_FREE.
        opus:   process.env.OR_MODEL_OPUS_FREE   ?? 'poolside/laguna-s-2.1:free',
        sonnet: process.env.OR_MODEL_SONNET_FREE ?? 'poolside/laguna-s-2.1:free',
        haiku:  process.env.OR_MODEL_HAIKU_FREE  ?? 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
      },
      pro: {
        opus:   process.env.OR_MODEL_OPUS   ?? 'anthropic/claude-opus-4.7',
        sonnet: process.env.OR_MODEL_SONNET ?? 'openai/gpt-5.5',
        haiku:  process.env.OR_MODEL_HAIKU  ?? 'openai/gpt-5.4-mini',
      },
      plus: {
        opus:   process.env.OR_MODEL_OPUS   ?? 'anthropic/claude-opus-4.7',
        sonnet: process.env.OR_MODEL_SONNET ?? 'anthropic/claude-sonnet-4-6',
        haiku:  process.env.OR_MODEL_HAIKU  ?? 'google/gemini-3.1-flash-lite-preview',
      },
    },
  },

  // AgentRouter — independent OpenRouter-style gateway. Of the models it
  // serves (agentrouter.org/pricing, 2026-12-29) only DeepSeek V4.1 Flash is
  // open to the default key group, so every tier starts there.
  agentrouter: {
    displayName: 'AgentRouter',
    baseUrl: 'https://agentrouter.org/v1',
    authType: 'bearer',
    apiKeyEnv: 'AGENT_ROUTER_TOKEN',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   process.env.AR_MODEL_OPUS   ?? 'deepseek-v4.1-flash',
        sonnet: process.env.AR_MODEL_SONNET ?? 'deepseek-v4.1-flash',
        haiku:  process.env.AR_MODEL_HAIKU  ?? 'deepseek-v4.1-flash',
      },
      pro: {
        opus:   process.env.AR_MODEL_OPUS   ?? 'deepseek-v4.1-flash',
        sonnet: process.env.AR_MODEL_SONNET ?? 'deepseek-v4.1-flash',
        haiku:  process.env.AR_MODEL_HAIKU  ?? 'deepseek-v4.1-flash',
      },
      plus: {
        opus:   process.env.AR_MODEL_OPUS   ?? 'deepseek-v4.1-flash',
        sonnet: process.env.AR_MODEL_SONNET ?? 'deepseek-v4.1-flash',
        haiku:  process.env.AR_MODEL_HAIKU  ?? 'deepseek-v4.1-flash',
      },
    },
  },

  modelrouter: {
    displayName: 'Model Router',
    baseUrl: MODELROUTER_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'MODEL_ROUTER_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   process.env.MODELROUTER_MODEL_OPUS_FREE   ?? process.env.LXG2IT_MODEL_OPUS_FREE   ?? MODELROUTER_DEFAULT_OPUS,
        sonnet: process.env.MODELROUTER_MODEL_SONNET_FREE ?? process.env.LXG2IT_MODEL_SONNET_FREE ?? MODELROUTER_DEFAULT_SONNET,
        haiku:  process.env.MODELROUTER_MODEL_HAIKU_FREE  ?? process.env.LXG2IT_MODEL_HAIKU_FREE  ?? MODELROUTER_DEFAULT_HAIKU,
      },
      pro: {
        opus:   process.env.MODELROUTER_MODEL_OPUS   ?? process.env.LXG2IT_MODEL_OPUS   ?? MODELROUTER_DEFAULT_OPUS,
        sonnet: process.env.MODELROUTER_MODEL_SONNET ?? process.env.LXG2IT_MODEL_SONNET ?? MODELROUTER_DEFAULT_SONNET,
        haiku:  process.env.MODELROUTER_MODEL_HAIKU  ?? process.env.LXG2IT_MODEL_HAIKU  ?? MODELROUTER_DEFAULT_HAIKU,
      },
      plus: {
        opus:   process.env.MODELROUTER_MODEL_OPUS   ?? process.env.LXG2IT_MODEL_OPUS   ?? MODELROUTER_DEFAULT_OPUS,
        sonnet: process.env.MODELROUTER_MODEL_SONNET ?? process.env.LXG2IT_MODEL_SONNET ?? MODELROUTER_DEFAULT_SONNET,
        haiku:  process.env.MODELROUTER_MODEL_HAIKU  ?? process.env.LXG2IT_MODEL_HAIKU  ?? MODELROUTER_DEFAULT_HAIKU,
      },
    },
  },

  vercel: {
    displayName: 'Vercel AI Gateway',
    baseUrl: VERCEL_AI_GATEWAY_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'AI_GATEWAY_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   process.env.VERCEL_MODEL_OPUS_FREE   ?? process.env.AI_GATEWAY_MODEL_OPUS_FREE   ?? 'anthropic/claude-sonnet-4-6',
        sonnet: process.env.VERCEL_MODEL_SONNET_FREE ?? process.env.AI_GATEWAY_MODEL_SONNET_FREE ?? 'anthropic/claude-sonnet-4-6',
        haiku:  process.env.VERCEL_MODEL_HAIKU_FREE  ?? process.env.AI_GATEWAY_MODEL_HAIKU_FREE  ?? 'anthropic/claude-haiku-4-5',
      },
      pro: {
        opus:   process.env.VERCEL_MODEL_OPUS   ?? process.env.AI_GATEWAY_MODEL_OPUS   ?? 'anthropic/claude-opus-4-7',
        sonnet: process.env.VERCEL_MODEL_SONNET ?? process.env.AI_GATEWAY_MODEL_SONNET ?? 'anthropic/claude-sonnet-4-6',
        haiku:  process.env.VERCEL_MODEL_HAIKU  ?? process.env.AI_GATEWAY_MODEL_HAIKU  ?? 'anthropic/claude-haiku-4-5',
      },
      plus: {
        opus:   process.env.VERCEL_MODEL_OPUS   ?? process.env.AI_GATEWAY_MODEL_OPUS   ?? 'anthropic/claude-opus-4-7',
        sonnet: process.env.VERCEL_MODEL_SONNET ?? process.env.AI_GATEWAY_MODEL_SONNET ?? 'anthropic/claude-sonnet-4-6',
        haiku:  process.env.VERCEL_MODEL_HAIKU  ?? process.env.AI_GATEWAY_MODEL_HAIKU  ?? 'anthropic/claude-haiku-4-5',
      },
    },
  },

  opencode: {
    displayName: 'OpenCode Zen',
    baseUrl: OPENCODE_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'OPENCODE_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   process.env.OPENCODE_MODEL_OPUS_FREE   ?? 'big-pickle',
        sonnet: process.env.OPENCODE_MODEL_SONNET_FREE ?? 'deepseek-v4-flash-free',
        haiku:  process.env.OPENCODE_MODEL_HAIKU_FREE  ?? 'nemotron-3-super-free',
      },
      pro: {
        opus:   process.env.OPENCODE_MODEL_OPUS   ?? 'claude-opus-4-7',
        sonnet: process.env.OPENCODE_MODEL_SONNET ?? 'claude-sonnet-4-6',
        haiku:  process.env.OPENCODE_MODEL_HAIKU  ?? 'claude-haiku-4-5',
      },
      plus: {
        opus:   process.env.OPENCODE_MODEL_OPUS   ?? 'claude-opus-4-7',
        sonnet: process.env.OPENCODE_MODEL_SONNET ?? 'claude-sonnet-4-6',
        haiku:  process.env.OPENCODE_MODEL_HAIKU  ?? 'claude-haiku-4-5',
      },
    },
  },

  // OpenCode Go — same gateway + shared OPENCODE_API_KEY as Zen, only the base
  // path differs. Defaults map the opus/sonnet/haiku tiers to real Go models
  // for subagent spawns; the actual roster is live-fetched by `/models`.
  opencodego: {
    displayName: 'OpenCode Go',
    baseUrl: OPENCODE_GO_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'OPENCODE_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: GO_DEFAULT_MODELS,
      pro: GO_DEFAULT_MODELS,
      plus: GO_DEFAULT_MODELS,
    },
  },

  commandcode: {
    displayName: 'Command Code',
    baseUrl: COMMANDCODE_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'CMD_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'free',
    tiers: {
      free: {
        opus:   process.env.COMMANDCODE_MODEL_OPUS_FREE   ?? process.env.COMMAND_CODE_MODEL_OPUS_FREE   ?? 'MiniMaxAI/MiniMax-M3',
        sonnet: process.env.COMMANDCODE_MODEL_SONNET_FREE ?? process.env.COMMAND_CODE_MODEL_SONNET_FREE ?? 'moonshotai/Kimi-K2.6',
        haiku:  process.env.COMMANDCODE_MODEL_HAIKU_FREE  ?? process.env.COMMAND_CODE_MODEL_HAIKU_FREE  ?? 'Qwen/Qwen3.7-Plus',
      },
      pro: {
        opus:   process.env.COMMANDCODE_MODEL_OPUS   ?? process.env.COMMAND_CODE_MODEL_OPUS   ?? 'MiniMaxAI/MiniMax-M3',
        sonnet: process.env.COMMANDCODE_MODEL_SONNET ?? process.env.COMMAND_CODE_MODEL_SONNET ?? 'moonshotai/Kimi-K2.6',
        haiku:  process.env.COMMANDCODE_MODEL_HAIKU  ?? process.env.COMMAND_CODE_MODEL_HAIKU  ?? 'Qwen/Qwen3.7-Plus',
      },
      plus: {
        opus:   process.env.COMMANDCODE_MODEL_OPUS   ?? process.env.COMMAND_CODE_MODEL_OPUS   ?? 'MiniMaxAI/MiniMax-M3',
        sonnet: process.env.COMMANDCODE_MODEL_SONNET ?? process.env.COMMAND_CODE_MODEL_SONNET ?? 'moonshotai/Kimi-K2.6',
        haiku:  process.env.COMMANDCODE_MODEL_HAIKU  ?? process.env.COMMAND_CODE_MODEL_HAIKU  ?? 'Qwen/Qwen3.7-Plus',
      },
    },
  },

  // Fireworks AI — OpenAI-compatible serverless inference for open-weight
  // models. Model ids are fully-qualified (accounts/fireworks/models/<name>).
  clinepass: {
    displayName: 'Cline Pass',
    baseUrl: process.env.CLINE_PASS_BASE_URL ?? process.env.CLINE_BASE_URL ?? 'https://api.cline.bot/v1',
    authType: 'bearer',
    apiKeyEnv: 'CLINE_PASS_OAUTH_TOKEN',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   process.env.CLINE_PASS_MODEL_OPUS_FREE   ?? 'cline-pass/qwen3.7-max',
        sonnet: process.env.CLINE_PASS_MODEL_SONNET_FREE ?? 'cline-pass/qwen3.7-plus',
        haiku:  process.env.CLINE_PASS_MODEL_HAIKU_FREE  ?? 'cline-pass/deepseek-v4.1-flash',
      },
      pro: {
        opus:   process.env.CLINE_PASS_MODEL_OPUS   ?? 'cline-pass/qwen3.7-max',
        sonnet: process.env.CLINE_PASS_MODEL_SONNET ?? 'cline-pass/qwen3.7-plus',
        haiku:  process.env.CLINE_PASS_MODEL_HAIKU  ?? 'cline-pass/deepseek-v4.1-flash',
      },
      plus: {
        opus:   process.env.CLINE_PASS_MODEL_OPUS   ?? 'cline-pass/qwen3.7-max',
        sonnet: process.env.CLINE_PASS_MODEL_SONNET ?? 'cline-pass/qwen3.7-plus',
        haiku:  process.env.CLINE_PASS_MODEL_HAIKU  ?? 'cline-pass/deepseek-v4.1-flash',
      },
    },
  },

  fireworks: {
    displayName: 'Fireworks AI',
    baseUrl: FIREWORKS_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'FIREWORKS_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      // Every tier resolves to a serverless row in the curated catalog (see
      // utils/model/fireworksCatalog.ts) so a subagent/tier spawn can't land
      // on a model the picker doesn't list. DeepSeek V4.1 Flash anchors haiku
      // everywhere as the cheap/fast row. Override per-tier via
      // FIREWORKS_MODEL_* env vars.
      free: {
        opus:   process.env.FIREWORKS_MODEL_OPUS_FREE   ?? 'accounts/fireworks/models/glm-5p3',
        sonnet: process.env.FIREWORKS_MODEL_SONNET_FREE ?? 'accounts/fireworks/models/minimax-m3p1-flash',
        haiku:  process.env.FIREWORKS_MODEL_HAIKU_FREE  ?? 'accounts/fireworks/models/deepseek-v4p1-flash',
      },
      pro: {
        opus:   process.env.FIREWORKS_MODEL_OPUS   ?? 'accounts/fireworks/models/kimi-k3',
        sonnet: process.env.FIREWORKS_MODEL_SONNET ?? 'accounts/fireworks/models/glm-5p3',
        haiku:  process.env.FIREWORKS_MODEL_HAIKU  ?? 'accounts/fireworks/models/deepseek-v4p1-flash',
      },
      plus: {
        opus:   process.env.FIREWORKS_MODEL_OPUS   ?? 'accounts/fireworks/models/qwen3p8-max',
        sonnet: process.env.FIREWORKS_MODEL_SONNET ?? 'accounts/fireworks/models/kimi-k3',
        haiku:  process.env.FIREWORKS_MODEL_HAIKU  ?? 'accounts/fireworks/models/deepseek-v4p1-flash',
      },
    },
  },

  // Together AI. The defaults are models Together runs itself (its table
  // states their quantization): one it passes on to another company answers
  // 403 until the organization allows that (docs: passthrough models).
  together: {
    displayName: 'Together AI',
    baseUrl: TOGETHER_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'TOGETHER_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   process.env.TOGETHER_MODEL_OPUS_FREE   ?? 'zai-org/GLM-5.3',
        sonnet: process.env.TOGETHER_MODEL_SONNET_FREE ?? 'zai-org/GLM-5.3-Flash',
        haiku:  process.env.TOGETHER_MODEL_HAIKU_FREE  ?? 'zai-org/GLM-5.3-Flash',
      },
      pro: {
        opus:   process.env.TOGETHER_MODEL_OPUS   ?? 'moonshotai/Kimi-K3.1-Pro',
        sonnet: process.env.TOGETHER_MODEL_SONNET ?? 'zai-org/GLM-5.3',
        haiku:  process.env.TOGETHER_MODEL_HAIKU  ?? 'zai-org/GLM-5.3-Flash',
      },
      plus: {
        opus:   process.env.TOGETHER_MODEL_OPUS   ?? 'moonshotai/Kimi-K3.1-Pro',
        sonnet: process.env.TOGETHER_MODEL_SONNET ?? 'zai-org/GLM-5.3',
        haiku:  process.env.TOGETHER_MODEL_HAIKU  ?? 'zai-org/GLM-5.3-Flash',
      },
    },
  },

  // LXD API (api.lxds.org). Xen is the credit unit: the free plan grants 5/day,
  // the $10 developer plan 120/day. Every newer row needs an LXD package
  // (`package_only` on the dashboard's /public/models, 2026-12-29), so a
  // session with no model picked starts on glm-4.7-flash, which any key can
  // call; opus and the plus tier name package rows.
  lxd: {
    displayName: 'LXD API',
    baseUrl: LXD_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'LXD_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   process.env.LXD_MODEL_OPUS_FREE   ?? 'glm-4.7-flash',
        sonnet: process.env.LXD_MODEL_SONNET_FREE ?? 'glm-4.7-flash',
        haiku:  process.env.LXD_MODEL_HAIKU_FREE  ?? 'glm-4.7-flash',
      },
      pro: {
        opus:   process.env.LXD_MODEL_OPUS   ?? 'glm-5.4',
        sonnet: process.env.LXD_MODEL_SONNET ?? 'glm-4.7-flash',
        haiku:  process.env.LXD_MODEL_HAIKU  ?? 'glm-4.7-flash',
      },
      plus: {
        opus:   process.env.LXD_MODEL_OPUS   ?? 'glm-5.4',
        sonnet: process.env.LXD_MODEL_SONNET ?? 'deepseek-v4.1-flash-1214',
        haiku:  process.env.LXD_MODEL_HAIKU  ?? 'glm-4.7-flash',
      },
    },
  },

  // Xiaomi MiMo. One credential serves both the pay-as-you-go endpoint and
  // the Token Plan subscription hosts; MIMO_BASE_URL selects between them.
  mimo: {
    displayName: 'Xiaomi MiMo',
    baseUrl: MIMO_BASE_URL,
    authType: 'x-api-key',
    apiKeyEnv: 'MIMO_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   process.env.MIMO_MODEL_OPUS_FREE   ?? 'mimo-v2.6-pro',
        sonnet: process.env.MIMO_MODEL_SONNET_FREE ?? 'mimo-v2.6-flash',
        haiku:  process.env.MIMO_MODEL_HAIKU_FREE  ?? 'mimo-v2.6-flash',
      },
      pro: {
        opus:   process.env.MIMO_MODEL_OPUS   ?? 'mimo-v2.6-pro',
        sonnet: process.env.MIMO_MODEL_SONNET ?? 'mimo-v2.6-flash',
        haiku:  process.env.MIMO_MODEL_HAIKU  ?? 'mimo-v2.6-flash',
      },
      plus: {
        opus:   process.env.MIMO_MODEL_OPUS   ?? 'mimo-v2.6-pro',
        sonnet: process.env.MIMO_MODEL_SONNET ?? 'mimo-v2.6-flash',
        haiku:  process.env.MIMO_MODEL_HAIKU  ?? 'mimo-v2.6-flash',
      },
    },
  },

  // Alibaba Cloud Model Studio (DashScope), pay-as-you-go. Every tier points
  // at the same rows because there is no free or subscription tier on this
  // surface: qwen4-max is the flagship and qwen3.8-flash the low-price row
  // for everyday work. The picker's live catalogue is what a person browses;
  // these only resolve defaults.
  alibaba: {
    displayName: 'Alibaba Model Studio',
    baseUrl: ALIBABA_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'DASHSCOPE_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   process.env.ALIBABA_MODEL_OPUS_FREE   ?? 'qwen3.8-flash',
        sonnet: process.env.ALIBABA_MODEL_SONNET_FREE ?? 'qwen3.8-flash',
        haiku:  process.env.ALIBABA_MODEL_HAIKU_FREE  ?? 'qwen3.8-flash',
      },
      pro: {
        opus:   process.env.ALIBABA_MODEL_OPUS   ?? 'qwen4-max',
        sonnet: process.env.ALIBABA_MODEL_SONNET ?? 'qwen3.8-flash',
        haiku:  process.env.ALIBABA_MODEL_HAIKU  ?? 'qwen3.8-flash',
      },
      plus: {
        opus:   process.env.ALIBABA_MODEL_OPUS   ?? 'qwen4-max',
        sonnet: process.env.ALIBABA_MODEL_SONNET ?? 'qwen3.8-flash',
        haiku:  process.env.ALIBABA_MODEL_HAIKU  ?? 'qwen3.8-flash',
      },
    },
  },

  // xAI. Grok 4.7 is xAI's own pick for code; Grok 4.3 is the cheapest row
  // that still takes an effort ladder. The picker's live catalog is what a
  // person browses; these only resolve defaults. Tier aliases on spawned
  // agents inherit the session model (agentAliasFallback.ts).
  xai: {
    displayName: 'xAI',
    baseUrl: XAI_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'XAI_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   process.env.XAI_MODEL_OPUS_FREE   ?? 'grok-4.7',
        sonnet: process.env.XAI_MODEL_SONNET_FREE ?? 'grok-4.7',
        haiku:  process.env.XAI_MODEL_HAIKU_FREE  ?? 'grok-4.3',
      },
      pro: {
        opus:   process.env.XAI_MODEL_OPUS   ?? 'grok-4.7',
        sonnet: process.env.XAI_MODEL_SONNET ?? 'grok-4.7',
        haiku:  process.env.XAI_MODEL_HAIKU  ?? 'grok-4.3',
      },
      plus: {
        opus:   process.env.XAI_MODEL_OPUS   ?? 'grok-4.7',
        sonnet: process.env.XAI_MODEL_SONNET ?? 'grok-4.7',
        haiku:  process.env.XAI_MODEL_HAIKU  ?? 'grok-4.3',
      },
    },
  },

  // Meta Model API (Muse). Meta's own Claude Code setup maps opus to Muse
  // Wonder and sonnet, haiku and subagents to Muse Spark 1.3
  // (dev.meta.ai/docs/coding-agents). A Contributor variant is never a
  // default: Meta may train on what it is sent. Tier aliases on spawned agents
  // inherit the session model (agentAliasFallback.ts).
  meta: {
    displayName: 'Meta',
    baseUrl: META_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'META_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   process.env.META_MODEL_OPUS_FREE   ?? 'muse-wonder-1.0',
        sonnet: process.env.META_MODEL_SONNET_FREE ?? 'muse-spark-1.3',
        haiku:  process.env.META_MODEL_HAIKU_FREE  ?? 'muse-spark-1.3',
      },
      pro: {
        opus:   process.env.META_MODEL_OPUS   ?? 'muse-wonder-1.0',
        sonnet: process.env.META_MODEL_SONNET ?? 'muse-spark-1.3',
        haiku:  process.env.META_MODEL_HAIKU  ?? 'muse-spark-1.3',
      },
      plus: {
        opus:   process.env.META_MODEL_OPUS   ?? 'muse-wonder-1.0',
        sonnet: process.env.META_MODEL_SONNET ?? 'muse-spark-1.3',
        haiku:  process.env.META_MODEL_HAIKU  ?? 'muse-spark-1.3',
      },
    },
  },

  requesty: {
    displayName: 'Requesty',
    baseUrl: REQUESTY_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'REQUESTY_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   process.env.REQUESTY_MODEL_OPUS_FREE   ?? 'anthropic/claude-sonnet-4-6',
        sonnet: process.env.REQUESTY_MODEL_SONNET_FREE ?? 'anthropic/claude-sonnet-4-6',
        haiku:  process.env.REQUESTY_MODEL_HAIKU_FREE  ?? 'anthropic/claude-haiku-4-5',
      },
      pro: {
        opus:   process.env.REQUESTY_MODEL_OPUS   ?? 'anthropic/claude-opus-4-7',
        sonnet: process.env.REQUESTY_MODEL_SONNET ?? 'anthropic/claude-sonnet-4-6',
        haiku:  process.env.REQUESTY_MODEL_HAIKU  ?? 'anthropic/claude-haiku-4-5',
      },
      plus: {
        opus:   process.env.REQUESTY_MODEL_OPUS   ?? 'anthropic/claude-opus-4-7',
        sonnet: process.env.REQUESTY_MODEL_SONNET ?? 'anthropic/claude-sonnet-4-6',
        haiku:  process.env.REQUESTY_MODEL_HAIKU  ?? 'anthropic/claude-haiku-4-5',
      },
    },
  },

  groq: {
    displayName: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    authType: 'bearer',
    apiKeyEnv: 'GROQ_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'free',  // Groq is free-tier by nature
    tiers: {
      free: {
        opus:   process.env.GROQ_MODEL_OPUS   ?? 'deepseek-r1-distill-llama-70b',
        sonnet: process.env.GROQ_MODEL_SONNET ?? 'llama-3.3-70b-versatile',
        haiku:  process.env.GROQ_MODEL_HAIKU  ?? 'llama-3.3-70b-versatile',
      },
      pro: {
        opus:   process.env.GROQ_MODEL_OPUS   ?? 'qwen/qwen3-32b',
        sonnet: process.env.GROQ_MODEL_SONNET ?? 'deepseek-r1-distill-llama-70b',
        haiku:  process.env.GROQ_MODEL_HAIKU  ?? 'llama-3.3-70b-versatile',
      },
      plus: {
        opus:   process.env.GROQ_MODEL_OPUS   ?? 'openai/gpt-oss-120b',
        sonnet: process.env.GROQ_MODEL_SONNET ?? 'qwen/qwen3-32b',
        haiku:  process.env.GROQ_MODEL_HAIKU  ?? 'deepseek-r1-distill-llama-70b',
      },
    },
  },

  mistral: {
    displayName: 'Mistral',
    baseUrl: MISTRAL_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'MISTRAL_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   process.env.MISTRAL_MODEL_OPUS_FREE   ?? 'mistral-large-4',
        sonnet: process.env.MISTRAL_MODEL_SONNET_FREE ?? 'mistral-large-4',
        haiku:  process.env.MISTRAL_MODEL_HAIKU_FREE  ?? 'mistral-large-4',
      },
      pro: {
        opus:   process.env.MISTRAL_MODEL_OPUS   ?? 'mistral-large-4',
        sonnet: process.env.MISTRAL_MODEL_SONNET ?? 'zai-glm-5-3',
        haiku:  process.env.MISTRAL_MODEL_HAIKU  ?? 'mistral-large-4',
      },
      plus: {
        opus:   process.env.MISTRAL_MODEL_OPUS   ?? 'mistral-large-4',
        sonnet: process.env.MISTRAL_MODEL_SONNET ?? 'zai-glm-5-3',
        haiku:  process.env.MISTRAL_MODEL_HAIKU  ?? 'mistral-large-4',
      },
    },
  },

  // DeepSeek. The legacy deepseek-chat / deepseek-reasoner names were retired
  // on 2026-07-24 15:59 UTC and now error out -- V4 is the only live family.
  // Always send the bare alias: deepseek-v4-flash / deepseek-v4-pro track the
  // newest checkpoint server-side (currently -0731 / -0813). Those dated
  // strings are pricing-table labels, not callable ids -- GET /models returns
  // only the two aliases, so pinning one would 400.
  deepseek: {
    displayName: 'DeepSeek',
    baseUrl: process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com/v1',
    authType: 'bearer',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   'deepseek-v4-flash',
        sonnet: 'deepseek-v4-flash',
        haiku:  'deepseek-v4-flash',
      },
      pro: {
        opus:   process.env.DEEPSEEK_MODEL_OPUS   ?? 'deepseek-v4-pro',
        sonnet: process.env.DEEPSEEK_MODEL_SONNET ?? 'deepseek-v4-flash',
        haiku:  process.env.DEEPSEEK_MODEL_HAIKU  ?? 'deepseek-v4-flash',
      },
      plus: {
        opus:   process.env.DEEPSEEK_MODEL_OPUS   ?? 'deepseek-v4-pro',
        sonnet: process.env.DEEPSEEK_MODEL_SONNET ?? 'deepseek-v4-pro',
        haiku:  process.env.DEEPSEEK_MODEL_HAIKU  ?? 'deepseek-v4-flash',
      },
    },
  },

  glm: {
    displayName: 'GLM',
    baseUrl: GLM_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'GLM_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   process.env.GLM_MODEL_OPUS_FREE   ?? 'glm-4.7',
        sonnet: process.env.GLM_MODEL_SONNET_FREE ?? 'glm-4.7',
        haiku:  process.env.GLM_MODEL_HAIKU_FREE  ?? 'glm-4.7',
      },
      pro: {
        opus:   process.env.GLM_MODEL_OPUS   ?? 'glm-5.1',
        sonnet: process.env.GLM_MODEL_SONNET ?? 'glm-5-turbo',
        haiku:  process.env.GLM_MODEL_HAIKU  ?? 'glm-4.7',
      },
      plus: {
        opus:   process.env.GLM_MODEL_OPUS   ?? 'glm-5.1',
        sonnet: process.env.GLM_MODEL_SONNET ?? 'glm-5',
        haiku:  process.env.GLM_MODEL_HAIKU  ?? 'glm-4.7',
      },
    },
  },

  moonshot: {
    displayName: 'Moonshot AI',
    baseUrl: MOONSHOT_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'MOONSHOT_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   'kimi-k3.1-pro',
        sonnet: 'kimi-k3.1-pro',
        haiku:  'kimi-k3.2-flash',
      },
      pro: {
        opus:   process.env.MOONSHOT_MODEL_OPUS   ?? 'kimi-k3.1-pro',
        sonnet: process.env.MOONSHOT_MODEL_SONNET ?? 'kimi-k3.1-pro',
        haiku:  process.env.MOONSHOT_MODEL_HAIKU  ?? 'kimi-k3.2-flash',
      },
      plus: {
        opus:   process.env.MOONSHOT_MODEL_OPUS   ?? 'kimi-k3.1-pro',
        sonnet: process.env.MOONSHOT_MODEL_SONNET ?? 'kimi-k3.1-pro',
        haiku:  process.env.MOONSHOT_MODEL_HAIKU  ?? 'kimi-k3.2-flash',
      },
    },
  },

  minimax: {
    displayName: 'MiniMax AI',
    baseUrl: MINIMAX_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'MINIMAX_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   'MiniMax-M4',
        sonnet: 'MiniMax-M4',
        haiku:  'MiniMax-M3.1-Flash',
      },
      pro: {
        opus:   process.env.MINIMAX_MODEL_OPUS   ?? 'MiniMax-M4',
        sonnet: process.env.MINIMAX_MODEL_SONNET ?? 'MiniMax-M4',
        haiku:  process.env.MINIMAX_MODEL_HAIKU  ?? 'MiniMax-M3.1-Flash',
      },
      plus: {
        opus:   process.env.MINIMAX_MODEL_OPUS   ?? 'MiniMax-M4',
        sonnet: process.env.MINIMAX_MODEL_SONNET ?? 'MiniMax-M4',
        haiku:  process.env.MINIMAX_MODEL_HAIKU  ?? 'MiniMax-M3.1-Flash',
      },
    },
  },

  lmstudio: {
    displayName: 'LM Studio',
    baseUrl: LMSTUDIO_BASE_URL,
    authType: 'bearer',
    apiKeyEnv: 'LMSTUDIO_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   process.env.LMSTUDIO_MODEL_OPUS   ?? process.env.LMSTUDIO_MODEL ?? 'local-model',
        sonnet: process.env.LMSTUDIO_MODEL_SONNET ?? process.env.LMSTUDIO_MODEL ?? 'local-model',
        haiku:  process.env.LMSTUDIO_MODEL_HAIKU  ?? process.env.LMSTUDIO_MODEL ?? 'local-model',
      },
      pro: {
        opus:   process.env.LMSTUDIO_MODEL_OPUS   ?? process.env.LMSTUDIO_MODEL ?? 'local-model',
        sonnet: process.env.LMSTUDIO_MODEL_SONNET ?? process.env.LMSTUDIO_MODEL ?? 'local-model',
        haiku:  process.env.LMSTUDIO_MODEL_HAIKU  ?? process.env.LMSTUDIO_MODEL ?? 'local-model',
      },
      plus: {
        opus:   process.env.LMSTUDIO_MODEL_OPUS   ?? process.env.LMSTUDIO_MODEL ?? 'local-model',
        sonnet: process.env.LMSTUDIO_MODEL_SONNET ?? process.env.LMSTUDIO_MODEL ?? 'local-model',
        haiku:  process.env.LMSTUDIO_MODEL_HAIKU  ?? process.env.LMSTUDIO_MODEL ?? 'local-model',
      },
    },
  },

  nim: {
    displayName: 'NVIDIA NIM',
    baseUrl: process.env.NIM_BASE_URL ?? 'https://integrate.api.nvidia.com/v1',
    authType: 'bearer',
    apiKeyEnv: 'NIM_API_KEY',
    supportsStreaming: true,
    supportsToolCalling: true,
    defaultTier: 'pro',
    tiers: {
      free: {
        opus:   'nvidia/nemotron-3-ultra-550b-a55b',
        sonnet: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
        haiku:  'nvidia/nemotron-3.5-lightning-30b-a3b',
      },
      pro: {
        opus:   process.env.NIM_MODEL_OPUS   ?? 'nvidia/nemotron-3-ultra-550b-a55b',
        sonnet: process.env.NIM_MODEL_SONNET ?? 'nvidia/nemotron-3.5-super-vl-120b-a12b',
        haiku:  process.env.NIM_MODEL_HAIKU  ?? 'nvidia/nemotron-3.5-lightning-30b-a3b',
      },
      plus: {
        opus:   process.env.NIM_MODEL_OPUS   ?? 'nvidia/nemotron-3-ultra-550b-a55b',
        sonnet: process.env.NIM_MODEL_SONNET ?? 'nvidia/nemotron-3.5-super-vl-120b-a12b',
        haiku:  process.env.NIM_MODEL_HAIKU  ?? 'nvidia/nemotron-3.5-lightning-30b-a3b',
      },
    },
  },
}

/**
 * Default models for the providers whose model list lives with their lane
 * rather than in PROVIDER_CONFIGS. Each id is a row of that list, so a session
 * with no chosen model starts on a model the provider serves.
 * src/utils/model/providerDefaults.test.ts holds them to those lists.
 */
const LANE_CATALOG_MODEL_SETS: Record<string, TierModelSet> = {
  antigravity: {
    opus: 'gemini-4-argon-high',
    sonnet: 'gemini-3.8-flash-high',
    haiku: 'gemini-3.8-flash-low',
  },
  cline: {
    opus: 'kwaipilot/kat-coder-pro',
    sonnet: 'kwaipilot/kat-coder-pro',
    haiku: 'kwaipilot/kat-coder-pro',
  },
  cloudflare: {
    opus: '@cf/moonshotai/kimi-k2.7-code',
    sonnet: '@cf/moonshotai/kimi-k2.7-code',
    haiku: '@cf/openai/gpt-oss-20b',
  },
  cursor: { opus: 'auto', sonnet: 'auto', haiku: 'auto' },
  iflow: {
    opus: 'qwen3-coder-plus',
    sonnet: 'qwen3-coder-plus',
    haiku: 'qwen3-coder-plus',
  },
  kilocode: {
    opus: 'kilo-auto/free',
    sonnet: 'kilo-auto/free',
    haiku: 'kilo-auto/free',
  },
  kiro: { opus: 'auto', sonnet: 'auto', haiku: 'auto' },
  ollama: {
    opus: process.env.OLLAMA_MODEL_OPUS ?? 'llama3.3:latest',
    sonnet: process.env.OLLAMA_MODEL_SONNET ?? 'llama3.1:latest',
    haiku: process.env.OLLAMA_MODEL_HAIKU ?? 'llama3.2:latest',
  },
}

export function isLaneCatalogDefaultModel(provider: string, model: string): boolean {
  return Object.values(LANE_CATALOG_MODEL_SETS[provider] ?? {}).includes(model)
}

/**
 * Resolves the effective model set for a third-party provider based on
 * the detected or configured tier.
 */
export function getProviderModelSet(provider: string): TierModelSet {
  const config = PROVIDER_CONFIGS[provider]
  if (!config) {
    // Fallback for unknown providers — use a generic OpenAI-compatible default
    return LANE_CATALOG_MODEL_SETS[provider]
      ?? { opus: 'gpt-5.4', sonnet: 'gpt-5.4', haiku: 'gpt-5.4-mini' }
  }
  const tier = getProviderTier(provider)
  const modelSet = config.tiers[tier]
  const currentOpenAIModel = getCurrentOpenAIModelSelection(provider)
  if (!currentOpenAIModel) return modelSet
  const opusOverride =
    provider === 'openrouter' ? process.env.OR_MODEL_OPUS : process.env.OPENAI_MODEL_OPUS
  const sonnetOverride =
    provider === 'openrouter' ? process.env.OR_MODEL_SONNET : process.env.OPENAI_MODEL_SONNET

  return {
    ...modelSet,
    opus: opusOverride ?? currentOpenAIModel,
    sonnet: sonnetOverride ?? currentOpenAIModel,
  }
}

function getCurrentOpenAIModelSelection(provider: string): string | null {
  if (provider !== 'openai' && provider !== 'openrouter') return null

  const selected = getMainLoopModelOverride()
  if (selected !== undefined) {
    return isConcreteOpenAIGptModelForProvider(selected, provider) ? selected : null
  }

  if (isConcreteOpenAIGptModelForProvider(process.env.ANTHROPIC_MODEL, provider)) {
    return process.env.ANTHROPIC_MODEL
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const settingsMod = require('../settings/settings.js') as {
      getSettings_DEPRECATED?: () => { model?: unknown } | undefined
    }
    const settings = settingsMod.getSettings_DEPRECATED?.()
    return isConcreteOpenAIGptModelForProvider(settings?.model, provider) ? settings.model : null
  } catch {
    return null
  }
}

/**
 * Legacy flat map for backward compat — resolves to current tier's models.
 * Use getProviderModelSet() directly for tier-aware access.
 */
export const PROVIDER_MODEL_MAP: Record<string, TierModelSet> = new Proxy(
  {} as Record<string, TierModelSet>,
  {
    get(_target, prop: string) {
      return getProviderModelSet(prop)
    },
  },
)

// @[MODEL LAUNCH]: Add a new CLAUDE_*_CONFIG constant here. Double check the correct model strings
// here since the pattern may change.

export const CLAUDE_3_7_SONNET_CONFIG = {
  firstParty: 'claude-3-7-sonnet-20250219',
  bedrock: 'us.anthropic.claude-3-7-sonnet-20250219-v1:0',
  vertex: 'claude-3-7-sonnet@20250219',
  foundry: 'claude-3-7-sonnet',
} as const satisfies ModelConfig

export const CLAUDE_3_5_V2_SONNET_CONFIG = {
  firstParty: 'claude-3-5-sonnet-20241022',
  bedrock: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
  vertex: 'claude-3-5-sonnet-v2@20241022',
  foundry: 'claude-3-5-sonnet',
} as const satisfies ModelConfig

export const CLAUDE_3_5_HAIKU_CONFIG = {
  firstParty: 'claude-3-5-haiku-20241022',
  bedrock: 'us.anthropic.claude-3-5-haiku-20241022-v1:0',
  vertex: 'claude-3-5-haiku@20241022',
  foundry: 'claude-3-5-haiku',
} as const satisfies ModelConfig

export const CLAUDE_HAIKU_4_5_CONFIG = {
  firstParty: 'claude-haiku-4-5-20251001',
  bedrock: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
  vertex: 'claude-haiku-4-5@20251001',
  foundry: 'claude-haiku-4-5',
} as const satisfies ModelConfig

export const CLAUDE_SONNET_4_CONFIG = {
  firstParty: 'claude-sonnet-4-20250514',
  bedrock: 'us.anthropic.claude-sonnet-4-20250514-v1:0',
  vertex: 'claude-sonnet-4@20250514',
  foundry: 'claude-sonnet-4',
} as const satisfies ModelConfig

export const CLAUDE_SONNET_4_5_CONFIG = {
  firstParty: 'claude-sonnet-4-5-20250929',
  bedrock: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
  vertex: 'claude-sonnet-4-5@20250929',
  foundry: 'claude-sonnet-4-5',
} as const satisfies ModelConfig

export const CLAUDE_OPUS_4_CONFIG = {
  firstParty: 'claude-opus-4-20250514',
  bedrock: 'us.anthropic.claude-opus-4-20250514-v1:0',
  vertex: 'claude-opus-4@20250514',
  foundry: 'claude-opus-4',
} as const satisfies ModelConfig

export const CLAUDE_OPUS_4_1_CONFIG = {
  firstParty: 'claude-opus-4-1-20250805',
  bedrock: 'us.anthropic.claude-opus-4-1-20250805-v1:0',
  vertex: 'claude-opus-4-1@20250805',
  foundry: 'claude-opus-4-1',
} as const satisfies ModelConfig

export const CLAUDE_OPUS_4_5_CONFIG = {
  firstParty: 'claude-opus-4-5-20251101',
  bedrock: 'us.anthropic.claude-opus-4-5-20251101-v1:0',
  vertex: 'claude-opus-4-5@20251101',
  foundry: 'claude-opus-4-5',
} as const satisfies ModelConfig

export const CLAUDE_OPUS_4_6_CONFIG = {
  firstParty: 'claude-opus-4-6',
  bedrock: 'us.anthropic.claude-opus-4-6-v1',
  vertex: 'claude-opus-4-6',
  foundry: 'claude-opus-4-6',
} as const satisfies ModelConfig

export const CLAUDE_OPUS_4_7_CONFIG = {
  firstParty: 'claude-opus-4-7',
  bedrock: 'us.anthropic.claude-opus-4-7-v1',
  vertex: 'claude-opus-4-7',
  foundry: 'claude-opus-4-7',
} as const satisfies ModelConfig

export const CLAUDE_OPUS_4_8_CONFIG = {
  firstParty: 'claude-opus-4-8',
  bedrock: 'us.anthropic.claude-opus-4-8-v1',
  vertex: 'claude-opus-4-8',
  foundry: 'claude-opus-4-8',
} as const satisfies ModelConfig

export const CLAUDE_OPUS_5_CONFIG = {
  firstParty: 'claude-opus-5',
  bedrock: 'anthropic.claude-opus-5',
  vertex: 'claude-opus-5',
  foundry: 'claude-opus-5',
} as const satisfies ModelConfig

export const CLAUDE_OPUS_5_5_CONFIG = {
  firstParty: 'claude-opus-5-5',
  bedrock: 'anthropic.claude-opus-5-5',
  vertex: 'claude-opus-5-5',
  foundry: 'claude-opus-5-5',
} as const satisfies ModelConfig

// Tau calls Bedrock through bedrock-runtime, which serves these as global
// inference profiles.
export const CLAUDE_OPUS_5_6_CONFIG = {
  firstParty: 'claude-opus-5-6',
  bedrock: 'global.anthropic.claude-opus-5-6',
  vertex: 'claude-opus-5-6',
  foundry: 'claude-opus-5-6',
} as const satisfies ModelConfig

export const CLAUDE_SONNET_5_CONFIG = {
  firstParty: 'claude-sonnet-5',
  bedrock: 'global.anthropic.claude-sonnet-5',
  vertex: 'claude-sonnet-5',
  foundry: 'claude-sonnet-5',
} as const satisfies ModelConfig

export const CLAUDE_SONNET_5_5_CONFIG = {
  firstParty: 'claude-sonnet-5-5',
  bedrock: 'global.anthropic.claude-sonnet-5-5',
  vertex: 'claude-sonnet-5-5',
  foundry: 'claude-sonnet-5-5',
} as const satisfies ModelConfig

export const CLAUDE_SONNET_5_6_CONFIG = {
  firstParty: 'claude-sonnet-5-6',
  bedrock: 'global.anthropic.claude-sonnet-5-6',
  vertex: 'claude-sonnet-5-6',
  foundry: 'claude-sonnet-5-6',
} as const satisfies ModelConfig

export const CLAUDE_HAIKU_5_5_CONFIG = {
  firstParty: 'claude-haiku-5-5',
  bedrock: 'global.anthropic.claude-haiku-5-5',
  vertex: 'claude-haiku-5-5',
  foundry: 'claude-haiku-5-5',
} as const satisfies ModelConfig

export const CLAUDE_FABLE_5_CONFIG = {
  firstParty: 'claude-fable-5',
  bedrock: 'global.anthropic.claude-fable-5',
  vertex: 'claude-fable-5',
  foundry: 'claude-fable-5',
} as const satisfies ModelConfig

export const CLAUDE_FABLE_5_1_CONFIG = {
  firstParty: 'claude-fable-5-1',
  bedrock: 'global.anthropic.claude-fable-5-1',
  vertex: 'claude-fable-5-1',
  foundry: 'claude-fable-5-1',
} as const satisfies ModelConfig

export const CLAUDE_FABLE_5_2_CONFIG = {
  firstParty: 'claude-fable-5-2',
  bedrock: 'global.anthropic.claude-fable-5-2',
  vertex: 'claude-fable-5-2',
  foundry: 'claude-fable-5-2',
} as const satisfies ModelConfig

export const CLAUDE_SONNET_4_6_CONFIG = {
  firstParty: 'claude-sonnet-4-6',
  bedrock: 'us.anthropic.claude-sonnet-4-6',
  vertex: 'claude-sonnet-4-6',
  foundry: 'claude-sonnet-4-6',
} as const satisfies ModelConfig

// @[MODEL LAUNCH]: Register the new config here.
export const ALL_MODEL_CONFIGS = {
  haiku35: CLAUDE_3_5_HAIKU_CONFIG,
  haiku45: CLAUDE_HAIKU_4_5_CONFIG,
  sonnet35: CLAUDE_3_5_V2_SONNET_CONFIG,
  sonnet37: CLAUDE_3_7_SONNET_CONFIG,
  sonnet40: CLAUDE_SONNET_4_CONFIG,
  sonnet45: CLAUDE_SONNET_4_5_CONFIG,
  sonnet46: CLAUDE_SONNET_4_6_CONFIG,
  opus40: CLAUDE_OPUS_4_CONFIG,
  opus41: CLAUDE_OPUS_4_1_CONFIG,
  opus45: CLAUDE_OPUS_4_5_CONFIG,
  opus46: CLAUDE_OPUS_4_6_CONFIG,
  opus47: CLAUDE_OPUS_4_7_CONFIG,
  opus48: CLAUDE_OPUS_4_8_CONFIG,
  opus5: CLAUDE_OPUS_5_CONFIG,
  opus55: CLAUDE_OPUS_5_5_CONFIG,
  opus56: CLAUDE_OPUS_5_6_CONFIG,
  sonnet5: CLAUDE_SONNET_5_CONFIG,
  sonnet55: CLAUDE_SONNET_5_5_CONFIG,
  sonnet56: CLAUDE_SONNET_5_6_CONFIG,
  haiku55: CLAUDE_HAIKU_5_5_CONFIG,
  fable5: CLAUDE_FABLE_5_CONFIG,
  fable51: CLAUDE_FABLE_5_1_CONFIG,
  fable52: CLAUDE_FABLE_5_2_CONFIG,
} as const satisfies Record<string, ModelConfig>

export type ModelKey = keyof typeof ALL_MODEL_CONFIGS

/** Union of all canonical first-party model IDs, e.g. 'claude-opus-4-6' | 'claude-sonnet-4-5-20250929' | … */
export type CanonicalModelId =
  (typeof ALL_MODEL_CONFIGS)[ModelKey]['firstParty']

/** Runtime list of canonical model IDs — used by comprehensiveness tests. */
export const CANONICAL_MODEL_IDS = Object.values(ALL_MODEL_CONFIGS).map(
  c => c.firstParty,
) as [CanonicalModelId, ...CanonicalModelId[]]

/** Map canonical ID → internal short key. Used to apply settings-based modelOverrides. */
export const CANONICAL_ID_TO_KEY: Record<CanonicalModelId, ModelKey> =
  Object.fromEntries(
    (Object.entries(ALL_MODEL_CONFIGS) as [ModelKey, ModelConfig][]).map(
      ([key, cfg]) => [cfg.firstParty, key],
    ),
  ) as Record<CanonicalModelId, ModelKey>
