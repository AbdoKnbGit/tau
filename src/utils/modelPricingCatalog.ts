/**
 * Published per-token prices from models.dev, so third-party models can be
 * costed instead of counted as unpriced.
 *
 * MODEL_COSTS in modelCost.ts covers Claude and Gemini. Everything else was
 * unpriced, which is honest but reports $0 for real spending. models.dev is a
 * community-maintained catalogue (MIT, https://models.dev) whose entries are
 * keyed by provider and by the same model id the provider itself uses -
 * `deepseek/deepseek-v4-flash` is exactly the id a session runs - so a lookup
 * is an exact match rather than a guess.
 *
 * Kept dependency-light on purpose: fs/os/path only. modelCost.ts sits behind
 * a broken transitive import that stops it loading outside the bundler, and
 * pricing rules are worth testing.
 *
 * The same document states each model's context window per host, so the
 * table keeps those as well (lookupCatalogContextWindow). One download serves
 * both, under the same discipline.
 *
 * ── Discipline ───────────────────────────────────────────────────────
 *
 *   - Lookups are synchronous and pure memory. Cost is computed per stream
 *     part; it can never wait on a network.
 *   - A failed refresh changes nothing. The table on disk stays, however old.
 *     Prices move over months, so a stale price is approximately right, while
 *     a missing one is only ever "unpriced" - never a wrong number.
 *   - A price is used only when BOTH the provider and the model id match.
 *     Guessing across providers would attribute one vendor's rate to another.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'fs'
import { homedir } from 'os'
import { join } from 'path'
// Reads the environment and nothing else, so this module still loads alone.
import { isEssentialTrafficOnly } from './privacyLevel.js'
import { getMistralModelMeta } from './model/mistralCatalog.js'

const CONFIG_DIR = join(homedir(), '.config', 'claude-code')
const CACHE_FILE = join(CONFIG_DIR, 'model-prices.json')
const CATALOG_URL = 'https://models.dev/api.json'
// 2: rows carry long-context tiers. A v1 file has no tier data, so it is
// discarded rather than read as though the model had none.
const CACHE_VERSION = 2

/**
 * Opt out of the catalogue entirely: no request to models.dev, and any table
 * already on disk is ignored.
 *
 * Off means off. Continuing to price from a previously downloaded file would
 * leave someone who disabled this unable to get back to the built-in
 * behaviour without deleting a file they were never told about.
 *
 * Set CLAUDEX_DISABLE_MODEL_PRICING to 1/true/yes to disable. Matching the
 * existing CLAUDEX_DISABLE_AFT convention.
 */
export function isModelPricingDisabled(): boolean {
  const raw = process.env.CLAUDEX_DISABLE_MODEL_PRICING?.trim().toLowerCase()
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on'
}

/** Prices change over months. A day-old table is still a good table. */
const TTL_MS = 24 * 60 * 60 * 1000
const FETCH_TIMEOUT_MS = 20_000

/**
 * A price that applies above a prompt-size threshold, in USD per million
 * tokens: [minContextTokens, input, output, cacheRead, cacheWrite].
 */
export type CatalogTierRow = [
  number,
  number,
  number,
  number | null,
  number | null,
]

/**
 * [input, output, cacheRead, cacheWrite] in USD per million tokens, plus the
 * long-context tiers when a model prices large prompts differently. 790 of the
 * catalogue's ~6900 priced models do - gpt-5.5 goes from $5/$30 to $10/$45 -
 * so ignoring them under-reports a long session by up to half.
 */
export type CatalogPriceRow = [
  input: number,
  output: number,
  cacheRead: number | null,
  cacheWrite: number | null,
  tiers?: CatalogTierRow[],
]

/** The threshold models.dev's older `context_over_200k` field describes. */
const OVER_200K = 200_000

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Long-context tiers for one model, cheapest threshold first.
 *
 * models.dev spells this two ways, and a model can carry both at different
 * thresholds: gpt-5.5 lists a `tiers` entry at 272k and a `context_over_200k`
 * block at 200k. Keeping both - so the lower threshold applies first - matches
 * opencode's effective behaviour and errs toward charging the premium rather
 * than silently under-reporting it.
 */
export function readTiers(cost: Record<string, unknown>): CatalogTierRow[] | undefined {
  const rows: CatalogTierRow[] = []

  const listed = Array.isArray(cost.tiers) ? cost.tiers : []
  for (const raw of listed) {
    const entry = raw as Record<string, unknown> | null
    const tier = (entry?.tier ?? null) as Record<string, unknown> | null
    if (!entry || !tier || tier.type !== 'context') continue
    const size = finiteOrNull(tier.size)
    const input = finiteOrNull(entry.input)
    const output = finiteOrNull(entry.output)
    if (size === null || size <= 0 || input === null || output === null) continue
    rows.push([
      size,
      input,
      output,
      finiteOrNull(entry.cache_read),
      finiteOrNull(entry.cache_write),
    ])
  }

  const over = cost.context_over_200k
  if (over && typeof over === 'object' && !rows.some(row => row[0] === OVER_200K)) {
    const block = over as Record<string, unknown>
    const input = finiteOrNull(block.input)
    const output = finiteOrNull(block.output)
    if (input !== null && output !== null) {
      rows.push([
        OVER_200K,
        input,
        output,
        finiteOrNull(block.cache_read),
        finiteOrNull(block.cache_write),
      ])
    }
  }

  if (rows.length === 0) return undefined
  return rows.sort((a, b) => a[0] - b[0])
}

