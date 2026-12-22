import { execa } from 'execa'
import { createHash, randomUUID } from 'crypto'
import {
  mkdir,
  open,
  readFile,
  writeFile,
  readdir,
  stat,
  lstat,
  realpath,
  rename,
  unlink,
} from 'fs/promises'
import { basename, resolve, join } from 'path'
import { devNull } from 'os'
import { StringDecoder } from 'string_decoder'
import {
  getOriginalCwd,
  getProjectRoot,
  getSessionId,
} from '../../../bootstrap/state.js'
import {
  getSettings_DEPRECATED,
  getSettingsForSource,
} from '../../settings/settings.js'
import { getPluginDataDir } from '../pluginDirectories.js'
import { logForDebugging } from '../../debug.js'
import * as lockfile from '../../lockfile.js'
import { resolveWindowsTaskkillPath } from '../../execFileNoThrow.js'
import type { ModHost, ModRecord } from './runtime.js'
import type { ModToolRegistry, ModToolInfo } from './tools.js'
import { abortModMainTurn, readModSessionMessages, readModSessionModel, readModSessionTurns } from './sessionState.js'
import { MOD_API_VERSION } from './contracts.js'
import { sessionSurfaces } from './roster.js'

export type ModCommandSpec = {
  name: string
  description: string
  argumentHint?: string
  immediate?: boolean
}
export type ModHostContext = {
  id: string
  name: string
  startupSessionId?: string
  commands: Map<string, ModCommandSpec>
  reserved: Set<string>
  commandsChanged(): Promise<void>
  tools?: ModToolRegistry
  listTools?(): Promise<ModToolInfo[]>
  log(text: string): void
}

const MAX_BYTES = 4 * 1024 * 1024
const storeQueues = new Map<string, Promise<unknown>>()

async function useStore<T>(
  id: string,
  operation: (values: Map<string, unknown>) => T,
  write: boolean,
  signal: AbortSignal,
): Promise<T> {
  const directory = getPluginDataDir(id)
  const previous = storeQueues.get(directory) ?? Promise.resolve()
  const pending = previous
    .catch(() => {})
    .then(async () => {
      signal.throwIfAborted()
      let compromised: Error | undefined
      const release = await lockfile.lock(directory, {
        // About 9 s: other sessions save too, and a busy machine can stand
        // still while one of them has the lock.
        retries: { retries: 300, factor: 1, minTimeout: 20, maxTimeout: 50, randomize: true },
        stale: 30_000,
        update: 10_000,
        onCompromised: (error: Error) => {
          compromised = error
        },
      })
      const check = () => {
        signal.throwIfAborted()
        if (compromised) throw compromised
      }
      try {
        check()
        // Retain the original filename for its first owner, including stores
        // written before ownership metadata existed. Other exact identities
        // sharing the legacy sanitized directory get distinct filenames.
        const ownerPath = join(directory, 'mod-store-owner.json')
        let owner = await readFile(ownerPath, 'utf8').then(
          (text) => JSON.parse(text),
          (error) => {
            if (error.code === 'ENOENT') return undefined
            throw error
          },
        )
        if (owner === undefined) {
          owner = id
          const temporary = ownerPath + '.' + randomUUID()
          try {
            await writeFile(temporary, JSON.stringify(id), { signal })
            check()
            await rename(temporary, ownerPath)
          } finally {
            await unlink(temporary).catch(() => {})
          }
        }
        const filename =
          owner === id
            ? 'mod-store.json'
            : `mod-store-${createHash('sha256').update(id).digest('hex')}.json`
        const path = join(directory, filename)
        const encoded = await readFile(path, 'utf8').catch((error) => {
          if (error.code === 'ENOENT') return '[]'
          throw error
        })
        const values = new Map<string, unknown>(JSON.parse(encoded))
        const result = operation(values)
        if (write) {
          const text = JSON.stringify([...values])
          if (Buffer.byteLength(text) > MAX_BYTES)
            throw new Error('Mod store exceeds 4 MiB')
          const temporary = path + '.' + randomUUID()
          try {
            await writeFile(temporary, text, { signal })
            check()
            await rename(temporary, path)
          } finally {
            await unlink(temporary).catch(() => {})
          }
        }
        check()
        return result
      } finally {
        await release()
      }
    })
  storeQueues.set(directory, pending)
  try {
    return await pending
  } finally {
    if (storeQueues.get(directory) === pending) storeQueues.delete(directory)
  }
}

