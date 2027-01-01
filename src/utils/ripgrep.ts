import type { ChildProcess, ExecFileException } from 'child_process'
import { execFile, spawn } from 'child_process'
import { stat } from 'fs/promises'
import memoize from 'lodash-es/memoize.js'
import { homedir } from 'os'
import * as path from 'path'
import { logEvent } from 'src/services/analytics/index.js'
import { fileURLToPath } from 'url'
import { isInBundledMode } from './bundledMode.js'
import { logForDebugging } from './debug.js'
import { existsSync, readFileSync } from 'fs'
import { CACHE_PATHS } from './cachePaths.js'
import { isEnvDefinedFalsy } from './envUtils.js'
import { execFileNoThrow, execFileNoThrowWithCwd } from './execFileNoThrow.js'
import { findExecutable } from './findExecutable.js'
import { logError } from './log.js'
import { getPlatform } from './platform.js'
import { isUsableRipgrep, parseRipgrepMajorVersion } from './ripgrepBinary.js'
import { countCharInString } from './stringUtils.js'

const __filename = fileURLToPath(import.meta.url)
// we use node:path.join instead of node:url.resolve because the former doesn't encode spaces
const __dirname = path.join(
  __filename,
  process.env.NODE_ENV === 'test' ? '../../../' : '../',
)

type RipgrepConfig = {
  mode: 'system' | 'builtin' | 'embedded'
  command: string
  args: string[]
  argv0?: string
}

const getRipgrepConfig = memoize((): RipgrepConfig => {
  const userWantsSystemRipgrep = isEnvDefinedFalsy(
    process.env.USE_BUILTIN_RIPGREP,
  )

  // Try system ripgrep if user explicitly wants it
  if (userWantsSystemRipgrep) {
    const { cmd: systemPath } = findExecutable('rg', [])
    if (systemPath !== 'rg' && isUsableRipgrep(systemPath)) {
      // SECURITY: Use command name 'rg' instead of systemPath to prevent PATH hijacking
      return { mode: 'system', command: 'rg', args: [] }
    }
  }

  // In bundled (native) mode, ripgrep is statically compiled into bun-internal
  // and dispatches based on argv[0]. We spawn ourselves with argv0='rg'.
  if (isInBundledMode()) {
    return {
      mode: 'embedded',
      command: process.execPath,
      args: ['--no-config'],
      argv0: 'rg',
    }
  }

  // Both install-time and recovered binaries are selected for the host running
  // Node. WSL reports linux even when this package was installed on Windows.
  const rgRoot = path.resolve(__dirname, 'vendor', 'ripgrep')
  const command =
    process.platform === 'win32'
      ? path.resolve(rgRoot, `${process.arch}-win32`, 'rg.exe')
      : path.resolve(rgRoot, `${process.arch}-${process.platform}`, 'rg')

  const vendoredExists = existsSync(command)
  const vendoredWorks = vendoredExists && isUsableRipgrep(command)

  if (vendoredWorks) {
    return { mode: 'builtin', command, args: [] }
  }

  if (vendoredExists) {
    logForDebugging(
      `Vendored ripgrep cannot run on this host; falling back to system rg (${command})`,
    )
  }

  const recoveredCommand = path.resolve(
    CACHE_PATHS.ripgrep(),
    `${process.arch}-${process.platform}`,
    process.platform === 'win32' ? 'rg.exe' : 'rg',
  )
  if (isUsableRipgrep(recoveredCommand)) {
    return { mode: 'builtin', command: recoveredCommand, args: [] }
  }

  // Vendored binary not found (npm install without bundled vendor/) — fall back to system rg.
  // SECURITY: Use bare 'rg' so the OS resolves via PATH safely.
  return { mode: 'system', command: 'rg', args: [] }
})