export type CatalogTable = {
  version: number
  fetchedAt: number
  providers: Record<string, Record<string, CatalogPriceRow>>
  /**
   * Usable prompt window per host and lowercased model id, for every model
   * that states one - priced or not. Absent from tables written before
   * windows were stored; such a table still prices, and is replaced at the
   * next refresh.
   */
  limits?: Record<string, Record<string, number>>
  /**
   * The subset of `limits` that is an input ceiling below the whole window,
   * keyed the same way. A provider's own catalogue tends to state the whole
   * window, so these are what hold it to the prompt the host will accept.
   */
  ceilings?: Record<string, Record<string, number>>
  /**
   * Whether a model takes image input, per host and lowercased model id, for
   * every model whose row states its input modalities. Absent from tables
   * written before it was stored; such a table answers nothing here and is
   * replaced at the next refresh.
   */
  images?: Record<string, Record<string, boolean>>
  /**
   * The thinking values a model accepts, per host and lowercased model id,
   * least effort first, with `none` leading when thinking can be switched
   * off. Kept only for EFFORT_HOSTS, whose providers draw their effort
   * picker from it; absent from tables written before it was stored.
   */
  efforts?: Record<string, Record<string, string[]>>
  /**
   * The EFFORT_HOSTS of the build that derived this table. A table derived
   * for fewer hosts lacks the newer hosts' values, so it is refreshed at the
   * next opportunity, as a table missing a field is.
   */
  effortHosts?: string[]
  /**
   * Whether a model calls tools, per host and lowercased model id, for the
   * TOOL_CALL_HOSTS only. Absent from tables written before it was stored;
   * such a table gains it at its next daily refresh, and NIM's picker falls
   * back to its own list until then.
   */
  tools?: Record<string, Record<string, boolean>>
}

/** The shape modelCost.ts consumes. Declared here to avoid importing it. */
export type CatalogPrice = {
  inputTokens: number
  outputTokens: number
  promptCacheWriteTokens: number
  promptCacheReadTokens: number
  webSearchRequests: number
}

/**
 * Tau provider id to models.dev provider id, where they differ.
 *
 * Providers absent from the catalogue entirely - antigravity, kiro, cursor,
 * lxd, commandcode, modelrouter - simply find nothing and stay unpriced.
 *
 * Flat-fee providers ARE priced here. A subscription has no per-token bill,
 * so the figure is what the same usage would cost at published rates - an
 * API-equivalent value, not an invoice. Callers must label it as such.
 *
 * `alibaba` is absent on purpose: its two pay-as-you-go regions are separate
 * catalogue entries billing ~3x apart, so which one applies is decided at the
 * call site from the configured endpoint (see modelCost.ts) and arrives here
 * already resolved to `alibaba` or `alibaba-cn`.
 */
const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  firstParty: 'anthropic',
  bedrock: 'amazon-bedrock',
  vertex: 'google-vertex',
  foundry: 'azure',
  gemini: 'google',
  cloudflare: 'cloudflare-workers-ai',
  nim: 'nvidia',
  glm: 'zhipuai',
  moonshot: 'moonshotai',
  fireworks: 'fireworks-ai',
  together: 'togetherai',
  // Xiaomi ships MiMo. Token Plan deployments live under
  // xiaomi-token-plan-{sgp,cn,ams}; the default endpoint is plain 'xiaomi'.
  mimo: 'xiaomi',
  copilot: 'github-copilot',
  clinepass: 'cline-pass',
  opencodego: 'opencode-go',
  iflow: 'iflowcn',
  kilocode: 'kilo',
}

/**
 * Providers whose usage must never be priced from the catalogue.
 *
 * Only local runtimes qualify. Inference on your own machine has no published
 * rate to apply, and borrowing a hosted one would be pure fiction - models.dev
 * does list an 'lmstudio' provider, and using it would price local GPU time as
 * though it were somebody's API.
 */
const NEVER_PRICED: ReadonlySet<string> = new Set(['ollama', 'lmstudio'])

/**
 * Hosts whose thinking options the table keeps, for providers that draw their
 * effort picker from it: Fireworks, Together, Command Code, Kilo, Requesty and
 * AgentRouter. Other providers either have a catalog of their own (Cline,
 * Alibaba, OpenCode, the direct providers, xAI, Meta) or no effort control.
 */
const EFFORT_HOSTS: ReadonlySet<string> = new Set([
  'fireworks-ai',
  'togetherai',
  'commandcode',
  'kilo',
  'requesty',
  'agentrouter',
])

