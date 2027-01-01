import type { Message } from '../../types/message.js'
import { formatTokenCount } from '../../utils/compactionSettings.js'
import { promptTokenCount } from '../../utils/context.js'
import { isCompactBoundaryMessage } from '../../utils/messages.js'
import {
  getAnswersSinceSummary,
  getCurrentUsage,
  tokenCountWithEstimation,
} from '../../utils/tokens.js'
import { isWrittenByUser } from './userMessages.js'

// A summary is worth its request if the chat has room afterwards. Where it has
// not (a limit below what Tau's own instructions take, a small model, files as
// large as the window), every step would bring the next summary, without end.

/** Full again after so few steps, the summary before did not help much. */
const FEW_STEPS = 3
/** So often in a row, the next one would not either. */
const IN_A_ROW = 3
/**
 * From then on, below the model's own limit, the next one waits for so many
 * steps or so many new tokens. On the steps of real chats that never costs more
 * than a summary each time, whatever the provider takes for cached tokens.
 */
const STEPS_APART = 10
const TOKENS_APART = 30_000
/**
 * At the model's own limit a job may need one every few steps, above all on a
 * small model. Such summaries in a row may take so many tokens together: that
 * is 6 on a model with 200,000 tokens and 32 on one with 64,000. Then Tau stops.
 */
const TOKENS_IN_A_ROW = 1_000_000

/** Kept beside a summary and never sent, so a chat opened again counts on. */
export type SummaryRefills = {
  /** How often in a row the chat was at the limit again within a few steps. */
  early: number
  /** How often in a row a summary was due within a few steps, with no sign of the user since the last. */
  quick: number
  /** Summaries have waited in this chat, and the user knows. */
  waited?: boolean
}

/** Why the chat cannot go on as it is: it is at the model's own limit, or the provider refused it. */
export type BlockedBy = 'model' | 'provider' | undefined

export type SummaryPlan = {
  /** `wait` goes on without a summary, `stop` ends the turn. */
  action: 'summarize' | 'wait' | 'stop'
  /** To be kept beside the summary, if there is one. */
  refills: SummaryRefills
  /** The first `wait` of this chat. */
  isNew: boolean
  /** What the chat took right after the last summary, as the provider counted it. */
  left?: number
}

/** A message, or a command such as /goal resume. */
function isSignOfUser(message: Message): boolean {
  return (
    isWrittenByUser(message) ||
    (message.type === 'system' && message.subtype === 'local_command')
  )
}

/** What a full chat gets next, judged by what the last summaries brought. */
export function planSummary(
  messages: readonly Message[],
  tokens: number,
  limit: number,
  blockedBy: BlockedBy,
): SummaryPlan {
  const last = messages.findLast(isCompactBoundaryMessage)
  const { since, answers } = getAnswersSinceSummary(messages)
  const steps = answers.length
  if (!last || steps === 0) {
    return { action: 'summarize', refills: { early: 0, quick: 0 }, isNew: false }
  }

  const tokensBefore = (answer: number): number =>
    tokenCountWithEstimation(messages.slice(0, answers[answer]))
  const isQuick = steps <= FEW_STEPS
  const isEarly = (isQuick ? tokens : tokensBefore(FEW_STEPS)) >= limit
  const before: SummaryRefills = { early: 0, quick: 0, ...last.compactMetadata?.refills }
  const early = isEarly ? before.early + 1 : 0
  const quick = isQuick && !messages.slice(since).some(isSignOfUser) ? before.quick + 1 : 0
  const isPaced = early >= IN_A_ROW
  // Full a step ago, too, and no summary came: the user was told then, or before.
  const waited = before.waited || (isPaced && steps > 1 && tokensBefore(steps - 1) >= limit)

  const usage = getCurrentUsage(messages.slice(0, answers[1]), { skipUnmeasured: true })
  const left = usage ? promptTokenCount(usage) : undefined
  const isApart = steps >= STEPS_APART || (left !== undefined && tokens - left >= TOKENS_APART)
  const waits = !blockedBy && isPaced && !isApart
  const tries =
    blockedBy === 'provider'
      ? IN_A_ROW
      : Math.max(IN_A_ROW, Math.round(TOKENS_IN_A_ROW / tokens))
  const stops = blockedBy !== undefined && quick >= tries
  return {
    action: waits ? 'wait' : stops ? 'stop' : 'summarize',
    refills: { early, quick, ...(waited && { waited }) },
    isNew: waits && !waited,
    ...(left !== undefined && { left }),
  }
}

function describeAgain(times: number): string {
  return `the chat was full again within ${FEW_STEPS} steps, ${times} times in a row`
}

function describeLeft(left: number | undefined): string {
  return left === undefined
    ? ''
    : ` One still leaves ${formatTokenCount(left)} tokens (Tau's own instructions and tools included).`
}

export function describeWait(plan: SummaryPlan, limit: number): string {
  return (
    `Automatic summaries help little here: ${describeAgain(plan.refills.early)}. They start at ${formatTokenCount(limit)} tokens.${describeLeft(plan.left)}` +
    ` To save requests, each one now waits for ${STEPS_APART} steps or ${formatTokenCount(TOKENS_APART)} new tokens.` +
    ' /compact-settings shows and changes the limit.'
  )
}

export function describeStop(plan: SummaryPlan, contextWindow: number, blockedBy: BlockedBy): string {
  return (
    `Tau stopped here, because summaries no longer help: ${describeAgain(plan.refills.quick)}, and ${
      blockedBy === 'provider'
        ? 'the provider takes no more'
        : `the model has no more room (${formatTokenCount(contextWindow)} window)`
    }.${describeLeft(plan.left)}` +
    ' Ask for smaller files or outputs, choose a model with a larger window (/model), or start fresh with /clear.' +
    ' Your next message lets Tau go on.'
  )
}