export function ripgrepCommand(): {
  rgPath: string
  rgArgs: string[]
  argv0?: string
} {
  const config = getRipgrepConfig()
  return {
    rgPath: config.command,
    rgArgs: config.args,
    argv0: config.argv0,
  }
}

const MAX_BUFFER_SIZE = 20_000_000 // 20MB; large monorepos can have 200k+ files

/**
 * Check if an error is EAGAIN (resource temporarily unavailable).
 * This happens in resource-constrained environments (Docker, CI) when
 * ripgrep tries to spawn too many threads.
 */
function isEagainError(stderr: string): boolean {
  return (
    stderr.includes('os error 11') ||
    stderr.includes('Resource temporarily unavailable')
  )
}

/**
 * Custom error class for ripgrep timeouts.
 * This allows callers to distinguish between "no matches" and "timed out".
 */
export class RipgrepTimeoutError extends Error {
  constructor(
    message: string,
    public readonly partialResults: string[],
  ) {
    super(message)
    this.name = 'RipgrepTimeoutError'
  }
}

/**
 * How long one buffered ripgrep run may take: CLAUDE_CODE_GLOB_TIMEOUT_SECONDS
 * (whole seconds), else 20 seconds, or 60 under WSL, where file reads are
 * 3-5x slower.
 */
export function getRipgrepTimeoutMs(): number {
  const parsedSeconds =
    parseInt(process.env.CLAUDE_CODE_GLOB_TIMEOUT_SECONDS || '', 10) || 0
  if (parsedSeconds > 0) return parsedSeconds * 1000
  return getPlatform() === 'wsl' ? 60_000 : 20_000
}

function ripGrepRaw(
  args: string[],
  target: string,
  abortSignal: AbortSignal,
  callback: (
    error: ExecFileException | null,
    stdout: string,
    stderr: string,
  ) => void,
  singleThread = false,
  cwd?: string,
): ChildProcess {
  // NB: When running interactively, ripgrep does not require a path as its last
  // argument, but when run non-interactively, it will hang unless a path or file
  // pattern is provided

  const { rgPath, rgArgs, argv0 } = ripgrepCommand()

  // Use single-threaded mode only if explicitly requested for this call's retry
  const threadArgs = singleThread ? ['-j', '1'] : []
  const fullArgs = [...rgArgs, ...threadArgs, ...args, target]
  const timeout = getRipgrepTimeoutMs()

  // For embedded ripgrep, use spawn with argv0 (execFile doesn't support argv0 properly)
  if (argv0) {
    const child = spawn(rgPath, fullArgs, {
      argv0,
      cwd,
      signal: abortSignal,
      // Prevent visible console window on Windows (no-op on other platforms)
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    let stdoutTruncated = false
    let stderrTruncated = false

    child.stdout?.on('data', (data: Buffer) => {
      if (!stdoutTruncated) {
        stdout += data.toString()
        if (stdout.length > MAX_BUFFER_SIZE) {
          stdout = stdout.slice(0, MAX_BUFFER_SIZE)
          stdoutTruncated = true
        }
      }
    })

    child.stderr?.on('data', (data: Buffer) => {
      if (!stderrTruncated) {
        stderr += data.toString()
        if (stderr.length > MAX_BUFFER_SIZE) {
          stderr = stderr.slice(0, MAX_BUFFER_SIZE)
          stderrTruncated = true
        }
      }
    })

    // Set up timeout with SIGKILL escalation.
    // SIGTERM alone may not kill ripgrep if it's blocked in uninterruptible I/O
    // (e.g., deep filesystem traversal). If SIGTERM doesn't work within 5 seconds,
    // escalate to SIGKILL which cannot be caught or ignored.
    // On Windows, child.kill('SIGTERM') throws; use default signal.
    let killTimeoutId: ReturnType<typeof setTimeout> | undefined
    const timeoutId = setTimeout(() => {
      if (process.platform === 'win32') {
        child.kill()
      } else {
        child.kill('SIGTERM')
        killTimeoutId = setTimeout(c => c.kill('SIGKILL'), 5_000, child)
      }
    }, timeout)

    // On Windows, both 'close' and 'error' can fire for the same process
    // (e.g. when AbortSignal kills the child). Guard against double-callback.
    let settled = false
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutId)
      clearTimeout(killTimeoutId)
      if (code === 0 || code === 1) {
        // 0 = matches found, 1 = no matches (both are success)
        callback(null, stdout, stderr)
      } else {
        const error: ExecFileException = new Error(
          `ripgrep exited with code ${code}`,
        )
        error.code = code ?? undefined
        error.signal = signal ?? undefined
        callback(error, stdout, stderr)
      }
    })

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutId)
      clearTimeout(killTimeoutId)
      const error: ExecFileException = err
      callback(error, stdout, stderr)
    })

    return child
  }

  // For non-embedded ripgrep, use execFile
  // Use SIGKILL as killSignal because SIGTERM may not terminate ripgrep
  // when it's blocked in uninterruptible filesystem I/O.
  // On Windows, SIGKILL throws; use default (undefined) which sends SIGTERM.
  return execFile(
    rgPath,
    fullArgs,
    {
      cwd,
      maxBuffer: MAX_BUFFER_SIZE,
      signal: abortSignal,
      timeout,
      killSignal: process.platform === 'win32' ? undefined : 'SIGKILL',
    },
    callback,
  )
}

