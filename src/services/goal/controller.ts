import {
  getOriginalCwd,
  getTotalCacheCreationInputTokens,
  getTotalInputTokens,
  getTotalOutputTokens,
} from '../../bootstrap/state.js'
import type { ToolUseContext } from '../../Tool.js'
import { logForDebugging } from '../../utils/debug.js'
import { formatTokens } from '../../utils/format.js'
import { DEFAULT_CHECK_TIMEOUT_MS, runGoalCheck } from './check.js'
import {
  buildGoalBudgetWrapUpInstruction,
  buildGoalContinuationInstruction,
  detectGoalSignal,
} from './instructions.js'
import { runGoalJudge } from './judge.js'
import {
  accountGoalUsage,
  achieveGoal,
  formatGoalUsage,
  goalRunTokens,
  isGoalBudgetSpent,
  MAX_EMPTY_GOAL_REPLIES,
  pauseGoal,
  recordFailedCheck,
  recordRejectedClaim,
} from './state.js'
import { getGoal, setGoal } from './store.js'
import type { GoalState } from './types.js'

export type GoalTurnDecision =
  | { kind: 'inactive' }
  | { kind: 'achieved'; systemText: string }
  | { kind: 'paused'; systemText: string }
  | { kind: 'continue'; systemText: string; continuationText: string }

export type GoalTerminalMessage = {
  uuid: string
  // Concatenated assistant text of the terminal message (self-report scan).
  text: string
}

/**
 * The session's running total of tokens a goal is charged for: uncached
 * input, cache writes and output, summed over every model the session used
 * (subagents and helper calls included). Cache reads are not charged.
 */
export function readGoalTokenTotal(): number {
  return (
    getTotalInputTokens() +
    getTotalCacheCreationInputTokens() +
    getTotalOutputTokens()
  )
}

/** True while `goal` is still the store's active goal (nothing replaced or paused it). */
function isStillActive(goal: GoalState): boolean {
  const current = getGoal()
  return current?.id === goal.id && current.status === 'active'
}

function pausedDecision(goal: GoalState, reason: string): GoalTurnDecision {
  const paused = pauseGoal(goal, reason)
  setGoal(paused)
  return {
    kind: 'paused',
    systemText: `Goal paused: ${paused.pausedReason} (${formatGoalUsage(paused)})`,
  }
}

function continueOrPause(
  evaluated: GoalState,
  emptyReply: boolean,
): GoalTurnDecision {
  const next: GoalState = {
    ...evaluated,
    emptyReplies: emptyReply ? evaluated.emptyReplies + 1 : 0,
  }
  if (next.emptyReplies >= MAX_EMPTY_GOAL_REPLIES) {
    return pausedDecision(
      next,
      `the model sent ${next.emptyReplies} empty replies in a row. Resume with /goal resume to try again.`,
    )
  }
  if (next.turnCount >= next.maxTurns) {
    return pausedDecision(
      next,
      `reached the maximum of ${next.maxTurns} turns without completing "${next.description}". Resume with /goal resume.`,
    )
  }
  if (isGoalBudgetSpent(next)) {
    return pausedDecision(
      next,
      `the token budget is used up (${formatTokens(goalRunTokens(next))} of ${formatTokens(next.tokenBudget ?? 0)}). Resume with /goal resume for another run.`,
    )
  }
  setGoal(next)
  const budget =
    next.tokenBudget !== undefined
      ? `, ${formatTokens(goalRunTokens(next))}/${formatTokens(next.tokenBudget)} tokens`
      : ''
  return {
    kind: 'continue',
    systemText: `Goal not complete (turn ${next.turnCount}/${next.maxTurns}${budget}); continuing.`,
    continuationText: buildGoalContinuationInstruction(next),
  }
}

function achievedDecision(
  goal: GoalState,
  uuid: string,
  text: string,
): GoalTurnDecision {
  const achieved = achieveGoal(goal, uuid)
  setGoal(achieved)
  return {
    kind: 'achieved',
    systemText: `${text} (${formatGoalUsage(achieved)})`,
  }
}

/**
 * Post-turn goal evaluation, called from the query loop where the main thread
 * would otherwise stop. Two modes:
 *  - check command present  → run it; exit 0 = achieved (objective, zero judge).
 *  - no check command       → scan the model's closing line for a completion
 *                             marker (self-report), turn limit as the backstop.
 * In both modes the blocked marker pauses the goal, a token budget (when set)
 * stops it, and empty replies in a row pause it.
 *
 * `ranTools` says whether the turn being evaluated called any tool since the
 * goal's last message; with no tool call and no text the reply was empty.
 *
 * The goal lives in the module singleton (store.ts), not app state, so decisions
 * made here survive back to the `/goal` command. Every early-return is a strict
 * no-op for the caller.
 */
