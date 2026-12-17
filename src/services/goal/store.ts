import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'

import {
  getOriginalCwd,
  getSessionId,
  getSessionProjectDir,
} from '../../bootstrap/state.js'
import { logForDebugging } from '../../utils/debug.js'
import { getProjectDir } from '../../utils/sessionStoragePortable.js'
import type { GoalState } from './types.js'

// Session-scoped source of truth for the goal.
//
// This is a module-level singleton rather than React app state on purpose:
// app-state writes made deep inside the query loop (where the goal check runs)
// do not reliably propagate back to the REPL command context, so a goal paused
// by the loop looked "cleared" to a later `/goal resume`. Subagents never touch
// it.
//
// A goal belongs to one session. /clear and /resume change the session id, and
// the goal of the session being left is not visible in the next one. Each
// change is also written to <project>/<session>/goal.json next to the
// transcript, so resuming the session later brings its goal back, paused.

export const GOAL_FILE_NAME = 'goal.json'

export type GoalPersistence = {
  read(sessionId: string): unknown
  write(sessionId: string, goal: GoalState | null): void
}

function goalFilePath(sessionId: string): string {
  const projectDir = getSessionProjectDir() ?? getProjectDir(getOriginalCwd())
  return join(projectDir, sessionId, GOAL_FILE_NAME)
}

const filePersistence: GoalPersistence = {
  read(sessionId) {
    try {
      return JSON.parse(readFileSync(goalFilePath(sessionId), 'utf8'))
    } catch {
      return null
    }
  },
  write(sessionId, goal) {
    const path = goalFilePath(sessionId)
    try {
      if (!goal) {
        rmSync(path, { force: true })
        return
      }
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify(goal), 'utf8')
    } catch (error) {
      // Saving is best effort: a failed write costs the resume, never the turn.
      logForDebugging(
        `Goal: could not save ${path}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  },
}

let persistence: GoalPersistence = filePersistence
let currentGoal: GoalState | null = null
// The session whose saved goal was already looked up.
let loadedSessionId: string | undefined
// Shown once after a resumed session brings back an unfinished goal.
let restoreNotice: string | null = null

const STATUSES = new Set(['active', 'paused', 'achieved'])

/** A saved goal, checked field by field; anything malformed is dropped. */
function readSavedGoal(raw: unknown, sessionId: string): GoalState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const goal = raw as Partial<GoalState>
  const isCount = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0
  if (
    typeof goal.id !== 'string' ||
    typeof goal.description !== 'string' ||
    !goal.description.trim() ||
    !STATUSES.has(goal.status as string) ||
    !isCount(goal.turnCount) ||
    !isCount(goal.maxTurns) ||
    typeof goal.createdAt !== 'string' ||
    typeof goal.updatedAt !== 'string' ||
    (goal.checkCommand !== undefined && typeof goal.checkCommand !== 'string') ||
    (goal.tokenBudget !== undefined && !isCount(goal.tokenBudget))
  ) {
    return null
  }
  const tokensUsed = isCount(goal.tokensUsed) ? goal.tokensUsed! : 0
  const restored: GoalState = {
    ...(goal as GoalState),
    sessionId,
    tokensUsed,
    runTokensStart: isCount(goal.runTokensStart)
      ? Math.min(goal.runTokensStart!, tokensUsed)
      : 0,
    timeUsedMs: isCount(goal.timeUsedMs) ? goal.timeUsedMs! : 0,
    emptyReplies: isCount(goal.emptyReplies) ? goal.emptyReplies! : 0,
    // Counting restarts only when the goal is resumed.
    tokenBaseline: undefined,
    activeSince: undefined,
  }
  if (restored.status !== 'active') return restored
  // The process that ran it is gone: nothing continues on its own after a
  // resume. Its last open stretch is not counted, since its end is unknown.
  return {
    ...restored,
    status: 'paused',
    pausedAt: new Date().toISOString(),
    pausedReason:
      'the session was closed while the goal was running. Run /goal resume to continue.',
  }
}

export function getGoal(): GoalState | null {
  const sessionId = getSessionId()
  if (currentGoal && currentGoal.sessionId !== sessionId) {
    currentGoal = null
  }
  if (!currentGoal && loadedSessionId !== sessionId) {
    loadedSessionId = sessionId
    restoreNotice = null
    currentGoal = readSavedGoal(persistence.read(sessionId), sessionId)
    if (currentGoal?.status === 'paused') {
      restoreNotice = `This session has a paused goal: ${currentGoal.description}\nRun /goal resume to continue it, or /goal clear to drop it.`
    }
  }
  return currentGoal
}

export function setGoal(goal: GoalState | null): void {
  const sessionId = getSessionId()
  loadedSessionId = sessionId
  restoreNotice = null
  currentGoal = goal ? { ...goal, sessionId } : null
  persistence.write(sessionId, currentGoal)
}

/**
 * The one-time notice for a goal that came back with a resumed session, or
 * null. Reading it clears it.
 */
export function takeGoalRestoreNotice(): string | null {
  getGoal()
  const notice = restoreNotice
  restoreNotice = null
  return notice
}

export function setGoalPersistenceForTesting(
  replacement: GoalPersistence | null,
): void {
  persistence = replacement ?? filePersistence
  currentGoal = null
  loadedSessionId = undefined
  restoreNotice = null
}