/**
 * Hosts whose tool-calling flag the table keeps. NIM's own model list states
 * it for few rows, and lists embedding, safety and translation models beside
 * its chat models; its picker shows only the models that call tools.
 */
const TOOL_CALL_HOSTS: ReadonlySet<string> = new Set(['nvidia'])

/** models.dev's effort values, least effort first. */
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'adaptive'] as const

/**
 * A row's `reasoning_options` as the values it accepts: `none` first when a
 * toggle (or a `none` effort) can switch thinking off, then the effort values
 * in order. A token budget is not an effort and is left out. Undefined when
 * the row states no options: that says nothing about which values it takes.
 */
function readEfforts(model: unknown): string[] | undefined {
  const row = model as { reasoning?: unknown, reasoning_options?: unknown } | null
  if (row?.reasoning !== true || !Array.isArray(row.reasoning_options)) return undefined
  let canTurnOff = false
  const stated = new Set<string>()
  for (const option of row.reasoning_options as Array<Record<string, unknown> | null>) {
    if (option?.type === 'toggle') canTurnOff = true
    if (option?.type !== 'effort' || !Array.isArray(option.values)) continue
    for (const value of option.values) {
      if (value === 'none') canTurnOff = true
      else if (typeof value === 'string') stated.add(value)
    }
  }
  const levels = EFFORT_ORDER.filter(level => stated.has(level))
  if (!canTurnOff && levels.length === 0) return undefined
  return canTurnOff ? ['none', ...levels] : levels
}

/** Hosts a model's image input is read from, where that differs from pricing. */
const VISION_HOSTS: Readonly<Record<string, string>> = {
  ollama: 'ollama-cloud',
  cline: 'openrouter',
}

/**
 * The models.dev provider id for a Tau provider, or null when it must not be
 * priced from the catalogue.
 */
export function resolveCatalogProvider(tauProvider: string): string | null {
  if (NEVER_PRICED.has(tauProvider)) return null
  return PROVIDER_ALIASES[tauProvider] ?? tauProvider
}

/**
 * The prompt a host will accept for a model, from a models.dev `limit` block.
 *
 * `context` is the whole window. `input`, where stated, is the share a prompt
 * may use once the output reservation is taken out - gpt-5.x on OpenAI is
 * 272K of a 400K window, Opus 4.7 on Copilot 168K of 200K - and the host
 * rejects a prompt past it. That is the ceiling compaction has to stay under,
 * the same thing Claude's own `max_input_tokens` describes.
 */
function usableContextWindow(limit: unknown): number | null {
  if (!limit || typeof limit !== 'object') return null
  return (
    promptCeiling(limit) ??
    positiveOrNull((limit as { context?: unknown }).context)
  )
}

/**
 * The input ceiling a `limit` block states below its whole window, or null
 * when it states none. An input limit with no window beside it still counts:
 * it is the most a prompt may be.
 */
function promptCeiling(limit: unknown): number | null {
  if (!limit || typeof limit !== 'object') return null
  const { context, input } = limit as { context?: unknown; input?: unknown }
  const prompt = positiveOrNull(input)
  if (prompt === null) return null
  const whole = positiveOrNull(context)
  return whole === null || prompt < whole ? prompt : null
}

function positiveOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null
}

/**
 * Reduce a models.dev api.json payload to the prices and context windows.
 *
 * The published document is ~4MB of capability metadata; the rows below are
 * a fraction of it. Only models quoting both an input and an output rate get
 * a price - a half-specified entry cannot price a request - while every model
 * that states a window keeps it, priced or not.
 */
