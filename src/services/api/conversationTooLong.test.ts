/**
 * Run: bun test src/services/api/conversationTooLong.test.ts
 */
import { expect, test } from 'bun:test'
import { createAssistantAPIErrorMessage } from '../../utils/messages.js'
import { isConversationTooLongMessage } from './errors.js'
import { saysConversationTooLong } from './transport_error.js'

test('the words of each provider are known', () => {
  for (const said of [
    'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).',
    'Your input exceeds the context window of this model. Please adjust your input and try again.',
    'prompt token count of 131835 exceeds the limit of 128000',
    "This model's maximum prompt length is 131072 but the request contains 537812 tokens.",
    'Prompt exceeds max length',
    'Prompt 超长',
    'invalid params, context window exceeds limit (2013)',
    'The estimated number of input and maximum output tokens (140000) exceeded this model context window limit (128000).',
    'Range of input length should be [1, 983616]',
    'Invalid request: Your request exceeded model token limit: 262144 (requested: 300000)',
  ]) expect([said, saysConversationTooLong(said)]).toEqual([said, true])
})

test('other refusals are not taken for it', () => {
  for (const said of [
    'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, limit: 250000',
    'Rate limit reached for gpt-6-luna in organization org-x on tokens per min (TPM): Limit 30000, Used 25000, Requested 10000.',
    'max_tokens must be less than or equal to 8192',
    "Invalid 'tools[0].function.name': string too long. Expected a string with maximum length 64, but got a string with length 80 instead.",
    'The model is overloaded. Please try again later.',
  ]) expect([said, saysConversationTooLong(said)]).toEqual([said, false])
})

test('only a refusal that a shorter conversation would pass leads to compaction', () => {
  const shorterHelps = (content: string, errorDetails?: string) =>
    isConversationTooLongMessage(createAssistantAPIErrorMessage({ content, errorDetails, error: 'invalid_request' }))
  expect(shorterHelps('Prompt is too long (deepseek 400): maximum context length is 131072 tokens')).toBe(true)
  expect(shorterHelps('Prompt is too long (groq 413): Request too large for model `x` on tokens per minute (TPM): Limit 8000, Requested 12345')).toBe(true)
  expect(shorterHelps('Prompt is too long (glm 400)')).toBe(true)
  expect(shorterHelps('Prompt is too long', 'prompt is too long: 205000 tokens > 200000 maximum')).toBe(true)
  expect(shorterHelps('Prompt is too long', 'Prompt is too long (Gemini 400): {"error":{"message":"The input token count (1200000) exceeds"}}')).toBe(true)

  expect(shorterHelps("Prompt is too long (deepseek 400): Invalid 'messages[2].tool_calls[0].id': string too long. Expected a string with maximum length 40")).toBe(false)
  expect(shorterHelps('Prompt is too long (opencode 429): You have reached your weekly token limit')).toBe(false)
  expect(shorterHelps('Prompt is too long (Codex 403): token limit')).toBe(false)
  expect(shorterHelps('API Error: deepseek API error 400: context length')).toBe(false)
})