/** Stops a mod's child and everything it started: a POSIX process group, or
 * the Windows tree enumerated by taskkill /T before the wrapper itself dies. */
export async function killModProcessTree(child: { pid?: number; kill(signal?: NodeJS.Signals | number): unknown }): Promise<void> {
  if (child.pid) {
    if (process.platform === 'win32') {
      const taskkill = resolveWindowsTaskkillPath()
      if (taskkill) {
        // Finish tree enumeration before killing the wrapper itself;
        // killing cmd.exe first can orphan its descendants.
        await execa(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
          reject: false,
          timeout: 10_000,
          stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
          detached: true,
          cleanup: false,
          windowsHide: true,
        }).catch(() => {})
      }
    } else {
      try { process.kill(-child.pid, 'SIGKILL') } catch {}
    }
  }
  try { child.kill('SIGKILL') } catch {}
}

/** What `$.process.run` keeps of each output stream, Claude Code's limit. */
const RUN_OUTPUT_LIMIT = 4 * 1024 * 1024

/**
 * A mod's command as it runs: git with the repository's hooks off, as Claude
 * Code runs it. A git command gets `-c core.hooksPath=<null device>`, which
 * every git version reads, and the environment carries the same setting
 * (GIT_CONFIG_COUNT, git 2.31 or later) to any git the command starts. No
 * hook can live under the null device on any OS. A later `-c` of the mod's
 * own still wins: hooks a mod asks for are its choice, not the repository's.
 */
export function modProcessCommand(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): { argv: string[]; env: Record<string, string | undefined> } {
  const [file = '', ...rest] = argv
  const name = basename(file)
  const isGit = process.platform === 'win32'
    ? /^git(\.(exe|com|cmd|bat))?$/i.test(name)
    : name === 'git'
  const count = env.GIT_CONFIG_COUNT
  const index = count === undefined || count === '' ? 0 : /^\d+$/.test(count) ? Number(count) : undefined
  return {
    argv: isGit ? [file, '-c', `core.hooksPath=${devNull}`, ...rest] : [file, ...rest],
    // A count git cannot read stays as it is: git refuses it either way.
    env: index === undefined ? env : {
      ...env,
      GIT_CONFIG_COUNT: String(index + 1),
      [`GIT_CONFIG_KEY_${index}`]: 'core.hooksPath',
      [`GIT_CONFIG_VALUE_${index}`]: devNull,
    },
  }
}

/** One output stream of `$.process.run`: its first RUN_OUTPUT_LIMIT bytes,
 * the rest read and dropped. A cut inside a multi-byte character drops that
 * character, as Claude Code's does. */
function boundedOutput() {
  const chunks: Buffer[] = []
  let kept = 0
  let truncated = false
  return {
    take: (chunk: Buffer | string) => {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      const room = RUN_OUTPUT_LIMIT - kept
      if (data.length > room) truncated = true
      if (room <= 0) return
      const part = data.length > room ? data.subarray(0, room) : data
      chunks.push(part)
      kept += part.length
    },
    isTruncated: () => truncated,
    text: () => {
      const bytes = Buffer.concat(chunks)
      return truncated ? new StringDecoder('utf8').write(bytes) : bytes.toString('utf8')
    },
  }
}

