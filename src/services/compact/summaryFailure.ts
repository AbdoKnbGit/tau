/**
 * What /compact does when the provider gave no summary.
 *
 * The first request for a summary goes on top of the conversation as it is, so
 * the provider reads all but its last lines from the cache. The other way to
 * ask, a small request of its own without pictures, tools and thinking, sends
 * the whole conversation at full price. It is worth that only when the provider
 * will not take the first request as it is.
 */
import type { AssistantMessage } from '../../types/message.js'
import {
  extractFallbackStatusFromText,
  getAssistantAPIErrorText,
  isFallbackEligibleAPIErrorMessage,
} from '../../utils/fallback/detect.js'
import { isPromptTooLongMessage } from '../api/errors.js'
import { isRetryableProviderHttpStatus, isTerminalProviderQuotaText } from '../api/transport_error.js'

/**
 * - `repeat`: the provider could not answer just now. The same request again.
 * - `report`: the login, the credit or a limit of the account. No request gets
 *   through until the user has changed that, so they read what it said.
 * - `ask differently`: this request was refused, or answered without a text.
 */
export type AfterFailedSummary = 'repeat' | 'report' | 'ask differently'

const COULD_NOT_ANSWER =
  /rate.?limit|overloaded|at capacity|(?:internal.)?server.error|fetch failed|failed to fetch|timed?.?out|network|connection|socket|terminated|ECONN|EPIPE|ENOTFOUND|EAI_AGAIN|did not answer|sent nothing more|middle of its answer|could not be sent|stream (?:ended|error)|empty response body/i

export function afterFailedSummary(answer: AssistantMessage | undefined): AfterFailedSummary {
  if (!answer?.isApiErrorMessage || isPromptTooLongMessage(answer)) return 'ask differently'
  const kind = String(answer.error ?? 'unknown'), said = getAssistantAPIErrorText(answer)
  if (kind === 'authentication_failed' || kind === 'billing_error') return 'report'
  if (kind === 'rate_limit' || kind === 'server_error') return 'repeat'
  if (kind !== 'unknown') return 'ask differently'
  const status = extractFallbackStatusFromText(said)
  // OpenRouter refuses a request for the answer it could cost at most, and the other request asks for less.
  if (status === 402 && /max_tokens|can only afford/i.test(said)) return 'ask differently'
  if (status === 401 || status === 402 || status === 403 || isTerminalProviderQuotaText(said)) return 'report'
  if (status !== null) return isRetryableProviderHttpStatus(status) ? 'repeat' : 'ask differently'
  if (COULD_NOT_ANSWER.test(said)) return 'repeat'
  return isFallbackEligibleAPIErrorMessage(answer) ? 'report' : 'ask differently'
}
