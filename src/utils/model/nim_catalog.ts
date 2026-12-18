/**
 * NVIDIA NIM model catalog: the chat models NIM serves that call tools.
 *
 * The /models picker lists NIM's live /v1/models and keeps the models that call
 * tools (lanes/openai-compat/transformers/nim.ts). This list is what it shows
 * when that listing cannot be read, and it names the picker's sections. NVIDIA
 * retires hosted models every few weeks, so the live listing decides what is
 * shown: a model here that NIM no longer lists is left out.
 *
 * Checked against NIM on 2026-12-05, and again on 2026-12-18: Mistral Large 4
 * reached its end of life (410) and left the listing; Qwen 4 35B and Inkling 2
 * Mini joined it.
 */

/**
 * A thinking level for a NIM model, sent as `reasoning_effort`. `none` turns
 * thinking off. `on` turns it on for a model that does not think by default
 * and has no levels beyond that; it goes out as `medium`, which every such
 * model took as on.
 */
export type NimEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'on'

export interface NimModelEntry {
  /** Full model ID as used in API calls (e.g. "nvidia/nemotron-3-ultra-550b-a55b") */
  id: string
  /** Short display name */
  name: string
  /** Provider/organization that created the model */
  provider: string
  /** Whether NIM's deployment of the model takes image input, checked on NIM. */
  vision?: boolean
  /** Whether the model thinks before it answers when no level is sent, checked on NIM. */
  reasoning?: boolean
  /**
   * The `reasoning_effort` values that change how the model thinks on NIM,
   * least first, checked on NIM. Empty: no control (the model's own default
   * applies, thinking or not).
   */
  efforts?: readonly NimEffort[]
}

export interface NimProviderGroup {
  /** Provider display name */
  name: string
  /** Icon/emoji for the provider */
  icon: string
  /** Models from this provider */
  models: NimModelEntry[]
}

const icon = (codePoint: number): string => String.fromCodePoint(codePoint)

