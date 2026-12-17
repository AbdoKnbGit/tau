import { formatTokens } from '../../utils/format.js'
import { goalRunTokens } from './state.js'
import type { GoalState } from './types.js'

// Self-report markers. The model signals completion with one on its own line.
// Chosen to be unlikely to appear incidentally in prose or code. The blocked
// marker works in both modes: a check command cannot tell "not done yet" from
// "cannot be done without the user".
export const GOAL_COMPLETE_MARKER = '<<<GOAL_COMPLETE>>>'
export const GOAL_BLOCKED_MARKER = '<<<GOAL_BLOCKED>>>'

/**
 * Self-report detection. Only the LAST non-empty line is inspected, so a marker
 * the model merely mentions mid-reasoning does not count — only one it emits as
 * its closing line does.
 */
export function detectGoalSignal(text: string): 'complete' | 'blocked' | null {
  const lines = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  const last = lines[lines.length - 1] ?? ''
  if (last.includes(GOAL_COMPLETE_MARKER)) return 'complete'
  if (last.includes(GOAL_BLOCKED_MARKER)) return 'blocked'
  return null
}

function budgetLine(goal: GoalState): string | undefined {
  if (goal.tokenBudget === undefined) return undefined
  return `Token budget: ${formatTokens(goalRunTokens(goal))} of ${formatTokens(goal.tokenBudget)} used.`
}

// Start instruction injected as a hidden (isMeta) message when the goal is set
// or resumed. It is APPENDED to the conversation — never rewrites history — so
// the prompt cache prefix is preserved. The working rules live here, once, and
// not in every nudge: each nudge stays in the conversation, so a long one
// would grow the context by its whole length on every turn.
export function buildGoalStartInstruction(goal: GoalState): string {
  const lines = ['A session goal has been set.', '', `Goal: ${goal.description}`]
  const budget = budgetLine(goal)
  if (budget) lines.push(budget)
  lines.push('')

  if (goal.checkCommand) {
    lines.push(
      `Completion is verified automatically by running: ${goal.checkCommand}`,
      'The goal is done when that command exits 0. Make it pass by doing the real work: do not edit, skip or weaken the check or the tests it runs unless the goal asks for that.',
      `If you are blocked and need a decision from the user, end your message with a line containing exactly: ${GOAL_BLOCKED_MARKER}`,
    )
  } else {
    lines.push(
      'There is no automatic check for this goal.',
      `When the goal is fully complete, end your message with a line containing exactly: ${GOAL_COMPLETE_MARKER}`,
      `If you are blocked and need a decision from the user, end your message with a line containing exactly: ${GOAL_BLOCKED_MARKER}`,
    )
    if (goal.judge) {
      lines.push(
        '',
        'Your completion claim will be checked by a separate verifier that',
        'reads this whole conversation and judges it against the goal.',
        'Claiming completion early does not end the loop, it just costs a',
        'turn: verify your own work before emitting the marker.',
      )
    }
  }

  lines.push(
    '',
    'How to work toward the goal:',
    '- Keep going until the goal is done. A turn ending does not end the goal.',
    '- Work from evidence: files, command output and other current state are the source of truth. Earlier conversation helps you find things; check the current state before relying on it.',
    '- Keep the whole goal. Do not swap it for a smaller, easier or merely test-passing version, and do not redefine success around the work that already exists.',
    '- Each turn, ask whether the last one made progress: changed real state, finished work, or produced evidence that changes the next step. Restating status or planning without acting is not progress. If there was none, take the next concrete step.',
  )
  if (!goal.checkCommand) {
    lines.push(
      '- Before claiming completion, treat it as unproven. Turn the goal into concrete requirements, find the evidence that proves each one (files, command output, test results), and check it now. Weak or indirect evidence means not done.',
    )
  }
  lines.push(
    `- Report blocked only when the same blocker has stopped you for 3 turns in a row and you cannot move without the user or an outside change. Never report it because the work is hard, slow or uncertain.`,
  )
  return lines.join('\n')
}

// Continuation nudge appended after a turn where the goal was not yet complete.
// Short on purpose: the rules are in the start instruction. For check mode it
// includes the tail of the failing check output.
export function buildGoalContinuationInstruction(goal: GoalState): string {
  const lines = ['The goal is not complete yet.', '', `Goal: ${goal.description}`]

  if (goal.checkCommand) {
    lines.push(`Check command (still failing): ${goal.checkCommand}`)
    if (goal.lastCheckOutput) {
      lines.push('', 'Latest check output:', goal.lastCheckOutput, '')
    }
  } else {
    if (goal.lastJudgeFeedback) {
      // Lead with the rejection: it is the most actionable thing in the nudge,
      // and it tells the model its own completion claim was overruled.
      lines.push(
        '',
        'You reported completion and the verifier rejected it.',
        `Verifier feedback: ${goal.lastJudgeFeedback}`,
        '',
        'Address that specific point before claiming completion again.',
      )
    }
    lines.push(
      `Emit ${GOAL_COMPLETE_MARKER} on its own line only when every requirement is proven done,`,
      `or ${GOAL_BLOCKED_MARKER} if you need a user decision.`,
    )
  }

  const budget = budgetLine(goal)
  lines.push(
    `Turn ${goal.turnCount} of ${goal.maxTurns}.${budget ? ` ${budget}` : ''}`,
    'If the last turn made no progress, take the next concrete step now.',
    'Continue directly toward the goal. Do not recap unless useful.',
  )
  return lines.join('\n')
}

// Sent once per run, mid-turn, when the token budget is used up.
export function buildGoalBudgetWrapUpInstruction(goal: GoalState): string {
  return [
    `The token budget for the goal is used up (${formatTokens(goalRunTokens(goal))} of ${formatTokens(goal.tokenBudget ?? 0)} tokens).`,
    '',
    `Goal: ${goal.description}`,
    '',
    'Do not start new work for this goal. Finish this turn now: say what was done, what remains, and the next step for the user.',
  ].join('\n')
}

// /goal edit on an active goal: the new description replaces the old one.
export function buildGoalChangedInstruction(goal: GoalState): string {
  const lines = [
    'The user changed the goal. The goal below replaces the previous one.',
    '',
    `Goal: ${goal.description}`,
  ]
  const budget = budgetLine(goal)
  if (budget) lines.push(budget)
  lines.push(
    '',
    'Adjust your work to the new goal. Drop work that only served the previous goal unless it also helps this one.',
  )
  return lines.join('\n')
}
