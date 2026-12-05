/**
 * Ollama model catalog for the /models picker: Ollama Cloud models and the
 * models on this machine.
 *
 * - Cloud models run on ollama.com. Tau lists the ones ollama.com serves today
 *   (ollamaCloudCatalog.ts) under the name the Ollama app uses for them
 *   (`kimi-k3:cloud`). Nothing is pulled for them: picking one is enough.
 * - Models on this machine have heterogeneous capabilities. Some support
 *   tool-calling, some do not. Tau issues tool-use requests that break on
 *   models without tool support, so those are listed apart.
 *
 * This module owns getOllamaCatalog(), which splits what the user can pick
 * into {cloud, local, toolless}, with what Ollama says each model can do.
 */

import type { ModelInfo } from '../../services/api/providers/base_provider.js'
import { recordModelVision } from '../../lanes/shared/vision_capability.js'
import { isOllamaCloudModel } from './localModelContext.js'
import { ollamaServerRoot, savedOllamaAddress } from './ollamaBaseUrl.js'
import {
  isOllamaCloudDisabled,
  listOllamaCloudModels,
  ollamaCloudAlias,
  ollamaCloudModelName,
  ollamaCloudModelReasons,
} from './ollamaCloudCatalog.js'

/**
 * Non-fatal debug logger. A daemon that is not running should never surface
 * as an error to the user, but the trail helps when debugging.
 */
function debugLog(message: string): void {
  if (process.env.DEBUG || process.env.OLLAMA_DEBUG) {
    // eslint-disable-next-line no-console
    console.error(`[ollamaCatalog] ${message}`)
  }
}

// ─── Capability-aware ModelInfo ────────────────────────────────────

export type OllamaModelCategory = 'cloud' | 'local'

export interface OllamaModelInfo extends ModelInfo {
  category: OllamaModelCategory
  /** True when the model can accept Tau tool definitions. */
  supportsTools: boolean
  /** True when the model thinks, by default or at a level the user picks. */
  supportsThinking: boolean
  /** A cloud model that takes images. */
  vision?: boolean
}

export interface OllamaCatalog {
  cloud: OllamaModelInfo[]
  local: OllamaModelInfo[]
  toolless: OllamaModelInfo[]
}

// The fallback when Ollama reports no capabilities (an older Ollama): base
// families trusted to support tool-calling, as of early 2026. A model whose
// name contains one counts as tool-capable. getOllamaCatalog asks Ollama first.
const TOOLS_CAPABLE_NAMES: readonly string[] = [
  'llama3.1',
  'llama3.2',
  'llama3.3',
  'llama4',
  'qwen3',
  'qwen2.5',
  'mistral-large',
  'mistral-small',
  'devstral',
  'command-r',
  'hermes',
  'gpt-oss',
  'granite3',
  'nemotron',
  'glm-4',
  'glm-5',
  'kimi-k2',
  'deepseek-v3',
  'minimax-m2',
  'gemini-3',
  'rnj-1',
  'gemma4',
  'ministral',
]

function inferToolsSupport(modelId: string): boolean {
  const lower = modelId.toLowerCase()
  return TOOLS_CAPABLE_NAMES.some(n => lower.includes(n))
}

// ─── Talking to Ollama ─────────────────────────────────────────────

/**
 * Resolve the Ollama base URL from env, then the address /provider saved,
 * defaulting to localhost. OLLAMA_HOST may be "127.0.0.1:11434" without a
 * scheme, and a `/v1` suffix (the OpenAI-compatible base) is not Ollama's own
 * API root.
 */
function ollamaBase(): string {
  const address =
    process.env.OLLAMA_HOST ??
    process.env.OLLAMA_BASE_URL ??
    savedOllamaAddress() ??
    ''
  return address ? ollamaServerRoot(address) : 'http://localhost:11434'
}

interface ApiTagsResponse {
  models?: Array<{
    name: string
    model?: string
    digest?: string
    details?: { family?: string; parameter_size?: string }
  }>
}

