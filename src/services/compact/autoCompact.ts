import { feature } from 'bun:bundle'
import { markPostCompaction } from 'src/bootstrap/state.js'
import { getSdkBetas } from '../../bootstrap/state.js'
import type { QuerySource } from '../../constants/querySource.js'
import type { ToolUseContext } from '../../Tool.js'
import type { Message } from '../../types/message.js'
import {
  getConfiguredThresholdPercent,
  getConfiguredWindowCap,
  isRecentContextPreservationEnabled,
} from '../../utils/compactionConfig.js'
import { computeCompactionThreshold } from '../../utils/compactionSettings.js'
import { getGlobalConfig } from '../../utils/config.js'
import { getContextWindowForModel } from '../../utils/context.js'
import { getContextBaselineTokens } from '../../utils/contextBaseline.js'
import { localCompactionProfile } from '../../utils/model/localModelContext.js'
import { getAPIProvider } from '../../utils/model/providers.js'
import { logForDebugging } from '../../utils/debug.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { hasExactErrorMessage } from '../../utils/errors.js'
import type { CacheSafeParams } from '../../utils/forkedAgent.js'
import { logError } from '../../utils/log.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { hasModEvent } from '../../utils/plugins/mods/manager.js'
import { runModAutoCompact } from './modAutoCompact.js'
import { tokenCountWithEstimation } from '../../utils/tokens.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../analytics/growthbook.js'
import { getMaxOutputTokensForModel } from '../api/claude.js'
import { notifyCompaction } from '../api/promptCacheBreakDetection.js'
import { setLastSummarizedMessageId } from '../SessionMemory/sessionMemoryUtils.js'
import {
  type CompactionResult,
  compactConversation,
  CompactionBlockedError,
  ERROR_MESSAGE_USER_ABORT,
  type RecompactionInfo,
} from './compact.js'
import { runPostCompactCleanup } from './postCompactCleanup.js'
import { trySessionMemoryCompaction } from './sessionMemoryCompact.js'
import { describeStop, describeWait, planSummary } from './summaryPace.js'

// Reserve this many tokens for output during compaction
// Based on p99.99 of compact summary output being 17,387 tokens.
const MAX_OUTPUT_TOKENS_FOR_SUMMARY = 20_000

/**
 * The reserves of an Ollama model on this machine whose window is too small
 * for the generic ones (localModelContext.ts): the summary room as a share of
 * the window, no extra buffer, and an answer's worth of room before Tau
 * refuses a request. Undefined for every other model, and for a local window
 * large enough to hold the generic reserves, which then apply exactly as they
 * do for any model of that size.
 */
function smallLocalWindowReserves(model: string): { summary: number; output: number } | undefined {
  const profile = localCompactionProfile(getAPIProvider(), model)
  if (!profile) return undefined
  const genericSummary = Math.min(getMaxOutputTokensForModel(model), MAX_OUTPUT_TOKENS_FOR_SUMMARY)
  if (profile.summaryReserve >= genericSummary + AUTOCOMPACT_BUFFER_TOKENS) return undefined
  return { summary: profile.summaryReserve, output: profile.outputReserve }
}

// Returns the context window size minus the max output tokens for the model
export function getEffectiveContextWindowSize(
  model: string,
  options?: {
    /**
     * Ignore the configured context ceiling.
     *
     * The ceiling is a cost preference, not a capability limit. Callers that
     * ask "will the provider reject this request" must reason about the real
     * window, or a user who caps a 1M model at 200K gets a prompt-too-long
     * refusal for a request the model would have accepted. Only the compaction
     * trigger should honour the ceiling.
     */
    ignoreConfiguredCap?: boolean
  },
): number {
  // A small local window keeps only an answer's worth of room: a 20K summary
  // reserve would refuse requests far below the point compaction fires.
  const localReserves = smallLocalWindowReserves(model)
  const reservedTokensForSummary = localReserves
    ? localReserves.output
    : Math.min(getMaxOutputTokensForModel(model), MAX_OUTPUT_TOKENS_FOR_SUMMARY)
  let contextWindow = getContextWindowForModel(model, getSdkBetas())

  // Ceiling on context carried, as `min(modelWindow, cap)`. The env var is the
  // long-standing escape hatch and keeps priority; the config key is the same
  // control surfaced through /compact-settings. Either way the cap is inert on
  // a model whose window is already smaller, so one value is safe across every
  // model and provider.
  const autoCompactWindow = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  if (autoCompactWindow) {
    const parsed = parseInt(autoCompactWindow, 10)
    if (!isNaN(parsed) && parsed > 0) {
      contextWindow = Math.min(contextWindow, parsed)
    }
  } else if (!options?.ignoreConfiguredCap) {
    const configuredCap = getConfiguredWindowCap()
    if (configuredCap !== undefined) {
      contextWindow = Math.min(contextWindow, configuredCap)
    }
  }

  return contextWindow - reservedTokensForSummary
}

