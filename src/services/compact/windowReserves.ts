/**
 * What Tau keeps free of a model's context window, and what may come back into
 * it after a summary.
 *
 * The reserves are token counts made for large windows; a window below 128K
 * gets its share of them (compactionSettings.ts). A model on the user's own
 * machine has reserves of its own (localModelContext.ts) and keeps them.
 */
import { getSdkBetas } from '../../bootstrap/state.js'
import type { Message } from '../../types/message.js'
import {
  FULL_RESERVE_WINDOW,
  scaleReserve,
} from '../../utils/compactionSettings.js'
import {
  COMPACT_MAX_OUTPUT_TOKENS,
  getContextWindowForModel,
} from '../../utils/context.js'
import {
  isLocalContextProvider,
  localCompactionProfile,
  type RestoreBudgets,
  restoreBudgets,
} from '../../utils/model/localModelContext.js'
import {
  getAPIProvider,
  isAnthropicNativeProvider,
} from '../../utils/model/providers.js'
import { tokenCountWithEstimation } from '../../utils/tokens.js'
import { getMaxOutputTokensForModel } from '../api/claude.js'

/** Free above the summary's own room before one starts, for what the last step adds. */
export const AUTOCOMPACT_BUFFER_TOKENS = 13_000

/** A reserve of `tokens`, or the share of it that `model`'s window gets. */
export function reserveFor(model: string, tokens: number): number {
  if (isLocalContextProvider(getAPIProvider(), model)) return tokens
  return scaleReserve(tokens, getContextWindowForModel(model, getSdkBetas()))
}

/**
 * The room that stays free for the summary itself. Of large windows' summaries
 * 99.99% took at most 17,387 tokens.
 */
export function summaryReserve(model: string): number {
  return Math.min(
    getMaxOutputTokensForModel(model),
    reserveFor(model, COMPACT_MAX_OUTPUT_TOKENS),
  )
}

/**
 * How many tokens of files and of skills may come back after a summary, where
 * the usual budgets would fill the window again. Undefined for a large one.
 *
 * `taken` is what the window holds beside them: Tau's own instructions and
 * tools, and messages the summary leaves. Most of the rest stays free for the
 * next steps.
 */
export function restoreBudgetsFor(
  model: string,
  taken: () => number = () => 0,
): RestoreBudgets | undefined {
  const provider = getAPIProvider()
  if (isLocalContextProvider(provider, model)) {
    return localCompactionProfile(provider, model)
  }
  const window = getContextWindowForModel(model, getSdkBetas())
  if (window >= FULL_RESERVE_WINDOW) return undefined
  const { fileRestoreBudget, skillRestoreBudget } = restoreBudgets(window)
  const buffer = reserveFor(model, AUTOCOMPACT_BUFFER_TOKENS)
  const free = Math.max(0, window - summaryReserve(model) - buffer - taken())
  return {
    fileRestoreBudget: Math.min(fileRestoreBudget, Math.floor(free / 4)),
    skillRestoreBudget: Math.min(skillRestoreBudget, Math.floor(free / 8)),
  }
}

/**
 * A gateway can take these models' thinking budget as a share of the longest
 * answer, and the cache of the conversation is lost with another budget.
 */
const BUDGET_FOLLOWS_ANSWER = /claude|gemini/i

/**
 * The longest answer to ask for when `messages` end with a request for a
 * summary. Undefined leaves it at the usual size.
 *
 * Many hosts add it to the prompt and refuse what is then larger than the
 * window. A summary is asked for when only its reserve is left, so with the
 * usual size they refused every one of them, and Tau sent the whole
 * conversation again without its cache. It now asks for that reserve, or for
 * more while there is more; the buffer stays free, because Tau only estimates
 * what the last step added.
 */
export function summaryAnswerRoom(
  messages: readonly Message[],
  model: string,
): number | undefined {
  const provider = getAPIProvider()
  if (
    // Says itself how much fits, and is asked again with that (withRetry.ts).
    isAnthropicNativeProvider(provider) ||
    // If it does not fit, a gateway refuses it, and its lane asks again.
    BUDGET_FOLLOWS_ANSWER.test(model) ||
    // The same for all of their models.
    provider === 'gemini' ||
    provider === 'antigravity' ||
    // Its lane fits the answer to the context the server has.
    isLocalContextProvider(provider, model)
  ) {
    return undefined
  }
  const room =
    getContextWindowForModel(model, getSdkBetas()) -
    tokenCountWithEstimation(messages) -
    reserveFor(model, AUTOCOMPACT_BUFFER_TOKENS)
  return Math.max(room, summaryReserve(model))
}
