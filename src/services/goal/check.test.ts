/**
 * The /goal check command runs like a Bash tool call: the same POSIX shell on
 * every platform (Git Bash on Windows, not cmd.exe), a timeout or cancel that
 * ends the whole process tree and returns at once, and the failing tail of
 * the output.
 *
 * Run via: bun run src/services/goal/check.test.ts
 */

import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// Task output lands in a throwaway config, never ~/.claude.
const configDir = mkdtempSync(join(tmpdir(), 'tau-goal-check-config-'))
process.env.CLAUDE_CONFIG_DIR = configDir
// No shell snapshot: a file where its folder would go makes it fail at once.
// Building one can outlast its 10 s limit on Windows, and the timeout then
// leaves Git Bash running after this test has exited.
writeFileSync(join(configDir, 'shell-snapshots'), '')
const workDir = mkdtempSync(join(tmpdir(), 'tau-goal-check-cwd-'))

const { runGoalCheck } = await import('./check.js')
const { getCwd } = await import('../../utils/cwd.js')

let passed = 0
let failed = 0

async function test(name: string, fn: () => Promise<void>): Promise<void> {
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

// A process that would run for 20 s if nothing stopped it.
const HANG = `node -e "setTimeout(() => {}, 20000)"`

await test('exit 0 passes, any other exit code fails and is reported', async () => {
  const ok = await runGoalCheck('exit 0', workDir, 30_000)
  assertEqual(ok.passed, true)
  assertEqual(ok.exitCode, 0)
  const bad = await runGoalCheck('exit 3', workDir, 30_000)
  assertEqual(bad.passed, false)
  assertEqual(bad.exitCode, 3)
  assertEqual(bad.timedOut, false)
})

await test('POSIX shell syntax works on every platform', async () => {
  const devNull = await runGoalCheck(
    'node -e "process.exit(0)" >/dev/null',
    workDir,
    30_000,
  )
  assertEqual(devNull.passed, true, `>/dev/null: ${devNull.output}`)
  const negated = await runGoalCheck('! node -e "process.exit(1)"', workDir, 30_000)
  assertEqual(negated.passed, true, `!: ${negated.output}`)
  const sequence = await runGoalCheck('echo ok; exit 0', workDir, 30_000)
  assertEqual(sequence.passed, true)
  assertEqual(sequence.output, 'ok', `; is a separator: ${sequence.output}`)
})

await test('a timeout ends a hanging check at once, not when it exits', async () => {
  const started = Date.now()
  const result = await runGoalCheck(HANG, workDir, 1_500)
  const took = Date.now() - started
  assert(took < 10_000, `took ${took} ms for a 1.5 s timeout`)
  assertEqual(result.timedOut, true)
  assertEqual(result.passed, false)
  assertEqual(result.exitCode, null)
})

await test('a child that outlives the shell does not hold the check open', async () => {
  // The grandchild keeps the shell's output open for 20 s.
  const command = `node -e "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit' }); setTimeout(() => {}, 20000)"`
  const started = Date.now()
  const result = await runGoalCheck(command, workDir, 1_500)
  const took = Date.now() - started
  assert(took < 10_000, `took ${took} ms`)
  assertEqual(result.timedOut, true)
})

await test('cancel (Esc) ends a running check at once', async () => {
  const controller = new AbortController()
  const started = Date.now()
  setTimeout(() => controller.abort('user-cancel'), 500)
  const result = await runGoalCheck(HANG, workDir, 60_000, controller.signal)
  const took = Date.now() - started
  assert(took < 10_000, `took ${took} ms`)
  assertEqual(result.aborted, true)
  assertEqual(result.passed, false)
  assertEqual(result.timedOut, false)
})

await test('an "interrupt" cancel also ends it (a check is never kept running)', async () => {
  const controller = new AbortController()
  setTimeout(() => controller.abort('interrupt'), 500)
  const started = Date.now()
  const result = await runGoalCheck(HANG, workDir, 60_000, controller.signal)
  assert(Date.now() - started < 10_000, 'took too long')
  assertEqual(result.aborted, true)
})

await test('an already-cancelled check does not start', async () => {
  const controller = new AbortController()
  controller.abort('user-cancel')
  const result = await runGoalCheck('exit 0', workDir, 30_000, controller.signal)
  assertEqual(result.aborted, true)
  assertEqual(result.passed, false)
})

await test('output keeps the tail, bounded', async () => {
  const result = await runGoalCheck(
    `node -e "process.stdout.write('a'.repeat(9000) + 'END'); process.exit(1)"`,
    workDir,
    30_000,
  )
  assert(result.output.endsWith('END'), result.output.slice(-40))
  assert(result.output.length <= 4_100, `length ${result.output.length}`)
  assert(result.output.startsWith('…[truncated]'), result.output.slice(0, 20))
})

await test('output too big to read inline still yields its tail', async () => {
  const result = await runGoalCheck(
    `node -e "process.stdout.write('x'.repeat(300000) + 'TAIL-MARK'); process.exit(1)"`,
    workDir,
    30_000,
  )
  assert(result.output.endsWith('TAIL-MARK'), result.output.slice(-40))
  assert(result.output.length <= 4_100, `length ${result.output.length}`)
})

await test('the check runs in its directory and never moves the session cwd', async () => {
  writeFileSync(join(workDir, 'marker.txt'), 'here')
  const before = getCwd()
  const result = await runGoalCheck('test -f marker.txt && cd / && exit 0', workDir, 30_000)
  assertEqual(result.passed, true, result.output)
  assertEqual(getCwd(), before)
})

await test('a missing directory is an error, not a failed check', async () => {
  const result = await runGoalCheck('exit 0', join(workDir, 'no-such-dir'), 30_000)
  assertEqual(result.passed, false)
  assert(result.error, `expected an error, got ${JSON.stringify(result)}`)
})

rmSync(workDir, { recursive: true, force: true })
rmSync(configDir, { recursive: true, force: true })

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