/**
 * Stream-count lines from `rg --files` without buffering stdout.
 *
 * On large repos (e.g. 247k files, 16MB of paths), calling `ripGrep()` just
 * to read `.length` materializes the full stdout string plus a 247k-element
 * array. This counts newline bytes per chunk instead; peak memory is one
 * stream chunk (~64KB).
 *
 * Intentionally minimal: the only caller is telemetry (countFilesRoundedRg),
 * which swallows all errors. No EAGAIN retry, no stderr capture, no internal
 * timeout (callers pass AbortSignal.timeout; spawn's signal option kills rg).
 */
async function ripGrepFileCount(
  args: string[],
  target: string,
  abortSignal: AbortSignal,
): Promise<number> {
  await ensureRipgrepReady(abortSignal)
  const { rgPath, rgArgs, argv0 } = ripgrepCommand()

  return new Promise<number>((resolve, reject) => {
    const child = spawn(rgPath, [...rgArgs, ...args, target], {
      argv0,
      signal: abortSignal,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })

    let lines = 0
    child.stdout?.on('data', (chunk: Buffer) => {
      lines += countCharInString(chunk, '\n')
    })

    // On Windows, both 'close' and 'error' can fire for the same process.
    let settled = false
    child.on('close', code => {
      if (settled) return
      settled = true
      if (code === 0 || code === 1) resolve(lines)
      else reject(new Error(`rg --files exited ${code}`))
    })
    child.on('error', err => {
      if (settled) return
      settled = true
      reject(err)
    })
  })
}

/**
 * Stream lines from ripgrep as they arrive, calling `onLines` per stdout chunk.
 *
 * Unlike `ripGrep()` which buffers the entire stdout, this flushes complete
 * lines as soon as each chunk arrives — first results paint while rg is still
 * walking the tree (the fzf `change:reload` pattern). Partial trailing lines
 * are carried across chunk boundaries. When `onLines` returns a promise, the
 * next lines wait until it settles, so slow work can give way to the screen.
 *
 * Callers that want to stop early (e.g. after N matches) should abort the
 * signal — spawn's signal option kills rg. No EAGAIN retry, no internal
 * timeout, stderr is ignored; interactive callers own recovery. A rejection
 * carries rg's exit status as `code`: 2 also means that it went on past files
 * or folders it could not read.
 */
