import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { selectInheritedEffort, type EffortFallback } from './effortInheritance.js'
import { getAllReasoningLevels, modelSupportsReasoning, openAIModelReasoningLevels } from './openaiReasoning.js'
import { FIREWORKS_AUTO_MODEL, qualifyFireworksId } from './fireworksCatalog.js'
import { nimEffortLevels } from './nim_catalog.js'
import { getTogetherModelMeta } from './togetherCatalog.js'
import { isOllamaCloudModel } from './localModelContext.js'
import { ollamaCloudEffortLevels } from './ollamaCloudCatalog.js'
import { lookupCatalogEffortsOnce } from '../modelPricingCatalog.js'

const LEVELS = ['low', 'medium', 'high'] as const
export type CompatEffort = typeof LEVELS[number] | 'none' | 'on' | 'minimal' | 'xhigh' | 'max' | 'adaptive'
let loadedPath = ''
let selections: Record<string, string> = {}

/** Existing gateway controls; unknown models must never receive speculative fields. */
export function compatEffortLevels(provider: string, model: string): readonly CompatEffort[] {
  const m = model.trim().toLowerCase()
  switch (provider) {
    case 'groq': return m.includes('gpt-oss') ? LEVELS : []
    case 'vercel': return m.startsWith('openai/') ? gatewayOpenAIEfforts(m) : []
    // The id rules, plus whatever models.dev states for the row on this
    // gateway: what OpenCode, which reads the same catalog, sends there.
    case 'requesty': return withStatedGatewayEfforts('requesty', [m, withoutVendor(m)],
      m.startsWith('openai/') ? gatewayOpenAIEfforts(m) : [])
    case 'modelrouter': return gatewayOpenAIEfforts(m)
    case 'agentrouter': return withStatedGatewayEfforts('agentrouter', [m],
      m.startsWith('claude-opus-4') || m.startsWith('claude-haiku-4') || m.includes('deepseek-r1') || m.startsWith('glm-5') ? LEVELS : [])
    case 'fireworks': return fireworksEffortLevels(m)
    // The listed row's own levels, or what models.dev states for another model.
    case 'together': return getTogetherModelMeta(m)?.efforts ?? statedEffortLevels('together', [m])
    // Only the levels checked on NIM (nim_catalog.ts), sent as `reasoning_effort`.
    case 'nim': return nimEffortLevels(m)
    // An Ollama Cloud model's own `think` values (ollamaCloudCatalog.ts); a
    // model on the user's machine keeps /thinking and TAU_LOCAL_THINKING.
    case 'ollama': return isOllamaCloudModel(m) ? ollamaCloudEffortLevels(m) : []
    case 'kilocode': return withStatedGatewayEfforts('kilocode', [m],
      /^(?:openai\/)?(?:gpt-|o[1-9])/.test(m) ? gatewayOpenAIEfforts(m)
        : /claude-(?:sonnet|opus)-4|gemini-(?:2\.5|3)|deepseek-(?:reasoner|r1)|thinking/.test(m) ? LEVELS : [])
    default: return []
  }
}

/**
 * Values Kilo, Requesty and AgentRouter take in their `reasoning.effort` /
 * `reasoning_effort` field. `adaptive` is left out: it is Fireworks' word
 * for MiniMax M3 and means nothing to these gateways.
 */
const GATEWAY_EFFORTS: ReadonlySet<string> = new Set(['none', 'minimal', ...LEVELS, 'xhigh', 'max'])

const GATEWAY_LADDER_ORDER: readonly CompatEffort[] = ['none', 'minimal', ...LEVELS, 'xhigh', 'max', 'on']

/**
 * A gateway row's ladder: the levels its id rules gave it, plus the ones
 * models.dev states for it. models.dev only adds: a row it describes more
 * thinly (OpenRouter-style gateways normalize any level) keeps every level it
 * had, and an OpenAI model gains only levels OpenAI's own rules allow it. Read
 * once per process (lookupCatalogEffortsOnce). A bare toggle reads as Off /
 * On, sent as `none` and `medium`, as on Fireworks; On is dropped once a real
 * level can turn thinking on.
 */
function withStatedGatewayEfforts(
  provider: string,
  candidates: readonly string[],
  ruled: readonly CompatEffort[],
): readonly CompatEffort[] {
  const stated = lookupCatalogEffortsOnce(provider, candidates)
  const openAI: readonly string[] | undefined = openAIModelReasoningLevels(candidates[0] ?? '')
  const levels = (stated ?? []).filter(value =>
    GATEWAY_EFFORTS.has(value) && (!openAI || openAI.includes(value))) as CompatEffort[]
  if (levels.length === 0) return ruled
  const merged = new Set<CompatEffort>([...ruled, ...levels])
  const canTurnOn = [...merged].some(level => level !== 'none' && level !== 'on')
  if (merged.has('none') && !canTurnOn) merged.add('on')
  else if (canTurnOn) merged.delete('on')
  return GATEWAY_LADDER_ORDER.filter(level => merged.has(level))
}

/** `openai/gpt-6.1-sol` as `gpt-6.1-sol`: models.dev keys Requesty's rows without the vendor. */
function withoutVendor(model: string): string {
  return model.slice(model.indexOf('/') + 1)
}

