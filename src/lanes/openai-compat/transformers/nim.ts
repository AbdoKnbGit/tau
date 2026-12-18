/**
 * NVIDIA NIM transformer.
 *
 * - Lists NIM's live /v1/models, keeping the chat models that call tools.
 * - Sends the thinking level picked for the model as `reasoning_effort`.
 * - Keeps `stream_options`, unless the model refused it this session.
 * - Caps `max_tokens` only when NIM_MAX_TOKENS (or PROVIDER_MAX_TOKENS) asks.
 * - Trims the advertised tool set to a fast subset when NIM_FAST_TOOLS asks.
 * - Honors `function.strict: true`, unless the model refused it this session.
 */

import type { ModelInfo } from '../../../services/api/providers/base_provider.js'
import type { Transformer, TransformContext } from './base.js'
import type { OpenAIChatRequest } from './shared_types.js'
import { getCompatRequestEffort } from '../../../utils/model/compatEffort.js'
import { ALL_NIM_MODELS, nimModelReasons, nimVendorSection, setNimListedVision } from '../../../utils/model/nim_catalog.js'
import { lookupCatalogContextWindow, lookupCatalogToolCall } from '../../../utils/modelPricingCatalog.js'
import {
  areNimOptimizationsDisabled,
  isNimFastToolFilterActive,
  isToolKeptByNimFastFilter,
} from '../nim_tool_policy.js'

/** What a row of NIM's own /v1/models states. Most rows state none of it. */
type NimListedRow = { supportsTools?: boolean, supportsThinking?: boolean }

/** The last listing's statements, by model id. */
const listedRows = new Map<string, NimListedRow>()

/** Models that refused `stream_options` this session. */
const refusesStreamOptions = new Set<string>()

/** Leave `stream_options` out for this model from now on (the lane resends without it). */
export function rememberNimRefusesStreamOptions(model: string): void {
  refusesStreamOptions.add(model)
}

/** Models that refused `strict` tool schemas this session. */
const refusesStrictTools = new Set<string>()

/** Send this model's tools without `strict` from now on (the lane resends without it). */
export function rememberNimRefusesStrictTools(model: string): void {
  refusesStrictTools.add(model)
}

/**
 * NIM's 400 for a tool that fails OpenAI's strict schema check, which some
 * models run when a tool carries `strict: true`: strict wants every property
 * listed as required, and Tau's tools have optional ones. From
 * minimaxai/minimax-m3.1-flash on 2026-12-05: "Validation: Invalid schema for
 * function 'Agent': In context=#/required, must include property 'isolation'".
 */
export function isNimStrictToolSchemaRefusal(status: number, text: string): boolean {
  return status === 400
    && /invalid schema for function/i.test(text)
    && /must include property|required to be supplied and to be an array|'additionalProperties' is required to be supplied/i.test(text)
}

const NIM_LISTED_IDS: ReadonlySet<string> = new Set(ALL_NIM_MODELS.map(model => model.id))
const NIM_LISTED_MODELS = new Map(ALL_NIM_MODELS.map(model => [model.id, model]))

function recordNimModelList(rows: unknown): void {
  listedRows.clear()
  const vision = new Map<string, boolean>()
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      const fields = row as Record<string, unknown>
      if (typeof fields.id !== 'string' || fields.id.length === 0) continue
      const stated: NimListedRow = {}
      if (typeof fields.supports_tools === 'boolean') stated.supportsTools = fields.supports_tools
      if (typeof fields.supports_thinking === 'boolean') stated.supportsThinking = fields.supports_thinking
      if (Object.keys(stated).length > 0) listedRows.set(fields.id, stated)
      // NVIDIA's own word on image input, where a row states its type: a
      // vision-language model takes images and a language model does not.
      const type = typeof fields.model_type === 'string' ? fields.model_type.toLowerCase() : undefined
      if (type === 'vlm' || type === 'llm') vision.set(fields.id.toLowerCase(), type === 'vlm')
    }
  }
  setNimListedVision(vision)
}

/**
 * Whether a listed model calls tools: what NIM's own row says, then what
 * models.dev says for NVIDIA's host, then whether this catalog names it.
 * NIM also lists embedding, safety, translation and detector models, which
 * answer a request that offers tools with an error.
 */
function nimModelCallsTools(id: string): boolean {
  return listedRows.get(id)?.supportsTools
    ?? lookupCatalogToolCall('nim', [id])
    ?? NIM_LISTED_IDS.has(id)
}