export async function ripGrepStream(
  args: string[],
  target: string,
  abortSignal: AbortSignal,
  onLines: (lines: string[]) => void | Promise<void>,
  {
    globsRelativeToTarget = false,
    input,
  }: {
    /** As for {@link ripGrep}: globs with a slash are anchored at `target`. */
    globsRelativeToTarget?: boolean
    /** Text to search instead of files, with `-` as the target. */
    input?: Buffer
  } = {},
): Promise<void> {
  await ensureRipgrepReady(abortSignal)
  const cwd = globsRelativeToTarget
    ? await searchableDirectory(target)
    : undefined
  const { rgPath, rgArgs, argv0 } = ripgrepCommand()

  return new Promise<void>((resolve, reject) => {
    const child = spawn(rgPath, [...rgArgs, ...args, cwd ? '.' : target], {
      argv0,
      cwd,
      signal: abortSignal,
      windowsHide: true,
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'ignore'],
    })
    // It can stop before it has read everything; its exit status tells why.
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)

    const stripCR = (l: string) => (l.endsWith('\r') ? l.slice(0, -1) : l)
    const toLine = cwd
      ? (l: string) => rebaseDotPath(stripCR(l), cwd)
      : stripCR
    // On Windows, both 'close' and 'error' can fire for the same process.
    let settled = false
    // Lines `onLines` is still working on. A paused stream is not enough to
    // hold back the next ones: Node starts it again when the process ends.
    let work: Promise<void> | undefined
    const deliver = (lines: string[]) => {
      const taken = work ? work.then(() => onLines(lines)) : onLines(lines)
      if (!(taken instanceof Promise)) return
      work = taken
      child.stdout?.pause()
      taken.then(
        () => {
          if (work !== taken) return
          work = undefined
          child.stdout?.resume()
        },
        error => {
          if (settled) return
          settled = true
          child.kill()
          reject(error)
        },
      )
    }

    let remainder = ''
    // Decoded by the stream: a character can be split between two chunks.
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      const data = remainder + chunk
      const lines = data.split('\n')
      remainder = lines.pop() ?? ''
      if (lines.length) deliver(lines.map(toLine))
    })

    const onClose = (code: number | null) => {
      if (settled) return
      const done = code === 0 || code === 1
      // Abort races close — don't flush a torn tail from a killed process.
      if (remainder && done && !abortSignal.aborted) {
        const last = toLine(remainder)
        remainder = ''
        deliver([last])
      }
      if (work) {
        work.then(() => onClose(code), () => {})
        return
      }
      settled = true
      // Usually spawn's signal option has fired 'error' with an AbortError by
      // now (→ reject below), but not when rg was already gone at the abort.
      if (abortSignal.aborted) {
        reject(
          Object.assign(new Error('The operation was aborted'), {
            name: 'AbortError',
            code: 'ABORT_ERR',
          }),
        )
        return
      }
      if (done) {
        resolve()
      } else {
        reject(
          Object.assign(new Error(`ripgrep exited with code ${code}`), { code }),
        )
      }
    }
    child.on('close', onClose)
    child.on('error', err => {
      if (settled) return
      settled = true
      reject(err)
    })
  })
}

/**
 * A directory to run rg inside, for {@link ripGrep}'s `globsRelativeToTarget`;
 * undefined for a file, a missing path or a network path (no extra probes
 * there, the same rule as the Grep ignore policy).
 */
async function searchableDirectory(target: string): Promise<string | undefined> {
  if (target.startsWith('\\\\') || target.startsWith('//')) return undefined
  try {
    return (await stat(target)).isDirectory() ? target : undefined
  } catch {
    return undefined
  }
}

/** Put `dir` back where rg printed `./` for a `.` target. */
function rebaseDotPath(line: string, dir: string): string {
  if (!line.startsWith('./') && !line.startsWith('.\\')) return line
  return (/[\\/]$/.test(dir) ? dir : dir + path.sep) + line.slice(2)
}