/** Resolved effect of a compaction configuration on one model. */
export type AutoCompactionPreview = {
  /** The model's real context window. */
  contextWindow: number
  /** Window after the ceiling and the summary-output reserve. */
  effectiveWindow: number
  /** Tokens held back for the summary response plus safety margin. */
  reservedTokens: number
  /** Token count at which auto-compaction fires. */
  threshold: number
  /** Threshold as a share of the real window. */
  thresholdShareOfWindow: number
  /** Room left between the threshold and the real window. */
  headroomTokens: number
  /** True when the requested percentage was capped by the reserve. */
  clampedByReserve: boolean
  /** What Tau's own instructions and tools take of it in this session, 0 while not measured. */
  ownTokens: number
}

/**
 * What a hypothetical setting would resolve to on `model`, without reading or
 * writing config.
 *
 * Everything derives from the model's live context window, so the same
 * percentage and the same ceiling describe a 200K model and a 1M one without a
 * per-model or per-provider table. Lets the settings UI show real numbers for
 * a pending selection before it is saved.
 */
export function previewAutoCompaction(
  model: string,
  thresholdPercent: number | undefined,
  windowCap: number | undefined,
): AutoCompactionPreview {
  const contextWindow = getContextWindowForModel(model, getSdkBetas())
  // A small local window compacts at 80% of the context the model has
  // (localModelContext.ts). Every other model, and a local window large
  // enough for them, keeps the 20K summary reserve and the 13K buffer.
  const localReserves = smallLocalWindowReserves(model)
  const reservedForSummary = localReserves
    ? localReserves.summary
    : Math.min(getMaxOutputTokensForModel(model), MAX_OUTPUT_TOKENS_FOR_SUMMARY)
  const bufferTokens = localReserves ? 0 : AUTOCOMPACT_BUFFER_TOKENS
  // Same arithmetic getAutoCompactThreshold applies, so the preview cannot
  // drift from what actually fires.
  const resolved = computeCompactionThreshold({
    contextWindow,
    reservedForSummary,
    bufferTokens,
    thresholdPercent,
    windowCap,
  })

  return {
    contextWindow,
    reservedTokens: reservedForSummary + bufferTokens,
    ownTokens: getContextBaselineTokens(model),
    ...resolved,
  }
}

/**
 * What the *saved* configuration resolves to for a given model, including
 * whether an environment variable is overriding it. `windowCeiling` is a
 * subagent's own `autoCompactWindow`: it can only lower the window.
 */
export function describeAutoCompaction(model: string, windowCeiling?: number): AutoCompactionPreview & {
  windowCap: number | undefined
  source: 'auto' | 'percent' | 'env-percent'
  envOverridesCap: boolean
} {
  const envPercentRaw = process.env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
  const envPercent = envPercentRaw ? parseFloat(envPercentRaw) : NaN
  const hasEnvPercent = !isNaN(envPercent) && envPercent > 0 && envPercent <= 100

  const envCapRaw = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
  const envCap = envCapRaw ? parseInt(envCapRaw, 10) : NaN
  const hasEnvCap = !isNaN(envCap) && envCap > 0

  const configuredPercent = getConfiguredThresholdPercent()
  const sessionCap = hasEnvCap ? envCap : getConfiguredWindowCap()
  const windowCap =
    windowCeiling === undefined
      ? sessionCap
      : Math.min(sessionCap ?? windowCeiling, windowCeiling)
  const percent = hasEnvPercent ? envPercent : configuredPercent

  return {
    ...previewAutoCompaction(model, percent, windowCap),
    windowCap,
    source: hasEnvPercent
      ? 'env-percent'
      : configuredPercent !== undefined
        ? 'percent'
        : 'auto',
    envOverridesCap: hasEnvCap,
  }
}

