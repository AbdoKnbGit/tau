import { APIConnectionError, APIUserAbortError } from '@anthropic-ai/sdk'

const RETRYABLE_HTTP_STATUSES = new Set([408, 409, 429, 499])

const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EPROTO',
  'ERR_SSL_SSLV3_ALERT_BAD_RECORD_MAC',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC',
  'ERR_SSL_BAD_RECORD_MAC',
])

const TERMINAL_QUOTA_PATTERN =
  /quota (?:exhausted|exceeded)|exceeded (?:its|your) (?:usage |current )?quota|insufficient_quota|exhausted your capacity|quota will reset after \d+h|FreeUsageLimitError|usage_limit_reached|usage_not_included/i

/**
 * How Alibaba refuses at its limits per second and per minute, which are over
 * within a minute. The first words are also OpenAI's for a used-up account, but
 * Alibaba answers that with a 403. A plan's limits of hours, a week or a month
 * read almost the same ("week allocated quota exceeded") and must not match.
 * https://www.alibabacloud.com/help/en/model-studio/error-code
 */
const ALIBABA_MINUTE_LIMIT_PATTERN = new RegExp([
  'exceeded your current (?:quota|requests)',
  'exceeded your request limit',
  '(?<!\\w )allocated quota exceeded',
  'concurrency allocated quota exceeded',
  'requests rate limit exceeded',
  'request rate increased too quickly',
  'too many (?:concurrent )?requests',
  'requests throttling triggered',
].join('|'), 'i')

/**
 * How providers say that a conversation does not fit the model, in words that
 * no other refusal uses. Each lane knows its own provider's; these cover what
 * those lists lacked, and the routers, which pass on what any provider said.
 */
const CONVERSATION_TOO_LONG_PATTERN = new RegExp([
  'input token count', // Google
  'exceeds the context window', // OpenAI
  'prompt token count of', // GitHub Copilot
  'maximum prompt length', // xAI
  'prompt exceeds max length', // Z.ai
  'prompt 超长', // Z.ai
  'context window exceeds limit', // MiniMax
  'exceeded this model context window limit', // Cloudflare
  'range of input length', // Alibaba
  'exceeded model token limit', // Moonshot
].join('|'), 'i')

export const MAX_TYPED_PROVIDER_RETRY_AFTER_MS = 32_000
// A rate limit of a minute or two is worth waiting for. Past this, it is a limit
// on the account, and the next request will not be the one that gets through.
export const LONG_PROVIDER_COOLDOWN_MS = 5 * 60_000

function getNetworkErrorCode(error: unknown): string | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined
    if ('code' in current && typeof current.code === 'string') return current.code
    if (!('cause' in current)) return undefined
    current = current.cause
  }
  return undefined
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true
    || (error instanceof Error && error.name === 'AbortError')
}

/** Normalize setup-time cancellation to the error the query loop suppresses. */
export function getAPIUserAbortError(
  error: unknown,
  signal?: AbortSignal,
): APIUserAbortError | null {
  if (error instanceof APIUserAbortError) return error
  return signal?.aborted ? new APIUserAbortError() : null
}

export function isRetryableNetworkError(error: unknown): boolean {
  if (error instanceof ProviderFailureError) return false
  if (error instanceof Error &&
    (error.name === 'OpenRouterToolCallError' || error.name === 'OpenRouterUpstreamError') &&
    (error as Error & { isRetryable?: unknown }).isRetryable === false) return false
  if (error instanceof APIConnectionError) return true
  const code = getNetworkErrorCode(error)
  if (code && RETRYABLE_NETWORK_CODES.has(code)) return true
  if (!(error instanceof Error)) return false
  const message = error.message.toLowerCase()
  return message.includes('fetch failed') || message.includes('failed to fetch')
}

/**
 * The connection itself never came up: the host name did not resolve, the
 * network had no route, nothing answered or connecting timed out. A turn
 * waits these out rather than ending (withRetry's waitsForNetwork). A
 * request that reached the server and then failed, a request timeout and a
 * TLS failure are not one.
 */
const CONNECT_FAILURE_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EHOSTDOWN',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
])

export function isConnectFailure(error: unknown): boolean {
  if (error instanceof ProviderFailureError) return false
  let current: unknown = error
  for (let depth = 0; depth < 6; depth += 1) {
    if (typeof current !== 'object' || current === null) return false
    const { code, errors, cause } = current as { code?: unknown; errors?: unknown; cause?: unknown }
    if (typeof code === 'string') return CONNECT_FAILURE_CODES.has(code)
    // Every address of a dual-stack host refused: Node's AggregateError.
    current = Array.isArray(errors) && errors.length > 0 ? errors[0] : cause
  }
  return false
}

