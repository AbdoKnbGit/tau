/**
 * Ollama Cloud: the models Ollama runs on ollama.com.
 *
 * Tau names them by the alias the Ollama app uses (`kimi-k3:cloud`,
 * `gpt-oss:120b-cloud`); ollama.com serves the same models under the name
 * without that suffix (`kimi-k3`, `gpt-oss:120b`). Only those models reach this
 * module: a model on the user's machine never does (isOllamaCloudModel decides).
 *
 * What each model takes is Ollama's own word. Its /api/show states the window,
 * image input and the `think` values the model accepts, and ollama.com's public
 * model list says which models exist and which chat with tools. CHECKED_MODELS
 * holds those statements as of 2026-12-05, with the prices ollama.com/pricing
 * published that day, so a session knows them before any listing and offline.
 * An answer read this session comes first, then that list, then models.dev's
 * `ollama-cloud` rows for a model released since.
 */

import { existsSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import {
  lookupCatalogContextWindow,
  lookupCatalogImageInput,
  lookupCatalogPrice,
  type CatalogPrice,
} from '../modelPricingCatalog.js'
import { isEssentialTrafficOnly } from '../privacyLevel.js'
import { isOllamaCloudModel } from './localModelContext.js'

/** Where Ollama Cloud answers directly, with an API key. */
export const OLLAMA_CLOUD_ORIGIN = 'https://ollama.com'

/** A `think` value: on/off, or a level the model names. */
export type OllamaThinkValue = boolean | string

/** Price per million tokens: input, output, cached input. */
type Rates = readonly [number, number, number]

export type OllamaCloudModel = {
  /** The name ollama.com serves the model under. */
  id: string
  contextWindow?: number
  vision?: boolean
  /** Ollama lists thinking among the model's capabilities. */
  thinking?: boolean
  /** The `think` values the model accepts, as /api/show lists them. Absent: no control. */
  think?: readonly OllamaThinkValue[]
  /** What the model does when no `think` is sent. */
  thinkDefault?: OllamaThinkValue
  price?: Rates
  /** Ollama's off-peak rates, where it publishes them. */
  offPeakPrice?: Rates
  /** Other names the Ollama app knows the model by (`gemma4:cloud`). */
  aliases?: readonly string[]
}

const ONE_M = 1_048_576
const ON_OFF: readonly OllamaThinkValue[] = [false, true]

/**
 * Ollama's /api/show for every chat model ollama.com listed on 2026-12-05,
 * and ollama.com/pricing that day. clef:27b is left out: a decision model,
 * it neither chats nor calls tools.
 */
export const CHECKED_MODELS: readonly OllamaCloudModel[] = [
  { id: 'beam', contextWindow: ONE_M, vision: false, thinking: true, think: ['low', 'medium', 'high', 'xhigh', 'max'], thinkDefault: 'max', price: [0.125, 0.4, 0.015] },
  { id: 'deepseek-v4-pro:0813', contextWindow: ONE_M, vision: false, thinking: true, think: [false, 'low', 'high', 'max'], thinkDefault: 'low', price: [1.32, 3.96, 0.044], offPeakPrice: [0.66, 1.98, 0.022], aliases: ['deepseek-v4-pro:cloud'] },
  { id: 'deepseek-v4.1-flash', contextWindow: ONE_M, vision: true, thinking: true, think: [false, 'low', 'high', 'max'], thinkDefault: 'high', price: [0.3, 1.2, 0.006], offPeakPrice: [0.15, 0.6, 0.003] },
  { id: 'deepseek-v4.1-flash:1017', contextWindow: ONE_M, vision: true, thinking: true, think: [false, 'low', 'high', 'max'], thinkDefault: 'high', price: [0.3, 1.2, 0.006], offPeakPrice: [0.15, 0.6, 0.003] },
  // Lists thinking but no `think` values: it thinks, with no control.
  { id: 'ergo', contextWindow: ONE_M, vision: false, thinking: true, price: [1.1, 3.3, 0.033] },
  { id: 'gemma4:31b', contextWindow: 262_144, vision: true, thinking: true, think: ON_OFF, thinkDefault: false, price: [0.14, 0.4, 0.05], aliases: ['gemma4:cloud'] },
  { id: 'glm-5.2', contextWindow: ONE_M, vision: false, thinking: true, think: [false, 'high', 'max'], thinkDefault: 'high', price: [1.4, 4.4, 0.26] },
  { id: 'glm-5.3', contextWindow: ONE_M, vision: false, thinking: true, think: ['low', 'high', 'max'], thinkDefault: 'max', price: [1.4, 4.4, 0.26] },
  { id: 'glm-5.3-flash', contextWindow: ONE_M, vision: true, thinking: true, think: ['low', 'high', 'max'], thinkDefault: 'max', price: [0.15, 0.5, 0.03] },
  { id: 'glm-5.4', contextWindow: ONE_M, vision: true, thinking: true, think: ['low', 'high', 'max'], thinkDefault: 'max', price: [1.4, 4.4, 0.26] },
  { id: 'gpt-oss:20b', contextWindow: 131_072, vision: false, thinking: true, think: ['low', 'medium', 'high'], thinkDefault: 'medium', price: [0.07, 0.3, 0.035] },
  { id: 'gpt-oss:120b', contextWindow: 131_072, vision: false, thinking: true, think: ['low', 'medium', 'high'], thinkDefault: 'medium', price: [0.15, 0.6, 0.014] },
  { id: 'hy4', contextWindow: ONE_M, vision: true, thinking: true, think: ON_OFF, thinkDefault: true, price: [0.834, 2.501, 0.042] },
  { id: 'inkling-2-small', contextWindow: ONE_M, vision: true, thinking: true, think: [false, 'low', 'medium', 'high', 'max'], thinkDefault: 'high', price: [0.3, 1, 0.03] },
  { id: 'kimi-k2.6', contextWindow: 262_144, vision: true, thinking: true, think: ON_OFF, thinkDefault: true, price: [0.95, 4, 0.16] },
  { id: 'kimi-k2.7-code', contextWindow: 262_144, vision: true, thinking: true, think: ON_OFF, thinkDefault: true, price: [0.95, 4, 0.19] },
  { id: 'kimi-k3', contextWindow: ONE_M, vision: true, thinking: true, think: [false, 'low', 'high', 'max'], thinkDefault: 'max', price: [3, 15, 0.3] },
  { id: 'kimi-k3.1-pro', contextWindow: ONE_M, vision: true, thinking: true, think: [false, 'low', 'medium', 'high', 'max'], thinkDefault: 'max', price: [2, 10, 0.2] },
  { id: 'mimo-v2.6-flash', contextWindow: ONE_M, vision: true, thinking: true, think: ON_OFF, thinkDefault: true, price: [0.14, 0.28, 0.0028] },
  { id: 'mimo-v2.6-pro', contextWindow: ONE_M, vision: true, thinking: true, think: ON_OFF, thinkDefault: true, price: [0.435, 0.87, 0.0036] },
  { id: 'minimax-m3', contextWindow: 512_000, vision: true, thinking: true, think: ON_OFF, thinkDefault: true, price: [0.6, 2.4, 0.12] },
  { id: 'minimax-m3.1-flash', contextWindow: 1_000_000, vision: true, thinking: true, think: [false, true, 'low', 'medium', 'high', 'xhigh', 'max'], thinkDefault: true, price: [0.15, 0.6, 0.015] },
  // Lists thinking but no `think` values: it thinks, with no control.
  { id: 'mistral-large-4', contextWindow: ONE_M, vision: true, thinking: true, price: [0.7, 2.1, 0.07] },
  { id: 'muse-spark-open', contextWindow: ONE_M, vision: true, thinking: true, think: [false, 'low', 'medium', 'high', 'xhigh'], thinkDefault: 'xhigh', price: [1.25, 4.25, 0.15] },
  { id: 'nemotron-3-super', contextWindow: 262_144, vision: false, thinking: true, think: ON_OFF, thinkDefault: true, price: [0.015, 0.6, 0.015] },
  { id: 'nemotron-3-ultra', contextWindow: 262_144, vision: false, thinking: true, think: ON_OFF, thinkDefault: true, price: [0.1, 3, 0.1] },
]

const CHECKED_BY_ID = new Map(CHECKED_MODELS.map(model => [model.id, model]))
const CHECKED_BY_ALIAS = new Map(CHECKED_MODELS.flatMap(model =>
  (model.aliases ?? []).map(alias => [alias, model.id] as const)))

// ─── Names ─────────────────────────────────────────────────────────

/**
 * The name ollama.com serves a model under: `kimi-k3:cloud` is `kimi-k3`,
 * `gpt-oss:120b-cloud` is `gpt-oss:120b`, and an alias the Ollama app keeps
 * for a tagged model (`gemma4:cloud`) is that model.
 */
export function ollamaCloudModelName(model: string): string {
  const id = model.trim().toLowerCase()
  const aliased = CHECKED_BY_ALIAS.get(id)
  if (aliased) return aliased
  if (id.endsWith(':cloud')) return id.slice(0, -':cloud'.length)
  if (id.includes(':') && id.endsWith('-cloud')) return id.slice(0, -'-cloud'.length)
  return id
}

/** The Ollama app's name for a model ollama.com serves as `id`. */
export function ollamaCloudAlias(id: string): string {
  return id.includes(':') ? `${id}-cloud` : `${id}:cloud`
}

// ─── What this session read ────────────────────────────────────────

type Listing = { at: number; models: OllamaCloudModel[] }

/** ollama.com's model list, read for the picker. */
let listing: Listing | null = null
let listingInFlight: Promise<Listing | null> | null = null
/** Ollama's /api/show answers, by served name. */
const shown = new Map<string, OllamaCloudModel>()
/** Models already asked about this session, answered or not: asked once. */
const asked = new Map<string, Promise<void>>()

const LISTING_TTL_MS = 5 * 60_000
const FETCH_TIMEOUT_MS = 8_000
/** One model's facts: the lane waits for them once before a cloud model's first request. */
const SHOW_TIMEOUT_MS = 4_000

function listedModel(id: string): OllamaCloudModel | undefined {
  return listing?.models.find(model => model.id === id)
}

/**
 * Everything known about a cloud model: Ollama's /api/show answer from this
 * session, then its listing, then the checked list. Undefined when none of
 * them names it.
 */
export function getOllamaCloudModel(model: string): OllamaCloudModel | undefined {
  const id = ollamaCloudModelName(model)
  const checked = CHECKED_BY_ID.get(id)
  const listed = listedModel(id)
  const live = shown.get(id)
  if (!checked && !listed && !live) return undefined
  return { ...checked, ...listed, ...live, id, price: checked?.price, offPeakPrice: checked?.offPeakPrice }
}

/**
 * The model's window: what Ollama states for it, then models.dev's
 * `ollama-cloud` row. Undefined leaves the caller's default.
 */
export function ollamaCloudContextWindow(model: string): number | undefined {
  const id = ollamaCloudModelName(model)
  const known = getOllamaCloudModel(id)?.contextWindow
  if (known !== undefined) return known
  noteUnknownModel(id)
  return lookupCatalogContextWindow('ollama-cloud', [id])
}

/** Whether the model takes images: Ollama's word, then models.dev's. */
export function ollamaCloudImageInput(model: string): boolean | undefined {
  const id = ollamaCloudModelName(model)
  const known = getOllamaCloudModel(id)?.vision
  if (known !== undefined) return known
  noteUnknownModel(id)
  return lookupCatalogImageInput('ollama-cloud', [id])
}

// ─── Thinking ──────────────────────────────────────────────────────

/** A thinking level as Tau's effort control names it. */
export type OllamaCloudEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'on'

/** Least thinking first; `on` last, as on the other compat providers. */
const EFFORT_ORDER: readonly OllamaCloudEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'on']