export type AutoCompactTrackingState = {
  compacted: boolean
  turnCounter: number
  // Unique ID per turn
  turnId: string
  // Consecutive autocompact failures. Reset on success.
  // Used as a circuit breaker to stop retrying when the context is
  // irrecoverably over the limit (e.g., prompt_too_long).
  consecutiveFailures?: number
}

export const AUTOCOMPACT_BUFFER_TOKENS = 13_000
export const WARNING_THRESHOLD_BUFFER_TOKENS = 20_000
export const ERROR_THRESHOLD_BUFFER_TOKENS = 20_000
export const MANUAL_COMPACT_BUFFER_TOKENS = 3_000

// Stop trying autocompact after this many consecutive failures.
// BQ 2026-03-10: 1,279 sessions had 50+ consecutive failures (up to 3,272)
// in a single session, wasting ~250K API calls/day globally.
const MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3
// Conversations that declined compaction this turn. A synchronous subagent can
// share its parent's signal, so each one keeps its own answer.
const skippedTurns = new WeakMap<AbortSignal, Set<string | undefined>>()
function markTurnSkipped(signal: AbortSignal, agentId: string | undefined): void {
  skippedTurns.set(signal, (skippedTurns.get(signal) ?? new Set()).add(agentId))
}

/**
 * Token count at which automatic compaction fires for `model`.
 *
 * Delegates to {@link describeAutoCompaction} so the number the settings UI
 * previews and the number that actually triggers can never drift apart — they
 * are literally the same call. Precedence, highest first:
 * `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`, the configured percentage, then auto.
 */
export function getAutoCompactThreshold(model: string, windowCeiling?: number): number {
  return describeAutoCompaction(model, windowCeiling).threshold
}

export function calculateTokenWarningState(
  tokenUsage: number,
  model: string,
  windowCeiling?: number,
): {
  percentLeft: number
  isAboveWarningThreshold: boolean
  isAboveErrorThreshold: boolean
  isAboveAutoCompactThreshold: boolean
  isAtBlockingLimit: boolean
} {
  const autoCompactThreshold = getAutoCompactThreshold(model, windowCeiling)
  const threshold = isAutoCompactEnabled()
    ? autoCompactThreshold
    : getEffectiveContextWindowSize(model)

  const percentLeft = Math.max(
    0,
    Math.round(((threshold - tokenUsage) / threshold) * 100),
  )

  const warningThreshold = threshold - WARNING_THRESHOLD_BUFFER_TOKENS
  const errorThreshold = threshold - ERROR_THRESHOLD_BUFFER_TOKENS

  const isAboveWarningThreshold = tokenUsage >= warningThreshold
  const isAboveErrorThreshold = tokenUsage >= errorThreshold

  const isAboveAutoCompactThreshold =
    isAutoCompactEnabled() && tokenUsage >= autoCompactThreshold

  // Deliberately ignores the configured ceiling: blocking answers "would the
  // provider reject this", which is a property of the model, not of a cost
  // preference. Compaction still fires at the capped threshold above, so a
  // ceiling shrinks context by summarizing rather than by refusing turns.
  const actualContextWindow = getEffectiveContextWindowSize(model, {
    ignoreConfiguredCap: true,
  })
  const defaultBlockingLimit =
    actualContextWindow - MANUAL_COMPACT_BUFFER_TOKENS

  // Allow override for testing
  const blockingLimitOverride = process.env.CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE
  const parsedOverride = blockingLimitOverride
    ? parseInt(blockingLimitOverride, 10)
    : NaN
  const blockingLimit =
    !isNaN(parsedOverride) && parsedOverride > 0
      ? parsedOverride
      : defaultBlockingLimit

  const isAtBlockingLimit = tokenUsage >= blockingLimit

  return {
    percentLeft,
    isAboveWarningThreshold,
    isAboveErrorThreshold,
    isAboveAutoCompactThreshold,
    isAtBlockingLimit,
  }
}

