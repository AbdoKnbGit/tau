/**
 * Tests for how a command reaches `<shell> -c` (see longCommand.ts).
 * Run: bun run src/utils/shell/longCommand.test.ts
 *
 * The rule is pure, so it is checked on any host. Real shells run it in
 * test/bash-cwd-persistence.test.mjs, through Tau's own shell discovery.
 */

import {
  MAX_SHELL_ARGUMENT_LENGTH,
  SHELL_COMMAND_ENV_VAR,
  SHELL_COMMAND_FROM_ENV,
  shellCommandTransport,
} from './longCommand.js'

let passed = 0
let failed = 0

function test(name: string, fn: () => void): void {
  try {
    fn()
    passed++
    console.log(`  ok  ${name}`)
  } catch (e: unknown) {
    failed++
    console.log(`  FAIL ${name}: ${(e as Error)?.message ?? String(e)}`)
  }
}

function eq(actual: unknown, expected: unknown, hint: string): void {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error(`${hint}: expected ${b}, got ${a}`)
}

console.log('long shell commands:')

test('a command that fits is the -c argument, with nothing added', () => {
  const command = "printf '%s\\n' \"a b\" && echo $HOME"
  eq(shellCommandTransport(command), { args: ['-c', command], env: {} }, 'short command')
  const atLimit = 'x'.repeat(MAX_SHELL_ARGUMENT_LENGTH)
  eq(shellCommandTransport(atLimit), { args: ['-c', atLimit], env: {} }, 'command at the limit')
})

test('a longer command travels whole in the environment', () => {
  const command = `echo '${'y'.repeat(MAX_SHELL_ARGUMENT_LENGTH)}'`
  const transport = shellCommandTransport(command)
  eq(transport.args, ['-c', SHELL_COMMAND_FROM_ENV], 'runner as the -c argument')
  eq(Object.keys(transport.env), [SHELL_COMMAND_ENV_VAR], 'one variable')
  eq(transport.env[SHELL_COMMAND_ENV_VAR], command, 'the exact command')
})

test('length counts UTF-16 units, never fewer than the characters bash counts', () => {
  // 2,049 emoji: 2,049 characters for the shell, 4,098 units here.
  const emoji = String.fromCodePoint(0x1f600).repeat(MAX_SHELL_ARGUMENT_LENGTH / 2 + 1)
  eq(shellCommandTransport(emoji).args[1], SHELL_COMMAND_FROM_ENV, 'counted past the limit')
})

test('the runner fails loudly without the variable and drops it before the command', () => {
  eq(
    SHELL_COMMAND_FROM_ENV,
    ': "${TAU_SHELL_COMMAND?Tau could not pass the command to the shell}"; eval "unset TAU_SHELL_COMMAND; $TAU_SHELL_COMMAND"',
    'runner text',
  )
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