function effortOf(value: OllamaThinkValue): OllamaCloudEffort | undefined {
  if (value === false) return 'none'
  if (value === true) return 'on'
  return (EFFORT_ORDER as readonly string[]).includes(value) ? value as OllamaCloudEffort : undefined
}

/**
 * The levels Tau offers for a cloud model: the `think` values Ollama lists for
 * it, `false` as None and `true` as On. A model Ollama lists no values for
 * gets no control, and keeps its own default.
 */
export function ollamaCloudEffortLevels(model: string): readonly OllamaCloudEffort[] {
  const values = getOllamaCloudModel(model)?.think ?? []
  const levels = new Set(values.map(effortOf).filter((level): level is OllamaCloudEffort => level !== undefined))
  return EFFORT_ORDER.filter(level => levels.has(level))
}

/** What the model does when no level is picked, as the effort control names it. */
export function ollamaCloudDefaultEffort(model: string): OllamaCloudEffort | undefined {
  const value = getOllamaCloudModel(model)?.thinkDefault
  return value === undefined ? undefined : effortOf(value)
}

/**
 * The `think` field for a picked level, or undefined to send none (Default,
 * or a level the model does not list).
 */
export function ollamaCloudThink(model: string, effort: string | undefined): OllamaThinkValue | undefined {
  if (effort === undefined) return undefined
  const values = getOllamaCloudModel(model)?.think ?? []
  if (effort === 'none') return values.includes(false) ? false : undefined
  if (effort === 'on') return values.includes(true) ? true : undefined
  return values.includes(effort) ? effort : undefined
}

