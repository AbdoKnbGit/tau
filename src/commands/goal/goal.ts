import * as React from 'react'

import { getSessionId } from '../../bootstrap/state.js'
import type { ToolUseContext } from '../../Tool.js'
import { readGoalTokenTotal } from '../../services/goal/controller.js'
import {
  buildGoalChangedInstruction,
  buildGoalStartInstruction,
} from '../../services/goal/instructions.js'
import {
  accountGoalUsage,
  createGoalState,
  DEFAULT_GOAL_MAX_TURNS,
  editGoalDescription,
  goalRunTokens,
  goalTimeUsedMs,
  nowIso,
  parseGoalArgs,
  parseGoalDescription,
  pauseGoal,
  resumeGoal,
} from '../../services/goal/state.js'
import { getGoal, setGoal } from '../../services/goal/store.js'
import type { GoalState } from '../../services/goal/types.js'
import type {
  LocalJSXCommandContext,
  LocalJSXCommandOnDone,
} from '../../types/command.js'
import { formatDuration, formatTokens } from '../../utils/format.js'
import { EditGoalDialog, ReplaceGoalDialog } from './GoalDialogs.js'

const CLEAR_ALIASES = new Set([
  'clear',
  'stop',
  'off',
  'reset',
  'none',
  'cancel',
])

const USAGE =
  'Usage: /goal <description> [--judge] [--tokens <count>] [--check <command>] | status | pause | resume | edit | clear'

type NewGoal = Extract<ReturnType<typeof parseGoalArgs>, { ok: true }>

/** One line describing how this goal decides it is done. */
function completionLine(goal: GoalState): string {
  if (goal.checkCommand) return `Check: ${goal.checkCommand}`
  return goal.judge
    ? 'Completion: self-reported, verified by a model judge'
    : 'Completion: self-reported (marker or turn limit)'
}

function tokensLine(goal: GoalState): string {
  const run = goalRunTokens(goal)
  const budget =
    goal.tokenBudget !== undefined
      ? ` of ${formatTokens(goal.tokenBudget)} budget`
      : ''
  const total =
    goal.tokensUsed > run
      ? ` (${formatTokens(goal.tokensUsed)} over all runs)`
      : ''
  return `Tokens: ${formatTokens(run)}${budget}${total}`
}

function formatStatus(goal: GoalState | null): string {
  if (!goal) return `No goal set. ${USAGE}`
  // Counted for display only: the goal is saved by the loop, not here.
  const shown = accountGoalUsage(goal, readGoalTokenTotal())
  const lines = [
    `Goal: ${goal.description}`,
    completionLine(goal),
    `Status: ${goal.status}`,
    `Turns: ${goal.turnCount}/${goal.maxTurns}`,
    tokensLine(shown),
    `Time: ${formatDuration(goalTimeUsedMs(shown), { hideTrailingZeros: true })}`,
  ]
  if (goal.status === 'paused' && goal.pausedReason) {
    lines.push(`Paused: ${goal.pausedReason}`)
  }
  return lines.join('\n')
}

function startGoal(parsed: NewGoal, onDone: LocalJSXCommandOnDone): void {
  const goal = createGoalState(
    parsed.description,
    parsed.checkCommand,
    parsed.judge,
    nowIso(),
    DEFAULT_GOAL_MAX_TURNS,
    {
      sessionId: getSessionId(),
      tokenBudget: parsed.tokenBudget,
      tokenTotal: readGoalTokenTotal(),
    },
  )
  setGoal(goal)
  const budget =
    goal.tokenBudget !== undefined
      ? `\nToken budget: ${formatTokens(goal.tokenBudget)}`
      : ''
  onDone(`Goal set: ${goal.description}\n${completionLine(goal)}${budget}`, {
    display: 'system',
    shouldQuery: true,
    metaMessages: [buildGoalStartInstruction(goal)],
  })
}

function applyEdit(
  goalId: string,
  text: string,
  onDone: LocalJSXCommandOnDone,
): void {
  const parsed = parseGoalDescription(text)
  if (!parsed.ok) {
    onDone(parsed.error, { display: 'system' })
    return
  }
  const latest = getGoal()
  if (!latest || latest.id !== goalId || latest.status === 'achieved') {
    onDone('The goal changed while you were editing it. Run /goal edit again.', {
      display: 'system',
    })
    return
  }
  if (parsed.description === latest.description) {
    onDone('Goal unchanged.', { display: 'system' })
    return
  }
  const edited = editGoalDescription(latest, parsed.description)
  setGoal(edited)
  if (edited.status === 'active') {
    onDone(`Goal changed: ${edited.description}`, {
      display: 'system',
      shouldQuery: true,
      metaMessages: [buildGoalChangedInstruction(edited)],
    })
    return
  }
  onDone(
    `Goal changed: ${edited.description}\nIt is still paused: /goal resume continues it.`,
    { display: 'system' },
  )
}

export const call = async (
  onDone: LocalJSXCommandOnDone,
  _context: ToolUseContext & LocalJSXCommandContext,
  args: string,
): Promise<React.ReactNode> => {
  const raw = (args ?? '').trim()
  const action = raw.toLowerCase()
  const currentGoal = getGoal()

  if (!raw || action === 'status') {
    onDone(formatStatus(currentGoal), { display: 'system' })
    return null
  }

  if (CLEAR_ALIASES.has(action)) {
    setGoal(null)
    onDone('Goal cleared.', { display: 'system' })
    return null
  }

  if (action === 'pause') {
    if (!currentGoal || currentGoal.status !== 'active') {
      onDone('No active goal to pause.', { display: 'system' })
      return null
    }
    setGoal(pauseGoal(accountGoalUsage(currentGoal, readGoalTokenTotal())))
    onDone('Goal paused.', { display: 'system' })
    return null
  }

  if (action === 'resume') {
    if (!currentGoal || currentGoal.status !== 'paused') {
      onDone('No paused goal to resume.', { display: 'system' })
      return null
    }
    const resumed = resumeGoal(currentGoal, nowIso(), {
      tokenTotal: readGoalTokenTotal(),
    })
    setGoal(resumed)
    onDone('Goal resumed.', {
      display: 'system',
      shouldQuery: true,
      metaMessages: [buildGoalStartInstruction(resumed)],
    })
    return null
  }

  // Only the bare word: "/goal edit the docs" is a new goal, as it always was.
  if (action === 'edit') {
    if (!currentGoal || currentGoal.status === 'achieved') {
      onDone('No unfinished goal to edit. Set one with /goal <description>.', {
        display: 'system',
      })
      return null
    }
    const goalId = currentGoal.id
    return React.createElement(EditGoalDialog, {
      description: currentGoal.description,
      onSubmit: (text: string) => applyEdit(goalId, text, onDone),
      onCancel: () => onDone('Goal unchanged.', { display: 'system' }),
    })
  }

  const parsed = parseGoalArgs(raw)
  if (!parsed.ok) {
    onDone(parsed.error, { display: 'system' })
    return null
  }

  // A goal that is still running or paused is work in progress: ask first.
  if (currentGoal && currentGoal.status !== 'achieved') {
    return React.createElement(ReplaceGoalDialog, {
      current: currentGoal.description,
      next: parsed.description,
      onReplace: () => startGoal(parsed, onDone),
      onCancel: () => onDone('Kept the current goal.', { display: 'system' }),
    })
  }

  startGoal(parsed, onDone)
  return null
}
