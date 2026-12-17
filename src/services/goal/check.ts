import { unlink } from 'fs/promises'

import { tailFile } from '../../utils/fsOperations.js'
import type { ShellCommand } from '../../utils/ShellCommand.js'
import { exec } from '../../utils/Shell.js'
import type { GoalCheckResult } from './types.js'

// Cap on captured output. The failing tail (errors, failed assertions) is the
// useful part and also what we feed back into the model nudge, so we keep the
// TAIL, not the head. 4k chars ≈ 1k tokens — enough signal, bounded context.
const MAX_OUTPUT_CHARS = 4_000

// Hard ceiling so a hanging check (watch mode, prompt, infinite loop) can never
// stall the query loop. A timed-out check is treated as inconclusive and pauses
// the goal rather than looping.
export const DEFAULT_CHECK_TIMEOUT_MS = 120_000

function tail(text: string, max: number): string {
  if (text.length <= max) return text
  let start = text.length - max
  // Never start inside a surrogate pair.
  const code = text.charCodeAt(start)
  if (code >= 0xdc00 && code <= 0xdfff) start++
  return '…[truncated]\n' + text.slice(start)
}

async function readOutputFileTail(path: string): Promise<string> {
  try {
    // Bytes, not characters: 4 bytes per character covers any UTF-8 text.
    const { content } = await tailFile(path, MAX_OUTPUT_CHARS * 4)
    // A cut through a multi-byte character decodes as U+FFFD.
    return content.replace(/^\uFFFD+/, '')
  } catch {
    return ''
  } finally {
    void unlink(path).catch(() => {})
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Runs the goal's check command and reports pass/fail by exit code.
 *
 * The check runs exactly like a Bash tool call: the same shell (Git Bash on
 * Windows, not cmd.exe), the same environment and shell snapshot, and the same
 * process handling. On timeout or cancel the whole process tree is killed, and
 * the result arrives when the shell exits, even if a child it started still
 * holds the output open.
 *
 * Never touches the conversation or the model, so it has zero cache impact.
 * Always resolves (never rejects): a command that cannot start comes back with
 * `error` set, which pauses the goal instead of counting as a failed check.
 */
export async function runGoalCheck(
  command: string,
  cwd: string,
  timeoutMs: number = DEFAULT_CHECK_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<GoalCheckResult> {
  if (signal?.aborted) {
    return { passed: false, exitCode: null, output: '', timedOut: false, aborted: true }
  }
  // The check gets its own controller. The shell runner keeps a command alive
  // on an 'interrupt' abort (so a tool call can move to the background), but a
  // check must stop on any cancel.
  const controller = new AbortController()
  const forward = () => controller.abort('goal-check-cancelled')
  signal?.addEventListener('abort', forward, { once: true })

  let shellCommand: ShellCommand | undefined
  try {
    shellCommand = await exec(command, controller.signal, 'bash', {
      timeout: timeoutMs,
      // A per-run directory: the session's working directory never moves.
      workdir: cwd,
      preventCwdChanges: true,
    })
    const result = await shellCommand.result
    if (result.preSpawnError) {
      return {
        passed: false,
        exitCode: null,
        output: '',
        timedOut: false,
        error: result.preSpawnError,
      }
    }
    const timedOut = shellCommand.timedOut === true
    const aborted = !timedOut && controller.signal.aborted
    const stdout = result.outputFilePath
      ? await readOutputFileTail(result.outputFilePath)
      : result.stdout
    // stderr holds the runner's own notes, such as "Command timed out after 2m".
    const output = [stdout.trim(), result.stderr.trim()]
      .filter(Boolean)
      .join('\n')
    return {
      passed: !timedOut && !aborted && result.code === 0,
      exitCode: timedOut || aborted ? null : result.code,
      output: tail(output, MAX_OUTPUT_CHARS),
      timedOut,
      ...(aborted ? { aborted: true } : {}),
    }
  } catch (error) {
    return {
      passed: false,
      exitCode: null,
      output: '',
      timedOut: false,
      error: errorText(error),
    }
  } finally {
    signal?.removeEventListener('abort', forward)
    shellCommand?.cleanup()
  }
}