/** Whether the model thinks, by default or at one of its levels. */
export function ollamaCloudModelReasons(model: string): boolean {
  const known = getOllamaCloudModel(model)
  return known?.thinking === true || (known?.think ?? []).some(value => value !== false)
}

// ─── Prices ────────────────────────────────────────────────────────

/**
 * Off-peak on ollama.com: outside 12:00-18:00 UTC on weekdays, and all
 * weekend.
 */
export function isOllamaCloudOffPeak(at: number): boolean {
  const date = new Date(at)
  const day = date.getUTCDay()
  if (day === 0 || day === 6) return true
  const hour = date.getUTCHours()
  return hour < 12 || hour >= 18
}

/**
 * What ollama.com bills for the model per million tokens at `at`: the rates
 * Ollama published (off-peak where it has them), else models.dev's
 * `ollama-cloud` row. Null when neither prices it.
 */
export function ollamaCloudCosts(model: string, promptTokens: number, at = Date.now()): CatalogPrice | null {
  const id = ollamaCloudModelName(model)
  const checked = CHECKED_BY_ID.get(id)
  const rates = checked?.offPeakPrice && isOllamaCloudOffPeak(at) ? checked.offPeakPrice : checked?.price
  if (rates) {
    const [input, output, cached] = rates
    return { inputTokens: input, outputTokens: output, promptCacheReadTokens: cached, promptCacheWriteTokens: input, webSearchRequests: 0 }
  }
  return lookupCatalogPrice('ollama-cloud', id, promptTokens)
}