export function deriveTable(payload: unknown, fetchedAt: number): CatalogTable {
  const providers: CatalogTable['providers'] = {}
  const limits: NonNullable<CatalogTable['limits']> = {}
  const ceilings: NonNullable<CatalogTable['ceilings']> = {}
  const images: NonNullable<CatalogTable['images']> = {}
  const efforts: NonNullable<CatalogTable['efforts']> = {}
  const tools: NonNullable<CatalogTable['tools']> = {}
  if (payload && typeof payload === 'object') {
    for (const [providerId, provider] of Object.entries(
      payload as Record<string, unknown>,
    )) {
      const models = (provider as { models?: unknown } | null)?.models
      if (!models || typeof models !== 'object') continue

      const rows: Record<string, CatalogPriceRow> = {}
      const windows: Record<string, number> = {}
      const hostCeilings: Record<string, number> = {}
      const hostImages: Record<string, boolean> = {}
      const hostEfforts: Record<string, string[]> = {}
      const hostTools: Record<string, boolean> = {}
      for (const [modelId, model] of Object.entries(
        models as Record<string, unknown>,
      )) {
        // Lowercased because lookups arrive normalized. Should a host ever
        // list one id twice in different case, the first spelling wins.
        const limit = (model as { limit?: unknown } | null)?.limit
        const window = usableContextWindow(limit)
        const windowKey = modelId.toLowerCase()
        if (window !== null && typeof windows[windowKey] !== 'number') {
          windows[windowKey] = window
          const ceiling = promptCeiling(limit)
          if (ceiling !== null) hostCeilings[windowKey] = ceiling
        }
        // Only a row that states its input modalities says anything here:
        // a missing list is not evidence that the model is blind.
        const inputModalities = (model as { modalities?: { input?: unknown } } | null)?.modalities?.input
        if (Array.isArray(inputModalities) && typeof hostImages[windowKey] !== 'boolean') {
          hostImages[windowKey] = inputModalities.includes('image')
        }
        if (EFFORT_HOSTS.has(providerId) && !hostEfforts[windowKey]) {
          const values = readEfforts(model)
          if (values) hostEfforts[windowKey] = values
        }
        const toolCall = (model as { tool_call?: unknown } | null)?.tool_call
        if (
          TOOL_CALL_HOSTS.has(providerId)
          && typeof toolCall === 'boolean'
          && typeof hostTools[windowKey] !== 'boolean'
        ) {
          hostTools[windowKey] = toolCall
        }

        const cost = (model as { cost?: unknown } | null)?.cost as
          | Record<string, unknown>
          | undefined
        if (!cost || typeof cost !== 'object') continue
        const input = cost.input
        const output = cost.output
        if (typeof input !== 'number' || typeof output !== 'number') continue
        if (!Number.isFinite(input) || !Number.isFinite(output)) continue
        const base: CatalogPriceRow = [
          input,
          output,
          finiteOrNull(cost.cache_read),
          finiteOrNull(cost.cache_write),
        ]
        const tiers = readTiers(cost)
        rows[modelId] = tiers ? [...base, tiers] : base
      }
      if (Object.keys(rows).length > 0) providers[providerId] = rows
      if (Object.keys(windows).length > 0) limits[providerId] = windows
      if (Object.keys(hostCeilings).length > 0) {
        ceilings[providerId] = hostCeilings
      }
      if (Object.keys(hostImages).length > 0) images[providerId] = hostImages
      if (Object.keys(hostEfforts).length > 0) efforts[providerId] = hostEfforts
      if (Object.keys(hostTools).length > 0) tools[providerId] = hostTools
    }
  }
  return {
    version: CACHE_VERSION,
    fetchedAt,
    providers,
    limits,
    ceilings,
    images,
    efforts,
    effortHosts: [...EFFORT_HOSTS],
    tools,
  }
}

/**
 * Convert a stored row into the cost shape modelCost.ts expects, applying the
 * long-context tier this request qualifies for.
 *
 * `contextTokens` is the whole prompt the provider metered. The highest
 * threshold it strictly exceeds wins, matching how the providers document it.
 */
export function rowToPrice(
  row: CatalogPriceRow,
  contextTokens = 0,
): CatalogPrice {
  let [input, output, cacheRead, cacheWrite] = row
  const tiers = row[4]
  if (tiers && Number.isFinite(contextTokens) && contextTokens > 0) {
    // Sorted cheapest-first, so scanning back finds the highest match first.
    for (let index = tiers.length - 1; index >= 0; index -= 1) {
      const tier = tiers[index]!
      if (contextTokens > tier[0]) {
        input = tier[1]
        output = tier[2]
        cacheRead = tier[3]
        cacheWrite = tier[4]
        break
      }
    }
  }
  return {
    inputTokens: input,
    outputTokens: output,
    // Absent cache rates fall back to the uncached input rate rather than to
    // zero: treating an unstated cache read as free would understate a cached
    // conversation, which is most of a long session.
    promptCacheReadTokens: cacheRead ?? input,
    promptCacheWriteTokens: cacheWrite ?? input,
    // models.dev does not quote server-side web search; leave it uncharged
    // rather than invent a rate.
    webSearchRequests: 0,
  }
}

let table: CatalogTable | null = null
let loadAttempted = false

function loadTable(): CatalogTable | null {
  if (loadAttempted) return table
  loadAttempted = true
  try {
    if (!existsSync(CACHE_FILE)) return null
    const parsed = JSON.parse(readFileSync(CACHE_FILE, 'utf8')) as CatalogTable
    if (parsed?.version !== CACHE_VERSION) return null
    if (!parsed.providers || typeof parsed.providers !== 'object') return null
    // Windows are optional: a table from before they were stored still
    // prices. A malformed block is dropped rather than trusted.
    for (const key of ['limits', 'ceilings', 'images', 'efforts', 'tools'] as const) {
      const block = parsed[key]
      if (block !== undefined && (block === null || typeof block !== 'object')) {
        parsed[key] = undefined
      }
    }
    const effortHosts: unknown = parsed.effortHosts
    if (
      effortHosts !== undefined
      && !(Array.isArray(effortHosts) && effortHosts.every(host => typeof host === 'string'))
    ) {
      parsed.effortHosts = undefined
    }
    table = parsed
  } catch {
    // An unreadable cache is simply no cache; the next refresh rewrites it.
    table = null
  }
  return table
}

/**
 * Published prices for a model, or null when the catalogue cannot price it.
 *
 * Null is the safe answer: the caller reports the model as unpriced rather
 * than substituting another model's rate.
 */