export async function ripGrep(
  args: string[],
  target: string,
  abortSignal: AbortSignal,
  {
    strictErrors = false,
    globsRelativeToTarget = false,
  }: {
    strictErrors?: boolean
    /**
     * Anchor every --glob that contains a slash at `target` (a directory).
     * rg anchors those at its own working directory, so a search of any
     * other folder matched nothing with `src/*.ts` and ignored path-anchored
     * deny rules. It runs inside `target` with `.` as the path, and the
     * printed paths get `target` back. A relative path keeps this exact where
     * the OS reports the working directory with symlinks resolved (macOS,
     * Linux) and an absolute one would no longer match it.
     */
    globsRelativeToTarget?: boolean
  } = {},
): Promise<string[]> {
  const cwd = globsRelativeToTarget
    ? await searchableDirectory(target)
    : undefined
  const lines = await ripGrepLines(args, cwd ? '.' : target, abortSignal, {
    strictErrors,
    cwd,
  })
  return cwd ? lines.map(line => rebaseDotPath(line, cwd)) : lines
}

function ripGrepLines(
  args: string[],
  target: string,
  abortSignal: AbortSignal,
  { strictErrors, cwd }: { strictErrors: boolean; cwd?: string },
): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const handleResult = (
      error: ExecFileException | null,
      stdout: string,
      stderr: string,
      isRetry: boolean,
    ): void => {
      // Success case
      if (!error) {
        resolve(
          stdout
            .trim()
            .split('\n')
            .map(line => line.replace(/\r$/, ''))
            .filter(Boolean),
        )
        return
      }

      // Grep cancellation is not a completed search. Discovery callers also use
      // AbortSignal for time budgets and retain their existing partial results.
      if (strictErrors && error.code === 'ABORT_ERR') {
        reject(error)
        return
      }

      // Exit code 1 is normal "no matches"
      if (error.code === 1) {
        resolve([])
        return
      }

      // Critical errors that indicate ripgrep is broken, not "no matches"
      // These should be surfaced to the user rather than silently returning empty results
      const CRITICAL_ERROR_CODES = ['ENOENT', 'EACCES', 'EPERM']
      if (CRITICAL_ERROR_CODES.includes(error.code as string)) {
        reject(error)
        return
      }

      // If we hit EAGAIN and haven't retried yet, retry with single-threaded mode
      // Note: We only use -j 1 for this specific retry, not for future calls.
      // Persisting single-threaded mode globally caused timeouts on large repos
      // where EAGAIN was just a transient startup error.
      if (!isRetry && isEagainError(stderr)) {
        logForDebugging(
          `rg EAGAIN error detected, retrying with single-threaded mode (-j 1)`,
        )
        logEvent('tengu_ripgrep_eagain_retry', {})
        ripGrepRaw(
          args,
          target,
          abortSignal,
          (retryError, retryStdout, retryStderr) => {
            handleResult(retryError, retryStdout, retryStderr, true)
          },
          true, // Force single-threaded mode for this retry only
          cwd,
        )
        return
      }

      // For all other errors, try to return partial results if available
      const hasOutput = stdout && stdout.trim().length > 0
      // Grep opts into errors rather than misleading "no matches" results.
      // Shared discovery callers intentionally tolerate absent optional dirs.
      // Keep partial output: traversal errors can exit 2 after valid matches.
      if (strictErrors && error.code === 2 && !hasOutput) {
        reject(new Error(stderr.trim() || error.message, { cause: error }))
        return
      }
      const isTimeout =
        error.signal === 'SIGTERM' ||
        error.signal === 'SIGKILL' ||
        error.code === 'ABORT_ERR'
      const isBufferOverflow =
        error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'

      let lines: string[] = []
      if (hasOutput) {
        lines = stdout
          .trim()
          .split('\n')
          .map(line => line.replace(/\r$/, ''))
          .filter(Boolean)
        // Drop last line for timeouts and buffer overflow - it may be incomplete
        if (lines.length > 0 && (isTimeout || isBufferOverflow)) {
          lines = lines.slice(0, -1)
        }
      }

      logForDebugging(
        `rg error (signal=${error.signal}, code=${error.code}, stderr: ${stderr}), ${lines.length} results`,
      )

      // Code 2 is either a recoverable traversal error or a tolerated missing
      // optional directory. Strict Grep errors without output returned above.
      if (error.code !== 2 && error.code !== 'ABORT_ERR') {
        logError(error)
      }

      // If we timed out with no results, throw an error so Claude knows the search
      // didn't complete rather than thinking there were no matches
      if (isTimeout && lines.length === 0) {
        reject(
          new RipgrepTimeoutError(
            `Ripgrep search timed out after ${getRipgrepTimeoutMs() / 1000} seconds. The search may have matched files but did not complete in time. Try searching a more specific path or pattern.`,
            lines,
          ),
        )
        return
      }

      resolve(lines)
    }

    void ensureRipgrepReady(abortSignal).then(() => {
      ripGrepRaw(
        args,
        target,
        abortSignal,
        (error, stdout, stderr) => {
          handleResult(error, stdout, stderr, false)
        },
        false,
        cwd,
      )
    }).catch(error => {
      if (!abortSignal.aborted) {
        reject(error)
        return
      }
      // Preserve the process wrapper's cancellation contract even when the
      // caller stops waiting before an rg process can be launched.
      const canceled = Object.assign(new Error('The operation was aborted', { cause: error }), {
        name: 'AbortError', code: 'ABORT_ERR',
      })
      handleResult(canceled, '', '', false)
    })
  })
}

