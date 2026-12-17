/**
 * Turn-end goal decisions: continue, achieve and every pause (blocked, turn
 * limit, token budget, empty replies, turn errors, Esc), plus the store's
 * session scoping and resume.
 *
 * Run via: bun run src/services/goal/controller.test.ts
 */

import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const configDir = mkdtempSync(join(tmpdir(), 'tau-goal-controller-config-'))
process.env.CLAUDE_CONFIG_DIR = configDir
// No shell snapshot: a file where its folder would go makes it fail at once.
// Building one can outlast its 10 s limit on Windows, and the timeout then
// leaves Git Bash running after this test has exited.
writeFileSync(join(configDir, 'shell-snapshots'), '')

const bootstrap = await import('../../bootstrap/state.js')
const store = await import('./store.js')
const controller = await import('./controller.js')
const state = await import('./state.js')
const { GOAL_BLOCKED_MARKER, GOAL_COMPLETE_MARKER } = await import(
  './instructions.js'
)
import type { GoalState } from './types.js'

let passed = 0
let failed = 0

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn()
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
    throw new Error(
      msg ?? `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    )
  }
}

// In-memory saved goals, keyed by session.
const saved = new Map<string, GoalState | null>()
let writes = 0
store.setGoalPersistenceForTesting({
  read: sessionId => saved.get(sessionId) ?? null,
  write: (sessionId, goal) => {
    writes++
    saved.set(sessionId, goal ? JSON.parse(JSON.stringify(goal)) : null)
  },
})

// The session's running token total, as the cost tracker would report it.
function setTokenTotal(total: number): void {
  bootstrap.addToTotalCostState(
    0,
    {
      inputTokens: total,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      webSearchRequests: 0,
      costUSD: 0,
      contextWindow: 0,
      maxOutputTokens: 0,
    } as any,
    'goal-test-model',
  )
}

function ctx(options: { agentId?: string; aborted?: boolean } = {}): any {
  const abortController = new AbortController()
  if (options.aborted) abortController.abort('user-cancel')
  return { agentId: options.agentId, abortController }
}

let uuidCounter = 0
function reply(text: string) {
  return { uuid: `assistant-${++uuidCounter}`, text }
}

function startGoal(
  options: { check?: string; budget?: number; maxTurns?: number } = {},
): GoalState {
  const goal = state.createGoalState(
    'make it work',
    options.check,
    false,
    state.nowIso(),
    options.maxTurns ?? state.DEFAULT_GOAL_MAX_TURNS,
    {
      sessionId: bootstrap.getSessionId(),
      tokenBudget: options.budget,
      tokenTotal: controller.readGoalTokenTotal(),
    },
  )
  store.setGoal(goal)
  return goal
}

const workDir = mkdtempSync(join(tmpdir(), 'tau-goal-controller-cwd-'))
bootstrap.setOriginalCwd(workDir)
setTokenTotal(0)

await test('no marker: continue with a nudge, one turn spent', async () => {
  startGoal()
  const decision = await controller.evaluateGoalTurn(ctx(), reply('working on it'), {
    ranTools: true,
  })
  assertEqual(decision.kind, 'continue')
  if (decision.kind !== 'continue') return
  assert(decision.continuationText.includes('Goal: make it work'))
  assertEqual(store.getGoal()?.turnCount, 1)
  assertEqual(decision.systemText, 'Goal not complete (turn 1/15); continuing.')
})

await test('the same turn is never evaluated twice', async () => {
  startGoal()
  const terminal = reply('working')
  await controller.evaluateGoalTurn(ctx(), terminal, { ranTools: true })
  const again = await controller.evaluateGoalTurn(ctx(), terminal, { ranTools: true })
  assertEqual(again.kind, 'inactive')
  assertEqual(store.getGoal()?.turnCount, 1)
})

await test('completion marker: achieved, with usage in the notice', async () => {
  startGoal()
  setTokenTotal(12_345)
  const decision = await controller.evaluateGoalTurn(
    ctx(),
    reply(`all done\n${GOAL_COMPLETE_MARKER}`),
    { ranTools: true },
  )
  assertEqual(decision.kind, 'achieved')
  if (decision.kind !== 'achieved') return
  assert(decision.systemText.startsWith('Goal achieved: make it work ('))
  assert(decision.systemText.includes('12.3k tokens'), decision.systemText)
  assertEqual(store.getGoal()?.status, 'achieved')
  assertEqual(store.getGoal()?.tokensUsed, 12_345)
})

await test('blocked marker pauses in self-report mode', async () => {
  startGoal()
  const decision = await controller.evaluateGoalTurn(
    ctx(),
    reply(`need a key\n${GOAL_BLOCKED_MARKER}`),
    { ranTools: false },
  )
  assertEqual(decision.kind, 'paused')
  assertEqual(store.getGoal()?.status, 'paused')
})

await test('subagents, cancelled turns and missing replies are no-ops', async () => {
  startGoal()
  assertEqual((await controller.evaluateGoalTurn(ctx({ agentId: 'a1' }), reply('x'))).kind, 'inactive')
  assertEqual((await controller.evaluateGoalTurn(ctx({ aborted: true }), reply('x'))).kind, 'inactive')
  assertEqual((await controller.evaluateGoalTurn(ctx(), undefined)).kind, 'inactive')
  assertEqual(store.getGoal()?.turnCount, 0)
  assertEqual(store.getGoal()?.status, 'active')
})

await test('three empty replies in a row pause the goal', async () => {
  startGoal()
  const first = await controller.evaluateGoalTurn(ctx(), reply('  '), { ranTools: false })
  assertEqual(first.kind, 'continue')
  const second = await controller.evaluateGoalTurn(ctx(), reply(''), { ranTools: false })
  assertEqual(second.kind, 'continue')
  const third = await controller.evaluateGoalTurn(ctx(), reply(''), { ranTools: false })
  assertEqual(third.kind, 'paused')
  if (third.kind !== 'paused') return
  assert(third.systemText.includes('3 empty replies'), third.systemText)
})

await test('a turn that ran tools or wrote text is not empty', async () => {
  startGoal()
  await controller.evaluateGoalTurn(ctx(), reply(''), { ranTools: false })
  await controller.evaluateGoalTurn(ctx(), reply(''), { ranTools: false })
  await controller.evaluateGoalTurn(ctx(), reply(''), { ranTools: true })
  assertEqual(store.getGoal()?.emptyReplies, 0)
  await controller.evaluateGoalTurn(ctx(), reply(''), { ranTools: false })
  await controller.evaluateGoalTurn(ctx(), reply('some text'), { ranTools: false })
  assertEqual(store.getGoal()?.emptyReplies, 0)
  assertEqual(store.getGoal()?.status, 'active')
  // Unknown (no flag passed): never counted as empty.
  await controller.evaluateGoalTurn(ctx(), reply(''))
  assertEqual(store.getGoal()?.emptyReplies, 0)
})

await test('the turn limit still pauses the goal', async () => {
  startGoal({ maxTurns: 2 })
  assertEqual((await controller.evaluateGoalTurn(ctx(), reply('a'), { ranTools: true })).kind, 'continue')
  const second = await controller.evaluateGoalTurn(ctx(), reply('b'), { ranTools: true })
  assertEqual(second.kind, 'paused')
  if (second.kind !== 'paused') return
  assert(second.systemText.includes('maximum of 2 turns'), second.systemText)
})

await test('token budget: one wrap-up message, then the turn end pauses', async () => {
  setTokenTotal(100_000)
  startGoal({ budget: 1_000 })
  setTokenTotal(100_500)
  assertEqual(controller.takeGoalBudgetWrapUp(ctx()), null, 'under budget')
  setTokenTotal(101_200)
  const wrapUp = controller.takeGoalBudgetWrapUp(ctx())
  assert(wrapUp?.includes('token budget for the goal is used up'), String(wrapUp))
  assertEqual(controller.takeGoalBudgetWrapUp(ctx()), null, 'only once per run')
  assertEqual(controller.takeGoalBudgetWrapUp(ctx({ agentId: 'a1' })), null)
  const decision = await controller.evaluateGoalTurn(ctx(), reply('summary'), { ranTools: true })
  assertEqual(decision.kind, 'paused')
  if (decision.kind !== 'paused') return
  assert(decision.systemText.includes('token budget is used up'), decision.systemText)
  assertEqual(store.getGoal()?.tokensUsed, 1_200)
})

await test('a completion claim in the last budgeted turn still counts', async () => {
  setTokenTotal(0)
  startGoal({ budget: 1_000 })
  setTokenTotal(5_000)
  const decision = await controller.evaluateGoalTurn(
    ctx(),
    reply(`done\n${GOAL_COMPLETE_MARKER}`),
    { ranTools: true },
  )
  assertEqual(decision.kind, 'achieved')
})

await test('nothing is saved by the budget check while under budget', async () => {
  setTokenTotal(0)
  startGoal({ budget: 1_000_000 })
  const before = writes
  setTokenTotal(10)
  assertEqual(controller.takeGoalBudgetWrapUp(ctx()), null)
  assertEqual(writes, before)
})

await test('no goal: every entry point is a no-op', async () => {
  store.setGoal(null)
  const before = writes
  assertEqual(controller.takeGoalBudgetWrapUp(ctx()), null)
  assertEqual(controller.pauseGoalAfterTurnError(ctx(), 'an API error'), null)
  assertEqual(controller.pauseGoalForUserInterrupt(), null)
  assertEqual((await controller.evaluateGoalTurn(ctx(), reply('x'))).kind, 'inactive')
  assertEqual(writes, before)
})

await test('a turn error pauses a running goal; cancelled turns and subagents do not', async () => {
  startGoal()
  assertEqual(controller.pauseGoalAfterTurnError(ctx({ aborted: true }), 'an API error'), null)
  assertEqual(controller.pauseGoalAfterTurnError(ctx({ agentId: 'a1' }), 'an API error'), null)
  assertEqual(store.getGoal()?.status, 'active')
  const notice = controller.pauseGoalAfterTurnError(ctx(), 'an API error')
  assert(notice?.includes('the turn ended with an API error'), String(notice))
  assertEqual(store.getGoal()?.status, 'paused')
  assertEqual(controller.pauseGoalAfterTurnError(ctx(), 'an API error'), null)
})

await test('Esc pauses a running goal once', async () => {
  startGoal()
  const notice = controller.pauseGoalForUserInterrupt()
  assert(notice?.includes('you interrupted it'), String(notice))
  assertEqual(store.getGoal()?.status, 'paused')
  assertEqual(controller.pauseGoalForUserInterrupt(), null)
})

await test('check mode: exit 0 achieves the goal', async () => {
  startGoal({ check: 'exit 0' })
  const decision = await controller.evaluateGoalTurn(ctx(), reply('try'), { ranTools: true })
  assertEqual(decision.kind, 'achieved')
})

await test('check mode: a failing check continues with its output', async () => {
  startGoal({ check: 'echo still-red; exit 1' })
  const decision = await controller.evaluateGoalTurn(ctx(), reply('try'), { ranTools: true })
  assertEqual(decision.kind, 'continue')
  if (decision.kind !== 'continue') return
  assert(decision.continuationText.includes('still-red'), decision.continuationText)
})

await test('check mode: the blocked marker pauses when the check fails', async () => {
  startGoal({ check: 'exit 1' })
  const decision = await controller.evaluateGoalTurn(
    ctx(),
    reply(`cannot reach the server\n${GOAL_BLOCKED_MARKER}`),
    { ranTools: true },
  )
  assertEqual(decision.kind, 'paused')
  if (decision.kind !== 'paused') return
  assert(decision.systemText.includes('blocked'), decision.systemText)
})

await test('check mode: a passing check wins over the blocked marker', async () => {
  startGoal({ check: 'exit 0' })
  const decision = await controller.evaluateGoalTurn(
    ctx(),
    reply(`hmm\n${GOAL_BLOCKED_MARKER}`),
    { ranTools: true },
  )
  assertEqual(decision.kind, 'achieved')
})

await test('check mode: Esc during the check leaves the paused goal alone', async () => {
  startGoal({ check: 'sleep 20' })
  const context = ctx()
  const pending = controller.evaluateGoalTurn(context, reply('try'), { ranTools: true })
  await new Promise(resolve => setTimeout(resolve, 400))
  controller.pauseGoalForUserInterrupt()
  context.abortController.abort('user-cancel')
  const started = Date.now()
  const decision = await pending
  assert(Date.now() - started < 10_000, 'the check did not stop')
  assertEqual(decision.kind, 'inactive')
  assertEqual(store.getGoal()?.status, 'paused')
  assert(store.getGoal()?.pausedReason?.includes('interrupted'))
})

await test('check mode: a goal replaced during the check is not overwritten', async () => {
  startGoal({ check: 'sleep 1; exit 1' })
  const pending = controller.evaluateGoalTurn(ctx(), reply('try'), { ranTools: true })
  await new Promise(resolve => setTimeout(resolve, 200))
  const replacement = startGoal()
  const decision = await pending
  assertEqual(decision.kind, 'inactive')
  assertEqual(store.getGoal()?.id, replacement.id)
  assertEqual(store.getGoal()?.turnCount, 0)
})

await test('check mode: a check that cannot start pauses instead of looping', async () => {
  startGoal({ check: 'exit 0' })
  bootstrap.setOriginalCwd(join(workDir, 'gone'))
  try {
    const decision = await controller.evaluateGoalTurn(ctx(), reply('try'), { ranTools: true })
    assertEqual(decision.kind, 'paused')
    if (decision.kind !== 'paused') return
    assert(decision.systemText.includes('could not run'), decision.systemText)
  } finally {
    bootstrap.setOriginalCwd(workDir)
  }
})

// --- store: one goal per session ---------------------------------------------

await test('/clear and /resume: a goal never shows in another session', async () => {
  const first = bootstrap.getSessionId()
  startGoal()
  bootstrap.regenerateSessionId({ setCurrentAsParent: true })
  assertEqual(store.getGoal(), null, 'the new session starts without the goal')
  assertEqual(store.takeGoalRestoreNotice(), null)
  assertEqual((await controller.evaluateGoalTurn(ctx(), reply('x'))).kind, 'inactive')
  bootstrap.switchSession(first)
  const back = store.getGoal()
  assertEqual(back?.description, 'make it work')
  // It was running when the session was left: it comes back paused.
  assertEqual(back?.status, 'paused')
  assert(back?.pausedReason?.includes('/goal resume'))
  const notice = store.takeGoalRestoreNotice()
  assert(notice?.includes('This session has a paused goal: make it work'), String(notice))
  assertEqual(store.takeGoalRestoreNotice(), null, 'the notice shows once')
})

await test('a resumed goal starts counting again from the resume', async () => {
  const goal = store.getGoal()!
  setTokenTotal(500_000)
  const resumed = state.resumeGoal(goal, state.nowIso(), {
    tokenTotal: controller.readGoalTokenTotal(),
  })
  store.setGoal(resumed)
  setTokenTotal(500_250)
  await controller.evaluateGoalTurn(ctx(), reply('x'), { ranTools: true })
  assertEqual(state.goalRunTokens(store.getGoal()!), 250)
})

await test('an achieved goal comes back as achieved, with no notice', async () => {
  const id = bootstrap.getSessionId()
  startGoal()
  await controller.evaluateGoalTurn(ctx(), reply(GOAL_COMPLETE_MARKER), { ranTools: true })
  bootstrap.regenerateSessionId()
  bootstrap.switchSession(id)
  assertEqual(store.getGoal()?.status, 'achieved')
  assertEqual(store.takeGoalRestoreNotice(), null)
})

await test('a malformed saved goal is ignored', async () => {
  bootstrap.regenerateSessionId()
  const id = bootstrap.getSessionId()
  saved.set(id, { id: 'x', description: '', status: 'weird' } as any)
  bootstrap.regenerateSessionId()
  bootstrap.switchSession(id)
  assertEqual(store.getGoal(), null)
})

await test('clearing deletes the saved goal', async () => {
  startGoal()
  const id = bootstrap.getSessionId()
  store.setGoal(null)
  assertEqual(saved.get(id), null)
})

rmSync(workDir, { recursive: true, force: true })
rmSync(configDir, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