export const NIM_PROVIDER_GROUPS: NimProviderGroup[] = [
  {
    name: 'NVIDIA',
    icon: icon(0x1f7e2),
    models: [
      { id: 'nvidia/nemotron-3-ultra-550b-a55b', name: 'Nemotron 3 Ultra 550B', provider: 'NVIDIA', vision: false, reasoning: true, efforts: ['none', 'medium', 'high'] },
      { id: 'nvidia/nemotron-3.5-super-vl-120b-a12b', name: 'Nemotron 3.5 Super VL 120B', provider: 'NVIDIA', vision: true, reasoning: true, efforts: ['none'] },
      { id: 'nvidia/nemotron-3.5-lightning-30b-a3b', name: 'Nemotron 3.5 Lightning 30B', provider: 'NVIDIA', vision: false, reasoning: true, efforts: ['none'] },
      { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', name: 'Nemotron 3 Nano Omni 30B', provider: 'NVIDIA', vision: true, reasoning: true, efforts: ['none'] },
      { id: 'nvidia/nemotron-3.5-bolt-e4b', name: 'Nemotron 3.5 Bolt E4B', provider: 'NVIDIA', vision: true, reasoning: false, efforts: ['on'] },
    ],
  },
  {
    name: 'MiniMax',
    icon: icon(0x1f7e0),
    models: [
      { id: 'minimaxai/minimax-m3.1-flash', name: 'MiniMax M3.1 Flash', provider: 'MiniMax', vision: true, reasoning: true },
    ],
  },
  {
    name: 'Moonshot AI',
    icon: icon(0x1f300),
    models: [
      { id: 'moonshotai/kimi-k3.1-pro', name: 'Kimi K3.1 Pro', provider: 'Moonshot AI', reasoning: true },
    ],
  },
  {
    name: 'Poolside',
    icon: icon(0x1f30a),
    models: [
      { id: 'poolside/laguna-xs-2.1', name: 'Laguna XS 2.1', provider: 'Poolside', vision: false, reasoning: false, efforts: ['on'] },
    ],
  },
  {
    name: 'Qwen',
    icon: icon(0x1f7e3),
    models: [
      { id: 'qwen/qwen4-35b-a3b', name: 'Qwen 4 35B', provider: 'Qwen', reasoning: true, efforts: ['none'] },
    ],
  },
  {
    name: 'StepFun',
    icon: icon(0x1f463),
    models: [
      { id: 'stepfun-ai/step-5-preview', name: 'Step 5 Preview', provider: 'StepFun', vision: true, reasoning: true },
    ],
  },
  {
    name: 'Thinking Machines',
    icon: icon(0x1f9e0),
    models: [
      { id: 'thinkingmachines/inkling-2-small', name: 'Inkling 2 Small', provider: 'Thinking Machines', vision: true, reasoning: true, efforts: ['none', 'low', 'high'] },
      { id: 'thinkingmachines/inkling-2-mini', name: 'Inkling 2 Mini', provider: 'Thinking Machines', reasoning: true },
    ],
  },
  {
    name: 'Z.ai',
    icon: icon(0x1f537),
    models: [
      { id: 'z-ai/glm-5.3-flash', name: 'GLM-5.3 Flash', provider: 'Z.ai', reasoning: true },
    ],
  },
]

// ─── Flat list & search helpers ─────────────────────────────────

/** All NIM models from the static catalog */
export const ALL_NIM_MODELS: NimModelEntry[] = NIM_PROVIDER_GROUPS.flatMap(g => g.models)

/** Static catalog count */
export const NIM_MODEL_COUNT = ALL_NIM_MODELS.length

/**
 * The picker section for a model the list above does not name, by the vendor
 * prefix of its id. NVIDIA keeps adding these vendors' models.
 */
const NIM_VENDOR_SECTIONS: Readonly<Record<string, string>> = {
  'deepseek-ai': 'DeepSeek',
  google: 'Google',
  meta: 'Meta',
  microsoft: 'Microsoft',
  minimaxai: 'MiniMax',
  mistralai: 'Mistral AI',
  moonshotai: 'Moonshot AI',
  nvidia: 'NVIDIA',
  openai: 'OpenAI',
  poolside: 'Poolside',
  qwen: 'Qwen',
  'stepfun-ai': 'StepFun',
  thinkingmachines: 'Thinking Machines',
  'z-ai': 'Z.ai',
}

/** The picker section a NIM model id belongs to, when its vendor is known. */
export function nimVendorSection(modelId: string): string | undefined {
  const slash = modelId.indexOf('/')
  return slash > 0 ? NIM_VENDOR_SECTIONS[modelId.slice(0, slash).toLowerCase()] : undefined
}

const NIM_MODELS_BY_ID = new Map(ALL_NIM_MODELS.map(model => [model.id, model]))

/** This catalog's entry for a model id, if it names the model. */
export function getNimModelEntry(modelId: string): NimModelEntry | undefined {
  return NIM_MODELS_BY_ID.get(modelId.trim().toLowerCase())
}

/**
 * The thinking levels the picker offers for a NIM model. Only levels checked
 * on NIM: a level models.dev states for NVIDIA's host can be refused there
 * (Qwen 4 35B answers `medium` with a 400), so a model this catalog does not
 * name gets no control and keeps its own default.
 */
export function nimEffortLevels(modelId: string): readonly NimEffort[] {
  return getNimModelEntry(modelId)?.efforts ?? []
}

/**
 * NVIDIA's own word on image input from NIM's last /v1/models listing, by
 * lowercased id: a row's `model_type` (`vlm` or `llm`). Kept here rather than
 * in the shared vision memory, whose last resort reads one provider's record
 * for another, so it answers for NIM only.
 */
let listedVision: ReadonlyMap<string, boolean> = new Map()

/** Replace what the last listing stated (nim.ts records it per listing). */
export function setNimListedVision(statements: ReadonlyMap<string, boolean>): void {
  listedVision = statements
}

/**
 * Whether NIM's deployment of a model takes images: what NIM's listing states,
 * then what this catalog checked on NIM.
 */
export function nimCatalogImageInput(modelId: string): boolean | undefined {
  const id = modelId.trim().toLowerCase()
  return listedVision.get(id) ?? getNimModelEntry(id)?.vision
}

/** Whether a NIM model thinks before it answers, by default or at one of its levels. */
export function nimModelReasons(modelId: string): boolean {
  const entry = getNimModelEntry(modelId)
  return entry?.reasoning === true || (entry?.efforts ?? []).some(level => level !== 'none')
}

// ─── Live model fetching ────────────────────────────────────────
// Fetches actually-available models from the NIM API and caches them.
// Models not found on the API are excluded from the picker to prevent 404s.

let _liveModelIds: Set<string> | null = null
let _liveModelsFetched = false
let _liveFetchPromise: Promise<void> | null = null

/**
 * Fetch the list of currently available models from the NIM API.
 * Caches the result for the session. Returns empty set on failure.
 */
export async function fetchLiveNimModels(apiKey?: string): Promise<Set<string>> {
  if (_liveModelIds) return _liveModelIds

  // Avoid concurrent fetches
  if (_liveFetchPromise) {
    await _liveFetchPromise
    return _liveModelIds ?? new Set()
  }

  _liveFetchPromise = (async () => {
    try {
      const baseUrl = process.env.NIM_BASE_URL ?? 'https://integrate.api.nvidia.com/v1'
      const key = apiKey || process.env.NIM_API_KEY || ''
      if (!key) {
        _liveModelIds = new Set()
        _liveModelsFetched = true
        return
      }

      const response = await fetch(`${baseUrl}/models`, {
        headers: {
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        signal: AbortSignal.timeout(10_000), // 10 second timeout
      })

      if (!response.ok) {
        _liveModelIds = new Set()
        _liveModelsFetched = true
        return
      }

      const data = (await response.json()) as { data?: Array<{ id: string }> }
      const ids = (data.data ?? []).map(m => m.id)
      _liveModelIds = new Set(ids)
      _liveModelsFetched = true
    } catch {
      _liveModelIds = new Set()
      _liveModelsFetched = true
    }
  })()

  await _liveFetchPromise
  _liveFetchPromise = null
  return _liveModelIds ?? new Set()
}

/** Whether live models have been fetched (even if the fetch failed) */
export function hasLiveModels(): boolean {
  return _liveModelsFetched && _liveModelIds !== null && _liveModelIds.size > 0
}

/** Get the cached live model IDs, or null if not yet fetched */
export function getLiveModelIds(): Set<string> | null {
  return _liveModelIds
}

/** Reset the live model cache (e.g. after re-login) */
export function resetLiveModelCache(): void {
  _liveModelIds = null
  _liveModelsFetched = false
  _liveFetchPromise = null
}

/**
 * Build NimModelEntry list from live API model IDs.
 * Maps known models to their catalog metadata, and creates entries for unknown models.
 */
export function buildLiveModelList(liveIds: Set<string>): NimModelEntry[] {
  const catalogMap = new Map<string, NimModelEntry>()
  for (const m of ALL_NIM_MODELS) {
    catalogMap.set(m.id, m)
  }

  const result: NimModelEntry[] = []
  for (const id of liveIds) {
    const known = catalogMap.get(id)
    if (known) {
      result.push(known)
    } else {
      // Model exists on NIM but not in our static catalog — include it anyway
      const parts = id.split('/')
      const provider = parts[0] ?? 'unknown'
      const name = parts[1] ?? id
      result.push({ id, name, provider })
    }
  }

  return result.sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * Build provider groups from live model IDs.
 * Groups models by their org prefix (e.g. "meta/..." → Meta group).
 */
export function buildLiveProviderGroups(liveIds: Set<string>): NimProviderGroup[] {
  // Map of org prefix → known group info from static catalog
  const knownGroupMap = new Map<string, { name: string; icon: string }>()
  for (const group of NIM_PROVIDER_GROUPS) {
    for (const m of group.models) {
      const prefix = m.id.split('/')[0] ?? ''
      if (prefix && !knownGroupMap.has(prefix)) {
        knownGroupMap.set(prefix, { name: group.name, icon: group.icon })
      }
    }
  }

  // Group live models by org prefix
  const groupMap = new Map<string, NimModelEntry[]>()
  const catalogMap = new Map<string, NimModelEntry>()
  for (const m of ALL_NIM_MODELS) catalogMap.set(m.id, m)

  for (const id of liveIds) {
    const prefix = id.split('/')[0] ?? 'other'
    const known = catalogMap.get(id)
    const entry: NimModelEntry = known ?? {
      id,
      name: id.split('/')[1] ?? id,
      provider: prefix,
    }
    const list = groupMap.get(prefix) ?? []
    list.push(entry)
    groupMap.set(prefix, list)
  }

  // Convert to NimProviderGroup array, using known metadata when available
  const groups: NimProviderGroup[] = []
  for (const [prefix, models] of groupMap) {
    const known = knownGroupMap.get(prefix)
    groups.push({
      name: known?.name ?? prefix,
      icon: known?.icon ?? '\u{1F4E6}',  // 📦
      models: models.sort((a, b) => a.id.localeCompare(b.id)),
    })
  }

  return groups.sort((a, b) => a.name.localeCompare(b.name))
}

// ─── Search functions ───────────────────────────────────────────

/**
 * Search NIM models by query string.
 * If live models are available, searches only those; otherwise falls back to static catalog.
 */
export function searchNimModels(query: string, modelList?: NimModelEntry[]): NimModelEntry[] {
  const models = modelList ?? (hasLiveModels() ? buildLiveModelList(_liveModelIds!) : ALL_NIM_MODELS)

  if (!query.trim()) return models

  const q = query.toLowerCase().trim()
  const tokens = q.split(/\s+/)

  return models.filter(m => {
    const haystack = `${m.id} ${m.name} ${m.provider}`.toLowerCase()
    return tokens.every(t => haystack.includes(t))
  }).sort((a, b) => {
    const aIdMatch = a.id.toLowerCase().startsWith(q) ? 0 : 1
    const bIdMatch = b.id.toLowerCase().startsWith(q) ? 0 : 1
    if (aIdMatch !== bIdMatch) return aIdMatch - bIdMatch

    const aNameMatch = a.name.toLowerCase().startsWith(q) ? 0 : 1
    const bNameMatch = b.name.toLowerCase().startsWith(q) ? 0 : 1
    if (aNameMatch !== bNameMatch) return aNameMatch - bNameMatch

    return 0
  })
}

/**
 * Filter provider groups by query.
 * If live models are available, uses only live groups; otherwise falls back to static catalog.
 */
export function filterProviderGroups(query: string, groups?: NimProviderGroup[]): NimProviderGroup[] {
  const sourceGroups = groups
    ?? (hasLiveModels() ? buildLiveProviderGroups(_liveModelIds!) : NIM_PROVIDER_GROUPS)

  if (!query.trim()) return sourceGroups

  const q = query.toLowerCase().trim()
  const tokens = q.split(/\s+/)

  return sourceGroups
    .map(group => ({
      ...group,
      models: group.models.filter(m => {
        const haystack = `${m.id} ${m.name} ${m.provider}`.toLowerCase()
        return tokens.every(t => haystack.includes(t))
      }),
    }))
    .filter(group => group.models.length > 0)
}