/**
 * Count files in a directory recursively using ripgrep and round to the nearest power of 10 for privacy
 *
 * This is much more efficient than using native Node.js methods for counting files
 * in large directories since it uses ripgrep's highly optimized file traversal.
 *
 * @param path Directory path to count files in
 * @param abortSignal AbortSignal to cancel the operation
 * @param ignorePatterns Optional additional patterns to ignore (beyond .gitignore)
 * @returns Approximate file count rounded to the nearest power of 10
 */
export const countFilesRoundedRg = memoize(
  async (
    dirPath: string,
    abortSignal: AbortSignal,
    ignorePatterns: string[] = [],
  ): Promise<number | undefined> => {
    // Skip file counting if we're in the home directory to avoid triggering
    // macOS TCC permission dialogs for Desktop, Downloads, Documents, etc.
    if (path.resolve(dirPath) === path.resolve(homedir())) {
      return undefined
    }

    try {
      // Build ripgrep arguments:
      // --files: List files that would be searched (rather than searching them)
      // --count: Only print a count of matching lines for each file
      // --no-ignore-parent: Don't respect ignore files in parent directories
      // --hidden: Search hidden files and directories
      const args = ['--files', '--hidden']

      // Add ignore patterns if provided
      ignorePatterns.forEach(pattern => {
        args.push('--glob', `!${pattern}`)
      })

      const count = await ripGrepFileCount(args, dirPath, abortSignal)

      // Round to nearest power of 10 for privacy
      if (count === 0) return 0

      const magnitude = Math.floor(Math.log10(count))
      const power = Math.pow(10, magnitude)

      // Round to nearest power of 10
      // e.g., 8 -> 10, 42 -> 100, 350 -> 100, 750 -> 1000
      return Math.round(count / power) * power
    } catch (error) {
      // AbortSignal.timeout firing is expected on large/slow repos, not an error.
      if ((error as Error)?.name !== 'AbortError') logError(error)
    }
  },
  // lodash memoize's default resolver only uses the first argument.
  // ignorePatterns affect the result, so include them in the cache key.
  // abortSignal is intentionally excluded — it doesn't affect the count.
  (dirPath, _abortSignal, ignorePatterns = []) =>
    `${dirPath}|${ignorePatterns.join(',')}`,
)