// ─── Reading Ollama ────────────────────────────────────────────────

/**
 * Whether the user turned Ollama's cloud off: OLLAMA_NO_CLOUD, or
 * `disable_ollama_cloud` in ~/.ollama/server.json. The picker then lists no
 * cloud models and Tau asks ollama.com nothing.
 */
export function isOllamaCloudDisabled(): boolean {
  const flag = process.env.OLLAMA_NO_CLOUD?.trim().toLowerCase()
  if (flag && flag !== '0' && flag !== 'false') return true
  try {
    const path = join(homedir(), '.ollama', 'server.json')
    if (!existsSync(path)) return false
    const config = JSON.parse(readFileSync(path, 'utf8')) as { disable_ollama_cloud?: unknown }
    return config.disable_ollama_cloud === true
  } catch {
    return false
  }
}

function mayAskOllamaCloud(): boolean {
  return !isEssentialTrafficOnly() && !isOllamaCloudDisabled()
}

type TagsRow = { name?: unknown; model?: unknown; capabilities?: unknown }

function fromListing(row: TagsRow): OllamaCloudModel | undefined {
  const id = typeof row.name === 'string' ? row.name.trim().toLowerCase() : ''
  if (!id || !Array.isArray(row.capabilities)) return undefined
  const capabilities = row.capabilities.filter((item): item is string => typeof item === 'string')
  // Tau's agent chats and calls tools; a decision or embedding model cannot.
  if (!capabilities.includes('completion') || !capabilities.includes('tools')) return undefined
  return { id, vision: capabilities.includes('vision'), thinking: capabilities.includes('thinking') }
}