export async function evaluateGoalTurn(
  toolUseContext: ToolUseContext,
  terminal: GoalTerminalMessage | undefined,
  options: { ranTools?: boolean } = {},
): Promise<GoalTurnDecision> {
  if (toolUseContext.agentId) return { kind: 'inactive' }

  const current = getGoal()
  if (!current || current.status !== 'active') return { kind: 'inactive' }
  if (!terminal?.uuid) return { kind: 'inactive' }
  if (current.lastCheckedUuid === terminal.uuid) return { kind: 'inactive' }
  if (toolUseContext.abortController.signal.aborted) return { kind: 'inactive' }

  const goal = accountGoalUsage(current, readGoalTokenTotal())
  const emptyReply = options.ranTools === false && !terminal.text.trim()
  const signal = detectGoalSignal(terminal.text)

  // --- Self-report mode (no check command) ---
  if (!goal.checkCommand) {
    if (signal === 'complete') {
      // The judge runs on the CLAIM, not on every turn: one fork per completion
      // marker, which for a well-behaved loop is exactly one for the whole goal.
      let unverified = false
      if (goal.judge) {
        const verdict = await runGoalJudge(goal, toolUseContext)

        // The verdict is a model call — re-check abort, same as after the check
        // command below.
        if (
          toolUseContext.abortController.signal.aborted ||
          !isStillActive(goal)
        ) {
          return { kind: 'inactive' }
        }

        if (verdict && !verdict.passed) {
          logForDebugging(
            `Goal claim rejected by judge: ${verdict.feedback ?? '(no feedback)'}`,
          )
          const evaluated = recordRejectedClaim(
            goal,
            terminal.uuid,
            verdict.feedback,
          )
          return continueOrPause(evaluated, false)
        }
        // Null verdict (unavailable, unparseable, aborted fork) falls through
        // to the claim. Fail-open: a broken verifier degrades to plain
        // self-report rather than trapping the loop — but say so, because a
        // verification that silently did not happen is worse than one that
        // visibly did not.
        unverified = verdict === null
      }
      logForDebugging(`Goal achieved (self-reported): ${goal.description}`)
      return achievedDecision(
        goal,
        terminal.uuid,
        unverified
          ? `Goal achieved: ${goal.description} (self-reported; verifier unavailable, claim not checked)`
          : `Goal achieved: ${goal.description}`,
      )
    }
    if (signal === 'blocked') {
      return pausedDecision(
        goal,
        'the agent reported it is blocked and needs a decision.',
      )
    }
    const evaluated = recordFailedCheck(goal, terminal.uuid, '')
    return continueOrPause(evaluated, emptyReply)
  }

  // --- Objective mode (check command) ---
  const result = await runGoalCheck(
    goal.checkCommand,
    getOriginalCwd(),
    DEFAULT_CHECK_TIMEOUT_MS,
    toolUseContext.abortController.signal,
  )

  // The check may have taken a while — re-check abort before continuing.
  if (
    result.aborted ||
    toolUseContext.abortController.signal.aborted ||
    !isStillActive(goal)
  ) {
    return { kind: 'inactive' }
  }

  if (result.error) {
    return pausedDecision(
      goal,
      `the check command could not run: ${result.error}`,
    )
  }

  if (result.passed) {
    logForDebugging(`Goal achieved: ${goal.checkCommand} exited 0`)
    return achievedDecision(
      goal,
      terminal.uuid,
      `Goal achieved: ${goal.description}`,
    )
  }

  if (result.timedOut) {
    return pausedDecision(
      goal,
      `check command timed out (${goal.checkCommand}). Resume with /goal resume once it can complete.`,
    )
  }

  // The check decides completion, but only the model can say it cannot go on.
  if (signal === 'blocked') {
    return pausedDecision(
      goal,
      'the agent reported it is blocked and needs a decision.',
    )
  }

  const evaluated = recordFailedCheck(goal, terminal.uuid, result.output)
  return continueOrPause(evaluated, emptyReply)
}

/**
 * The turn ended on an error (API error, prompt too long, a failed model
 * call). The loop has already stopped; pausing the goal keeps the user's next
 * message from silently restarting it. Returns the notice to show, or null
 * when no goal was running.
 */
export function pauseGoalAfterTurnError(
  toolUseContext: ToolUseContext,
  cause: string,
): string | null {
  if (toolUseContext.agentId) return null
  // A cancelled turn is the user's doing, not an error: Esc pauses the goal
  // on its own, and a message sent mid-turn keeps it going.
  if (toolUseContext.abortController.signal.aborted) return null
  const goal = getGoal()
  if (!goal || goal.status !== 'active') return null
  const decision = pausedDecision(
    accountGoalUsage(goal, readGoalTokenTotal()),
    `the turn ended with ${cause}. Resume with /goal resume once it is fixed.`,
  )
  return decision.kind === 'paused' ? decision.systemText : null
}

/**
 * The user stopped the running turn (Esc). Pausing the goal keeps the next,
 * possibly unrelated, message from restarting the loop. Returns the notice to
 * show, or null when no goal was running.
 */
export function pauseGoalForUserInterrupt(): string | null {
  const goal = getGoal()
  if (!goal || goal.status !== 'active') return null
  const decision = pausedDecision(
    accountGoalUsage(goal, readGoalTokenTotal()),
    'you interrupted it. Resume with /goal resume.',
  )
  return decision.kind === 'paused' ? decision.systemText : null
}

/**
 * After a tool round on the main thread: when the goal's token budget is used
 * up, the text of a one-time "wrap up now" message, else null. The loop then
 * stops at the end of the turn. Nothing is saved unless the message goes out.
 */
export function takeGoalBudgetWrapUp(
  toolUseContext: ToolUseContext,
): string | null {
  if (toolUseContext.agentId) return null
  const current = getGoal()
  if (
    !current ||
    current.status !== 'active' ||
    current.tokenBudget === undefined ||
    current.budgetWrapUpSent
  ) {
    return null
  }
  const goal = accountGoalUsage(current, readGoalTokenTotal())
  if (!isGoalBudgetSpent(goal)) return null
  const marked: GoalState = { ...goal, budgetWrapUpSent: true }
  setGoal(marked)
  return buildGoalBudgetWrapUpInstruction(marked)
}