export function lookupCatalogPrice(
  tauProvider: string,
  model: string,
  contextTokens = 0,
): CatalogPrice | null {
  const row = lookupCatalogPriceRow(tauProvider, model)
  return row ? rowToPrice(row, contextTokens) : null
}

/**
 * The stored row lookupCatalogPrice prices from, before a tier applies: the
 * host's whole statement, for a caller that sets it beside another source.
 */
export function lookupCatalogPriceRow(
  tauProvider: string,
  model: string,
): CatalogPriceRow | null {
  if (isModelPricingDisabled()) return null
  const providerId = resolveCatalogProvider(tauProvider)
  if (!providerId) return null

  const current = loadTable()
  const rows = current?.providers[providerId]
  // Mistral's documented aliases are absent from models.dev in some releases.
  // Prefer a downloaded rate (including future sale changes), then use the
  // verified offline rate. Never borrow a GLM price from a different host.
  const mistral = tauProvider === 'mistral' ? getMistralModelMeta(model) : undefined
  if (!rows) return mistral ? mistral.price : null

  return rows[model]
    ?? rows[model.toLowerCase()]
    // models.dev spells a handful of ids with dashes where the provider uses
    // dots - `qwen2-5-72b-instruct` for DashScope's `qwen2.5-72b-instruct`.
    // Checked across all 7,523 catalogued ids: no provider publishes two that
    // differ only by that substitution, so this cannot cross-match one model's
    // price onto another.
    ?? rows[model.toLowerCase().replace(/\./g, '-')]
    ?? (mistral ? [mistral.id, ...mistral.aliases].map(id => rows[id]).find(Boolean) ?? mistral.price : null)
}

/**
 * The context window models.dev states for a model on this host, or
 * undefined when it states none.
 *
 * Host-scoped like prices, and for the same reason: GitHub Copilot serves
 * gpt-4.1 with 128K where OpenAI serves 1M, so borrowing across hosts would
 * trade one wrong number for another. `candidates` are the caller's
 * normalized spellings of the id, tried in order. Local runtimes are never
 * answered - their window is whatever the running instance was started with.
 */
export function lookupCatalogContextWindow(
  tauProvider: string,
  candidates: readonly string[],
): number | undefined {
  return lookupHostValue('limits', tauProvider, candidates)
}

/**
 * The input ceiling models.dev states below a model's whole window on this
 * host, or undefined when it states none. A provider's own catalogue tends to
 * report the whole window, so this is what holds it to the prompt the host
 * will actually accept.
 */
export function lookupCatalogPromptCeiling(
  tauProvider: string,
  candidates: readonly string[],
): number | undefined {
  return lookupHostValue('ceilings', tauProvider, candidates)
}

function lookupHostValue(
  field: 'limits' | 'ceilings',
  tauProvider: string,
  candidates: readonly string[],
): number | undefined {
  if (isModelPricingDisabled()) return undefined
  const providerId = resolveCatalogProvider(tauProvider)
  if (!providerId) return undefined

  const values = loadTable()?.[field]?.[providerId]
  if (!values) return undefined
  for (const candidate of candidates) {
    const id = candidate.toLowerCase()
    // The same dotted/dashed tolerance prices get, for the same ids.
    for (const key of [id, id.replace(/\./g, '-')]) {
      const value = values[key]
      if (typeof value === 'number' && value > 0) return value
    }
  }
  return undefined
}

/**
 * Whether models.dev says a model on this host takes image input, or
 * undefined when the host's row states nothing. Host-scoped like windows:
 * one host can serve a text-only build of a model another serves with vision.
 *
 * A pure read, like prices: a table from before images were stored fails
 * hasCurrentShape, so the next refresh the cost or window paths ask for
 * replaces it instead of waiting out the day.
 */
export function lookupCatalogImageInput(
  tauProvider: string,
  candidates: readonly string[],
): boolean | undefined {
  if (isModelPricingDisabled()) return undefined
  // Modality is not a price, so the hosts pricing must skip still answer:
  // a local Ollama model is the one Ollama's cloud rows describe, and Cline
  // serves OpenRouter's catalogue under OpenRouter's ids.
  const providerId = VISION_HOSTS[tauProvider] ?? PROVIDER_ALIASES[tauProvider] ?? tauProvider

  const values = loadTable()?.images?.[providerId]
  if (!values) return undefined
  for (const candidate of candidates) {
    const id = candidate.toLowerCase()
    // The same dotted/dashed tolerance prices get, for the same ids.
    for (const key of [id, id.replace(/\./g, '-')]) {
      const value = values[key]
      if (typeof value === 'boolean') return value
    }
  }
  return undefined
}

/**
 * Whether models.dev says a model on this host calls tools, or undefined when
 * its row says nothing or the host is not a TOOL_CALL_HOSTS one.
 */
export function lookupCatalogToolCall(
  tauProvider: string,
  candidates: readonly string[],
): boolean | undefined {
  if (isModelPricingDisabled()) return undefined
  const providerId = resolveCatalogProvider(tauProvider)
  const values = providerId ? loadTable()?.tools?.[providerId] : undefined
  if (!values) return undefined
  for (const candidate of candidates) {
    const value = values[candidate.trim().toLowerCase()]
    if (typeof value === 'boolean') return value
  }
  return undefined
}