async function readListing(): Promise<Listing | null> {
  try {
    const response = await fetch(`${OLLAMA_CLOUD_ORIGIN}/api/tags`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!response.ok) return null
    const body = await response.json() as { models?: TagsRow[] }
    const models = (body.models ?? []).map(fromListing).filter((model): model is OllamaCloudModel => model !== undefined)
    return models.length > 0 ? { at: Date.now(), models } : null
  } catch {
    return null
  }
}

/**
 * Ollama's /api/show for one cloud model: its window, image input and
 * `think` values. Asked at most once per model per session, never while
 * Tau keeps to essential traffic or the user turned Ollama's cloud off.
 */
export function warmOllamaCloudModel(model: string): Promise<void> {
  const id = ollamaCloudModelName(model)
  let pending = asked.get(id)
  if (!pending) {
    pending = shown.has(id) || !mayAskOllamaCloud() ? Promise.resolve() : readShow(id)
    asked.set(id, pending)
  }
  return pending
}

async function readShow(id: string): Promise<void> {
  try {
    const response = await fetch(`${OLLAMA_CLOUD_ORIGIN}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: id }),
      signal: AbortSignal.timeout(SHOW_TIMEOUT_MS),
    })
    if (!response.ok) return
    const info = await response.json() as {
      capabilities?: unknown
      model_info?: Record<string, unknown>
      thinking?: { values?: unknown; default?: unknown }
    }
    const capabilities = Array.isArray(info.capabilities)
      ? info.capabilities.filter((item): item is string => typeof item === 'string')
      : undefined
    const window = Object.entries(info.model_info ?? {})
      .find(([name, value]) => name.endsWith('.context_length') && typeof value === 'number' && value > 0)?.[1] as number | undefined
    const values = Array.isArray(info.thinking?.values)
      ? info.thinking.values.filter((value): value is OllamaThinkValue => typeof value === 'boolean' || typeof value === 'string')
      : undefined
    const fallback = info.thinking?.default
    shown.set(id, {
      id,
      ...(window !== undefined && { contextWindow: window }),
      ...(capabilities && { vision: capabilities.includes('vision'), thinking: capabilities.includes('thinking') }),
      ...(values && values.length > 0 && { think: values }),
      ...((typeof fallback === 'boolean' || typeof fallback === 'string') && { thinkDefault: fallback }),
    })
  } catch {
    // Unreachable: the checked list and models.dev keep answering.
  }
}

/** A model nothing describes yet: ask Ollama about it once, in the background. */
function noteUnknownModel(id: string): void {
  if (!CHECKED_BY_ID.has(id) && !asked.has(id)) void warmOllamaCloudModel(id)
}

/**
 * The cloud models the picker offers: ollama.com's list of the models that
 * chat with tools, with what Ollama states for each, or the checked list when
 * that list cannot be read. A listed model the checked list does not describe
 * is asked about before it is shown, so its row carries its window.
 */
export async function listOllamaCloudModels(): Promise<OllamaCloudModel[]> {
  if (mayAskOllamaCloud() && (!listing || Date.now() - listing.at > LISTING_TTL_MS)) {
    listingInFlight ??= readListing().finally(() => { listingInFlight = null })
    const read = await listingInFlight
    if (read) listing = read
  }
  const ids = listing ? listing.models.map(model => model.id) : CHECKED_MODELS.map(model => model.id)
  await Promise.all(ids.filter(id => !CHECKED_BY_ID.has(id)).map(id => warmOllamaCloudModel(id)))
  return ids
    .map(id => getOllamaCloudModel(id)!)
    .map(model => ({
      ...model,
      contextWindow: model.contextWindow ?? lookupCatalogContextWindow('ollama-cloud', [model.id]),
      vision: model.vision ?? lookupCatalogImageInput('ollama-cloud', [model.id]),
    }))
}

/** Whether `model` names an Ollama Cloud model. */
export { isOllamaCloudModel }

/** Test seam: forget what this session read. */
export function resetOllamaCloudCatalogForTests(): void {
  listing = null
  listingInFlight = null
  shown.clear()
  asked.clear()
}