function gatewayOpenAIEfforts(model: string): readonly CompatEffort[] {
  if (!modelSupportsReasoning(model)) return []
  // Retain the gateway's existing three-tier surface, narrowed by the
  // upstream model (chat models have no knob; GPT-5 Pro only accepts high).
  return LEVELS.filter(level => getAllReasoningLevels(model).includes(level))
}

// Use effective tiers rather than aliases that the server silently promotes.
// https://docs.fireworks.ai/api-reference/post-chatcompletions#body-reasoning-effort
function fireworksEffortLevels(model: string): readonly CompatEffort[] {
  // Nexus Auto reads the harness's effort when it picks the turn's model.
  // https://docs.fireworks.ai/nexus/orchestration-preferences
  if (model.trim() === FIREWORKS_AUTO_MODEL) return ['low', 'medium', 'high', 'xhigh', 'max']
  const m = model.slice(model.lastIndexOf('/') + 1)
  // K3.1 Pro has a medium of its own; K3 runs medium as high.
  if (/^kimi-k3[.p]1/.test(m)) return ['none', 'low', 'medium', 'high', 'max']
  if (/^(?:deepseek-v4|kimi-k3(?![.p]\d))/.test(m)) return ['none', 'low', 'high', 'max']
  if (/^glm-5[.p]2/.test(m)) return ['none', 'high', 'max']
  // The documented qwen3p8 conversation styles; Flash Next is a different architecture.
  if (/^qwen3[.p]8(?!-flash)/.test(m)) return ['none', 'low', 'medium', 'xhigh']
  // `adaptive` is MiniMax M3's alone; M3.1 Flash takes its own ladder.
  if (/^minimax-m3(?![.p]\d)/.test(m)) return [...LEVELS, 'adaptive']
  if (/^(?:minimax-m2|gpt-oss)/.test(m)) return LEVELS
  if (/^(?:deepseek-v3[.p][12]|glm-(?:4[.p][567]|5[.p]1))/.test(m)) return ['none', 'on']
  // Rows the reasoning docs do not cover: the values models.dev says this row
  // accepts. A custom deployment or an unrecognized row may use a
  // non-thinking chat template, so nothing stated means no knob.
  const key = model.trim().toLowerCase()
  // Fireworks takes a bare name (`glm-5p3`) as well as the full path.
  return statedEffortLevels('fireworks', [key, qualifyFireworksId(key)])
}

const COMPAT_EFFORTS: ReadonlySet<string> = new Set([...LEVELS, 'none', 'minimal', 'xhigh', 'max', 'adaptive'])

function statedEffortLevels(provider: string, candidates: readonly string[]): readonly CompatEffort[] {
  // Read once per model per process: the effort reaches the rendered prompt
  // on some models, so a table that arrives or refreshes mid-session must not
  // change what a running conversation sends.
  const stated = lookupCatalogEffortsOnce(provider, candidates)
  const levels = (stated ?? []).filter(value => COMPAT_EFFORTS.has(value)) as CompatEffort[]
  // A bare toggle: thinking off, or on at the server's level (sent as medium).
  return levels.length === 1 && levels[0] === 'none'
    ? ['none', 'on']
    : levels
}

function path(): string {
  return process.env.TAU_COMPAT_THINKING_STORE || join(homedir(), '.claude', 'compat-thinking.json')
}
function load(): void {
  if (loadedPath === path()) return
  loadedPath = path()
  selections = {}
  try {
    const saved = JSON.parse(readFileSync(loadedPath, 'utf8'))
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      selections = Object.fromEntries(Object.entries(saved).filter(([, value]) => typeof value === 'string')) as Record<string, string>
    }
  } catch { /* No manual choices yet. */ }
}
function key(provider: string, model: string): string { return `${provider}:${model.trim().toLowerCase()}` }
function save(): void {
  try {
    mkdirSync(dirname(path()), { recursive: true })
    writeFileSync(path(), JSON.stringify(selections, null, 2))
  } catch { /* Keep the session choice when persistence is unavailable. */ }
}
export function hasExplicitCompatEffort(provider: string, model: string): boolean {
  load()
  return (compatEffortLevels(provider, model) as readonly string[]).includes(selections[key(provider, model)] ?? '')
}
export function getCompatEffort(provider: string, model: string, fallback?: EffortFallback): CompatEffort | undefined {
  load()
  if (hasExplicitCompatEffort(provider, model)) return selections[key(provider, model)] as CompatEffort
  return selectInheritedEffort(compatEffortLevels(provider, model), fallback)
}
export function getCompatRequestEffort(provider: string, model: string, fallback?: EffortFallback): Exclude<CompatEffort, 'on'> | undefined {
  const effort = getCompatEffort(provider, model, fallback)
  // Fireworks' binary models accept medium to enable thinking. The UI exposes
  // this as On because the model does not implement a medium effort tier.
  return effort === 'on' ? 'medium' : effort
}
export function setCompatEffort(provider: string, model: string, effort: string): void {
  load()
  if (!(compatEffortLevels(provider, model) as readonly string[]).includes(effort)) return
  selections[key(provider, model)] = effort
  save()
}
export function clearCompatEffort(provider: string, model: string): void {
  load()
  delete selections[key(provider, model)]
  save()
}