export function createRetryableConnectionError(
  messagePrefix: string,
  error: unknown,
): APIConnectionError {
  if (error instanceof APIConnectionError) return error
  const cause = error instanceof Error ? error : new Error(String(error))
  return new APIConnectionError({
    message: `${messagePrefix}: ${cause.message}`,
    cause,
  })
}

/**
 * HTTP failure raised by a non-Anthropic provider before it produced model
 * output. Keeping the numeric status and response headers on the error lets
 * the shared retry controller honor Retry-After without parsing display text.
 */
export class ProviderHttpError extends Error {
  constructor(
    public readonly provider: string,
    public readonly status: number,
    public readonly body: string,
    public readonly headers?: Headers,
    message?: string,
  ) {
    super(message ?? `${provider} API error ${status}${body ? `: ${body.slice(0, 500)}` : ''}`)
    this.name = 'ProviderHttpError'
  }
}

/**
 * A request that failed for good. The message is what the user reads, as it
 * stands, and no layer may send the request again.
 */
export class ProviderFailureError extends Error {
  readonly isRetryable = false

  constructor(message: string) {
    super(message)
    this.name = 'ProviderFailureError'
  }
}

export function getProviderHttpStatus(error: unknown): number | null {
  if (!(error instanceof Error)) return null
  const status = (error as Error & { status?: unknown }).status
  if (typeof status === 'number' && Number.isInteger(status)) return status

  const match = error.message.match(/API error\s+(\d{3})/i)
  return match ? Number.parseInt(match[1]!, 10) : null
}

export function isRetryableProviderHttpStatus(status: number): boolean {
  return RETRYABLE_HTTP_STATUSES.has(status) || (status >= 500 && status < 600)
}

/**
 * Provider SDK errors (GeminiApiError, QwenApiError, CodexApiError) expose an
 * isRetryable getter. Prefer that classification so terminal quota failures
 * are not retried merely because they use HTTP 429.
 */
export function isRetryableProviderError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const classified = (error as Error & { isRetryable?: unknown }).isRetryable
  const status = getProviderHttpStatus(error)
  if (classified === false) return false
  return status !== null && isRetryableProviderHttpStatus(status)
}

/** Does this response body name a limit that waiting seconds cannot lift? */
export function isTerminalProviderQuotaText(text: string): boolean {
  return TERMINAL_QUOTA_PATTERN.test(text)
}

/** Is this refusal a limit that a minute of waiting lifts, whatever its words say? */
export function isMinuteLimitRefusal(provider: string, status: number, body: string): boolean {
  return provider === 'alibaba' && status === 429 && ALIBABA_MINUTE_LIMIT_PATTERN.test(body)
}

export function isMinuteLimitError(error: unknown): boolean {
  return error instanceof ProviderHttpError
    && isMinuteLimitRefusal(error.provider, error.status, error.body)
}

/** What the user reads about such a limit: the provider's own words send them to their bill. */
export function createMinuteLimitError(provider: string, body: string, headers?: Headers): ProviderHttpError {
  let said: unknown
  try {
    said = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message
  } catch {
    // Not JSON: quoted as it is.
  }
  return new ProviderHttpError(provider, 429, body, headers,
    `${provider} API error 429: this model's limit per minute is reached. That is usually over within a minute. ` +
    'If it happens often, /compact makes each request smaller and /model shows the other models. ' +
    `${provider} said: ${typeof said === 'string' ? said : body.slice(0, 300)}`)
}

/** Does this refusal say that the conversation is too long for the model? */
export function saysConversationTooLong(text: string): boolean {
  return CONVERSATION_TOO_LONG_PATTERN.test(text)
}

// A shorter answer than this is cut off too often to be worth asking for.
const SHORTEST_ANSWER = 4_096

/**
 * The longest answer that fits, when a provider refused a request because its
 * prompt and the longest answer it asked for (`asked`) are larger than the
 * model's window together. Providers that add the two up say how large both
 * are. Undefined for any other refusal, and when the prompt leaves no room.
 */
