import {
  clearBetaHeaderLatches,
  clearSystemPromptSectionState,
  getSystemPromptSectionCache,
  setSystemPromptSectionCacheEntry,
} from '../bootstrap/state.js'
// Dependency-light snapshot stores; neither imports prompt construction.
import { resetSessionVolatileFreeze } from '../lanes/shared/volatile_freeze.js'
import { dropModAnswers } from '../utils/plugins/mods/heldAnswers.js'
import type { PromptSnapshotResetOptions } from '../lanes/openai-compat/openrouter_context.js'

type ComputeFn = () => string | null | Promise<string | null>

type SystemPromptSection = {
  name: string
  compute: ComputeFn
  cacheBreak: boolean
}

/**
 * Create a memoized system prompt section.
 * Computed once, cached until /clear or /compact.
 */
export function systemPromptSection(
  name: string,
  compute: ComputeFn,
): SystemPromptSection {
  return { name, compute, cacheBreak: false }
}

/**
 * Create a volatile system prompt section that recomputes every turn.
 * This WILL break the prompt cache when the value changes.
 * Requires a reason explaining why cache-breaking is necessary.
 */
export function DANGEROUS_uncachedSystemPromptSection(
  name: string,
  compute: ComputeFn,
  _reason: string,
): SystemPromptSection {
  return { name, compute, cacheBreak: true }
}

/**
 * Resolve all system prompt sections, returning prompt strings. `dry`
 * computes every section afresh and caches none: a prompt composed for
 * nobody to send (a mod's `$.prompt.compose`) leaves the session's alone.
 */
export async function resolveSystemPromptSections(
  sections: SystemPromptSection[],
  options?: { dry?: boolean },
): Promise<(string | null)[]> {
  if (options?.dry) return Promise.all(sections.map(async s => (await s.compute()) ?? null))
  const cache = getSystemPromptSectionCache()

  return Promise.all(
    sections.map(async s => {
      if (!s.cacheBreak && cache.has(s.name)) {
        return cache.get(s.name) ?? null
      }
      const value = await s.compute()
      setSystemPromptSectionCacheEntry(s.name, value)
      return value
    }),
  )
}

/**
 * Clear all system prompt section state. Called on /clear and /compact.
 * Also resets beta header latches so a fresh conversation gets fresh
 * evaluation of AFK/fast-mode/cache-editing headers.
 */
export function clearSystemPromptSections(options?: PromptSnapshotResetOptions): void {
  clearSystemPromptSectionState()
  clearBetaHeaderLatches()
  // The cache-aware lanes (Gemini/Antigravity, OpenRouter, DeepSeek) freeze the
  // volatile system tail to its first value per session so an implicit prefix
  // cache stays byte-stable. That snapshot has to die with the section cache it
  // came from — otherwise a deliberate rebuild (/mode, /team-mode, post-compact)
  // recomputes the section and the lane still replays the pre-change bytes.
  resetSessionVolatileFreeze(options)
  // A subagent's compaction (the scoped form) keeps the main conversation's.
  if (!options?.preserveOtherMistralSessions) dropModAnswers()
}