// Singleton to store ripgrep availability status
let ripgrepStatus: {
  working: boolean
  majorVersion: number | null
  lastTested: number
  config: RipgrepConfig
  error?: unknown
} | null = null

/** Share the existing one-time probe; never add Grep-only flags to shared args. */
export async function getRipgrepMajorVersion(signal?: AbortSignal): Promise<number | null> {
  await ensureRipgrepReady(signal)
  return ripgrepStatus?.majorVersion ?? null
}

/**
 * One shared first-use check/repair. A canceled search stops waiting promptly
 * without killing a repair needed by another caller. Failed repairs stay
 * cached for this session so UI searches cannot launch a download loop.
 */
export async function ensureRipgrepReady(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  if (ripgrepStatus?.working) return
  const ready = testRipgrepOnFirstUse()
  if (signal) {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) onAbort()
      void ready.then(resolve, reject).finally(() => {
        signal.removeEventListener('abort', onAbort)
      })
    })
    signal.throwIfAborted()
  } else {
    await ready
  }
  if (!ripgrepStatus?.working) {
    const environment = getPlatform() === 'wsl'
      ? 'inside WSL using Linux Node/npm'
      : 'using Node/npm for your operating system'
    throw new Error(
      `Tau search is unavailable: no working ripgrep for ${process.platform}/${process.arch}. ` +
      'Automatic recovery could not make search ready. Check your connection and directory permissions, ' +
      `then restart Tau to retry, or repair ${environment}: npx -y @abdoknbgit/tau-installer@latest`,
      { cause: ripgrepStatus?.error },
    )
  }
}

async function repairRipgrep(): Promise<void> {
  // Anchor recovery to our own module/package, never the user's working
  // directory. Support both dist/tau.mjs and src/utils/ripgrep.ts layouts.
  const script = [path.resolve(__dirname, '..'), path.resolve(__dirname, '../..')]
    .filter(root => {
      try {
        return JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).name === '@abdoknbgit/tau'
      } catch {
        return false
      }
    })
    .map(root => path.join(root, 'scripts', 'postinstall.mjs'))
    .find(candidate => existsSync(candidate))
  if (!script) throw new Error('The Tau ripgrep installer is missing; reinstall Tau.')

  const result = await execFileNoThrowWithCwd(
    process.execPath,
    [script, '--ripgrep-only', '--ripgrep-vendor-dir', CACHE_PATHS.ripgrep()],
    {
      timeout: 75_000,
      killTreeOnTimeout: true,
      maxBuffer: 64 * 1024,
      stdin: 'ignore',
      shell: false,
      preserveOutputOnError: true,
    },
  )
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || result.error || 'Automatic ripgrep installation failed.')
  }
}

/**
 * Get ripgrep status and configuration info
 * Returns current configuration immediately, with working status if available
 */
export function getRipgrepStatus(): {
  mode: 'system' | 'builtin' | 'embedded'
  path: string
  working: boolean | null // null if not yet tested
} {
  const config = getRipgrepConfig()
  return {
    mode: config.mode,
    path: config.command,
    working: ripgrepStatus?.working ?? null,
  }
}

/** Probe without telemetry so a repair can recheck the selected executable. */
async function probeRipgrep(config: RipgrepConfig): Promise<{ code: number; stdout: string }> {
  if (!config.argv0) {
    return execFileNoThrow(config.command, [...config.args, '--version'], { timeout: 5000 })
  }

  // Only Bun embeds ripgrep.
  // eslint-disable-next-line custom-rules/require-bun-typeof-guard
  const proc = Bun.spawn([config.command, ...config.args, '--version'], {
    argv0: config.argv0,
    stderr: 'ignore',
    stdout: 'pipe',
  })
  const timeout = setTimeout(() => {
    try { proc.kill() } catch { /* already exited */ }
  }, 5000)
  try {
    // Bun's ReadableStream has .text() at runtime, but TS types don't reflect it.
    const [stdout, code] = await Promise.all([
      (proc.stdout as unknown as Blob).text(),
      proc.exited,
    ])
    return { code, stdout }
  } finally {
    clearTimeout(timeout)
  }
}