export function answerThatFits(refusal: string, asked: number): number | undefined {
  const number = (pattern: RegExp): number | undefined => {
    const found = pattern.exec(refusal)?.[1]
    return found === undefined ? undefined : Number(found.replaceAll(',', ''))
  }
  const window = number(/maximum context length (?:is|of) ([\d,]+)/i) // OpenRouter, DeepSeek, vLLM, SGLang
    ?? number(/context window limit \(([\d,]+)\)/i) // Cloudflare
    ?? number(/model token limit: ([\d,]+)/i) // Kimi
    ?? number(/`max_new_tokens` must be <= ([\d,]+)/i) // Together
  const prompt = number(/(?:request has|prompt contains at least) ([\d,]+) input tokens/i) // vLLM
    ?? number(/Given: ([\d,]+) `inputs` tokens/i) // Together
  const both = prompt !== undefined
    ? prompt + asked
    : number(/requested (?:about |a total of )?([\d,]+) tokens/i)
      ?? number(/maximum output tokens \(([\d,]+)\)/i) // Cloudflare
      ?? number(/\(requested: ([\d,]+)\)/i) // Kimi
  if (window === undefined || both === undefined || both <= window) return undefined
  // One percent stays free: some only estimate ("about"), and a gateway's host counts again.
  const room = Math.floor(asked - (both - window) - window / 100)
  return room >= SHORTEST_ANSWER ? room : undefined
}

/**
 * Detect long-lived account/project quota exhaustion without overriding a
 * provider that exposes a more specific transient quota classification.
 */
export function isTerminalProviderQuotaError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  // A lane's message can keep only the words. The code is in the raw body.
  const body = (error as Error & { body?: unknown }).body
  if (!isTerminalProviderQuotaText(error.message) && !(typeof body === 'string' && isTerminalProviderQuotaText(body))) {
    return false
  }
  const classified = (error as Error & { isRetryable?: unknown }).isRetryable
  const kind = (error as Error & { kind?: unknown }).kind
  return !(
    classified === true && (kind === 'retryable-quota' || kind === 'transient')
  )
}

/** Has the provider named a cooldown too long for anyone to want it waited out here? */
export function hasLongProviderCooldown(error: unknown): boolean {
  const failure = error as { retryAfterMs?: unknown; headers?: { get?: unknown } } | null
  const hint = typeof failure?.retryAfterMs === 'number'
    ? failure.retryAfterMs
    : typeof failure?.headers?.get === 'function'
      ? parseRetryAfterMs((failure.headers as Headers).get('retry-after'))
      : undefined
  return (hint ?? 0) > LONG_PROVIDER_COOLDOWN_MS
}

/**
 * Keep native RetryInfo from turning a bounded outer retry into a long hang.
 *
 * A zero (or negative) hint is deliberately reported as "no hint". Lanes use
 * `retryAfterMs: 0` to mean "retry immediately in the INNER loop after a side
 * effect" (Gemini's re-onboard and thought-signature strip both do), and
 * `Retry-After` parses to 0 for a header of `0` or an already-past date. If
 * that reached the outer controller it would answer a 429 with a 0 ms delay
 * and hammer the provider for the whole retry budget; falling through to
 * exponential backoff is the only safe reading.
 */
export function getBoundedProviderRetryAfterMs(
  error: unknown,
  maxMs = MAX_TYPED_PROVIDER_RETRY_AFTER_MS,
): number | null {
  const retryAfterMs = (error as { retryAfterMs?: unknown } | null)
    ?.retryAfterMs
  if (
    typeof retryAfterMs !== 'number' ||
    !Number.isFinite(retryAfterMs) ||
    retryAfterMs <= 0
  ) {
    return null
  }
  return Math.min(retryAfterMs, maxMs)
}

/** Retry-After as milliseconds, from either its seconds or its date form. */
export function parseRetryAfterMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined
  const seconds = Number(value)
  if (!Number.isNaN(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(value)
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now())
}

/**
 * Throw a retryable pre-response HTTP failure without creating an assistant
 * turn. A limit no retry here would outlast is not retryable: the lane reports
 * it on the first answer instead of waiting for nothing.
 */
export function throwRetryableProviderHttpError(
  provider: string,
  response: Pick<Response, 'status' | 'headers'>,
  body: string,
): void {
  if (!isRetryableProviderHttpStatus(response.status)) return
  const minuteLimit = isMinuteLimitRefusal(provider, response.status, body)
  if (!minuteLimit && isTerminalProviderQuotaText(body)) return
  if ((parseRetryAfterMs(response.headers?.get('retry-after')) ?? 0) > LONG_PROVIDER_COOLDOWN_MS) return
  if (minuteLimit) throw createMinuteLimitError(provider, body, response.headers)
  throw new ProviderHttpError(provider, response.status, body, response.headers)
}
