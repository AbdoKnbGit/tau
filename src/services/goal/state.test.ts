/**
 * Goal argument parsing and state transition checks, focused on the --judge
 * mode added on top of the check/self-report modes.
 *
 * Run via: bun run src/services/goal/state.test.ts
 */

import {
  accountGoalUsage,
  achieveGoal,
  createGoalState,
  editGoalDescription,
  formatGoalUsage,
  goalRunTokens,
  goalTimeUsedMs,
  isGoalBudgetSpent,
  parseGoalArgs,
  parseGoalDescription,
  parseTokenCount,
  recordFailedCheck,
  recordRejectedClaim,
  resumeGoal,
  pauseGoal,
} from './state.js'
import {
  buildGoalBudgetWrapUpInstruction,
  buildGoalChangedInstruction,
  buildGoalContinuationInstruction,
  buildGoalStartInstruction,
  detectGoalSignal,
  GOAL_BLOCKED_MARKER,
  GOAL_COMPLETE_MARKER,
} from './instructions.js'

let passed = 0
let failed = 0

function test(name: string, fn: () => void): void {
  try {
    fn()
    passed++
    console.log(`  ok  ${name}`)
  } catch (e: any) {
    failed++
    console.log(`  FAIL ${name}: ${e?.message ?? String(e)}`)
  }
}

function assert(cond: unknown, msg = 'assertion failed'): void {
  if (!cond) throw new Error(msg)
}

function assertEqual(actual: unknown, expected: unknown, msg?: string): void {
  if (actual !== expected) {
    throw new Error(msg ?? `expected ${String(expected)}, got ${String(actual)}`)
  }
}

// --- parsing ----------------------------------------------------------------

test('plain description still parses to self-report mode', () => {
  const parsed = parseGoalArgs('make the tests pass')
  assert(parsed.ok)
  if (!parsed.ok) return
  assertEqual(parsed.description, 'make the tests pass')
  assertEqual(parsed.checkCommand, undefined)
  assertEqual(parsed.judge, undefined)
})

test('--check still parses unchanged', () => {
  const parsed = parseGoalArgs('green build --check npm test')
  assert(parsed.ok)
  if (!parsed.ok) return
  assertEqual(parsed.description, 'green build')
  assertEqual(parsed.checkCommand, 'npm test')
})

test('trailing --judge sets the flag and leaves the description clean', () => {
  const parsed = parseGoalArgs('rewrite the README --judge')
  assert(parsed.ok)
  if (!parsed.ok) return
  assertEqual(parsed.description, 'rewrite the README')
  assertEqual(parsed.judge, true)
})

test('leading --judge works too', () => {
  const parsed = parseGoalArgs('--judge rewrite the README')
  assert(parsed.ok)
  if (!parsed.ok) return
  assertEqual(parsed.description, 'rewrite the README')
  assertEqual(parsed.judge, true)
})

test('mid-string --judge is lifted out without leaving a double space', () => {
  const parsed = parseGoalArgs('rewrite the --judge README')
  assert(parsed.ok)
  if (!parsed.ok) return
  assertEqual(parsed.description, 'rewrite the README')
  assertEqual(parsed.judge, true)
})

test('a word merely containing "judge" is not the flag', () => {
  const parsed = parseGoalArgs('improve the judgement logic')
  assert(parsed.ok)
  if (!parsed.ok) return
  assertEqual(parsed.description, 'improve the judgement logic')
  assertEqual(parsed.judge, undefined)
})

test('--judgement is not --judge', () => {
  const parsed = parseGoalArgs('ship it --judgement')
  assert(parsed.ok)
  if (!parsed.ok) return
  assertEqual(parsed.judge, undefined)
  assert(parsed.description.includes('--judgement'), parsed.description)
})

test('--judge inside a check command belongs to the command', () => {
  const parsed = parseGoalArgs('lint clean --check npm run lint -- --judge')
  assert(parsed.ok)
  if (!parsed.ok) return
  assertEqual(parsed.checkCommand, 'npm run lint -- --judge')
  assertEqual(parsed.judge, undefined)
})

test('combining --judge and --check is refused with a reason', () => {
  const parsed = parseGoalArgs('green build --judge --check npm test')
  assertEqual(parsed.ok, false)
  if (parsed.ok) return
  assert(parsed.error.includes('cannot be combined'), parsed.error)
})

test('--judge alone is not a description', () => {
  const parsed = parseGoalArgs('--judge')
  assertEqual(parsed.ok, false)
})

test('a bare --check is still a typo, not self-report', () => {
  const parsed = parseGoalArgs('do the thing --check ')
  assertEqual(parsed.ok, false)
})

