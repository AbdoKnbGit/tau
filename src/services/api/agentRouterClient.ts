import { Anthropic } from '@anthropic-ai/sdk'
import { ANSWER_LIMIT_MS, reporting, type RequestActivity, whenDue } from './requestActivity.js'

/** The longest time a timer can hold. */
const NEVER_MS = 2 ** 31 - 1

/**
 * The SDK's client, whose time limits leave out the sending when claude.ts
 * hands an `activity` over with the request (requestActivity.ts). The limits
 * themselves, and what happens at them, stay the SDK's.
 */
export class AgentRouterClient extends Anthropic {
  override async fetchWithTimeout(...args: Parameters<Anthropic['fetchWithTimeout']>): Promise<Response> {
    const [url, init, ms, controller, options, logCtx] = args
    // The SDK keeps options it does not know, and sends nothing of them.
    const activity = (options as { activity?: RequestActivity } | undefined)?.activity
    // Node's limit for the pieces of the answer stays: nothing else watches an answer without streaming.
    const reported = activity && init && reporting(init, activity, { headersTimeout: 0 })
    if (!activity || !reported) return super.fetchWithTimeout(...args)
    const limitMs = Math.min(ms, ANSWER_LIMIT_MS)
    const endWatch = whenDue(limitMs, () => activity.msLeft(limitMs), () => controller.abort())
    try {
      const response = await super.fetchWithTimeout(url, reported, NEVER_MS, controller, options, logCtx)
      activity.accepted()
      return response
    } finally {
      endWatch()
    }
  }
}
