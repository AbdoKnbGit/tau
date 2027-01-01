/**
 * Run: bun test src/services/api/conversationTooLong.test.ts
 */
import { expect, test } from 'bun:test'
import { createAssistantAPIErrorMessage } from '../../utils/messages.js'
import { isConversationTooLongMessage } from './errors.js'
import { answerThatFits, saysConversationTooLong } from './transport_error.js'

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

test('a refusal that adds the answer to the prompt and says both sizes tells how long the answer can be', () => {
  // Each is a prompt of 110,000 tokens and an answer of up to 32,000, on a window of 131,072.
  for (const said of [
    "This endpoint's maximum context length is 131072 tokens. However, you requested about 142000 tokens (90000 of text input, 20000 of tool input, 32000 in the output). Please reduce the length of either one, or use the \"middle-out\" transform to compress your prompt automatically.",
    "This model's maximum context length is 131072 tokens. However, you requested 142000 tokens (110000 in the messages, 32000 in the completion). Please reduce the length of the messages or completion.",
    "This model's maximum context length is 131072 tokens. However, you requested 142000 tokens (104000 in the messages, 6000 in the functions, and 32000 in the completion).",
    "'max_tokens' or 'max_completion_tokens' is too large: 32000. This model's maximum context length is 131072 tokens and your request has 110000 input tokens (32000 > 131072 - 110000).",
    "This model's maximum context length is 131072 tokens. However, you requested 32000 output tokens and your prompt contains at least 110000 input tokens, for a total of at least 142000 tokens.",
    "Requested token count exceeds the model's maximum context length of 131072 tokens. You requested a total of 142000 tokens: 110000 tokens from the input messages and 32000 tokens for the completion.",
    'The estimated number of input and maximum output tokens (142000) exceeded this model context window limit (131072).',
    'Invalid request: Your request exceeded model token limit: 131072 (requested: 142000)',
    'Input validation error: `inputs` tokens + `max_new_tokens` must be <= 131072. Given: 110000 `inputs` tokens and 32000 `max_new_tokens`',
    "This model's maximum context length is 131,072 tokens. However, you requested 142,000 tokens.",
  ]) {
    // All that is left but one percent of the window.
    expect([said, answerThatFits(said, 32_000)]).toEqual([said, 131_072 - 110_000 - 1_311])
  }
})

test('no other refusal shortens the answer, nor one of a prompt that leaves no room for it', () => {
  for (const said of [
    "This model's maximum context length is 131072 tokens. However, you requested 162000 tokens (130000 in the messages, 32000 in the completion).",
    "This model's maximum context length is 131072 tokens. However, you requested 192000 tokens (160000 in the messages, 32000 in the completion).",
    "This model's maximum context length is 131072 tokens. However, you requested 90000 tokens.",
    "This model's maximum context length is 131072 tokens.",
    "This model's maximum prompt length is 131072 but the request contains 537812 tokens.",
    'Prompt contains 140000 tokens, too large for model with 131072 maximum context length',
    'Rate limit reached for gpt-6-luna in organization org-x on tokens per min (TPM): Limit 30000, Used 25000, Requested 10000.',
    'max_tokens must be less than or equal to 8192',
    'Prompt exceeds max length',
  ]) expect([said, answerThatFits(said, 32_000)]).toEqual([said, undefined])
  // A helper request asks for little as it is.
  expect(answerThatFits("This model's maximum context length is 8192 tokens. However, you requested 8500 tokens.", 2_000)).toBeUndefined()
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