/**
 * Whether every host that describes a model agrees it takes image input, or
 * undefined when none does or they disagree. For a model its own host does
 * not list yet: a new release usually reaches other hosts first. The exact id
 * is tried before the id without its vendor prefix, and a split answer is no
 * answer, since one host can serve a text-only build of a vision model.
 *
 * `majority` also accepts a strong majority for image input (MAJORITY_SHARE
 * of the hosts, at least MAJORITY_MIN_HOSTS of them). With hundreds of hosts,
 * one stale or text-only listing otherwise leaves a popular vision model
 * unknown (Kimi K2.6: 61 hosts say images, 5 do not). It is for providers
 * whose own catalog never states modality, so nothing else can answer.
 */
export function lookupCatalogImageInputAnyHost(
  candidates: readonly string[],
  options: { majority?: boolean } = {},
): boolean | undefined {
  if (isModelPricingDisabled()) return undefined
  const current = loadTable()
  if (!current?.images) return undefined
  const index = consensusIndex(current)
  for (const candidate of candidates) {
    const id = candidate.toLowerCase()
    for (const [map, key] of [[index.byId, id], [index.byLeaf, leafOf(id)]] as const) {
      const tally = map.get(key)
      if (tally !== undefined) return imageVerdict(tally, options.majority === true)
    }
  }
  return undefined
}

/** Share of the describing hosts that must say "images" for a majority. */
const MAJORITY_SHARE = 0.8
/** Fewest hosts saying "images" that a majority can rest on. */
const MAJORITY_MIN_HOSTS = 5

function imageVerdict(tally: ImageTally, majority: boolean): boolean | undefined {
  if (tally.no === 0) return true
  if (tally.yes === 0) return false
  if (
    majority
    && tally.yes >= MAJORITY_MIN_HOSTS
    && tally.yes >= MAJORITY_SHARE * (tally.yes + tally.no)
  ) {
    return true
  }
  return undefined
}

/** How many host rows say a model takes image input, and how many say not. */
type ImageTally = { yes: number; no: number }

type ConsensusIndex = {
  table: CatalogTable
  byId: Map<string, ImageTally>
  byLeaf: Map<string, ImageTally>
}
let consensus: ConsensusIndex | null = null

function consensusIndex(current: CatalogTable): ConsensusIndex {
  if (consensus?.table === current) return consensus
  const byId = new Map<string, ImageTally>()
  const byLeaf = new Map<string, ImageTally>()
  const note = (map: Map<string, ImageTally>, key: string, value: boolean) => {
    const tally = map.get(key) ?? { yes: 0, no: 0 }
    if (value) tally.yes += 1
    else tally.no += 1
    map.set(key, tally)
  }
  for (const values of Object.values(current.images ?? {})) {
    for (const [id, value] of Object.entries(values)) {
      note(byId, id, value)
      note(byLeaf, leafOf(id), value)
    }
  }
  consensus = { table: current, byId, byLeaf }
  return consensus
}

/**
 * A window for a model that no source scoped to its host describes: the lower
 * quartile of the usable windows every models.dev host states for it (the
 * exact id first, then the id without its vendor prefix), and only when that
 * is below `below`.
 *
 * Only ever lower than the caller's default. A host can serve a model with a
 * smaller window than its siblings do (NVIDIA serves Mistral Large 4 at 262K
 * where others list 1M), so borrowing a larger window could size a prompt past
 * what this host accepts. A smaller one moves compaction earlier at worst,
 * and it stops a small model (Gemma 2 27B at 8K) from being planned at 200K.
 */
export function lookupCatalogContextWindowAnyHost(
  candidates: readonly string[],
  below: number,
): number | undefined {
  if (isModelPricingDisabled()) return undefined
  const current = loadTable()
  if (!current?.limits) return undefined
  const index = windowIndex(current)
  const ids = candidates.map(candidate => candidate.toLowerCase())
  const windows = ids.map(id => index.byId.get(id)).find(Boolean)
    ?? ids.map(id => index.byLeaf.get(leafOf(id))).find(Boolean)
  if (!windows) return undefined
  const sorted = [...windows].sort((a, b) => a - b)
  const quartile = sorted[Math.floor(sorted.length / 4)]!
  return quartile < below ? quartile : undefined
}

type WindowIndex = {
  table: CatalogTable
  byId: Map<string, number[]>
  byLeaf: Map<string, number[]>
}
let windowsByModel: WindowIndex | null = null

function windowIndex(current: CatalogTable): WindowIndex {
  if (windowsByModel?.table === current) return windowsByModel
  const byId = new Map<string, number[]>()
  const byLeaf = new Map<string, number[]>()
  const note = (map: Map<string, number[]>, key: string, value: number) => {
    const list = map.get(key)
    if (list) list.push(value)
    else map.set(key, [value])
  }
  for (const values of Object.values(current.limits ?? {})) {
    for (const [id, value] of Object.entries(values)) {
      if (typeof value !== 'number' || !(value > 0)) continue
      note(byId, id, value)
      note(byLeaf, leafOf(id), value)
    }
  }
  windowsByModel = { table: current, byId, byLeaf }
  return windowsByModel
}

