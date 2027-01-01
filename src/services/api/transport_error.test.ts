/** Run: bun run src/services/api/transport_error.test.ts */

import assert from 'node:assert/strict'
import { APIConnectionError, APIConnectionTimeoutError, APIUserAbortError } from '@anthropic-ai/sdk'
import {
  getAPIUserAbortError,
  getBoundedProviderRetryAfterMs,
  getProviderHttpStatus,
  isConnectFailure,
  isMinuteLimitError,
  isRetryableProviderError,
  isRetryableProviderHttpStatus,
  isTerminalProviderQuotaError,
  ProviderHttpError,
  throwRetryableProviderHttpError,
} from './transport_error.js'

const response = new Response('throttled', {
  status: 429,
  headers: { 'retry-after': '3' },
})

let failure: unknown
try {
  throwRetryableProviderHttpError('Gemini', response, 'Resource has been exhausted')
} catch (error) {
  failure = error
}

assert(failure instanceof ProviderHttpError)
assert.equal(failure.status, 429)
assert.equal(failure.headers?.get('retry-after'), '3')
assert.equal(getProviderHttpStatus(failure), 429)
assert(isRetryableProviderError(failure))

const classifiedTerminal = Object.assign(new Error('Gemini API error 429: credits exhausted'), {
  status: 429,
  isRetryable: false,
})
assert.equal(isRetryableProviderError(classifiedTerminal), false)

const classifiedTransientQuota = Object.assign(
  new Error('Gemini API error 429: quota exceeded; RESOURCE_EXHAUSTED'),
  {
    status: 429,
    isRetryable: true,
    retryAfterMs: 2_000,
    kind: 'retryable-quota',
  },
)
assert.equal(isRetryableProviderError(classifiedTransientQuota), true)
assert.equal(isTerminalProviderQuotaError(classifiedTransientQuota), false)

const genericTerminalQuota = Object.assign(
  new Error('OpenAI API error 429: insufficient_quota'),
  { status: 429, isRetryable: true },
)
assert.equal(isTerminalProviderQuotaError(genericTerminalQuota), true)

assert.equal(getBoundedProviderRetryAfterMs({ retryAfterMs: 2_500 }), 2_500)
assert.equal(getBoundedProviderRetryAfterMs({ retryAfterMs: 86_400_000 }), 32_000)
// A 0 ms hint means "the lane retried this inline", not "retry with no delay".
// Reporting it would answer a 429 with delay 0 and burn the whole retry budget
// in a hot loop, so it must fall through to exponential backoff.
assert.equal(getBoundedProviderRetryAfterMs({ retryAfterMs: 0 }), null)
assert.equal(getBoundedProviderRetryAfterMs({ retryAfterMs: -1 }), null)
assert.equal(getBoundedProviderRetryAfterMs({}), null)
assert.equal(getBoundedProviderRetryAfterMs(new Error('no hint')), null)

assert(isRetryableProviderHttpStatus(408))
assert(isRetryableProviderHttpStatus(429))
assert(isRetryableProviderHttpStatus(500))
assert(isRetryableProviderHttpStatus(529))
assert.equal(isRetryableProviderHttpStatus(401), false)
assert.equal(isRetryableProviderHttpStatus(413), false)

const abortController = new AbortController()
abortController.abort()
assert(
  getAPIUserAbortError(
    new DOMException('Aborted', 'AbortError'),
    abortController.signal,
  ) instanceof APIUserAbortError,
)