/** A row as the picker shows it: name, section, window and capability tags. */
function describeNimModel(model: ModelInfo): ModelInfo {
  const listed = NIM_LISTED_MODELS.get(model.id)
  const contextWindow = model.contextWindow ?? lookupCatalogContextWindow('nim', [model.id])
  const tags = new Set([...(model.tags ?? []), 'tools'])
  if (listedRows.get(model.id)?.supportsThinking ?? nimModelReasons(model.id)) tags.add('reasoning')
  return {
    ...model,
    name: listed?.name ?? model.name ?? model.id,
    provider: listed?.provider ?? nimVendorSection(model.id) ?? model.provider,
    // The listing states a window for few rows; the rest come from models.dev,
    // so the window store keeps NIM and a later launch does not list it again.
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    tags: [...tags],
    supportsToolCalling: true,
  }
}

export const nimTransformer: Transformer = {
  id: 'nim',
  displayName: 'NVIDIA NIM',
  defaultBaseUrl: 'https://integrate.api.nvidia.com/v1',

  supportsStrictMode: (model?: string) => model === undefined || !refusesStrictTools.has(model),

  // Shown only when NIM's /v1/models cannot be read.
  staticCatalog() {
    return ALL_NIM_MODELS.map(model => describeNimModel({ id: model.id, name: model.name }))
  },

  preferLiveModelCatalog(): boolean {
    return true
  },

  recordModelList(rows: unknown): void {
    recordNimModelList(rows)
  },

  // The live listing decides what is shown: NVIDIA retires hosted models
  // every few weeks and adds others, so a fixed allowlist goes stale. Only the
  // models that call tools are kept, once each: a listing has repeated an id
  // across deployments before.
  filterModelCatalog(models) {
    const seen = new Set<string>()
    const out: ModelInfo[] = []
    for (const model of models) {
      if (typeof model.id !== 'string' || seen.has(model.id)) continue
      seen.add(model.id)
      if (!nimModelCallsTools(model.id)) continue
      out.push(describeNimModel(model as ModelInfo))
    }
    return out
  },

  // Tau's usual answer limit: every current NIM model takes 32,000, and NIM
  // fits it beside a long prompt itself (a 64K model answered a 58K-token
  // prompt asked for 32,000). NIM_MAX_TOKENS or PROVIDER_MAX_TOKENS caps it.
  clampMaxTokens(requested: number): number {
    if (areNimOptimizationsDisabled()) return requested
    const cap = readPositiveIntEnv('NIM_MAX_TOKENS')
      ?? readPositiveIntEnv('PROVIDER_MAX_TOKENS')
    return cap !== null && requested > cap ? cap : requested
  },

  transformRequest(body: OpenAIChatRequest, ctx: TransformContext): OpenAIChatRequest {
    // Most NIM models report usage only when asked, so stream_options stays:
    // without it a turn counts no tokens. A model that refused it once this
    // session goes without (the lane resends, rememberNimRefusesStreamOptions).
    if (refusesStreamOptions.has(body.model)) delete body.stream_options
    // The model's own level picked in /models or /effort, or the session's
    // when the model has that level. Default sends nothing: the model's own.
    const effort = getCompatRequestEffort('nim', body.model, ctx.effortValue)
    if (effort && effort !== 'adaptive') body.reasoning_effort = effort
    return body
  },

  schemaDropList(): Set<string> {
    return new Set(['$schema', '$id', '$ref', '$comment'])
  },

  contextExceededMarkers(): string[] {
    return ['context length', 'token limit', 'prompt is too long']
  },

  preferredEditFormat(_model: string): 'apply_patch' | 'edit_block' | 'str_replace' {
    return 'edit_block'
  },

  smallFastModel(_model: string): string | null {
    // NIM's catalog varies per deployment — no reliable small model.
    return null
  },

  cacheControlMode(): 'none' | 'passthrough' | 'last-only' {
    return 'none'
  },

  filterTools<T extends { name: string }>(_model: string, tools: T[]): T[] {
    if (!isNimFastToolFilterActive()) return tools
    return tools.filter(t => isToolKeptByNimFastFilter(t.name))
  },

  // The tool usage rules go with the full tool set, as on the other compat
  // providers. The fast subset (NIM_FAST_TOOLS) still saves them unless
  // NIM_TOOL_PREAMBLE asks for them.
  skipToolUsagePreamble(_model: string): boolean {
    if (!isNimFastToolFilterActive()) return false
    return !(envFlag('NIM_TOOL_PREAMBLE') || envFlag('CLAUDEX_NIM_TOOL_PREAMBLE'))
  },
}

function envFlag(name: string): boolean {
  const value = process.env[name]
  if (!value) return false
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase())
}

function readPositiveIntEnv(name: string): number | null {
  const raw = process.env[name]
  if (!raw) return null
  const value = Number.parseInt(raw, 10)
  return Number.isFinite(value) && value > 0 ? value : null
}
