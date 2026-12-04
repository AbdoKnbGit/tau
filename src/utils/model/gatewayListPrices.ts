import { readFileSync } from 'fs'
import { mkdir, readFile, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { getClaudeConfigHomeDir } from '../envUtils.js'
import {
  isModelPricingDisabled,
  lookupCatalogPriceRow,
  rowToPrice,
  type CatalogPrice,
  type CatalogPriceRow,
  type CatalogTierRow,
} from '../modelPricingCatalog.js'
import { stripClineEffortVariant } from './clineThinking.js'

/**
 * Prices a gateway states in its own model list: the price of record there.
 *
 * Cline, Kilo and Requesty return, from the /models endpoint Tau already
 * reads, what they bill for each model under the exact id Tau sends.
 * models.dev cannot stand in for them. It has no Cline block, trails Kilo's
 * list (DeepSeek V4 Flash at $0.13/$0.23 for a listed $0.0458/$0.27), and
 * keys Requesty's rows without the upstream, so most of Requesty's
 * `<upstream>/<model>[@region]` ids find no row and the rest find one shared
 * by every upstream.
 *
 * Read from the lists Tau fetches anyway (the picker, the daily catalog
 * refresh, the Cline lane's own catalog), never fetched for themselves, and
 * kept on disk so a session prices its first turn before a list loads. Until
 * a provider's first list is recorded, its models price as they always did. A row whose
 * price is missing, unparseable or negative (OpenRouter's `-1` for a router
 * that bills whichever model it picks) is left out: unpriced, never priced at
 * another model's rate.
 */

const STORE_VERSION = 1

/** Window in which repeated list loads collapse into one disk write. */
const WRITE_DEBOUNCE_MS = 2_000

type ListPricedProvider = 'cline' | 'kilocode' | 'requesty'

const LIST_PRICED_PROVIDERS: ReadonlySet<string> = new Set<ListPricedProvider>([
  'cline',
  'kilocode',
  'requesty',
])

/** Anthropic's 5-minute cache-write rate, which every host bills Claude's writes at. */
const CLAUDE_CACHE_WRITE_MULTIPLIER = 1.25
const CLAUDE_ID = /(?:^|\/)claude-/i

type RawRow = Record<string, unknown>
type ListPrices = ReadonlyMap<string, CatalogPriceRow>
type StoreFile = {
  version: number
  providers: Record<string, { updatedAt: number; models: Record<string, CatalogPriceRow> }>
}

/** A per-token USD price as a list states it (`"0.000003"`, `3e-6`), per million. */
function perMillion(value: unknown): number | null {
  const rate =
    typeof value === 'number' ? value
    : typeof value === 'string' && value.trim() !== '' ? Number(value)
    : Number.NaN
  // toPrecision drops the scaling's float noise: 3.3e-6 * 1e6 is 3.3000000000000003.
  return Number.isFinite(rate) && rate >= 0 ? Number((rate * 1_000_000).toPrecision(12)) : null
}

/** Cline's and Kilo's lists: OpenRouter's `pricing` block, USD per token. */
function openRouterStyleRow(model: RawRow): CatalogPriceRow | null {
  const pricing = model.pricing as RawRow | null | undefined
  const input = perMillion(pricing?.prompt)
  const output = perMillion(pricing?.completion)
  if (input === null || output === null) return null
  return [input, output, perMillion(pricing?.input_cache_read), perMillion(pricing?.input_cache_write)]
}

/**
 * Requesty's list: USD per token, `cached_price` to read the cache and
 * `caching_price` to write it, and a `pricing` step for each prompt size
 * (`prompt_tokens_threshold`) above which the whole request bills higher.
 */
function requestyRow(model: RawRow): CatalogPriceRow | null {
  const input = perMillion(model.input_price)
  const output = perMillion(model.output_price)
  if (input === null || output === null) return null
  const tiers: CatalogTierRow[] = []
  for (const raw of Array.isArray(model.pricing) ? model.pricing : []) {
    const step = raw as RawRow | null
    const above = step?.prompt_tokens_threshold
    const stepInput = perMillion(step?.input_price)
    const stepOutput = perMillion(step?.output_price)
    if (typeof above !== 'number' || !(above > 0) || stepInput === null || stepOutput === null) continue
    tiers.push([above, stepInput, stepOutput, perMillion(step?.cached_price), perMillion(step?.caching_price)])
  }
  const read = perMillion(model.cached_price)
  const write = perMillion(model.caching_price)
  return tiers.length > 0
    ? [input, output, read, write, tiers.sort((a, b) => a[0] - b[0])]
    : [input, output, read, write]
}

/** This session's lists. The stored file answers for a provider not listed yet. */
const recorded = new Map<string, ListPrices>()

function record(
  provider: ListPricedProvider,
  rows: unknown,
  toRow: (model: RawRow) => CatalogPriceRow | null,
): void {
  if (!Array.isArray(rows) || isModelPricingDisabled()) return
  const prices = new Map<string, CatalogPriceRow>()
  for (const raw of rows) {
    const model = raw as RawRow | null
    const id = typeof model?.id === 'string' ? model.id.trim().toLowerCase() : ''
    const row = id && model ? toRow(model) : null
    if (row && !prices.has(id)) prices.set(id, row)
  }
  // A list that priced nothing says nothing about prices: keep the last one.
  if (prices.size === 0) return
  recorded.set(provider, prices)
  queueWrite(provider, prices)
}

/** Cline's `/ai/cline/models` list, in OpenRouter's shape. */
export function recordClineListPrices(rows: unknown): void {
  record('cline', rows, openRouterStyleRow)
}

/** Kilo's `/api/openrouter/models` list, or an organization's. */
export function recordKiloListPrices(rows: unknown): void {
  record('kilocode', rows, openRouterStyleRow)
}

/** Requesty's `/v1/models` list. */
export function recordRequestyListPrices(rows: unknown): void {
  record('requesty', rows, requestyRow)
}

/**
 * The price a gateway's own list states for `model`, at the long-context
 * tier `contextTokens` reaches, or null when its list does not price it.
 */
export function lookupGatewayListPrice(
  provider: string,
  model: string,
  contextTokens = 0,
): CatalogPrice | null {
  if (!LIST_PRICED_PROVIDERS.has(provider) || isModelPricingDisabled()) return null
  const id = (provider === 'cline' ? stripClineEffortVariant(model) : model).trim().toLowerCase()
  const row = listPrices(provider)?.get(id)
  return row ? rowToPrice(completeRow(provider, id, row), contextTokens) : null
}

function listPrices(provider: string): ListPrices | undefined {
  return recorded.get(provider) ?? storedPrices(provider)
}

/**
 * What a list leaves unstated. Cline's list is OpenRouter's price sheet but
 * states no cache-write rate and no long-context tier; where models.dev's
 * OpenRouter row prices the model the same, its terms fill those in. A
 * cache-write rate still unknown is 1.25x input for a Claude model, and the
 * input rate for any other, as rowToPrice assumes.
 */
function completeRow(provider: string, id: string, row: CatalogPriceRow): CatalogPriceRow {
  const [input, output] = row
  let [, , read, write, tiers] = row
  if (provider === 'cline' && (read === null || write === null || !tiers)) {
    const openRouter = lookupCatalogPriceRow('openrouter', id)
    if (openRouter && sameRate(openRouter[0], input) && sameRate(openRouter[1], output)) {
      read ??= openRouter[2]
      write ??= openRouter[3]
      tiers ??= openRouter[4]
    }
  }
  if (write === null && CLAUDE_ID.test(id)) {
    write = Number((input * CLAUDE_CACHE_WRITE_MULTIPLIER).toPrecision(12))
  }
  return tiers ? [input, output, read, write, tiers] : [input, output, read, write]
}

function sameRate(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-9 + 1e-6 * Math.abs(b)
}

// ─── Stored lists ────────────────────────────────────────────────────

function storePath(): string {
  return join(getClaudeConfigHomeDir(), 'cache', 'gateway-list-prices.json')
}

// Keyed on the path so a test that moves CLAUDE_CONFIG_DIR reads afresh.
let stored: { path: string; providers: Map<string, ListPrices> } | null = null

function storedPrices(provider: string): ListPrices | undefined {
  const path = storePath()
  if (stored?.path !== path) stored = { path, providers: readStore(path) }
  return stored.providers.get(provider)
}

function isRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isRateOrNull(value: unknown): boolean {
  return value === null || isRate(value)
}

function isStoredRow(value: unknown): value is CatalogPriceRow {
  if (!Array.isArray(value) || value.length < 4 || value.length > 5) return false
  const [input, output, read, write, tiers] = value as unknown[]
  return isRate(input) && isRate(output) && isRateOrNull(read) && isRateOrNull(write)
    && (tiers === undefined || (Array.isArray(tiers) && tiers.every(tier =>
      Array.isArray(tier) && tier.length === 5 && isRate(tier[0]) && tier[0] > 0
      && isRate(tier[1]) && isRate(tier[2]) && isRateOrNull(tier[3]) && isRateOrNull(tier[4]))))
}

function readStore(path: string): Map<string, ListPrices> {
  const out = new Map<string, ListPrices>()
  try {
    // eslint-disable-next-line custom-rules/no-sync-fs -- read once per process, on the synchronous cost path
    const file = JSON.parse(readFileSync(path, 'utf8')) as Partial<StoreFile> | null
    if (file?.version !== STORE_VERSION || !file.providers || typeof file.providers !== 'object') return out
    for (const provider of LIST_PRICED_PROVIDERS) {
      const models = file.providers[provider]?.models
      if (!models || typeof models !== 'object') continue
      const prices = new Map<string, CatalogPriceRow>()
      for (const [id, row] of Object.entries(models)) {
        if (isStoredRow(row)) prices.set(id, row)
      }
      if (prices.size > 0) out.set(provider, prices)
    }
  } catch {
    // A missing or unreadable file is no stored list; the next load rewrites it.
  }
  return out
}

let pending = new Map<string, ListPrices>()
let flushTimer: ReturnType<typeof setTimeout> | null = null

function queueWrite(provider: string, prices: ListPrices): void {
  pending.set(provider, prices)
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    void flushGatewayListPrices()
  }, WRITE_DEBOUNCE_MS)
  // Never hold the process open for a metadata write.
  flushTimer.unref?.()
}

/** Write the queued lists now: the debounce's own flush, which tests await. */
export async function flushGatewayListPrices(): Promise<void> {
  const batch = pending
  pending = new Map()
  if (batch.size === 0) return
  const path = storePath()
  try {
    // Merge onto what is on disk now: another session may have written since.
    let providers: StoreFile['providers'] = {}
    try {
      const current = JSON.parse(await readFile(path, 'utf8')) as Partial<StoreFile> | null
      if (current?.version === STORE_VERSION && current.providers && typeof current.providers === 'object') {
        providers = current.providers
      }
    } catch {
      // Nothing stored yet, or unreadable: this write starts it over.
    }
    for (const [provider, prices] of batch) {
      providers[provider] = { updatedAt: Date.now(), models: Object.fromEntries(prices) }
    }
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, JSON.stringify({ version: STORE_VERSION, providers }))
  } catch {
    // Metadata only: an unwritable cache leaves this session's lists in memory.
  }
}
