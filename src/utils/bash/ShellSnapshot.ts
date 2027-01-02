import { spawn } from 'child_process'
import { mkdir, rm, stat } from 'fs/promises'
import * as os from 'os'
import { join } from 'path'
import { logEvent } from 'src/services/analytics/index.js'
import { registerCleanup } from '../cleanupRegistry.js'
import { getCwd } from '../cwd.js'
import { logForDebugging } from '../debug.js'
import {
  embeddedSearchToolsBinaryPath,
  hasEmbeddedSearchTools,
} from '../embeddedTools.js'
import { getClaudeConfigHomeDir } from '../envUtils.js'
import { pathExists } from '../file.js'
import { getFsImplementation } from '../fsOperations.js'
import { logError } from '../log.js'
import { getPlatform } from '../platform.js'
import { killProcessTree } from '../processTree.js'
import { ripgrepCommand } from '../ripgrep.js'
import { VCS_METADATA_DIRS } from '../searchGlobs.js'
import { shellCommandTransport } from '../shell/longCommand.js'
import { subprocessEnv } from '../subprocessEnv.js'
import { quote } from './shellQuote.js'

const SNAPSHOT_CREATION_TIMEOUT = 10000 // 10 seconds
/** Beside the snapshot while it is made, then removed. */
const FUNCTIONS_SUFFIX = '.functions'
const CLOSING = 'Tau is closing'
/** How long the shell may still run to its own end when Tau closes. */
const CLOSING_PATIENCE_MS = 1000
/** How long an ended shell may take to be gone before Tau goes on without it.
 * Both together stay below the 2 seconds that Tau gives its cleanups. */
const STOP_GRACE_MS = 800
/** How long the output of an ended shell may take to close. */
const OUTPUT_GRACE_MS = 250
const MAX_SHELL_OUTPUT = 1024 * 1024 // 1MB

