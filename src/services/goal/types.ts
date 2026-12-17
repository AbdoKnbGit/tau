// Objective goal loop (/goal). A goal is "done" iff a user-supplied check
// command exits 0 — no model judges completion, so there is no evaluator model
// call, no cache perturbation, and no provider-capability dependency. The loop
// runs the check after each main-thread turn and either stops (pass) or injects
// an append-only continuation nudge (fail), bounded by maxTurns.

export type GoalStatus = 'active' | 'paused' | 'achieved'

export type GoalState = {
  id: string
  // The session this goal belongs to. A goal never follows /clear or /resume
  // into another conversation: the store drops it when the session changes.
  sessionId?: string
  // Human description of what "done" means (shown to the model + in status).
  description: string
  // Shell command whose exit code is the completion oracle (exit 0 = achieved).
  // Optional: when absent, the goal runs in self-report mode where the model
  // signals completion with a marker line and the turn limit is the backstop.
  checkCommand?: string
  // Self-report mode only: verify the model's completion claim with a forked
  // judge before accepting it. Costs one fork per CLAIM (not per turn), and
  // fails open — an unavailable or unparseable verdict honors the claim.
  judge?: boolean
  status: GoalStatus
  // Number of completed continuation cycles. Bounded by maxTurns.
  turnCount: number
  maxTurns: number
  // Optional limit on the tokens this run of the goal may spend: uncached
  // input, cache writes and output, counted locally from the usage every
  // response reports. /goal resume starts a fresh run.
  tokenBudget?: number
  // Tokens spent while the goal was active, over its whole life.
  tokensUsed: number
  // tokensUsed when the current run started (set again by /goal resume).
  runTokensStart: number
  // The session's running token total at the last count. Unset while the goal
  // is not active, so tokens spent outside the goal are never charged to it.
  tokenBaseline?: number
  // Wall time spent active, over the goal's whole life, plus the open stretch.
  timeUsedMs: number
  activeSince?: number
  // Consecutive goal turns that produced nothing: no tool call and no text.
  emptyReplies: number
  // The budget wrap-up message went out in this run.
  budgetWrapUpSent?: boolean
  createdAt: string
  updatedAt: string
  // Terminal assistant uuid last evaluated — dedups re-entry on the same turn.
  lastCheckedUuid?: string
  // Tail of the most recent failing check output (fed into the next nudge).
  lastCheckOutput?: string
  // Why the judge rejected the most recent completion claim (fed into the next
  // nudge, so the model gets the specific unmet requirement rather than a
  // generic "keep going").
  lastJudgeFeedback?: string
  achievedAt?: string
  pausedAt?: string
  pausedReason?: string
}

export type GoalCheckResult = {
  passed: boolean
  exitCode: number | null
  output: string
  timedOut: boolean
  // The run was cancelled (Esc) before it finished: no verdict.
  aborted?: boolean
  // The command could not be started at all (no shell, missing directory):
  // no verdict, and more turns would not help.
  error?: string
}