/** Test and, only when necessary, recover ripgrep once per session. */
const testRipgrepOnFirstUse = memoize(async (): Promise<void> => {
  let config = getRipgrepConfig()

  try {
    await codesignRipgrepIfNecessary()
    let test = await probeRipgrep(config)
    if (!(test.code === 0 && test.stdout.startsWith('ripgrep ')) && config.mode !== 'embedded') {
      let repairError: unknown
      try {
        await repairRipgrep()
      } catch (error) {
        repairError = error
        logForDebugging(`Automatic ripgrep recovery failed: ${error}`)
      }
      // Recheck even after failure: another Tau process or installer may have
      // supplied a usable binary while this attempt was in flight.
      getRipgrepConfig.cache.clear()
      alreadyDoneSignCheck = false
      config = getRipgrepConfig()
      await codesignRipgrepIfNecessary()
      test = await probeRipgrep(config)
      if (!(test.code === 0 && test.stdout.startsWith('ripgrep '))) {
        throw repairError ?? new Error('The recovered ripgrep binary could not run.')
      }
    }

    const working =
      test.code === 0 && !!test.stdout && test.stdout.startsWith('ripgrep ')

    ripgrepStatus = {
      working,
      majorVersion: working ? parseRipgrepMajorVersion(test.stdout) : null,
      lastTested: Date.now(),
      config,
    }

    logForDebugging(
      `Ripgrep first use test: ${working ? 'PASSED' : 'FAILED'} (mode=${config.mode}, path=${config.command})`,
    )

    // Log telemetry for actual ripgrep availability
    logEvent('tengu_ripgrep_availability', {
      working: working ? 1 : 0,
      using_system: config.mode === 'system' ? 1 : 0,
    })
  } catch (error) {
    ripgrepStatus = {
      working: false,
      majorVersion: null,
      lastTested: Date.now(),
      config,
      error,
    }
    // Recovery is silent unless search ultimately fails. Keep the underlying
    // installer reason available for diagnostics without an extra UI warning.
    logForDebugging(`Ripgrep unavailable after first-use check: ${error}`)
  }
})

let alreadyDoneSignCheck = false
async function codesignRipgrepIfNecessary() {
  if (process.platform !== 'darwin' || alreadyDoneSignCheck) {
    return
  }

  alreadyDoneSignCheck = true

  // Only sign the standalone vendored rg binary (npm builds)
  const config = getRipgrepConfig()
  if (config.mode !== 'builtin') {
    return
  }
  const builtinPath = config.command

  // First, check to see if ripgrep is already signed
  const lines = (
    await execFileNoThrow('codesign', ['-vv', '-d', builtinPath], {
      preserveOutputOnError: false,
    })
  ).stdout.split('\n')

  const needsSigned = lines.find(line => line.includes('linker-signed'))
  if (!needsSigned) {
    return
  }

  try {
    const signResult = await execFileNoThrow('codesign', [
      '--sign',
      '-',
      '--force',
      '--preserve-metadata=entitlements,requirements,flags,runtime',
      builtinPath,
    ])

    if (signResult.code !== 0) {
      logError(
        new Error(
          `Failed to sign ripgrep: ${signResult.stdout} ${signResult.stderr}`,
        ),
      )
    }

    const quarantineResult = await execFileNoThrow('xattr', [
      '-d',
      'com.apple.quarantine',
      builtinPath,
    ])

    if (quarantineResult.code !== 0) {
      logError(
        new Error(
          `Failed to remove quarantine: ${quarantineResult.stdout} ${quarantineResult.stderr}`,
        ),
      )
    }
  } catch (e) {
    logError(e)
  }
}