// --- state ------------------------------------------------------------------

test('judge flag lands on the goal state', () => {
  const goal = createGoalState('do it', undefined, true)
  assertEqual(goal.judge, true)
})

test('a check command overrides the judge flag', () => {
  // Both set would mean paying for a verdict that cannot change the outcome.
  const goal = createGoalState('do it', 'npm test', true)
  assertEqual(goal.judge, undefined)
  assertEqual(goal.checkCommand, 'npm test')
})

test('a rejected claim spends a turn and carries the feedback', () => {
  const goal = createGoalState('do it', undefined, true)
  const next = recordRejectedClaim(goal, 'uuid-1', 'the README has no install section')
  assertEqual(next.turnCount, 1)
  assertEqual(next.lastCheckedUuid, 'uuid-1')
  assertEqual(next.lastJudgeFeedback, 'the README has no install section')
  assertEqual(next.status, 'active')
})

test('a plain failed turn clears stale judge feedback', () => {
  const rejected = recordRejectedClaim(
    createGoalState('do it', undefined, true),
    'uuid-1',
    'not done',
  )
  const next = recordFailedCheck(rejected, 'uuid-2', '')
  assertEqual(
    next.lastJudgeFeedback,
    undefined,
    'feedback from an earlier claim must not leak into a later nudge',
  )
})

test('resume clears judge feedback along with the turn budget', () => {
  const rejected = recordRejectedClaim(
    createGoalState('do it', undefined, true),
    'uuid-1',
    'not done',
  )
  const resumed = resumeGoal(pauseGoal(rejected, 'stopped'))
  assertEqual(resumed.turnCount, 0)
  assertEqual(resumed.lastJudgeFeedback, undefined)
})

// --- instructions -----------------------------------------------------------

test('start instruction warns that claims are verified', () => {
  const text = buildGoalStartInstruction(createGoalState('do it', undefined, true))
  assert(text.includes('verifier'), text)
})

test('start instruction stays quiet when there is no judge', () => {
  const text = buildGoalStartInstruction(createGoalState('do it', undefined, false))
  assert(!text.includes('verifier'), text)
})

test('continuation nudge surfaces the rejection reason', () => {
  const rejected = recordRejectedClaim(
    createGoalState('do it', undefined, true),
    'uuid-1',
    'tests still fail on Windows',
  )
  const text = buildGoalContinuationInstruction(rejected)
  assert(text.includes('rejected'), text)
  assert(text.includes('tests still fail on Windows'), text)
})

test('continuation nudge is unchanged without a rejection', () => {
  const goal = recordFailedCheck(
    createGoalState('do it', undefined, true),
    'uuid-1',
    '',
  )
  const text = buildGoalContinuationInstruction(goal)
  assert(!text.includes('rejected'), text)
})

// --- token budget: parsing --------------------------------------------------

test('--tokens takes k and m suffixes, commas and plain numbers', () => {
  assertEqual(parseTokenCount('200k'), 200_000)
  assertEqual(parseTokenCount('1.5m'), 1_500_000)
  assertEqual(parseTokenCount('200,000'), 200_000)
  assertEqual(parseTokenCount('2500'), 2_500)
  assertEqual(parseTokenCount('0'), undefined)
  assertEqual(parseTokenCount('lots'), undefined)
  assertEqual(parseTokenCount('-5k'), undefined)
})

test('--tokens lands on the parse result and leaves the description clean', () => {
  const parsed = parseGoalArgs('fix the flaky test --tokens 200k')
  assert(parsed.ok)
  if (!parsed.ok) return
  assertEqual(parsed.description, 'fix the flaky test')
  assertEqual(parsed.tokenBudget, 200_000)
})

test('--tokens=value, mid-string, works with --judge and --check', () => {
  const a = parseGoalArgs('fix --tokens=50k the test --judge')
  assert(a.ok)
  if (!a.ok) return
  assertEqual(a.description, 'fix the test')
  assertEqual(a.tokenBudget, 50_000)
  assertEqual(a.judge, true)
  const b = parseGoalArgs('green build --tokens 1m --check npm test')
  assert(b.ok)
  if (!b.ok) return
  assertEqual(b.description, 'green build')
  assertEqual(b.tokenBudget, 1_000_000)
  assertEqual(b.checkCommand, 'npm test')
})

test('--tokens inside a check command belongs to the command', () => {
  const parsed = parseGoalArgs('green --check node bench.js --tokens 5')
  assert(parsed.ok)
  if (!parsed.ok) return
  assertEqual(parsed.checkCommand, 'node bench.js --tokens 5')
  assertEqual(parsed.tokenBudget, undefined)
})

