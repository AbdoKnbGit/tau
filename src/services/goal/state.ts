import { randomUUID } from 'crypto'

import { formatDuration, formatTokens } from '../../utils/format.js'
import type { GoalState } from './types.js'

export const DEFAULT_GOAL_MAX_TURNS = 15
export const MAX_GOAL_DESCRIPTION_CHARS = 2_000
export const MAX_GOAL_CHECK_CHARS = 2_000
// A goal turn that produces nothing (no tool call, no text) this many times in
// a row pauses the goal: more turns would only repeat the empty answer.
export const MAX_EMPTY_GOAL_REPLIES = 3

export function nowIso(): string {
  return new Date().toISOString()
}

function stripQuotes(input: string): string {
  const trimmed = input.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

export type ParsedGoalArgs =
  | {
      ok: true
      description: string
      checkCommand?: string
      judge?: boolean
      tokenBudget?: number
    }
  | { ok: false; error: string }

/**
 * Strips a standalone `--judge` flag from the description segment.
 *
 * Only the description segment is scanned: after `--check`, everything belongs
 * to the shell command, and a command may legitimately contain `--judge`
 * (`npm run lint -- --judge`). Callers must split on `--check` first.
 */
function takeJudgeFlag(segment: string): {
  rest: string
  judge: boolean
} {
  const marker = /(^|\s)--judge(?=\s|$)/.exec(segment)
  if (!marker) return { rest: segment, judge: false }
  const before = segment.slice(0, marker.index)
  const after = segment.slice(marker.index + marker[0].length)
  // Plain concatenation, no joining space: the match already consumed the
  // separator before the flag, so adding one back would leave a doubled space
  // in the middle of the description the user sees and the model reads.
  return { rest: before + after, judge: true }
}

/**
 * Reads a token count such as `200000`, `200k`, `1.5m` or `200,000`. Returns
 * undefined for anything else, including zero.
 */
export function parseTokenCount(value: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(value.replace(/[,_]/g, ''))
  if (!match) return undefined
  const unit = match[2]!.toLowerCase()
  const scale = unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1
  const count = Math.round(Number(match[1]) * scale)
  return Number.isSafeInteger(count) && count > 0 ? count : undefined
}

/**
 * Strips `--tokens <count>` (or `--tokens=<count>`) from the description
 * segment, with the same scoping rule as `--judge`: a check command may carry
 * its own `--tokens` flag.
 */
function takeTokensFlag(segment: string): {
  rest: string
  tokenBudget?: number
  error?: string
} {
  const marker = /(^|\s)--tokens(?=[\s=]|$)/.exec(segment)
  if (!marker) return { rest: segment }
  const after = segment.slice(marker.index + marker[0].length)
  const value = /^(?:=|\s+)(\S+)/.exec(after)
  if (!value) {
    return { rest: segment, error: '--tokens needs a value, like --tokens 200k.' }
  }
  const tokenBudget = parseTokenCount(value[1]!)
  if (tokenBudget === undefined) {
    return {
      rest: segment,
      error: 'The token budget must be a positive number, like 200k or 1.5m.',
    }
  }
  const rest = segment.slice(0, marker.index) + after.slice(value[0].length)
  if (/(^|\s)--tokens(?=[\s=]|$)/.test(rest)) {
    return { rest, error: 'Give --tokens once.' }
  }
  return { rest, tokenBudget }
}

function checkDescription(description: string): string | undefined {
  if (!description) return 'Goal description cannot be empty.'
  if (description.length > MAX_GOAL_DESCRIPTION_CHARS) {
    return `Goal description must be ${MAX_GOAL_DESCRIPTION_CHARS} characters or fewer.`
  }
  return undefined
}

/**
 * Parses `<description> [--judge] [--tokens <count>] [--check <command>]`.
 * Everything before `--check` is the description; everything after is the
 * command (the rest of the string, so the command may itself contain spaces
 * and flags). Both may be quoted.
 *
 * `--check` is optional. When omitted the whole input is the description and the
 * goal runs in self-report mode. When present the command must be non-empty (a
 * bare `--check` is a typo, not a request for self-report mode).
 *
 * `--judge` adds model verification of the completion claim, and only means
 * something in self-report mode: with a check command the exit code already IS
 * the oracle, and a judge could only weaken it.
 *
 * `--tokens` caps the tokens one run of the goal may spend.
 */
export function parseGoalArgs(raw: string): ParsedGoalArgs {
  const marker = /(^|\s)--check(\s|=|$)/.exec(raw)
  const splitAt = marker ? marker.index + marker[1]!.length : raw.length

  const tokens = takeTokensFlag(raw.slice(0, splitAt))
  if (tokens.error) return { ok: false, error: tokens.error }
  const { rest, judge } = takeJudgeFlag(tokens.rest)
  const description = stripQuotes(rest)
  const budget =
    tokens.tokenBudget !== undefined ? { tokenBudget: tokens.tokenBudget } : {}

  if (!marker) {
    const error = checkDescription(description)
    if (error) return { ok: false, error }
    return judge
      ? { ok: true, description, judge, ...budget }
      : { ok: true, description, ...budget }
  }

  // '--check'.length skips the flag, +1 skips the following space or '='.
  const checkCommand = stripQuotes(raw.slice(splitAt + '--check'.length + 1))

  if (judge) {
    return {
      ok: false,
      error:
        '--judge and --check cannot be combined. The check command already decides completion; drop --check to have the goal verified by a model instead.',
    }
  }
  const error = checkDescription(description)
  if (error) return { ok: false, error }
  if (!checkCommand) {
    return {
      ok: false,
      error:
        'Check command cannot be empty. Drop --check entirely to let the agent self-report completion.',
    }
  }
  if (checkCommand.length > MAX_GOAL_CHECK_CHARS) {
    return {
      ok: false,
      error: `Check command must be ${MAX_GOAL_CHECK_CHARS} characters or fewer.`,
    }
  }
  return { ok: true, description, checkCommand, ...budget }
}

/** Validates a replacement description for /goal edit. */
export function parseGoalDescription(
  raw: string,
): { ok: true; description: string } | { ok: false; error: string } {
  const description = stripQuotes(raw)
  const error = checkDescription(description)
  return error ? { ok: false, error } : { ok: true, description }
}

export type GoalStartOptions = {
  sessionId?: string
  tokenBudget?: number
  // The session's running token total now: counting starts from here.
  tokenTotal?: number
  nowMs?: number
}

export function createGoalState(
  description: string,
  checkCommand: string | undefined,
  judge = false,
  now: string = nowIso(),
  maxTurns = DEFAULT_GOAL_MAX_TURNS,
  options: GoalStartOptions = {},
): GoalState {
  const trimmedCheck = checkCommand?.trim()
  return {
    id: randomUUID(),
    sessionId: options.sessionId,
    description: description.trim(),
    checkCommand: trimmedCheck ? trimmedCheck : undefined,
    // A check command is the stronger oracle, so it wins outright — this keeps
    // a state built by a future caller that passes both from silently paying
    // for a judge that can never change the outcome.
    judge: judge && !trimmedCheck ? true : undefined,
    status: 'active',
    turnCount: 0,
    maxTurns,
    tokenBudget: options.tokenBudget,
    tokensUsed: 0,
    runTokensStart: 0,
    tokenBaseline: options.tokenTotal,
    timeUsedMs: 0,
    activeSince: options.nowMs ?? Date.now(),
    emptyReplies: 0,
    createdAt: now,
    updatedAt: now,
  }
}

/**
 * Charges the tokens spent since the last count to an active goal. The total
 * is the session's running count of uncached input, cache writes and output.
 * A total below the baseline means the session's counters were reset (a
 * resumed session restores its own), so nothing is charged for that stretch.
 */
export function accountGoalUsage(
  goal: GoalState,
  tokenTotal: number,
): GoalState {
  if (goal.status !== 'active') return goal
  const baseline = goal.tokenBaseline
  const spent =
    baseline === undefined || tokenTotal < baseline ? 0 : tokenTotal - baseline
  return {
    ...goal,
    tokensUsed: goal.tokensUsed + spent,
    tokenBaseline: tokenTotal,
  }
}

/** Tokens spent in the current run (since the goal was set or last resumed). */
export function goalRunTokens(goal: GoalState): number {
  return Math.max(0, goal.tokensUsed - goal.runTokensStart)
}

export function isGoalBudgetSpent(goal: GoalState): boolean {
  return (
    goal.tokenBudget !== undefined && goalRunTokens(goal) >= goal.tokenBudget
  )
}

export function goalTimeUsedMs(goal: GoalState, nowMs = Date.now()): number {
  const open =
    goal.status === 'active' && goal.activeSince !== undefined
      ? Math.max(0, nowMs - goal.activeSince)
      : 0
  return goal.timeUsedMs + open
}

/** Closes the open active stretch: time and token counting stop here. */
function stopCounting(goal: GoalState, nowMs: number): GoalState {
  return {
    ...goal,
    timeUsedMs: goalTimeUsedMs(goal, nowMs),
    activeSince: undefined,
    tokenBaseline: undefined,
  }
}

/**
 * One line of usage: turns, tokens (against the budget when there is one) and
 * time. Shown in /goal status and when the goal stops.
 */
export function formatGoalUsage(goal: GoalState, nowMs = Date.now()): string {
  const parts = [`${goal.turnCount}/${goal.maxTurns} turns`]
  const runTokens = goalRunTokens(goal)
  if (goal.tokenBudget !== undefined) {
    parts.push(
      `${formatTokens(runTokens)}/${formatTokens(goal.tokenBudget)} tokens`,
    )
  } else {
    parts.push(`${formatTokens(runTokens)} tokens`)
  }
  parts.push(
    formatDuration(goalTimeUsedMs(goal, nowMs), { hideTrailingZeros: true }),
  )
  return parts.join(' · ')
}

export function pauseGoal(
  goal: GoalState,
  reason?: string,
  now: string = nowIso(),
  nowMs = Date.now(),
): GoalState {
  if (goal.status !== 'active') return goal
  return {
    ...stopCounting(goal, nowMs),
    status: 'paused',
    pausedAt: now,
    pausedReason: reason,
    updatedAt: now,
  }
}

export function resumeGoal(
  goal: GoalState,
  now: string = nowIso(),
  options: { tokenTotal?: number; nowMs?: number } = {},
): GoalState {
  if (goal.status !== 'paused') return goal
  return {
    ...goal,
    status: 'active',
    pausedAt: undefined,
    pausedReason: undefined,
    updatedAt: now,
    // Fresh budget on resume, and re-arm evaluation on the next turn.
    turnCount: 0,
    runTokensStart: goal.tokensUsed,
    tokenBaseline: options.tokenTotal,
    activeSince: options.nowMs ?? Date.now(),
    emptyReplies: 0,
    budgetWrapUpSent: undefined,
    lastCheckedUuid: undefined,
    lastJudgeFeedback: undefined,
  }
}

/** /goal edit: a new description, same counters, budget and mode. */
export function editGoalDescription(
  goal: GoalState,
  description: string,
  now: string = nowIso(),
): GoalState {
  return {
    ...goal,
    description: description.trim(),
    updatedAt: now,
    // Feedback about the old description no longer applies.
    lastJudgeFeedback: undefined,
  }
}

export function achieveGoal(
  goal: GoalState,
  evaluatedUuid: string,
  now: string = nowIso(),
  nowMs = Date.now(),
): GoalState {
  return {
    ...stopCounting(goal, nowMs),
    status: 'achieved',
    achievedAt: now,
    updatedAt: now,
    turnCount: goal.turnCount + 1,
    lastCheckedUuid: evaluatedUuid,
  }
}

export function recordFailedCheck(
  goal: GoalState,
  evaluatedUuid: string,
  output: string,
  now: string = nowIso(),
): GoalState {
  return {
    ...goal,
    updatedAt: now,
    turnCount: goal.turnCount + 1,
    lastCheckedUuid: evaluatedUuid,
    lastCheckOutput: output,
    // Cleared, not carried: this turn made no completion claim, so a verdict
    // from an earlier turn would be stale guidance in the next nudge.
    lastJudgeFeedback: undefined,
  }
}

/**
 * The model said it was done and the judge disagreed. Same accounting as a
 * failed check (the turn is spent, the loop continues), but carries the
 * verdict's reason so the next nudge names the specific unmet requirement.
 */
export function recordRejectedClaim(
  goal: GoalState,
  evaluatedUuid: string,
  feedback: string | undefined,
  now: string = nowIso(),
): GoalState {
  return {
    ...goal,
    updatedAt: now,
    turnCount: goal.turnCount + 1,
    lastCheckedUuid: evaluatedUuid,
    lastJudgeFeedback: feedback,
  }
}
