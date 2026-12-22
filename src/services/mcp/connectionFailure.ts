import crossSpawn from 'cross-spawn'
import stripAnsi from 'strip-ansi'
import { errorMessage } from '../../utils/errors.js'
import type { ScopedMcpServerConfig } from './types.js'

/** What a server's own words may add to a reason: a few lines, no more. */
const SAID_LINES = 3
const SAID_LENGTH = 300

type StdioConfig = { command: string; args?: string[]; env?: Record<string, string> }

/** Whether the program a stdio server is started with exists on this machine,
 * looked up the way the launch itself looks it up. */
function isProgramMissing(config: StdioConfig, error: unknown): boolean {
  if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return true
  if (process.platform !== 'win32') return false
  // Windows starts a program it cannot find through cmd.exe, which reports it
  // in the system's language on stderr rather than as an error.
  try {
    const parsed = crossSpawn._parse(config.command, config.args ?? [], {
      env: { ...process.env, ...config.env },
    }) as { file?: string | null }
    return !parsed.file
  } catch {
    return false
  }
}

/** The end of what a server printed on stderr, with the values it was given
 * in its config's `env` (its keys, often) taken out. */
function lastWords(stderr: string, env: Record<string, string> = {}): string {
  let text = stripAnsi(stderr)
  for (const [name, value] of Object.entries(env))
    if (value.length >= 6) text = text.replaceAll(value, `[${name}]`)
  const said = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .slice(-SAID_LINES)
    .join(' / ')
  return said.length > SAID_LENGTH ? `…${said.slice(-SAID_LENGTH)}` : said
}

/** `fetch failed` alone says nothing: its causes carry the network's code, or
 * at least its words. */
function networkCause(error: unknown): string | undefined {
  let words: string | undefined
  let current = (error as { cause?: unknown } | undefined)?.cause ?? error
  for (let depth = 0; current && depth < 5; depth++) {
    const { code, cause, message } = current as {
      code?: unknown
      cause?: unknown
      message?: unknown
    }
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(code)) return code
    if (current !== error && typeof message === 'string' && message) words = message
    current = cause
  }
  return words
}

/** Variables the config uses that are not set: those stay as written. */
function unsetVariables(config: ScopedMcpServerConfig): string[] {
  const { command, args, env, url, headers } =
    config as Partial<StdioConfig> & {
      url?: string
      headers?: Record<string, string>
    }
  const texts = [
    command,
    url,
    ...(args ?? []),
    ...Object.values(env ?? {}),
    ...Object.values(headers ?? {}),
  ]
  return [
    ...new Set(
      texts.flatMap(text =>
        [...(text ?? '').matchAll(/\$\{(\w+)\}/g)].map(match => match[1]!),
      ),
    ),
  ]
}

/**
 * Why a server did not connect, in words a person or the model can act on:
 * the variables and the program that are missing, what the server itself said
 * before it stopped, or the network's reason.
 */
export function describeConnectionFailure(
  config: ScopedMcpServerConfig,
  error: unknown,
  stderr = '',
): string {
  const unset = unsetVariables(config)
  const reason = describeFailure(config, error, stderr)
  return unset.length
    ? `Its config uses ${unset.join(', ')}, which ${unset.length > 1 ? 'are' : 'is'} not set. ${reason}`
    : reason
}

function describeFailure(
  config: ScopedMcpServerConfig,
  error: unknown,
  stderr: string,
): string {
  const message = errorMessage(error)
  if (!config.type || config.type === 'stdio') {
    const stdio = config as unknown as StdioConfig
    if (isProgramMissing(stdio, error))
      return `"${stdio.command}" was not found. Install it, or give its full path as the server's command.`
    const said = lastWords(stderr, stdio.env)
    return said ? `${message}. The server said: ${said}` : message
  }
  const cause = networkCause(error)
  return cause && !message.includes(cause) ? `${message} (${cause})` : message
}
