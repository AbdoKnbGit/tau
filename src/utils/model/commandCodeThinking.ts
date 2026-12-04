import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { selectInheritedEffort, type EffortFallback } from './effortInheritance.js'
import {
  getCommandCodeCatalogDisplayName,
  getCommandCodeCatalogEfforts,
} from './commandCodeCatalog.js'
import { commandCodeRegistryName } from './commandCodeRegistry.js'
import { lookupCatalogEffortsOnce } from '../modelPricingCatalog.js'
import { openAIModelReasoningLevels } from './openaiReasoning.js'

export type CommandCodeEffort =
  | 'default'
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'

export type CommandCodeWireEffort = Exclude<CommandCodeEffort, 'default'>

export const COMMAND_CODE_EFFORT_LEVELS: readonly CommandCodeEffort[] = [
  'default',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

export const COMMAND_CODE_EFFORT_DESCRIPTIONS: Record<CommandCodeEffort, string> = {
  default: 'Use the provider default reasoning level',
  none: 'Disable reasoning (standard generation)',
  minimal: 'Minimal reasoning for lowest latency',
  low: 'Fast responses with lighter reasoning',
  medium: 'Balances speed and reasoning depth for everyday tasks',
  high: 'Greater reasoning depth for complex problems',
  xhigh: 'Extra reasoning depth for complex problems',
  max: 'Maximum reasoning budget for the hardest problems',
}

const KIMI_K3_EFFORTS: readonly CommandCodeEffort[] = [
  'default',
  'low',
  'high',
  'max',
]

const KIMI_K2_EFFORTS: readonly CommandCodeEffort[] = [
  'default',
  'none',
  'low',
  'medium',
  'high',
]

const DEEPSEEK_V4_PRO_EFFORTS: readonly CommandCodeEffort[] = [
  'default',
  'low',
  'medium',
  'high',
]

const DEEPSEEK_V4_FLASH_EFFORTS: readonly CommandCodeEffort[] = [
  'default',
  'none',
  'low',
  'medium',
  'high',
]

const QWEN_MAX_EFFORTS: readonly CommandCodeEffort[] = [
  'default',
  'none',
  'low',
  'medium',
  'high',
  'max',
]

const QWEN_STANDARD_EFFORTS: readonly CommandCodeEffort[] = [
  'default',
  'none',
  'low',
  'medium',
  'high',
]

const GLM_EFFORTS: readonly CommandCodeEffort[] = [
  'default',
  'none',
  'low',
  'medium',
  'high',
]

const MINIMAX_EFFORTS: readonly CommandCodeEffort[] = [
  'default',
  'none',
  'low',
  'medium',
  'high',
]

const GPT_FRONTIER_EFFORTS: readonly CommandCodeEffort[] = [
  'default',
  'low',
  'medium',
  'high',
  'max',
]

const GPT_LUNA_CODEX_EFFORTS: readonly CommandCodeEffort[] = [
  'default',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
]

const GPT_STANDARD_EFFORTS: readonly CommandCodeEffort[] = [
  'default',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'max',
]

const CLAUDE_REASONING_EFFORTS: readonly CommandCodeEffort[] = [
  'default',
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

const CLAUDE_HAIKU_EFFORTS: readonly CommandCodeEffort[] = [
  'default',
  'none',
  'low',
  'medium',
  'high',
]

const GPT_54_MINI_EFFORTS: readonly CommandCodeEffort[] = [
  'default',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
]

function storePath(): string {
  return process.env.TAU_COMMANDCODE_THINKING_STORE
    ?? join(homedir(), '.claude', 'commandcode-thinking.json')
}

let _loadedPath: string | undefined
let _cache: Record<string, CommandCodeEffort> = {}

function normalizeModel(model: string): string {
  return model.trim().toLowerCase()
}

function comparableModel(model: string): string {
  return normalizeModel(model).replace(/[._]/g, '-')
}

function providerlessModel(model: string): string {
  return comparableModel(model).split('/').pop() ?? comparableModel(model)
}

function storeKey(model: string): string {
  return normalizeModel(model)
}

function storeKeys(model: string): string[] {
  const key = storeKey(model)
  const alias = key.split('/').pop() ?? key
  return alias === key ? [key] : [key, alias]
}

export function isCommandCodeClaudeModel(model: string): boolean {
  return comparableModel(model).includes('claude')
}

function isCommandCodeClaudeHaiku(model: string): boolean {
  const m = comparableModel(model)
  return m.includes('claude') && m.includes('haiku')
}

function isCommandCodeClaudeOpusOrSonnet(model: string): boolean {
  const m = comparableModel(model)
  return m.includes('claude') && (m.includes('opus') || m.includes('sonnet'))
}

function isCommandCodeKimiK3(model: string): boolean {
  const leaf = providerlessModel(model)
  return leaf === 'kimi-k3' || leaf.includes('kimi-k3')
}

function isCommandCodeKimiK2(model: string): boolean {
  const leaf = providerlessModel(model)
  return leaf.includes('kimi') && !leaf.includes('k3')
}

function isCommandCodeDeepSeek(model: string): boolean {
  const leaf = providerlessModel(model)
  return leaf.includes('deepseek')
}

function isCommandCodeQwen(model: string): boolean {
  const leaf = providerlessModel(model)
  return leaf.includes('qwen') || leaf.includes('qwq')
}

function isCommandCodeGlm(model: string): boolean {
  const leaf = providerlessModel(model)
  return leaf.includes('glm')
}

function isCommandCodeMiniMax(model: string): boolean {
  const leaf = providerlessModel(model)
  return leaf.includes('minimax')
}

function isCommandCodeGptModel(model: string): boolean {
  const m = comparableModel(model)
  const leaf = providerlessModel(model)
  return leaf.startsWith('gpt-') || m.includes('/gpt-') || leaf.includes('codex')
}

function isGpt54Mini(model: string): boolean {
  const leaf = providerlessModel(model)
  return leaf === 'gpt-5-4-mini' || leaf.startsWith('gpt-5-4-mini-')
}

const COMMAND_CODE_WIRE_EFFORTS: ReadonlySet<string> = new Set(
  COMMAND_CODE_EFFORT_LEVELS.filter(level => level !== 'default'),
)

/**
 * The levels models.dev states for this row on Command Code, or none when it
 * states nothing. Read once per process (lookupCatalogEffortsOnce), so a
 * catalog refresh never moves a running conversation's effort. A bare toggle
 * reads as Off. An OpenAI model gains only levels OpenAI's own rules allow.
 */
function statedCommandCodeEfforts(model: string): readonly CommandCodeEffort[] {
  const id = model.trim().toLowerCase()
  // A dated snapshot (`-20251001`) is its base model, as in the registry.
  const undated = id.replace(/[-@]\d{8}$/, '')
  const stated = lookupCatalogEffortsOnce('commandcode', undated === id ? [id] : [id, undated])
  const openAI: readonly string[] | undefined = openAIModelReasoningLevels(undated)
  return (stated ?? []).filter(value =>
    COMMAND_CODE_WIRE_EFFORTS.has(value) && (!openAI || openAI.includes(value))) as CommandCodeEffort[]
}

/**
 * Command Code's table and family rules, plus the levels models.dev states
 * for the row: XHigh on Opus 4.8 and GPT-6.1 Sol, a whole ladder for a model
 * the table never knew (Gemini 4 Argon). models.dev only adds; every level
 * the table offered stays, Off on Claude rows included (their route takes a
 * thinking budget, where sending none is always valid).
 */
export function commandCodeEffortLevelsForModel(
  model: string,
): readonly CommandCodeEffort[] {
  const tabled = tabledCommandCodeEffortLevels(model)
  const stated = statedCommandCodeEfforts(model)
  if (stated.length === 0) return tabled
  const merged = new Set<CommandCodeEffort>([...tabled, ...stated])
  return COMMAND_CODE_EFFORT_LEVELS.filter(level => level === 'default' || merged.has(level))
}

/** The ladder from Command Code's own table, then the family rules. */
function tabledCommandCodeEffortLevels(
  model: string,
): readonly CommandCodeEffort[] {
  const catalogEfforts = getCommandCodeCatalogEfforts(model)
  if (catalogEfforts && catalogEfforts.length > 0) {
    return catalogEfforts
  }
  if (isCommandCodeKimiK3(model)) return KIMI_K3_EFFORTS
  if (isCommandCodeKimiK2(model)) return KIMI_K2_EFFORTS
  if (isCommandCodeDeepSeek(model)) {
    const leaf = providerlessModel(model)
    return leaf.includes('pro') ? DEEPSEEK_V4_PRO_EFFORTS : DEEPSEEK_V4_FLASH_EFFORTS
  }
  if (isCommandCodeQwen(model)) {
    const leaf = providerlessModel(model)
    return (leaf.includes('max') || leaf.includes('omni')) ? QWEN_MAX_EFFORTS : QWEN_STANDARD_EFFORTS
  }
  if (isCommandCodeGlm(model)) return GLM_EFFORTS
  if (isCommandCodeMiniMax(model)) return MINIMAX_EFFORTS
  if (isCommandCodeClaudeModel(model)) {
    return isCommandCodeClaudeHaiku(model) ? CLAUDE_HAIKU_EFFORTS : CLAUDE_REASONING_EFFORTS
  }
  if (isCommandCodeGptModel(model)) {
    const leaf = providerlessModel(model)
    if (leaf.includes('sol') || leaf.includes('astra')) return GPT_FRONTIER_EFFORTS
    if (leaf.includes('luna') || leaf.includes('codex') || leaf.includes('mini')) {
      return isGpt54Mini(model) ? GPT_54_MINI_EFFORTS : GPT_LUNA_CODEX_EFFORTS
    }
    return GPT_STANDARD_EFFORTS
  }
  return ['default']
}

export function supportsCommandCodeEffortSelection(
  model: string,
  _tags?: readonly string[],
): boolean {
  return commandCodeEffortLevelsForModel(model).length > 1
}

function load(): void {
  const path = storePath()
  if (_loadedPath === path) return
  _loadedPath = path
  _cache = {}
  try {
    if (!existsSync(path)) return
    const raw = readFileSync(path, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return

    const next: Record<string, CommandCodeEffort> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        typeof value === 'string'
        && (COMMAND_CODE_EFFORT_LEVELS as readonly string[]).includes(value)
      ) {
        next[key.toLowerCase()] = value as CommandCodeEffort
      }
    }
    _cache = next
  } catch {
    // Stale or corrupt state should not break the picker.
  }
}

function save(): void {
  const path = storePath()
  try {
    const dir = dirname(path)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    writeFileSync(path, JSON.stringify(_cache, null, 2), 'utf8')
  } catch {
    // Persistence is best-effort; the in-memory value still works this run.
  }
}

export function getCommandCodeEffort(model: string, fallback?: EffortFallback): CommandCodeEffort {
  load()
  const levels = commandCodeEffortLevelsForModel(model)
  const stored = storeKeys(model).map(key => _cache[key]).find(Boolean)
  return stored && stored !== 'default' && levels.includes(stored)
    ? stored
    : selectInheritedEffort(levels, fallback) ?? 'default'
}

export function hasExplicitCommandCodeEffort(model: string): boolean {
  return getCommandCodeEffort(model, null) !== 'default'
}

export function clearCommandCodeEffort(model: string): void {
  setCommandCodeEffort(model, 'default')
}

export function setCommandCodeEffort(
  model: string,
  effort: CommandCodeEffort,
): void {
  load()
  const keys = storeKeys(model)
  const levels = commandCodeEffortLevelsForModel(model)
  const next = levels.includes(effort) ? effort : 'default'
  if (next === 'default') {
    for (const key of keys) delete _cache[key]
  } else {
    for (const key of keys) _cache[key] = next
  }
  save()
}

export function cycleCommandCodeEffort(
  model: string,
  direction: 'left' | 'right',
): CommandCodeEffort {
  const levels = commandCodeEffortLevelsForModel(model)
  if (levels.length <= 1) return 'default'
  const current = getCommandCodeEffort(model)
  const idx = Math.max(0, levels.indexOf(current))
  const len = levels.length
  const next =
    direction === 'right'
      ? levels[(idx + 1) % len]!
      : levels[(idx - 1 + len) % len]!
  setCommandCodeEffort(model, next)
  return next
}

export function getCommandCodeEffortLabel(effort: CommandCodeEffort): string {
  if (effort === 'xhigh') return 'XHigh'
  if (effort === 'none') return 'Off'
  if (effort === 'minimal') return 'Minimal'
  return effort.charAt(0).toUpperCase() + effort.slice(1)
}

export function getCommandCodeRequestEffort(
  model: string,
  fallback?: EffortFallback,
): CommandCodeWireEffort | null {
  const effort = getCommandCodeEffort(model, fallback)
  return effort === 'default' ? null : effort
}

export function commandCodeAnthropicBudgetForEffort(
  effort: CommandCodeWireEffort,
): number {
  switch (effort) {
    case 'none': return 0
    case 'minimal': return 1024
    case 'low': return 4000
    case 'medium': return 8000
    case 'high': return 16000
    case 'xhigh': return 24000
    case 'max': return 30000
  }
}

export function getCommandCodeModelDisplayName(modelId: string): string | null {
  const catalogName = getCommandCodeCatalogDisplayName(modelId)
    ?? commandCodeRegistryName(modelId)
  if (catalogName) return catalogName

  const leaf = modelId.split('/').pop() ?? modelId
  const normalized = leaf.toLowerCase()
  const full = modelId.toLowerCase()
  switch (normalized) {
    case 'gpt-5.6-luna':
      return 'GPT-5.6 Luna'
    case 'gpt-6-luna':
      return 'GPT-6 Luna'
    case 'gpt-5.3-codex':
      return 'GPT-5.3 Codex'
    case 'gpt-5.4-mini':
      return 'GPT-5.4 Mini'
    case 'claude-opus-4-8':
      return 'Claude Opus 4.8'
    case 'claude-opus-4-7':
      return 'Claude Opus 4.7'
    case 'claude-opus-4-6':
      return 'Claude Opus 4.6'
    case 'claude-sonnet-4-6':
      return 'Claude Sonnet 4.6'
    case 'claude-haiku-4-5':
    case 'claude-haiku-4-5-20251001':
      return 'Claude Haiku 4.5'
    case 'deepseek-v4-flash':
    case 'deepseek/deepseek-v4-flash':
      return 'DeepSeek V4 Flash'
    case 'deepseek-v4-pro':
      return 'DeepSeek V4 Pro'
    case 'kimi-k3':
    case 'moonshotai/kimi-k3':
      return 'Kimi K3'
    case 'kimi-k2.7-code':
    case 'kimi-k2.7-code-highspeed':
      return 'Kimi K2.7 Code'
    case 'kimi-k2.6':
      return 'Kimi K2.6'
    case 'kimi-k2.5':
      return 'Kimi K2.5'
    case 'qwen3.8-max':
      return 'Qwen 3.8 Max'
    case 'qwen3.8-flash':
      return 'Qwen 3.8 Flash'
    case 'qwen3.7-max':
      return 'Qwen 3.7 Max'
    case 'qwen3.7-plus':
      return 'Qwen 3.7 Plus'
    case 'qwen3.7-max-free':
      return 'Qwen 3.7 Max Free'
    case 'minimax-m3':
      return 'MiniMax M3'
    case 'minimax-m2.7':
      return 'MiniMax M2.7'
    case 'minimax-m2.5':
      return 'MiniMax M2.5'
    case 'glm-5.1':
      return 'GLM 5.1'
    case 'glm-5':
      return 'GLM 5'
    default:
      if (full.endsWith('/kimi-k3')) return 'Kimi K3'
      if (full.endsWith('/kimi-k2.7-code')) return 'Kimi K2.7 Code'
      if (full.endsWith('/kimi-k2.6')) return 'Kimi K2.6'
      if (full.endsWith('/kimi-k2.5')) return 'Kimi K2.5'
      if (full.endsWith('/qwen3.8-max')) return 'Qwen 3.8 Max'
      if (full.endsWith('/qwen3.7-max')) return 'Qwen 3.7 Max'
      if (full.endsWith('/qwen3.7-plus')) return 'Qwen 3.7 Plus'
      if (full.endsWith('/qwen3.7-max-free')) return 'Qwen 3.7 Max Free'
      if (full.endsWith('/minimax-m3')) return 'MiniMax M3'
      if (full.endsWith('/minimax-m2.7')) return 'MiniMax M2.7'
      if (full.endsWith('/minimax-m2.5')) return 'MiniMax M2.5'
      return null
  }
}

export function inferCommandCodeUpstreamProvider(modelId: string): string {
  const m = comparableModel(modelId)
  if (m.includes('claude')) return 'Anthropic'
  if (isCommandCodeGptModel(modelId) || m.startsWith('o1') || m.startsWith('o3') || m.startsWith('o4')) {
    return 'OpenAI / Codex'
  }
  if (m.includes('deepseek')) return 'DeepSeek'
  if (m.includes('gemini')) return 'Google Gemini'
  if (m.includes('qwen') || m.includes('qwq')) return 'Qwen'
  if (m.includes('glm')) return 'GLM'
  if (m.includes('kimi') || m.includes('moonshot')) return 'Moonshot AI'
  if (m.includes('minimax')) return 'MiniMax AI'
  if (m.includes('grok') || m.includes('xai')) return 'xAI'
  return 'Command Code'
}

export function _resetCommandCodeThinkingForTests(
  cache: Record<string, CommandCodeEffort> = {},
): void {
  _loadedPath = storePath()
  _cache = { ...cache }
}
