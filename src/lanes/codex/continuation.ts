/**
 * Sending OpenAI only what is new.
 *
 * The server keeps the last response of a WebSocket connection in memory: a
 * request that names it (`previous_response_id`) carries just the items that
 * follow, where every step used to upload the whole conversation again. That
 * state is gone with the connection and is never stored (`store: false`).
 *
 * The prompt cache must not notice the difference. It reads as much of a
 * prompt as equals an earlier one, so what the server holds has to be what
 * Tau would send. Otherwise the next whole request (a new connection, another
 * effort) reads only up to the first difference: measured on GPT-6 Luna
 * (2026-12-31), 2,679 of 3,407 tokens after three short requests with tool
 * calls, and 3,186 of 3,189 once both were the same. So the new part goes
 * alone only when everything before it is equal, item by item.
 */

import { isDeepStrictEqual } from 'node:util'

type Fields = Record<string, unknown>

/** The last response of a connection, as the server keeps it there. */
export type HeldResponse = {
  id: string
  /** The whole request it answered. */
  request: Fields
  /** What it answered, in the form in which the next request sends it back. */
  answer: Fields[]
}

/** An item of an answer as `convertHistoryToCodex` sends it back; undefined for one it never sends. */
function asSentBack(item: Fields): Fields | undefined {
  switch (item.type) {
    case 'reasoning':
      return { type: 'reasoning', encrypted_content: item.encrypted_content, summary: [] }
    case 'message': {
      const parts = Array.isArray(item.content) ? item.content as Fields[] : []
      return parts.length === 1 && parts[0]!.type === 'output_text'
        ? { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: parts[0]!.text }] }
        : undefined
    }
    case 'function_call':
      return { type: 'function_call', call_id: item.call_id, name: item.name, arguments: item.arguments }
    case 'custom_tool_call':
      return { type: 'custom_tool_call', call_id: item.call_id, name: item.name, input: item.input }
    default:
      return undefined
  }
}

/**
 * Reads along with the answer to `request`. At its complete end it returns
 * what the server now holds, if every item of the answer came through.
 */
export function followAnswer(request: Fields): (event: Fields) => HeldResponse | undefined {
  const answer: Fields[] = []
  let begun = 0
  let known = true
  return event => {
    if (typeof event.output_index === 'number') begun = Math.max(begun, event.output_index + 1)
    if (event.type === 'response.output_item.done') {
      const item = asSentBack((event.item ?? {}) as Fields)
      if (item && event.output_index === answer.length) answer.push(item)
      else known = false
    }
    if (event.type !== 'response.completed' || !known || !answer.length || begun !== answer.length) return undefined
    const id = (event.response as Fields | undefined)?.id
    return typeof id === 'string' && id ? { id, request, answer } : undefined
  }
}

/** The new part of `request` as a continuation of `held`; undefined when the whole conversation has to go. */
export function newPartOf(request: Fields, held: HeldResponse | undefined): Fields | undefined {
  if (!held) return undefined
  // Metadata, and whether tools may be called, belong to each request; they
  // are no part of the conversation.
  const { input, client_metadata: _now, tool_choice: _mayCall, ...settings } = request
  const { input: before, client_metadata: _then, tool_choice: _mightCall, ...settingsBefore } = held.request
  if (!Array.isArray(input) || !Array.isArray(before) || !isDeepStrictEqual(settings, settingsBefore)) return undefined
  const known = [...before, ...held.answer]
  if (input.length <= known.length || !known.every((item, i) => isDeepStrictEqual(item, input[i]))) return undefined
  return { ...request, previous_response_id: held.id, input: input.slice(known.length) }
}