test('a goal without --tokens has no budget key at all', () => {
  const parsed = parseGoalArgs('make the tests pass')
  assert(parsed.ok)
  if (!parsed.ok) return
  assert(!('tokenBudget' in parsed), 'no tokenBudget key expected')
})

test('a bad or missing --tokens value is refused', () => {
  const missing = parseGoalArgs('fix it --tokens')
  assertEqual(missing.ok, false)
  const bad = parseGoalArgs('fix it --tokens lots')
  assertEqual(bad.ok, false)
  const twice = parseGoalArgs('fix it --tokens 1k --tokens 2k')
  assertEqual(twice.ok, false)
})

test('a word containing "tokens" is not the flag', () => {
  const parsed = parseGoalArgs('count the --tokensize calls')
  assert(parsed.ok)
  if (!parsed.ok) return
  assertEqual(parsed.tokenBudget, undefined)
  assert(parsed.description.includes('--tokensize'), parsed.description)
})

// --- token budget and time: state -------------------------------------------

function freshGoal(budget?: number, total = 1_000, nowMs = 1_000_000) {
  return createGoalState('do it', undefined, false, 'now', 15, {
    sessionId: 's1',
    tokenBudget: budget,
    tokenTotal: total,
    nowMs,
  })
}

test('usage counts only what the session spent while the goal was active', () => {
  let goal = freshGoal(10_000, 1_000)
  goal = accountGoalUsage(goal, 4_000)
  assertEqual(goal.tokensUsed, 3_000)
  goal = accountGoalUsage(goal, 4_500)
  assertEqual(goal.tokensUsed, 3_500)
  assertEqual(goalRunTokens(goal), 3_500)
  // Paused: nothing more is charged, whatever the session spends meanwhile.
  const paused = pauseGoal(goal, 'stop', 'later', 1_060_000)
  assertEqual(accountGoalUsage(paused, 99_000).tokensUsed, 3_500)
})

test('a counter reset (resumed session) charges nothing for that stretch', () => {
  let goal = freshGoal(undefined, 50_000)
  goal = accountGoalUsage(goal, 10_000)
  assertEqual(goal.tokensUsed, 0)
  goal = accountGoalUsage(goal, 12_000)
  assertEqual(goal.tokensUsed, 2_000)
})

test('the budget is spent at or above it, never without one', () => {
  let goal = freshGoal(5_000, 0)
  goal = accountGoalUsage(goal, 4_999)
  assertEqual(isGoalBudgetSpent(goal), false)
  goal = accountGoalUsage(goal, 5_000)
  assertEqual(isGoalBudgetSpent(goal), true)
  assertEqual(isGoalBudgetSpent(accountGoalUsage(freshGoal(undefined, 0), 1e9)), false)
})

test('resume starts a fresh run: turns, run tokens, wrap-up and empty count', () => {
  let goal = freshGoal(5_000, 0)
  goal = accountGoalUsage(goal, 6_000)
  goal = { ...goal, turnCount: 7, emptyReplies: 2, budgetWrapUpSent: true }
  const paused = pauseGoal(goal, 'budget', 'later', 1_120_000)
  const resumed = resumeGoal(paused, 'again', { tokenTotal: 9_000, nowMs: 2_000_000 })
  assertEqual(resumed.status, 'active')
  assertEqual(resumed.turnCount, 0)
  assertEqual(resumed.emptyReplies, 0)
  assertEqual(resumed.budgetWrapUpSent, undefined)
  assertEqual(goalRunTokens(resumed), 0)
  assertEqual(resumed.tokensUsed, 6_000, 'the whole-life total is kept')
  assertEqual(isGoalBudgetSpent(resumed), false)
  // Tokens spent while paused (6k -> 9k) are not charged after the resume.
  assertEqual(accountGoalUsage(resumed, 9_500).tokensUsed, 6_500)
})

test('time counts active stretches only', () => {
  const goal = freshGoal(undefined, 0, 1_000_000)
  assertEqual(goalTimeUsedMs(goal, 1_090_000), 90_000)
  const paused = pauseGoal(goal, 'stop', 'later', 1_120_000)
  assertEqual(goalTimeUsedMs(paused, 9_999_999), 120_000)
  const resumed = resumeGoal(paused, 'again', { tokenTotal: 0, nowMs: 5_000_000 })
  assertEqual(goalTimeUsedMs(resumed, 5_030_000), 150_000)
  const done = achieveGoal(resumed, 'uuid-9', 'done', 5_060_000)
  assertEqual(goalTimeUsedMs(done, 9_999_999), 180_000)
  assertEqual(done.activeSince, undefined)
  assertEqual(done.tokenBaseline, undefined)
})

