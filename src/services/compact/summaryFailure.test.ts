/**
 * Run: bun test src/services/compact/summaryFailure.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { createAssistantAPIErrorMessage, createAssistantMessage } from '../../utils/messages.js'
import { afterFailedSummary } from './summaryFailure.js'

const after = (content: string, error: 'unknown' | 'rate_limit' | 'invalid_request' | 'billing_error' | 'authentication_failed' = 'unknown') =>
  afterFailedSummary(createAssistantAPIErrorMessage({ content, error }))

describe('what /compact does when a provider gave no summary', () => {
  test('the same request again when it could not answer just now', () => {
    for (const said of [
      'API Error: deepseek API error 503: {"error":{"message":"The service is overloaded right now"}}',
      'API Error: deepseek API error 429: {"error":{"message":"Rate limit reached for requests"}}',
      'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      'API Error: Repeated 529 Overloaded errors',
      'API Error: internal_server_error',
      'openrouter API error 502 · Provider returned error. Recovery failed after 3 attempts. No further recovery was attempted.',
      'API Error: terminated',
      'API Error: Connection error.',
      'Request timed out',
      'API Error: fetch failed',
      'API Error: read ECONNRESET',
      'Codex API error: websocket closed before the response completed (code 1006; no close reason received)',
      'API Error: DeepSeek did not answer: the whole request went out, then nothing came back for 5 minutes. Type "continue" to try again, or pick another model with /model.',
      'OpenAI stopped in the middle of its answer: nothing more came for 5 minutes. Type "continue" to go on.',
    ]) expect([said, after(said)]).toEqual([said, 'repeat'])
    expect(after('API Error: Request rejected (429) · This request would exceed your rate limit', 'rate_limit')).toBe('repeat')
  })

  test('the user hears it at once when no request of the account gets through', () => {
    for (const said of [
      'deepseek API error 402: {"error":{"message":"Insufficient Balance"}}',
      'deepseek API error 401: {"error":{"message":"Authentication Fails"}}',
      'commandcode API error 403: this model needs another plan',
      'Codex API error: OpenAI Responses API error 429: {"error":{"type":"usage_limit_reached"}}',
      'API Error: openai API error 429: You exceeded your current quota, please check your plan and billing details.',
      'GitHub Copilot rejected this request because the current account has no quota left.',
    ]) expect([said, after(said)]).toEqual([said, 'report'])
    expect(after('Credit balance is too low', 'billing_error')).toBe('report')
    expect(after('Please run /login', 'authentication_failed')).toBe('report')
  })

  test('another request only when this one was refused or brought no text', () => {
    for (const said of [
      'Prompt is too long (deepseek 400): maximum context length is 65536 tokens',
      'deepseek API error 400: {"error":{"message":"Invalid image in the request"}}',
      'openrouter API error 404: No endpoints found that support image input',
      'mistral API error 413: request entity too large',
      'openrouter API error 402: This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 21000.',
      'API Error: deepseek returned an empty response (no content, reasoning, or tool calls).',
      'Image was too large. Double press esc to go back and try again with a smaller image.',
    ]) expect([said, after(said)]).toEqual([said, 'ask differently'])
    expect(after('Request too large', 'invalid_request')).toBe('ask differently')
    expect(afterFailedSummary(undefined)).toBe('ask differently')
    // The model called a tool, or wrote nothing.
    expect(afterFailedSummary(createAssistantMessage({ content: '' }))).toBe('ask differently')
  })
})