/**
 * Whether the chat is as large as Tau lets it get on this model, where no
 * limit is set below that. It never grows further to put a summary off.
 */
function isAtModelsLimit(tokens: number, model: string): boolean {
  return (
    tokens >= previewAutoCompaction(model, undefined, undefined).threshold ||
    calculateTokenWarningState(tokens, model).isAtBlockingLimit
  )
}

export function isAutoCompactEnabled(): boolean {
  if (isEnvTruthy(process.env.DISABLE_COMPACT)) {
    return false
  }
  // Allow disabling just auto-compact (keeps manual /compact working)
  if (isEnvTruthy(process.env.DISABLE_AUTO_COMPACT)) {
    return false
  }
  // Check if user has disabled auto-compact in their settings
  const userConfig = getGlobalConfig()
  return userConfig.autoCompactEnabled
}

export async function shouldAutoCompact(
  messages: Message[],
  model: string,
  querySource?: QuerySource,
  // Snip removes messages but the surviving assistant's usage still reflects
  // pre-snip context, so tokenCountWithEstimation can't see the savings.
  // Subtract the rough-delta that snip already computed.
  snipTokensFreed = 0,
  // A subagent's own autoCompactWindow, which can only lower the window.
  windowCeiling?: number,
): Promise<boolean> {
  // Recursion guards. session_memory and compact are forked agents that
  // would deadlock.
  if (querySource === 'session_memory' || querySource === 'compact') {
    return false
  }
  // marble_origami is the ctx-agent — if ITS context blows up and
  // autocompact fires, runPostCompactCleanup calls resetContextCollapse()
  // which destroys the MAIN thread's committed log (module-level state
  // shared across forks). Inside feature() so the string DCEs from
  // external builds (it's in excluded-strings.txt).
  if (feature('CONTEXT_COLLAPSE')) {
    if (querySource === 'marble_origami') {
      return false
    }
  }

  if (!isAutoCompactEnabled()) {
    return false
  }

  // Reactive-only mode: suppress proactive autocompact, let reactive compact
  // catch the API's prompt-too-long. feature() wrapper keeps the flag string
  // out of external builds (REACTIVE_COMPACT is ant-only).
  // Note: returning false here also means autoCompactIfNeeded never reaches
  // trySessionMemoryCompaction in the query loop — the /compact call site
  // still tries session memory first. Revisit if reactive-only graduates.
  if (feature('REACTIVE_COMPACT')) {
    if (getFeatureValue_CACHED_MAY_BE_STALE('tengu_cobalt_raccoon', false)) {
      return false
    }
  }

  // Context-collapse mode: same suppression. Collapse IS the context
  // management system when it's on — the 90% commit / 95% blocking-spawn
  // flow owns the headroom problem. Autocompact firing at effective-13k
  // (~93% of effective) sits right between collapse's commit-start (90%)
  // and blocking (95%), so it would race collapse and usually win, nuking
  // granular context that collapse was about to save. Gating here rather
  // than in isAutoCompactEnabled() keeps reactiveCompact alive as the 413
  // fallback (it consults isAutoCompactEnabled directly) and leaves
  // sessionMemory + manual /compact working.
  //
  // Consult isContextCollapseEnabled (not the raw gate) so the
  // CLAUDE_CONTEXT_COLLAPSE env override is honored here too. require()
  // inside the block breaks the init-time cycle (this file exports
  // getEffectiveContextWindowSize which collapse's index imports).
  if (feature('CONTEXT_COLLAPSE')) {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { isContextCollapseEnabled } =
      require('../contextCollapse/index.js') as typeof import('../contextCollapse/index.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    if (isContextCollapseEnabled()) {
      return false
    }
  }

  const tokenCount = tokenCountWithEstimation(messages) - snipTokensFreed
  const threshold = getAutoCompactThreshold(model, windowCeiling)
  const effectiveWindow = getEffectiveContextWindowSize(model)

  logForDebugging(
    `autocompact: tokens=${tokenCount} threshold=${threshold} effectiveWindow=${effectiveWindow}${snipTokensFreed > 0 ? ` snipFreed=${snipTokensFreed}` : ''}${windowCeiling !== undefined ? ` agentWindow=${windowCeiling}` : ''}`,
  )

  const { isAboveAutoCompactThreshold } = calculateTokenWarningState(
    tokenCount,
    model,
    windowCeiling,
  )

  return isAboveAutoCompactThreshold
}

