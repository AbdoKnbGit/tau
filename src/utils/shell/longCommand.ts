/**
 * How a command too long for one command-line argument reaches bash or zsh.
 *
 * Bash builds for Windows (Git Bash, MSYS2, Cygwin) cut every argument a
 * Windows program hands them after 8,186 characters (Git for Windows 2.55,
 * through its bin\bash.exe launcher and usr\bin\bash.exe alike). `bash -c`
 * then ran only the start of a longer command, which usually failed with
 * "unexpected EOF" but exited 0 when the cut left the quoting balanced, and
 * the Bash syntax pre-check judged the cut copy. POSIX systems cut nothing
 * there, and both forms run the same command, so these rules need no
 * platform check.
 *
 * Import-free on purpose, so it can be tested directly with `bun test`.
 */

/**
 * The longest command handed over as an argument: half the cut above, as a
 * margin for other Cygwin-based builds. A JavaScript string's length counts
 * a character outside the BMP twice, so it never undercounts what the cut
 * counts.
 */
export const MAX_SHELL_ARGUMENT_LENGTH = 4_096

/** Carries a longer command to the shell. */
export const SHELL_COMMAND_ENV_VAR = 'TAU_SHELL_COMMAND'

/**
 * The `-c` script that runs the command in SHELL_COMMAND_ENV_VAR. It drops
 * the variable before the command runs, so nothing the command starts
 * inherits it, and fails loudly if the variable never arrived. POSIX syntax,
 * read the same way by bash and zsh; the command keeps its line numbers.
 */
export const SHELL_COMMAND_FROM_ENV = `: "\${${SHELL_COMMAND_ENV_VAR}?Tau could not pass the command to the shell}"; eval "unset ${SHELL_COMMAND_ENV_VAR}; \$${SHELL_COMMAND_ENV_VAR}"`

/**
 * How `<shell> -c` receives `command`: as its argument, or, past
 * MAX_SHELL_ARGUMENT_LENGTH, in the environment, which carries it whole or
 * not at all.
 */
export function shellCommandTransport(command: string): {
  args: string[]
  env: Record<string, string>
} {
  if (command.length <= MAX_SHELL_ARGUMENT_LENGTH) {
    return { args: ['-c', command], env: {} }
  }
  return {
    args: ['-c', SHELL_COMMAND_FROM_ENV],
    env: { [SHELL_COMMAND_ENV_VAR]: command },
  }
}