function leafOf(id: string): string {
  return id.slice(id.lastIndexOf('/') + 1)
}

/**
 * Start a refresh when one is due and wait for it, at most `timeoutMs`. For
 * a decision that is frozen once made, so it should not be made before the
 * table exists: a fresh install would otherwise decide without it.
 */
export async function awaitModelPricesFresh(timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (isModelPricingDisabled() || isEssentialTrafficOnly()) return
  ensureModelPricesFresh()
  const pending = refreshPromise
  if (!pending || signal?.aborted) return
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    await Promise.race([
      pending,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs)
        onAbort = resolve
        signal?.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort) signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Note that a host's window could not be answered from the catalogue.
 *
 * Refreshes it when it could not have answered: nothing downloaded yet, a
 * table from before windows were stored, or a stale table for a host it does
 * describe - the model may simply be newer than the table. A current table
 * that lacks the host altogether (Antigravity, Kiro, Cursor) is left alone,
 * since downloading it again would not change the answer. Nothing is fetched
 * while nonessential traffic is disabled: sizing a window is not a reason to
 * download a catalogue.
 *
 * Returns immediately; the refresh is ensureModelPricesFresh's, with its TTL,
 * backoff and in-flight guard.
 */
export function noteMissingContextWindow(tauProvider: string): void {
  if (isModelPricingDisabled() || isEssentialTrafficOnly()) return
  const providerId = resolveCatalogProvider(tauProvider)
  if (!providerId) return
  const limits = loadTable()?.limits
  if (limits && !limits[providerId]) return
  ensureModelPricesFresh()
}

/**
 * The thinking values models.dev says a model on this host accepts, or
 * undefined when its row states none. Host-scoped and a pure read, like
 * image input; only EFFORT_HOSTS are kept.
 */
export function lookupCatalogEfforts(
  tauProvider: string,
  candidates: readonly string[],
): readonly string[] | undefined {
  if (isModelPricingDisabled()) return undefined
  const providerId = resolveCatalogProvider(tauProvider)
  const values = providerId ? loadTable()?.efforts?.[providerId] : undefined
  if (!values) return undefined
  for (const candidate of candidates) {
    const value = values[candidate.trim().toLowerCase()]
    if (Array.isArray(value)) return value
  }
  return undefined
}

// Deliberately not cleared by resetCatalogForTests: a frozen answer outlives
// the table it came from, exactly as it does in a session.
const statedEfforts = new Map<string, readonly string[] | null>()

/**
 * What lookupCatalogEfforts answers, read once per process, provider and
 * model. Some models render the effort into their prompt, so a table that
 * arrives or refreshes mid-session must not change what a running
 * conversation sends: the first answer stands until the next session, an
 * absent one included. `candidates[0]` names the model.
 */
export function lookupCatalogEffortsOnce(
  tauProvider: string,
  candidates: readonly string[],
): readonly string[] | undefined {
  const key = `${tauProvider}::${(candidates[0] ?? '').trim().toLowerCase()}`
  if (statedEfforts.has(key)) return statedEfforts.get(key) ?? undefined
  const stated = lookupCatalogEfforts(tauProvider, candidates)
  if (!stated) noteMissingCatalogEfforts()
  statedEfforts.set(key, stated ?? null)
  return stated
}

/**
 * Note that thinking options were looked up. Refreshes the table when it
 * could not have answered: nothing downloaded yet, or a table from before the
 * options were stored or from a build that kept them for fewer hosts. Same
 * gating as noteMissingContextWindow; returns immediately.
 */
export function noteMissingCatalogEfforts(): void {
  if (isModelPricingDisabled() || isEssentialTrafficOnly()) return
  if (hasCurrentShape(loadTable())) return
  ensureModelPricesFresh()
}

/** When the stored table was fetched, or null when there is none. */
export function getCatalogFetchedAt(): number | null {
  return loadTable()?.fetchedAt ?? null
}

/** Test seam. */
function noteRefreshFailure(): void {
  refreshFailures += 1
  lastRefreshFailureAt = Date.now()
}

/** Exported so the retry policy can be tested without a network. */
export const _refreshRetryDelay = refreshRetryDelay

export function resetCatalogForTests(next?: CatalogTable | null): void {
  table = next ?? null
  loadAttempted = next !== undefined
  refreshFailures = 0
  lastRefreshFailureAt = 0
  refreshInFlight = false
  refreshPromise = null
}

/**
 * Write the table so a concurrent reader can never see half of it.
 *
 * This file is ~300KB and every session writes the same path, so a plain
 * overwrite leaves a window where another session parses a truncated document.
 * loadTable() would treat that as no catalogue at all and quietly price
 * nothing until the next refresh. Writing to a private temporary file and
 * renaming it into place makes the swap atomic.
 *
 * The temporary name carries the pid so two sessions refreshing together
 * cannot corrupt each other's staging file.
 */
function writeTableAtomically(derived: CatalogTable): void {
  if (!existsSync(CONFIG_DIR)) mkdirSync(CONFIG_DIR, { recursive: true })
  const staged = `${CACHE_FILE}.${process.pid}.tmp`
  const body = JSON.stringify(derived)
  try {
    writeFileSync(staged, body, 'utf8')
    renameSync(staged, CACHE_FILE)
  } catch {
    // Windows can refuse a rename over an open file. A direct write is the
    // lesser evil: the reader recovers on its next refresh, and the price
    // table holds nothing secret or unrecoverable.
    try {
      writeFileSync(CACHE_FILE, body, 'utf8')
    } catch {
      // Nothing to salvage; the in-memory table still serves this session.
    }
    try {
      if (existsSync(staged)) unlinkSync(staged)
    } catch {
      // A stray staging file is harmless.
    }
  }
}

let refreshInFlight = false
let refreshPromise: Promise<void> | null = null
let refreshFailures = 0
let lastRefreshFailureAt = 0

/** 5min, 10min, 20min, 40min, then hourly. The payload is ~4MB. */
const RETRY_BASE_MS = 5 * 60_000
const RETRY_CAP_MS = 60 * 60_000

function refreshRetryDelay(failures: number): number {
  return Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** Math.max(0, failures - 1))
}