/** Every pulled model with its digest; none when Ollama isn't running. */
async function listOllamaTags(): Promise<Array<{ name: string; digest?: string }>> {
  try {
    const response = await fetch(`${ollamaBase()}/api/tags`)
    if (!response.ok) return []
    const data = (await response.json()) as ApiTagsResponse
    return (data.models ?? [])
      .filter(m => Boolean(m.name))
      .map(m => ({ name: m.name, digest: m.digest }))
  } catch (error) {
    debugLog(
      `[OllamaCatalog] listing models on this machine failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
    return []
  }
}

// What Ollama says each pulled model can do, by name and digest: a model
// pulled again under the same name can change.
const capabilityCache = new Map<string, readonly string[]>()

/**
 * The capabilities Ollama lists for a pulled model (`completion`, `tools`,
 * `thinking`, `vision`, `embedding`...). Undefined when the daemon lists none
 * (an older Ollama) or does not answer; that is asked again next time.
 */
async function readOllamaCapabilities(
  id: string,
  digest: string | undefined,
): Promise<readonly string[] | undefined> {
  const key = `${id}\n${digest ?? ''}`
  const known = capabilityCache.get(key)
  if (known) return known
  try {
    const response = await fetch(`${ollamaBase()}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: id }),
      signal: AbortSignal.timeout(3_000),
    })
    if (!response.ok) return undefined
    const { capabilities } = (await response.json()) as { capabilities?: unknown }
    if (!Array.isArray(capabilities)) return undefined
    const list = capabilities.filter((item): item is string => typeof item === 'string')
    capabilityCache.set(key, list)
    return list
  } catch {
    return undefined
  }
}

/** Test seam: forget the capabilities read in this process. */
export function resetOllamaCatalogForTests(): void {
  capabilityCache.clear()
}

/**
 * Fetch an Ollama catalog split into cloud / local / toolless sections.
 *
 * Cloud models are the ones ollama.com serves today with chat and tools
 * (ollamaCloudCatalog.ts), with their window, image input and thinking, and
 * nothing to pull: the Ollama app runs them on ollama.com. None are listed
 * when the user turned Ollama's cloud off. A cloud alias pulled on this
 * machine that ollama.com no longer lists is shown only when the Ollama app
 * still describes it as a tool-calling chat model.
 *
 * A model on this machine is sorted by what Ollama says it can do (its
 * `capabilities`): tools, thinking and vision, and a model that cannot chat
 * (an embedding model) is left out. The list of model names is only the
 * fallback for an older Ollama that reports no capabilities.
 */
export async function getOllamaCatalog(): Promise<OllamaCatalog> {
  const cloudOff = isOllamaCloudDisabled()
  const [tags, cloudModels] = await Promise.all([
    listOllamaTags(),
    cloudOff ? Promise.resolve([]) : listOllamaCloudModels(),
  ])
  const onMachine = tags.filter(tag => !isOllamaCloudModel(tag.name))
  const listedCloud = new Set(cloudModels.map(model => model.id))
  const pulledCloud = cloudOff
    ? []
    : tags.filter(tag => isOllamaCloudModel(tag.name) && !listedCloud.has(ollamaCloudModelName(tag.name)))
  const [capabilities, pulledCloudCapabilities] = await Promise.all([
    Promise.all(onMachine.map(async tag => [tag.name, await readOllamaCapabilities(tag.name, tag.digest)] as const)),
    Promise.all(pulledCloud.map(async tag => [tag.name, await readOllamaCapabilities(tag.name, tag.digest)] as const)),
  ])
  const localCapabilities = new Map(capabilities)

  const cloud: OllamaModelInfo[] = cloudModels.map(model => {
    const id = ollamaCloudAlias(model.id)
    return {
      id,
      name: id,
      category: 'cloud' as const,
      supportsTools: true,
      supportsThinking: ollamaCloudModelReasons(id),
      vision: model.vision === true,
      ...(model.contextWindow !== undefined && { contextWindow: model.contextWindow }),
    }
  })
  for (const [id, caps] of pulledCloudCapabilities) {
    // Retired, or not a chat model that calls tools: it could not run Tau.
    if (!caps?.includes('completion') || !caps.includes('tools')) continue
    cloud.push({
      id,
      name: id,
      category: 'cloud',
      supportsTools: true,
      supportsThinking: caps.includes('thinking'),
      vision: caps.includes('vision'),
    })
  }

  const local: OllamaModelInfo[] = []
  const toolless: OllamaModelInfo[] = []

  for (const { name: id } of onMachine) {
    const caps = localCapabilities.get(id)
    if (caps) recordModelVision('ollama', id, caps.includes('vision'))
    // A model Ollama says cannot chat (an embedding model) cannot run Tau.
    if (caps && !caps.includes('completion')) continue
    const supportsTools = caps ? caps.includes('tools') : inferToolsSupport(id)
    const entry: OllamaModelInfo = {
      id,
      name: id,
      category: 'local',
      supportsTools,
      supportsThinking: caps?.includes('thinking') ?? false,
    }
    if (supportsTools) {
      local.push(entry)
    } else {
      toolless.push(entry)
    }
  }

  // Stable, case-insensitive ordering per section.
  const byName = (a: OllamaModelInfo, b: OllamaModelInfo) =>
    a.id.toLowerCase().localeCompare(b.id.toLowerCase())
  cloud.sort(byName)
  local.sort(byName)
  toolless.sort(byName)

  return { cloud, local, toolless }
}