export async function autoCompactIfNeeded(
  messages: Message[],
  toolUseContext: ToolUseContext,
  cacheSafeParams: CacheSafeParams,
  querySource?: QuerySource,
  tracking?: AutoCompactTrackingState,
  snipTokensFreed?: number,
  /** The provider just refused this conversation as too long, whatever Tau counts. */
  refusedAsTooLong = false,
): Promise<{
  wasCompacted: boolean
  compactionResult?: CompactionResult
  consecutiveFailures?: number
  skipReason?: string
  /** For the user, once: summaries come too often and wait from now on. */
  waitNotice?: string
  /** For the user: one more summary would not help, and the model has no room to go on. */
  stopReason?: string
}> {
  const signal = toolUseContext.abortController.signal
  if (signal.aborted || skippedTurns.get(signal)?.has(toolUseContext.agentId)) return { wasCompacted: false }
  if (isEnvTruthy(process.env.DISABLE_COMPACT)) {
    return { wasCompacted: false }
  }

  // Circuit breaker: stop retrying after N consecutive failures.
  // Without this, sessions where context is irrecoverably over the limit
  // hammer the API with doomed compaction attempts on every turn.
  if (
    tracking?.consecutiveFailures !== undefined &&
    tracking.consecutiveFailures >= MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES
  ) {
    return { wasCompacted: false }
  }

  const model = toolUseContext.options.mainLoopModel
  const windowCeiling = toolUseContext.options.autoCompactWindow
  const shouldCompact = refusedAsTooLong || await shouldAutoCompact(
    messages,
    model,
    querySource,
    snipTokensFreed,
    windowCeiling,
  )

  if (!shouldCompact) {
    return { wasCompacted: false }
  }

  const autoCompactThreshold = getAutoCompactThreshold(model, windowCeiling)
  const tokenCount = tokenCountWithEstimation(messages) - (snipTokensFreed ?? 0)
  const blockedBy = refusedAsTooLong ? 'provider' : isAtModelsLimit(tokenCount, model) ? 'model' : undefined
  const plan = planSummary(messages, tokenCount, autoCompactThreshold, blockedBy)
  if (plan.action !== 'summarize') {
    logForDebugging(
      `autocompact: ${plan.action}, the last summaries did not help (${jsonStringify(plan.refills)})`,
    )
    if (plan.action === 'stop') {
      // A cap from the environment makes the window itself smaller.
      const { contextWindow, windowCap, envOverridesCap } = describeAutoCompaction(model)
      const window = Math.min(contextWindow, (envOverridesCap && windowCap) || contextWindow)
      return { wasCompacted: false, stopReason: describeStop(plan, window, blockedBy) }
    }
    return {
      wasCompacted: false,
      ...(plan.isNew && { waitNotice: describeWait(plan, autoCompactThreshold) }),
    }
  }
  const withRefills = (compactionResult: CompactionResult): CompactionResult => {
    if (plan.refills.early || plan.refills.quick || plan.refills.waited) {
      compactionResult.boundaryMarker.compactMetadata.refills = plan.refills
    }
    return compactionResult
  }

  const recompactionInfo: RecompactionInfo = {
    isRecompactionInChain: tracking?.compacted === true,
    turnsSincePreviousCompact: tracking?.turnCounter ?? -1,
    previousCompactTurnId: tracking?.turnId,
    autoCompactThreshold,
    querySource,
    ...(refusedAsTooLong && { refusedAsTooLong }),
  }

  if (hasModEvent('session.compact') && (querySource === 'sdk' || querySource?.startsWith('repl_main_thread') || querySource?.startsWith('agent:'))) {
    try {
      const outcome = await runModAutoCompact(messages, toolUseContext, cacheSafeParams, recompactionInfo,
        (querySource === 'sdk' || querySource?.startsWith('repl_main_thread') === true) && isRecentContextPreservationEnabled())
      if ('skip' in outcome) { markTurnSkipped(signal, toolUseContext.agentId); return { wasCompacted: false, skipReason: outcome.skip } }
      setLastSummarizedMessageId(undefined)
      runPostCompactCleanup(querySource, toolUseContext.agentId)
      return { wasCompacted: true, compactionResult: withRefills(outcome.compactionResult), consecutiveFailures: 0 }
    } catch (error) {
      if (signal.aborted) return { wasCompacted: false }
      logError(error)
      return { wasCompacted: false, consecutiveFailures: (tracking?.consecutiveFailures ?? 0) + 1 }
    }
  }

  // EXPERIMENT: Try session memory compaction first
  const sessionMemoryResult = await trySessionMemoryCompaction(
    messages,
    toolUseContext.agentId,
    recompactionInfo.autoCompactThreshold,
  )
  if (sessionMemoryResult) {
    // Reset lastSummarizedMessageId since session memory compaction prunes messages
    // and the old message UUID will no longer exist after the REPL replaces messages
    setLastSummarizedMessageId(undefined)
    runPostCompactCleanup(querySource, toolUseContext.agentId)
    // Reset cache read baseline so the post-compact drop isn't flagged as a
    // break. compactConversation does this internally; SM-compact doesn't.
    // BQ 2026-03-01: missing this made 20% of tengu_prompt_cache_break events
    // false positives (systemPromptChanged=true, timeSinceLastAssistantMsg=-1).
    if (feature('PROMPT_CACHE_BREAK_DETECTION')) {
      notifyCompaction(querySource ?? 'compact', toolUseContext.agentId)
    }
    markPostCompaction()
    return {
      wasCompacted: true,
      compactionResult: withRefills(sessionMemoryResult),
    }
  }

  try {
    const compactionResult = await compactConversation(
      messages,
      toolUseContext,
      cacheSafeParams,
      true, // Suppress user questions for autocompact
      undefined, // No custom instructions for autocompact
      true, // isAutoCompact
      recompactionInfo,
      // Main conversations opt in explicitly. Forks and background agents
      // share global config, but must not inherit this retention policy.
      (querySource?.startsWith('repl_main_thread') === true ||
        querySource === 'sdk') &&
        isRecentContextPreservationEnabled(),
    )

    // Reset lastSummarizedMessageId since legacy compaction replaces all messages
    // and the old message UUID will no longer exist in the new messages array
    setLastSummarizedMessageId(undefined)
    runPostCompactCleanup(querySource, toolUseContext.agentId)

    return {
      wasCompacted: true,
      compactionResult: withRefills(compactionResult),
      // Reset failure count on success
      consecutiveFailures: 0,
    }
  } catch (error) {
    if (signal.aborted) return { wasCompacted: false }
    if (error instanceof CompactionBlockedError) {
      markTurnSkipped(signal, toolUseContext.agentId)
      return { wasCompacted: false, skipReason: error.message }
    }
    if (!hasExactErrorMessage(error, ERROR_MESSAGE_USER_ABORT)) {
      logError(error)
    }
    // Increment consecutive failure count for circuit breaker.
    // The caller threads this through autoCompactTracking so the
    // next query loop iteration can skip futile retry attempts.
    const prevFailures = tracking?.consecutiveFailures ?? 0
    const nextFailures = prevFailures + 1
    if (nextFailures >= MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES) {
      logForDebugging(
        `autocompact: circuit breaker tripped after ${nextFailures} consecutive failures — skipping future attempts this session`,
        { level: 'warn' },
      )
    }
    return { wasCompacted: false, consecutiveFailures: nextFailures }
  }
}