/**
 * Whether a table carries everything this build reads from it. One written by
 * an older build still prices, but is refreshed at the next opportunity
 * instead of after the usual day - otherwise an update would wait that long
 * to learn context windows and prompt ceilings.
 */
function hasCurrentShape(table: CatalogTable | null): boolean {
  return Boolean(
    table?.limits
    && table.ceilings
    && table.images
    && table.efforts
    && [...EFFORT_HOSTS].every(host => table.effortHosts?.includes(host)),
  )
}

/**
 * Refresh the stored table if it is missing or a day old. Fire-and-forget:
 * returns immediately, never throws, and leaves the previous table untouched
 * when the fetch fails.
 *
 * Called on discovering a model with no known price, or a third-party context
 * window nothing else could state (noteMissingContextWindow), so a session
 * that meets neither issues no request at all.
 */
export function ensureModelPricesFresh(): void {
  if (isModelPricingDisabled()) return
  if (refreshInFlight) return

  // Checked before touching disk: while a failure streak is backing off there
  // is nothing to decide, and this runs on the cost path once per unpriced
  // message. Without it, a table that cannot be fetched - offline, or the
  // service down - would restart a 4MB download every time, because a null
  // table can never satisfy the freshness check below.
  const now = Date.now()
  const sinceFailure = now - lastRefreshFailureAt
  if (
    refreshFailures > 0 &&
    sinceFailure >= 0 &&
    sinceFailure < refreshRetryDelay(refreshFailures)
  ) {
    return
  }

  let current = loadTable()
  if (!hasCurrentShape(current)) {
    // Another session may have written the table since this one first looked,
    // or replaced one an older build wrote. Re-reading a local file beats
    // re-downloading four megabytes.
    loadAttempted = false
    current = loadTable()
  }

  const age = current ? now - current.fetchedAt : -1
  if (hasCurrentShape(current) && age >= 0 && age < TTL_MS) return

  refreshInFlight = true
  refreshPromise = (async () => {
    try {
      const response = await fetch(CATALOG_URL, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { Accept: 'application/json' },
      })
      if (!response.ok) {
        noteRefreshFailure()
        return
      }
      const derived = deriveTable(await response.json(), Date.now())
      if (Object.keys(derived.providers).length === 0) {
        noteRefreshFailure()
        return
      }

      refreshFailures = 0
      table = derived
      loadAttempted = true
      writeTableAtomically(derived)
    } catch {
      noteRefreshFailure()
      // Keep whatever is already stored. A refresh that fails must not turn
      // priced models into unpriced ones.
    } finally {
      refreshInFlight = false
      refreshPromise = null
    }
  })()
}

/**
 * Providers billing a flat subscription rather than per token.
 *
 * Their usage can still be valued at published rates, but the result is what
 * the same work would have cost on an API - not an amount owed. Callers show
 * it as an estimate so a subscriber is never told they were charged.
 */
const FLAT_FEE_PROVIDERS: ReadonlySet<string> = new Set([
  'antigravity',
  'kiro',
  'cursor',
  'cline',
  'clinepass',
  'copilot',
  'kilocode',
  'commandcode',
])

export function isFlatFeeProvider(tauProvider: string): boolean {
  return FLAT_FEE_PROVIDERS.has(tauProvider)
}

/**
 * Whether a provider runs on the user's own machine, and so can never incur
 * cost. Distinct from "absent from the catalogue": those may cost money that
 * simply is not published, whereas local inference genuinely costs nothing.
 */
export function isLocalProvider(tauProvider: string): boolean {
  return NEVER_PRICED.has(tauProvider)
}