type ShellRun = {
  /** What went wrong; undefined when the shell ended with code 0. */
  failure?: string
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

/**
 * Runs the shell until it ends or `stop` is aborted, which ends its whole
 * process tree: on Windows the program started here is only Git Bash's
 * launcher, and the shell that does the work is its child. Ending the launcher
 * alone, as a plain time limit does, leaves that shell running by itself.
 * Always resolves, whatever becomes of the shell; a stop gives its reason.
 */
function runShell(
  shellPath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  stop: AbortSignal,
): Promise<ShellRun> {
  return new Promise(resolve => {
    const output = { stdout: '', stderr: '' }
    if (stop.aborted) {
      resolve({ failure: stop.reason, code: null, signal: null, ...output })
      return
    }

    const child = spawn(shellPath, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child.on('error', error => finish(error.message))
    for (const name of ['stdout', 'stderr'] as const) {
      // There is no stream when the system has no file handle left.
      child[name]?.setEncoding('utf8')
      child[name]?.on('data', (text: string) => {
        if (output[name].length < MAX_SHELL_OUTPUT) output[name] += text
      })
      child[name]?.on('error', () => {})
    }

    let grace: ReturnType<typeof setTimeout> | undefined
    const finish = (failure?: string) => {
      clearTimeout(grace)
      stop.removeEventListener('abort', onStop)
      child.stdout?.destroy()
      child.stderr?.destroy()
      resolve({
        failure,
        code: child.exitCode,
        signal: child.signalCode,
        ...output,
      })
    }
    const finishAsEnded = () => {
      if (stop.aborted) return finish(stop.reason)
      if (child.exitCode === 0) return finish()
      finish(`the shell ended with ${child.signalCode ?? `code ${child.exitCode}`}`)
    }
    const onStop = () => {
      clearTimeout(grace)
      const ended = child.exitCode !== null || child.signalCode !== null
      if (ended) return finish(stop.reason)
      // Mostly it is done in a moment. Git Bash that is ended while it starts
      // a program can leave that one behind, waiting for it for minutes.
      if (stop.reason === CLOSING) grace = setTimeout(endTree, CLOSING_PATIENCE_MS)
      else endTree()
    }
    const endTree = () => {
      if (child.pid !== undefined) killProcessTree(child.pid)
      grace = setTimeout(() => {
        // Not on Windows: there the shell is found through its launcher, also
        // when a busy computer starts to look for it only after this time.
        if (process.platform !== 'win32') child.kill('SIGKILL')
        finish(stop.reason)
      }, STOP_GRACE_MS)
    }

    stop.addEventListener('abort', onStop, { once: true })
    child.once('close', finishAsEnded)
    // A program that the startup files left running can hold the output open,
    // so the end of the shell counts, not the end of its output.
    child.once('exit', () => {
      if (stop.aborted) return finishAsEnded()
      grace = setTimeout(finishAsEnded, OUTPUT_GRACE_MS)
    })
  })
}

/**
 * Creates a shell function that invokes `binaryPath` with a specific argv[0].
 * This uses the bun-internal ARGV0 dispatch trick: the bun binary checks its
 * argv[0] and runs the embedded tool (rg, bfs, ugrep) that matches.
 *
 * @param prependArgs - Arguments to inject before the user's args (e.g.,
 *   default flags). Injected literally; each element must be a valid shell
 *   word (no spaces/special chars).
 */
function createArgv0ShellFunction(
  funcName: string,
  argv0: string,
  binaryPath: string,
  prependArgs: string[] = [],
): string {
  const quotedPath = quote([binaryPath])
  const argSuffix =
    prependArgs.length > 0 ? `${prependArgs.join(' ')} "$@"` : '"$@"'
  return [
    `function ${funcName} {`,
    '  if [[ -n $ZSH_VERSION ]]; then',
    `    ARGV0=${argv0} ${quotedPath} ${argSuffix}`,
    '  elif [[ "$OSTYPE" == "msys" ]] || [[ "$OSTYPE" == "cygwin" ]] || [[ "$OSTYPE" == "win32" ]]; then',
    // On Windows (git bash), exec -a does not work, so use ARGV0 env var instead
    // The bun binary reads from ARGV0 natively to set argv[0]
    `    ARGV0=${argv0} ${quotedPath} ${argSuffix}`,
    '  elif [[ $BASHPID != $$ ]]; then',
    `    exec -a ${argv0} ${quotedPath} ${argSuffix}`,
    '  else',
    `    (exec -a ${argv0} ${quotedPath} ${argSuffix})`,
    '  fi',
    '}',
  ].join('\n')
}

/**
 * Creates ripgrep shell integration (alias or function)
 * @returns Object with type and the shell snippet to use
 */
export function createRipgrepShellIntegration(): {
  type: 'alias' | 'function'
  snippet: string
} {
  const rgCommand = ripgrepCommand()

  // For embedded ripgrep (bun-internal), we need a shell function that sets argv0
  if (rgCommand.argv0) {
    return {
      type: 'function',
      snippet: createArgv0ShellFunction(
        'rg',
        rgCommand.argv0,
        rgCommand.rgPath,
      ),
    }
  }

  // For regular ripgrep, use a simple alias target
  const quotedPath = quote([rgCommand.rgPath])
  const quotedArgs = rgCommand.rgArgs.map(arg => quote([arg]))
  const aliasTarget =
    rgCommand.rgArgs.length > 0
      ? `${quotedPath} ${quotedArgs.join(' ')}`
      : quotedPath

  return { type: 'alias', snippet: aliasTarget }
}

/**
 * Creates shell integration for `find` and `grep`, backed by bfs and ugrep
 * embedded in the bun binary (ant-native only). Unlike the rg integration,
 * this always shadows the system find/grep since bfs/ugrep are drop-in
 * replacements and we want consistent fast behavior.
 *
 * These wrappers replace the GlobTool/GrepTool dedicated tools (which are
 * removed from the tool registry when embedded search tools are available),
 * so they're tuned to match those tools' semantics, not GNU find/grep.
 *
 * `find` ↔ GlobTool:
 * - Inject `-regextype findutils-default`: bfs defaults to POSIX BRE for
 *   -regex, but GNU find defaults to emacs-flavor (which supports `\|`
 *   alternation). Without this, `find . -regex '.*\.\(js\|ts\)'` silently
 *   returns zero results. A later user-supplied -regextype still overrides.
 * - No gitignore filtering: bfs has none, so `find` behaves like GlobTool
 *   with `include_ignored: true` (GlobTool itself honours ignore files).
 * - Hidden files included: both GlobTool (`--hidden`) and bfs's default.
 *
 * Caveat: even with findutils-default, Oniguruma (bfs's regex engine) uses
 * leftmost-first alternation, not POSIX leftmost-longest. Patterns where
 * one alternative is a prefix of another (e.g., `\(ts\|tsx\)`) may miss
 * matches that GNU find catches. Workaround: put the longer alternative first.
 *
 * `grep` ↔ GrepTool (file filtering) + GNU grep (regex syntax):
 * - `-G` (basic regex / BRE): GNU grep defaults to BRE where `\|` is
 *   alternation. ugrep defaults to ERE where `|` is alternation and `\|` is a
 *   literal pipe. Without -G, `grep "foo\|bar"` silently returns zero results.
 *   User-supplied `-E`, `-F`, or `-P` later in argv overrides this.
 * - `--ignore-files`: respect .gitignore (GrepTool uses rg's default, which
 *   respects gitignore). Override with `grep --no-ignore-files`.
 * - `--hidden`: include hidden files (GrepTool passes `--hidden` to rg).
 *   Override with `grep --no-hidden`.
 * - `--exclude-dir` for VCS dirs: GrepTool passes `--glob '!.git'` etc. to rg.
 * - `-I`: skip binary files. rg's recursion silently skips binary matches
 *   by default (different from direct-file-arg behavior); ugrep doesn't, so
 *   we inject -I to match. Override with `grep -a`.
 *
 * Not replicated from GrepTool:
 * - `--max-columns 500`: ugrep's `--width` hard-truncates output which could
 *   break pipelines; rg's version replaces the line with a placeholder.
 * - Read deny rules / plugin cache exclusions: require toolPermissionContext
 *   which isn't available at shell-snapshot creation time.
 *
 * Returns null if embedded search tools are not available in this build.
 */
export function createFindGrepShellIntegration(): string | null {
  if (!hasEmbeddedSearchTools()) {
    return null
  }
  const binaryPath = embeddedSearchToolsBinaryPath()
  return [
    // User shell configs may define aliases like `alias find=gfind` or
    // `alias grep=ggrep` (common on macOS with Homebrew GNU tools). The
    // snapshot sources user aliases before these function definitions, and
    // bash expands aliases before function lookup — so a renaming alias
    // would silently bypass the embedded bfs/ugrep dispatch. Clear them first
    // (same fix the rg integration uses).
    'unalias find 2>/dev/null || true',
    'unalias grep 2>/dev/null || true',
    createArgv0ShellFunction('find', 'bfs', binaryPath, [
      '-regextype',
      'findutils-default',
    ]),
    createArgv0ShellFunction('grep', 'ugrep', binaryPath, [
      '-G',
      '--ignore-files',
      '--hidden',
      '-I',
      ...VCS_METADATA_DIRS.map(d => `--exclude-dir=${d}`),
    ]),
  ].join('\n')
}

function getConfigFile(shellPath: string): string {
  const fileName = shellPath.includes('zsh')
    ? '.zshrc'
    : shellPath.includes('bash')
      ? '.bashrc'
      : '.profile'

  const configPath = join(os.homedir(), fileName)

  return configPath
}

/**
 * Generates user-specific snapshot content (functions, options, aliases)
 * This content is derived from the user's shell configuration file
 */
function getUserSnapshotContent(configFile: string): string {
  const isZsh = configFile.endsWith('.zshrc')

  let content = ''

  // User functions
  if (isZsh) {
    content += `
      echo "# Functions" >> "$SNAPSHOT_FILE"

      # Force autoload all functions first
      typeset -f > /dev/null 2>&1

      # Now get user function names - filter completion functions (single underscore prefix)
      # but keep double-underscore helpers (e.g. __zsh_like_cd from mise, __pyenv_init)
      typeset +f | grep -vE '^_[^_]' | while read func; do
        typeset -f "$func" >> "$SNAPSHOT_FILE"
      done
    `
  } else {
    // No process for each function, neither here nor in the saved file: a
    // process costs 50 to 100 ms on Windows, Git Bash's login shell alone has
    // 86 functions, and every command reads the saved file again. Each function
    // gets its own eval, so that one the shell cannot read spoils no other.
    content += `
      echo "# Functions" >> "$SNAPSHOT_FILE"

      # Force autoload all functions first
      declare -f > /dev/null 2>&1

      # Now get user function names - filter completion functions (single underscore prefix)
      # but keep double-underscore helpers (e.g. __zsh_like_cd from mise, __pyenv_init)
      declare -F | {
        while IFS= read -r func; do
          func=\${func##* }
          case "$func" in _[!_]*) continue ;; esac
          declare -f -- "$func"
          printf '\\0'
        done >| "$SNAPSHOT_FILE${FUNCTIONS_SUFFIX}"
        # Quoted as plain ASCII, so the locale of the shell that reads it does not
        # matter. Exported: bash 3.2, which macOS has, ignores LC_ALL=C in front of
        # its own printf, and a plain assignment would end this shell where a start
        # file made LC_ALL readonly.
        export LC_ALL=C 2> /dev/null || true
        while IFS= read -r -d '' func; do
          printf 'eval %q > /dev/null 2>&1\\n' "$func"
        done < "$SNAPSHOT_FILE${FUNCTIONS_SUFFIX}" >> "$SNAPSHOT_FILE"
      }
    `
  }

  // Shell options
  if (isZsh) {
    content += `
      echo "# Shell Options" >> "$SNAPSHOT_FILE"
      setopt | sed 's/^/setopt /' | head -n 1000 >> "$SNAPSHOT_FILE"
    `
  } else {
    content += `
      echo "# Shell Options" >> "$SNAPSHOT_FILE"
      shopt -p | head -n 1000 >> "$SNAPSHOT_FILE"
      # Not onecmd: with SHELLOPTS exported, scripts would end after their first command
      set -o | grep "on" | awk '$1 != "onecmd" {print "set -o " $1}' | head -n 1000 >> "$SNAPSHOT_FILE"
      echo "shopt -s expand_aliases" >> "$SNAPSHOT_FILE"
    `
  }

  // User aliases
  content += `
      echo "# Aliases" >> "$SNAPSHOT_FILE"
      # Filter out winpty aliases on Windows to avoid "stdin is not a tty" errors
      # Git Bash automatically creates aliases like "alias node='winpty node.exe'" for
      # programs that need Win32 Console in mintty, but winpty fails when there's no TTY
      # Its own ls alias goes too: it marks names (script.sh*, folder/), which breaks
      # commands that read the list. An ls alias of the user's stays.
      if [[ "$OSTYPE" == "msys" ]] || [[ "$OSTYPE" == "cygwin" ]]; then
        alias | grep -v -e "='winpty " -e "^alias ls='ls -F --color=auto --show-control-chars'$" | sed 's/^alias //g' | sed 's/^/alias -- /' | head -n 1000 >> "$SNAPSHOT_FILE"
      else
        alias | sed 's/^alias //g' | sed 's/^/alias -- /' | head -n 1000 >> "$SNAPSHOT_FILE"
      fi
  `

  return content
}

/**
 * Generates Tau specific snapshot content
 * This content is always included regardless of user configuration
 */
async function getClaudeCodeSnapshotContent(
  shellPath: string,
  stop: AbortSignal,
): Promise<string> {
  // Get the appropriate PATH based on platform
  let pathValue: string | undefined = process.env.PATH || ''
  if (getPlatform() === 'windows') {
    // On Windows with Git Bash, read the MSYS PATH through bash itself.
    // Do not use shell:true here: that goes through cmd.exe and can trigger
    // Command Processor AutoRun hooks such as Clink before Tau even starts a
    // user command.
    const cygwinResult = await runShell(
      shellPath,
      ['-c', 'printf "%s\\n" "$PATH"'],
      process.env,
      stop,
    )
    // Without a complete answer, which ends with its newline, the shell keeps
    // the PATH it starts with. Windows' own PATH is no replacement: bash finds
    // no program through it.
    const complete = !cygwinResult.failure && cygwinResult.stdout.endsWith('\n')
    pathValue = (complete && cygwinResult.stdout.trim()) || undefined
  }

  const rgIntegration = createRipgrepShellIntegration()

  let content = ''

  // Check if rg is available, if not create an alias/function to bundled ripgrep.
  // hash and typeset look past aliases, so that user aliases like
  // `alias rg='rg --smart-case'` don't shadow the real binary check, and they
  // start no process: every command runs this check.
  content += `
      # Check for rg availability
      echo "# Check for rg availability" >> "$SNAPSHOT_FILE"
      echo "if ! hash rg 2>/dev/null && ! typeset -f rg >/dev/null 2>&1; then" >> "$SNAPSHOT_FILE"
  `

  if (rgIntegration.type === 'function') {
    // For embedded ripgrep, write the function definition using heredoc
    content += `
      cat >> "$SNAPSHOT_FILE" << 'RIPGREP_FUNC_END'
  ${rgIntegration.snippet}
RIPGREP_FUNC_END
    `
  } else {
    // For regular ripgrep, write a simple alias
    const escapedSnippet = rgIntegration.snippet.replace(/'/g, "'\\''")
    content += `
      echo '  alias rg='"'${escapedSnippet}'" >> "$SNAPSHOT_FILE"
    `
  }

  content += `
      echo "fi" >> "$SNAPSHOT_FILE"
  `

  // For ant-native builds, shadow find/grep with bfs/ugrep embedded in the bun
  // binary. Unlike rg (which only activates if system rg is absent), we always
  // shadow find/grep since bfs/ugrep are drop-in replacements and we want
  // consistent fast behavior in Claude's shell.
  const findGrepIntegration = createFindGrepShellIntegration()
  if (findGrepIntegration !== null) {
    content += `
      # Shadow find/grep with embedded bfs/ugrep (ant-native only)
      echo "# Shadow find/grep with embedded bfs/ugrep" >> "$SNAPSHOT_FILE"
      cat >> "$SNAPSHOT_FILE" << 'FIND_GREP_FUNC_END'
${findGrepIntegration}
FIND_GREP_FUNC_END
    `
  }

  // Add PATH to the file
  if (pathValue !== undefined) {
    content += `

      # Add PATH to the file
      echo "export PATH=${quote([pathValue])}" >> "$SNAPSHOT_FILE"
  `
  }

  return content
}

/**
 * Creates the appropriate shell script for capturing environment
 */
async function getSnapshotScript(
  shellPath: string,
  snapshotFilePath: string,
  configFileExists: boolean,
  stop: AbortSignal,
): Promise<string> {
  const configFile = getConfigFile(shellPath)
  const isZsh = configFile.endsWith('.zshrc')

  // Generate the user content and Tau content
  const userContent = configFileExists
    ? getUserSnapshotContent(configFile)
    : !isZsh
      ? // we need to manually force alias expansion in bash - normally `getUserSnapshotContent` takes care of this
        'echo "shopt -s expand_aliases" >> "$SNAPSHOT_FILE"'
      : ''
  const claudeCodeContent = await getClaudeCodeSnapshotContent(shellPath, stop)

  const script = `SNAPSHOT_FILE=${quote([snapshotFilePath])}
      ${configFileExists ? `source "${configFile}" < /dev/null >/dev/null 2>&1 || true` : '# No user config file to source'}

      # First, create/clear the snapshot file
      echo "# Snapshot file" >| "$SNAPSHOT_FILE"

      # When this file is sourced, we first unalias to avoid conflicts
      # This is necessary because aliases get "frozen" inside function definitions at definition time,
      # which can cause unexpected behavior when functions use commands that conflict with aliases
      echo "# Unset all aliases to avoid conflicts with functions" >> "$SNAPSHOT_FILE"
      echo "unalias -a 2>/dev/null || true" >> "$SNAPSHOT_FILE"

      ${userContent}

      ${claudeCodeContent}

      # Exit silently on success, only report errors
      if [ ! -f "$SNAPSHOT_FILE" ]; then
        echo "Error: Snapshot file was not created at $SNAPSHOT_FILE" >&2
        exit 1
      fi
    `

  return script
}

/**
 * Creates and saves the shell environment snapshot by loading the user's shell configuration
 *
 * This function is a critical part of Claude CLI's shell integration strategy. It:
 *
 * 1. Identifies the user's shell config file (.zshrc, .bashrc, etc.)
 * 2. Creates a temporary script that sources this configuration file
 * 3. Captures the resulting shell environment state including:
 *    - Functions defined in the user's shell configuration
 *    - Shell options and settings that affect command behavior
 *    - Aliases that the user has defined
 *
 * The snapshot is saved to a temporary file that can be sourced by subsequent shell
 * commands, ensuring they run with the user's expected environment, aliases, and functions.
 *
 * This approach allows Claude CLI to execute commands as if they were run in the user's
 * interactive shell, while avoiding the overhead of creating a new login shell for each command.
 * It handles both Bash and Zsh shells with their different syntax for functions, options, and aliases.
 *
 * If the snapshot creation fails (e.g., timeout, permissions issues), the CLI will still
 * function but without the user's custom shell environment, potentially missing aliases
 * and functions the user relies on.
 *
 * @returns Promise that resolves to the snapshot file path or undefined if creation failed
 */
export const createAndSaveSnapshot = async (
  binShell: string,
): Promise<string | undefined> => {
  const stop = new AbortController()
  const limit = setTimeout(
    () => stop.abort(`not ready after ${SNAPSHOT_CREATION_TIMEOUT}ms`),
    SNAPSHOT_CREATION_TIMEOUT,
  )
  const creation = createSnapshot(binShell, stop.signal)

  // From the first moment on: when Tau closes, the shell must not go on by
  // itself, and nothing it wrote stays behind.
  let closing = false
  const unregister = registerCleanup(async () => {
    closing = true
    stop.abort(CLOSING)
    const snapshotPath = await creation
    if (snapshotPath) await removeSnapshotFile(snapshotPath)
  })

  const snapshotPath = await creation
  clearTimeout(limit)
  // The command that waits for this must not start while Tau closes.
  if (closing) return new Promise<undefined>(() => {})
  if (!snapshotPath) unregister()
  return snapshotPath
}

async function removeSnapshotFile(snapshotPath: string): Promise<void> {
  try {
    await getFsImplementation().unlink(snapshotPath)
    logForDebugging(`Cleaned up session snapshot: ${snapshotPath}`)
  } catch (error) {
    logForDebugging(`Error cleaning up session snapshot: ${error}`)
  }
}

/** Always resolves: with the saved file, or with undefined and nothing left of it. */
async function createSnapshot(
  binShell: string,
  stop: AbortSignal,
): Promise<string | undefined> {
  const shellType = binShell.includes('zsh')
    ? 'zsh'
    : binShell.includes('bash')
      ? 'bash'
      : 'sh'

  logForDebugging(`Creating shell snapshot for ${shellType} (${binShell})`)

  try {
    const configFile = getConfigFile(binShell)
    logForDebugging(`Looking for shell config file: ${configFile}`)
    const configFileExists = await pathExists(configFile)

    if (!configFileExists) {
      logForDebugging(
        `Shell config file not found: ${configFile}, creating snapshot with Tau defaults only`,
      )
    }

    // Create unique snapshot path with timestamp and random ID
    const timestamp = Date.now()
    const randomId = Math.random().toString(36).substring(2, 8)
    const snapshotsDir = join(getClaudeConfigHomeDir(), 'shell-snapshots')
    logForDebugging(`Snapshots directory: ${snapshotsDir}`)
    const shellSnapshotPath = join(
      snapshotsDir,
      `snapshot-${shellType}-${timestamp}-${randomId}.sh`,
    )

    // Ensure snapshots directory exists
    await mkdir(snapshotsDir, { recursive: true })

    const snapshotScript = await getSnapshotScript(
      binShell,
      shellSnapshotPath,
      configFileExists,
      stop,
    )
    logForDebugging(`Creating snapshot at: ${shellSnapshotPath}`)
    logForDebugging(`Execution timeout: ${SNAPSHOT_CREATION_TIMEOUT}ms`)
    // Through the environment: Git Bash cuts an argument of this length.
    const transport = shellCommandTransport(snapshotScript)
    const run = await runShell(
      binShell,
      ['-l', ...transport.args],
      {
        ...((process.env.CLAUDE_CODE_DONT_INHERIT_ENV
          ? {}
          : subprocessEnv()) as typeof process.env),
        SHELL: binShell,
        GIT_EDITOR: 'true',
        CLAUDECODE: '1',
        ...transport.env,
      },
      stop,
    )
    await rm(shellSnapshotPath + FUNCTIONS_SUFFIX, { force: true }).catch(
      () => {},
    )

    if (run.failure) {
      await rm(shellSnapshotPath, { force: true }).catch(() => {})
      logForDebugging(`Shell snapshot creation failed: ${run.failure}`)
      logForDebugging(`Error details:`)
      logForDebugging(`  - Error code: ${run.code}`)
      logForDebugging(`  - Error signal: ${run.signal}`)
      logForDebugging(`  - Stopped by Tau: ${stop.aborted}`)
      logForDebugging(`  - Shell path: ${binShell}`)
      logForDebugging(`  - Config file: ${configFile}`)
      logForDebugging(`  - Config file exists: ${configFileExists}`)
      logForDebugging(`  - Working directory: ${getCwd()}`)
      logForDebugging(`  - Claude home: ${getClaudeConfigHomeDir()}`)
      logForDebugging(`Full snapshot script:\n${snapshotScript}`)
      if (run.stdout) {
        logForDebugging(
          `stdout output (${run.stdout.length} chars):\n${run.stdout}`,
        )
      } else {
        logForDebugging(`No stdout output captured`)
      }
      if (run.stderr) {
        logForDebugging(
          `stderr output (${run.stderr.length} chars): ${run.stderr}`,
        )
      } else {
        logForDebugging(`No stderr output captured`)
      }
      logError(new Error(`Failed to create shell snapshot: ${run.failure}`))
      logEvent('tengu_shell_snapshot_failed', {
        stderr_length: run.stderr.length,
        has_error_code: !!run.code,
        // Convert signal name to number if present
        error_signal_number: run.signal
          ? os.constants.signals[run.signal]
          : undefined,
        error_killed: stop.aborted,
      })
      return undefined
    }

    try {
      const { size } = await stat(shellSnapshotPath)
      logForDebugging(`Shell snapshot created successfully (${size} bytes)`)
      return shellSnapshotPath
    } catch {
      // Snapshot file not found
    }

    logForDebugging(
      `Shell snapshot file not found after creation: ${shellSnapshotPath}`,
    )
    logForDebugging(
      `Checking if parent directory still exists: ${snapshotsDir}`,
    )
    try {
      const dirContents = await getFsImplementation().readdir(snapshotsDir)
      logForDebugging(`Directory contains ${dirContents.length} files`)
    } catch {
      logForDebugging(
        `Parent directory does not exist or is not accessible: ${snapshotsDir}`,
      )
    }
    logEvent('tengu_shell_unknown_error', {})
    return undefined
  } catch (error) {
    logForDebugging(`Unexpected error during snapshot creation: ${error}`)
    if (error instanceof Error) {
      logForDebugging(`Error stack trace: ${error.stack}`)
    }
    logError(error)
    logEvent('tengu_shell_snapshot_error', {})
    return undefined
  }
}