test('usage line shows turns, tokens against the budget, and time', () => {
  let goal = freshGoal(200_000, 0, 1_000_000)
  goal = { ...accountGoalUsage(goal, 45_200), turnCount: 3 }
  const line = formatGoalUsage(goal, 1_000_000 + 12 * 60_000)
  assertEqual(line, '3/15 turns · 45.2k/200k tokens · 12m')
  const noBudget = formatGoalUsage(
    { ...accountGoalUsage(freshGoal(undefined, 0), 900), turnCount: 1 },
    1_000_000 + 5_000,
  )
  assertEqual(noBudget, '1/15 turns · 900 tokens · 5s')
})

test('edit keeps counters, budget and mode, and drops stale verdicts', () => {
  const rejected = recordRejectedClaim(
    createGoalState('old text', undefined, true, 'now', 15, { tokenBudget: 9_000 }),
    'uuid-1',
    'not done',
  )
  const edited = editGoalDescription(rejected, '  new text  ')
  assertEqual(edited.description, 'new text')
  assertEqual(edited.turnCount, 1)
  assertEqual(edited.tokenBudget, 9_000)
  assertEqual(edited.judge, true)
  assertEqual(edited.lastJudgeFeedback, undefined)
  assertEqual(edited.id, rejected.id)
})

test('goal descriptions for /goal edit follow the same rules', () => {
  assertEqual(parseGoalDescription('  "quoted text" ').ok, true)
  assertEqual(parseGoalDescription('   ').ok, false)
  assertEqual(parseGoalDescription('x'.repeat(2_001)).ok, false)
})

// --- instructions: the rules go out once, nudges stay short -----------------

test('start instruction carries the working rules; self-report adds the audit', () => {
  const self = buildGoalStartInstruction(createGoalState('do it', undefined))
  assert(self.includes('Work from evidence'), self)
  assert(self.includes('Before claiming completion'), self)
  assert(self.includes('3 turns in a row'), self)
  assert(self.includes(GOAL_COMPLETE_MARKER), self)
  const check = buildGoalStartInstruction(createGoalState('do it', 'npm test'))
  assert(check.includes('npm test'), check)
  assert(check.includes(GOAL_BLOCKED_MARKER), 'check mode can report blocked')
  assert(!check.includes(GOAL_COMPLETE_MARKER), 'check mode has no completion marker')
  assert(!check.includes('Before claiming completion'), check)
  assert(check.includes('do not edit, skip or weaken the check'), check)
})

test('budget shows in the start message and the nudge only when set', () => {
  const plain = createGoalState('do it', undefined)
  assert(!buildGoalStartInstruction(plain).includes('Token budget'))
  assert(!buildGoalContinuationInstruction(plain).includes('Token budget'))
  const budgeted = accountGoalUsage(freshGoal(200_000, 0), 45_200)
  assert(buildGoalStartInstruction(budgeted).includes('Token budget: 45.2k of 200k used.'))
  assert(buildGoalContinuationInstruction(budgeted).includes('Token budget: 45.2k of 200k used.'))
})

test('the nudge stays far shorter than the start message', () => {
  const goal = recordFailedCheck(createGoalState('do it', undefined), 'u', '')
  const start = buildGoalStartInstruction(goal)
  const nudge = buildGoalContinuationInstruction(goal)
  assert(nudge.length * 2 < start.length, `nudge ${nudge.length} vs start ${start.length}`)
})

test('wrap-up and changed-goal messages name the goal', () => {
  const goal = accountGoalUsage(freshGoal(1_000, 0), 1_200)
  const wrap = buildGoalBudgetWrapUpInstruction(goal)
  assert(wrap.includes('1.2k of 1k tokens'), wrap)
  assert(wrap.includes('Goal: do it'), wrap)
  const changed = buildGoalChangedInstruction(editGoalDescription(goal, 'new aim'))
  assert(changed.includes('Goal: new aim'), changed)
  assert(changed.includes('replaces the previous one'), changed)
})

test('only the closing line counts as a signal', () => {
  assertEqual(detectGoalSignal(`done\n${GOAL_COMPLETE_MARKER}\n`), 'complete')
  assertEqual(detectGoalSignal(`${GOAL_BLOCKED_MARKER}\nstill going`), null)
  assertEqual(detectGoalSignal(`stuck\n  ${GOAL_BLOCKED_MARKER}  `), 'blocked')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