/** External programs are argv calls, never interpolated into a shell command. */
export function runModProcess(
  argv: string[],
  init: ModRecord = {},
  signal?: AbortSignal,
): Promise<unknown> {
  if (
    !Array.isArray(argv) ||
    !argv.length ||
    argv.some((arg) => typeof arg !== 'string' || arg.includes('\0'))
  )
    throw new Error('process.run requires a nonempty string argv array')
  const timeout = init.timeoutMs ?? 30_000
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 600_000)
    throw new Error('process.run timeoutMs must be between 1 and 600000')
  if (
    init.env &&
    (typeof init.env !== 'object' ||
      Object.values(init.env).some((value) => typeof value !== 'string'))
  )
    throw new Error('process.run env values must be strings')
  if (init.stdin !== undefined && typeof init.stdin !== 'string')
    throw new Error('process.run stdin must be text')
  if (init.cwd !== undefined && typeof init.cwd !== 'string')
    throw new Error('process.run cwd must be a path')
  signal?.throwIfAborted()
  const command = modProcessCommand(argv, { ...process.env, ...init.env })
  const child = execa(command.argv[0]!, command.argv.slice(1), {
    cwd: resolve(getOriginalCwd(), init.cwd ?? '.'),
    env: command.env,
    // A POSIX process group and Windows taskkill /T keep child programs from
    // surviving the command wrapper that launched them.
    detached: process.platform !== 'win32',
    windowsHide: true,
    // Output is collected below, bounded per stream; whatever is past the
    // bound is still read, so the child never blocks on a full pipe.
    buffer: false,
    encoding: 'utf8',
    input: init.stdin ?? '',
    stripFinalNewline: false,
    reject: false,
  })
  let timedOut = false,
    canceled = false,
    stopping: Promise<void> | undefined
  const stop = () => (stopping ??= killModProcessTree(child))
  const stdout = boundedOutput(), stderr = boundedOutput()
  child.stdout?.on('data', stdout.take)
  child.stderr?.on('data', stderr.take)
  const abort = () => {
    canceled = true
    void stop()
  }
  const timer = setTimeout(() => {
    timedOut = true
    void stop()
  }, timeout)
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  return child.then(async result => {
    await stopping
    const output = {
      stdout: stdout.text(),
      stderr: stderr.text(),
      isStdoutTruncated: stdout.isTruncated(),
      isStderrTruncated: stderr.isTruncated(),
    }
    if (timedOut || canceled) {
      throw Object.assign(new Error(timedOut
        ? `Mod process timed out after ${timeout} milliseconds`
        : 'Mod process canceled'), {
        timedOut, isCanceled: canceled,
        ...output,
      })
    }
    // A child ended by a signal reads as exit code 1, as Claude Code reports
    // it; one with neither an exit code nor a signal never started.
    const exitCode = typeof result.exitCode === 'number' ? result.exitCode : result.signal ? 1 : undefined
    if (exitCode === undefined) throw Object.assign(result, output)
    return { exitCode, ...output }
  }).finally(() => {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  })
}