// What fetch throws when the connection never comes up, wrapped the way the
// lanes wrap it (createRetryableConnectionError) and the way the SDK does.
const connectError = (code: string): Error =>
  new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ${code}`), { code }) })
for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT']) {
  assert(isConnectFailure(connectError(code)), code)
  assert(isConnectFailure(new APIConnectionError({ message: 'Codex API connection error: fetch failed', cause: connectError(code) })), `wrapped ${code}`)
}
// Every address of a dual-stack host refused, with and without Node's code on the aggregate.
const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
assert(isConnectFailure(new TypeError('fetch failed', { cause: Object.assign(new AggregateError([refused(), refused()]), { code: 'ECONNREFUSED' }) })))
assert(isConnectFailure(new TypeError('fetch failed', { cause: new AggregateError([refused(), refused()]) })))
// Reached the server, timed out, failed TLS, or stalled: not a connect failure.
for (const failure of [
  connectError('ECONNRESET'),
  connectError('EPIPE'),
  connectError('UND_ERR_SOCKET'),
  connectError('ERR_SSL_BAD_RECORD_MAC'),
  new APIConnectionTimeoutError(),
  new APIConnectionError({ message: 'Native provider stream setup timed out', cause: new Error('Stream idle timeout - no chunks received for 300000ms') }),
  new TypeError('fetch failed'),
  new Error('getaddrinfo ENOTFOUND in a message only'),
  Object.assign(new Error('openai API error 503'), { status: 503 }),
  null,
  'fetch failed',
]) {
  assert.equal(isConnectFailure(failure), false, String(failure))
}

// Alibaba's refusals, as its documentation lists them. A limit per minute comes
// in the words of a used-up account; a plan's longer limits read almost the same.
const alibabaBody = (message: string, code = 'insufficient_quota') =>
  JSON.stringify({ error: { message, type: code, param: null, code }, request_id: 'r-1' })
const refusal = (provider: string, body: string, status = 429, headers: Record<string, string> = {}): unknown => {
  try {
    throwRetryableProviderHttpError(provider, new Response(body, { status, headers }), body)
  } catch (error) {
    return error
  }
}
const USED_UP = 'You exceeded your current quota, please check your plan and billing details. For details, see: https://www.alibabacloud.com/help/en/model-studio/error-code#token-limit'
for (const words of [
  USED_UP,
  'Allocated quota exceeded, please increase your quota limit.',
  'You exceeded your current requests list.',
  'You have exceeded your request limit.',
  'Requests rate limit exceeded, please try again later.',
  'Request rate increased too quickly. To ensure system stability, please adjust your client logic to scale requests more smoothly over time.',
  'Too many requests. Batch requests are being throttled due to system capacity limits. Please try again later.',
  'Too many concurrent requests.',
  'concurrency allocated quota exceeded',
  'Requests throttling triggered.',
]) {
  const error = refusal('alibaba', alibabaBody(words)) as ProviderHttpError
  assert(isMinuteLimitError(error), words)
  assert(error.message.startsWith('alibaba API error 429: '), error.message)
  assert(error.message.includes('limit per minute') && error.message.includes(words), error.message)
  assert.equal(isMinuteLimitError(new ProviderHttpError('alibaba', 403, alibabaBody(words))), false, `403: ${words}`)
  assert.equal(isMinuteLimitError(new ProviderHttpError('openai', 429, alibabaBody(words))), false, `openai: ${words}`)
}
for (const words of [
  'Free allocated quota exceeded.',
  'hour allocated quota exceeded',
  'week allocated quota exceeded',
  'month allocated quota exceeded',
  'usage allocated quota exceeded. please try again later.',
  'Your token-plan quota has been exhausted.',
]) {
  assert.equal(isMinuteLimitError(new ProviderHttpError('alibaba', 429, alibabaBody(words))), false, words)
}
// Reported at once, as before: what a minute does not lift, and the same words from anyone else.
assert.equal(refusal('alibaba', alibabaBody('week allocated quota exceeded')), undefined)
assert.equal(refusal('alibaba', alibabaBody('Free allocated quota exceeded.')), undefined)
assert.equal(refusal('alibaba', alibabaBody(USED_UP), 429, { 'retry-after': '3600' }), undefined)
assert.equal(refusal('alibaba', alibabaBody(USED_UP), 403), undefined)
assert.equal(refusal('openai', alibabaBody(USED_UP)), undefined)
// A refusal that is no JSON is quoted as it is.
assert(String((refusal('alibaba', 'Too many requests') as Error).message).endsWith('alibaba said: Too many requests'))

console.log('Provider transport error tests passed')