export function createModHost(context: ModHostContext): ModHost {
  const filePath = (value: unknown) => {
    if (typeof value !== 'string' || value.includes('\0'))
      throw new Error('Expected a filesystem path')
    if (/^[\\/]{2}/.test(value) || /^[a-z][a-z0-9+.-]*:\/\//i.test(value))
      throw new Error('Mod filesystem calls do not accept network locations')
    return resolve(getOriginalCwd(), value)
  }
  const storeKey = (key: unknown) => {
    if (typeof key !== 'string') throw new Error('Store key must be a string')
    return key
  }
  return async (method, args, signal, frame) => {
    signal.throwIfAborted()
    const [first, second] = args
    switch (method) {
      case 'session.cwd':
        return getOriginalCwd()
      case 'session.root':
        return getProjectRoot()
      case 'session.id':
        return frame?.event === 'session.start' ? context.startupSessionId ?? getSessionId() : getSessionId()
      case 'session.model':
        return readModSessionModel()
      case 'session.turns':
        return readModSessionTurns()
      case 'session.messages':
        return readModSessionMessages(first, signal)
      case 'turn.abort':
        return abortModMainTurn(first)
      case 'session.version':
        // A mod written for Claude Code gates on the engine's version: the
        // release whose mods contract Tau implements answers, so its check
        // holds here; Tau's own release rides along as `tau`.
        return {
          version: MOD_API_VERSION,
          base: MOD_API_VERSION,
          ...(MACRO.BUILD_TIME ? { builtAt: MACRO.BUILD_TIME } : {}),
          tau: MACRO.VERSION,
        }
      case 'session.surfaces':
        return sessionSurfaces()
      case 'session.surface':
        return sessionSurfaces()[0] ?? null
      case 'tool.register':
        if (!context.tools)
          throw new Error('Tool registration requires a bound plugin session')
        return context.tools.register(first)
      case 'tool.list':
        if (!context.listTools)
          throw new Error('Tool listing requires a bound plugin session')
        return context.listTools()
      case 'command.register': {
        if (
          !first ||
          !/^[a-zA-Z0-9][a-zA-Z0-9:_-]*$/.test(first.name) ||
          typeof first.description !== 'string'
        )
          throw new Error('Invalid command registration')
        if (
          context.reserved.has(first.name) &&
          !context.commands.has(first.name)
        )
          throw new Error(`Command /${first.name} is already registered`)
        context.commands.set(first.name, {
          name: first.name,
          description: first.description,
          argumentHint: first.argumentHint,
          immediate: first.immediate === true,
        })
        context.reserved.add(first.name)
        await context.commandsChanged()
        return { command: first.name }
      }
      case 'command.list': {
        const { getCommands } = await import('../../../commands.js')
        const commands = await getCommands(getOriginalCwd())
        const inventory = new Map(
          commands.map((command) => [
            command.name,
            {
              name: command.name,
              description: command.description,
              source:
                command.loadedFrom === 'plugin'
                  ? 'plugin'
                  : command.type === 'prompt'
                    ? command.source
                    : 'builtin',
              ...(context.commands.has(command.name)
                ? { plugin: context.name }
                : {}),
            },
          ]),
        )
        // Registrations made during session.start are private until publish,
        // but the registering mod can already inspect its own commands.
        for (const command of context.commands.values())
          inventory.set(command.name, {
            name: command.name,
            description: command.description,
            source: 'plugin',
            plugin: context.name,
          })
        return [...inventory.values()]
      }
      case 'fs.read': {
        if (second?.as && !['text', 'bytes'].includes(second.as))
          throw new Error('fs.read as must be text or bytes')
        const handle = await open(filePath(first), 'r')
        try {
          const data = Buffer.alloc(MAX_BYTES + 1)
          let size = 0
          while (size < data.length) {
            signal.throwIfAborted()
            const { bytesRead } = await handle.read(
              data,
              size,
              data.length - size,
              null,
            )
            if (!bytesRead) break
            size += bytesRead
          }
          if (size > MAX_BYTES) throw new Error('Mod file read exceeds 4 MiB')
          return second?.as === 'bytes'
            ? { base64: data.subarray(0, size).toString('base64') }
            : data.toString('utf8', 0, size)
        } finally {
          await handle.close()
        }
      }
      case 'fs.write': {
        if (typeof second !== 'string')
          throw new Error('fs.write requires text')
        if (Buffer.byteLength(second) > MAX_BYTES)
          throw new Error('Mod file write exceeds 4 MiB')
        const path = filePath(first)
        await mkdir(resolve(path, '..'), { recursive: true })
        await writeFile(path, second, { signal })
        return
      }
      case 'fs.exists':
        return stat(filePath(first)).then(
          () => true,
          () => false,
        )
      case 'fs.list':
        return Promise.all(
          (await readdir(filePath(first ?? '.'), { withFileTypes: true }))
            .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
            .map(async (entry) => {
              const info = await lstat(join(filePath(first ?? '.'), entry.name))
              return {
                name: entry.name,
                kind: info.isDirectory()
                  ? 'dir'
                  : info.isFile()
                    ? 'file'
                    : 'other',
                size: info.size,
                isLink: info.isSymbolicLink(),
              }
            }),
        )
      case 'fs.stat': {
        const path = filePath(first),
          link = await lstat(path)
        // A symbolic link that leads nowhere is `other`, described by the link
        // itself, and has no realPath for a guard to trust.
        const info = await stat(path).catch((error) => {
          if (link.isSymbolicLink() && ['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error?.code)) return undefined
          throw error
        })
        const real = second?.resolve && info
          ? await realpath(path).catch(() => undefined)
          : undefined
        return {
          kind: !info ? 'other' : info.isDirectory() ? 'dir' : info.isFile() ? 'file' : 'other',
          size: (info ?? link).size,
          mtimeMs: (info ?? link).mtimeMs,
          isLink: link.isSymbolicLink(),
          ...(real !== undefined ? { realPath: real } : {}),
        }
      }
      case 'store.get':
        return useStore(
          context.id,
          (values) => values.get(storeKey(first)),
          false,
          signal,
        )
      case 'store.set':
        return useStore(
          context.id,
          (values) => {
            if (second === undefined)
              throw new Error('store.set requires JSON data')
            values.set(storeKey(first), second)
          },
          true,
          signal,
        )
      case 'store.delete':
        return useStore(
          context.id,
          (values) => {
            values.delete(storeKey(first))
          },
          true,
          signal,
        )
      case 'store.keys':
        return useStore(
          context.id,
          (values) => [...values.keys()],
          false,
          signal,
        )
      case 'clock.now':
        return Date.now()
      case 'clock.sleep':
        return new Promise<void>((done, reject) => {
          if (!Number.isFinite(first) || first < 0 || first > 600_000) {
            reject(new Error('Invalid sleep duration'))
            return
          }
          const abort = () => {
            clearTimeout(timer)
            reject(new Error('Mod event aborted'))
          }
          const timer = setTimeout(() => {
            signal.removeEventListener('abort', abort)
            done()
          }, first)
          signal.addEventListener('abort', abort, { once: true })
        })
      // One period of a plugin timer. The wait never keeps a finished -p run
      // alive; a reload or unload cancels it with the module's lifetime.
      case 'clock.after':
      case 'clock.every':
        return new Promise<void>((done, reject) => {
          if (
            typeof first !== 'number' ||
            !Number.isFinite(first) ||
            first < (method === 'clock.every' ? 1 : 0) ||
            first > 2_147_483_647
          ) {
            reject(new Error(`Invalid ${method} delay`))
            return
          }
          const abort = () => {
            clearTimeout(timer)
            reject(new Error('Mod timer cancelled'))
          }
          const timer = setTimeout(() => {
            signal.removeEventListener('abort', abort)
            done()
          }, first)
          timer.unref()
          signal.addEventListener('abort', abort, { once: true })
        })
      case 'process.run':
        return runModProcess(first, second, signal)
      case 'env.get':
        return process.env[String(first)]
      case 'env.set': {
        if (
          typeof first !== 'string' ||
          !first ||
          first.includes('=') ||
          first.includes('\0')
        )
          throw new Error('env.set requires a variable name')
        if (second === undefined) delete process.env[first]
        else if (typeof second !== 'string' || second.includes('\0'))
          throw new Error('env.set value must be text')
        else process.env[first] = second
        return
      }
      case 'settings.read': {
        const sources = {
          user: 'userSettings',
          project: 'projectSettings',
          local: 'localSettings',
          flag: 'flagSettings',
          policy: 'policySettings',
        } as const
        if (first?.source && !(first.source in sources))
          throw new Error('Unknown settings source')
        const value = first?.source
          ? (getSettingsForSource(
              sources[first.source as keyof typeof sources],
            ) ?? {})
          : getSettings_DEPRECATED()
        return first?.key ? (value as ModRecord)[first.key] : value
      }
      case 'ui.log': {
        if (typeof first !== 'string') throw new Error('ui.log requires text')
        if (second?.to && !['transcript', 'debug'].includes(second.to))
          throw new Error('Unknown ui.log destination')
        logForDebugging(`${context.name}: ${first}`)
        if (second?.to !== 'debug') context.log(`${context.name}: ${first}`)
        return
      }
      default:
        throw new Error(`Tau does not yet support mod API $.${method}`)
    }
  }
}
