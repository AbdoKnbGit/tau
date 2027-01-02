// End-to-end tests of the real CLI in a sealed folder: its own config and
// project, and a local stand-in for the Messages API that answers as the test
// scripts it. Any other host is a closed proxy port, so nothing leaves the
// machine. PROBE_CLI picks another build, such as HEAD's.
import { execFile, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { anthropicReply } from '../mcp-instructions/anthropic-reply.mjs'
import { replStartupReady } from './repl-startup.mjs'

const execute = promisify(execFile)
const PTY_MISSING = 77
export const cli = resolve(process.env.PROBE_CLI ?? 'dist/cli.mjs')
export const fixtureServer = resolve('test/fixtures/slow-mcp-server.mjs')
export const pause = ms => new Promise(done => setTimeout(done, ms))
/** Escape as a keyboard sends it. Wait for what it does before the next key: read
 * together, the two are an Alt key. */
export const ESCAPE = '\x1b'

export function write(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value, null, 2))
}

export async function waitFor(check, label, milliseconds, details = () => '') {
  const until = Date.now() + milliseconds
  while (Date.now() < until) {
    if (await check()) return
    await pause(40)
  }
  throw new Error(`Timed out waiting for ${label}\n${details()}`)
}

export function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

/** The text of every tool result in a request, oldest first. */
export const toolResults = request =>
  request.messages.flatMap(({ content }) => (Array.isArray(content) ? content : []))
    .filter(block => block.type === 'tool_result')
    .map(({ content, is_error }) => ({
      isError: is_error === true,
      text: typeof content === 'string' ? content : (content ?? []).map(part => part.text ?? '').join('\n'),
    }))

/**
 * @param reply answers each request that offers tools: a text, or a list of
 *   `{ name, input }` tool calls. It gets the request and how many came before.
 * @param aside answers the requests without tools, such as the one for a title.
 * @param countTokens the size a request had for the API, when it matters.
 */
export async function openLab(name, { reply = () => 'done', aside = () => JSON.stringify({ title: 'Lab', name: 'lab' }), countTokens, settings = {}, state = {}, env: extra = {} } = {}) {
  const root = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), `tau ${name} `)))
  const project = join(root, 'project'), config = join(root, 'config'), log = join(root, 'servers.log')
  const key = 'sk-ant-lab-fixture-' + 'x'.repeat(24)
  mkdirSync(project, { recursive: true })
  write(log, '')
  write(join(config, 'settings.json'), { promptSuggestionEnabled: false, ...settings })
  write(join(config, '.claude.json'), {
    theme: 'dark',
    hasCompletedOnboarding: true,
    lastOnboardingVersion: '99.0.0',
    activeProvider: 'firstParty',
    customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
    projects: { [project.replaceAll('\\', '/')]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
    ...state,
  })
  /** Every request that offered tools, in order. */
  const requests = [], failures = []
  const api = createServer((request, response) => {
    let raw = ''
    request.setEncoding('utf8')
    request.on('data', part => { raw += part })
    request.on('end', async () => {
      try {
        if (!request.url.includes('/messages') || request.url.includes('count_tokens')) return response.end('{"input_tokens":1}')
        const body = JSON.parse(raw)
        let answer
        if (body.tools?.length) {
          requests.push(body)
          answer = await reply(body, requests.length - 1)
        } else answer = await aside(body)
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(anthropicReply(answer, body.model, countTokens?.(body)))
      } catch (error) {
        failures.push(String(error.stack ?? error))
        if (!response.headersSent) response.writeHead(500)
        response.end(JSON.stringify({ error: { message: String(error) } }))
      }
    })
  })
  await new Promise(done => api.listen(0, '127.0.0.1', done))
  // The terminal is the tests' own, whichever one they are started from: with
  // no TERM, Windows draws the figures in plain ASCII, and with a WT_SESSION
  // print mode reopens the console in place of its pipes.
  const env = Object.fromEntries(Object.entries(process.env).filter(([variable]) =>
    !/^(CLAUDE|ANTHROPIC|OPENAI|GEMINI|TAU_|CLAUDEX|CODEX_|MCP_|ENABLE_TOOL_SEARCH|NO_COLOR$|FORCE_COLOR$|COLORTERM$|TERM|WT_|ConEmu|SESSIONNAME$|CI$)/i.test(variable)))
  Object.assign(env, {
    TERM: 'xterm-256color',
    CLAUDE_CONFIG_DIR: config,
    TAU_SKIP_PREFLIGHT: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_AUTO_COMPACT: '1',
    ANTHROPIC_API_KEY: key,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}`,
    HTTPS_PROXY: 'http://127.0.0.1:9',
    HTTP_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost',
    // A request held past this would time the test out instead of passing late.
    TAU_MCP_LAUNCH_WAIT_MS: '60000',
    ...extra,
  })
  const logged = event => marker => readFileSync(log, 'utf8').split('\n').filter(Boolean)
    .map(line => line.split(' ')).filter(([what, name]) => what === event && name === marker).map(([, , pid]) => Number(pid))

  const lab = {
    root, project, config, env, requests, failures,
    /** The process ids of a fixture server's runs, oldest first. */
    starts: logged('start'),
    /** The same once each run has listed its tools. */
    lists: logged('list'),
    /** A server entry for the fixture; `behaviour` sets its FIXTURE_ switches. */
    server: (marker, behaviour = {}) => ({
      command: process.execPath,
      args: [fixtureServer],
      env: {
        FIXTURE_NAME: marker,
        FIXTURE_LOG: log,
        FIXTURE_LOG_LISTS: '1',
        ...Object.fromEntries(Object.entries(behaviour).map(([k, v]) => [`FIXTURE_${k}`, typeof v === 'string' ? v : JSON.stringify(v)])),
      },
    }),
    /** A plugin folder: `files` by path, the manifest under the name `plugin`. */
    plugin(name, { plugin = {}, ...files }) {
      const folder = join(root, 'plugins', name)
      write(join(folder, '.claude-plugin/plugin.json'), { name, version: '1.0.0', description: name, ...plugin })
      for (const [path, value] of Object.entries(files)) write(join(folder, path), value)
      return folder
    },
    /** Print mode. Several prompts are sent as turns of one session. */
    async print(prompt, args = [], { timeout = 90_000 } = {}) {
      const turns = Array.isArray(prompt) ? prompt : undefined
      const child = spawn(process.execPath, [cli, '-p', ...(turns ? ['--input-format', 'stream-json'] : [prompt]),
        '--output-format', 'stream-json', '--verbose', '--model', 'claude-sonnet-4-6', ...args], {
        cwd: project,
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const events = []
      let stdout = '', partial = '', stderr = '', sent = 0
      const next = () => {
        if (!turns || sent >= turns.length) return child.stdin.end()
        child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: turns[sent++] } }) + '\n')
      }
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', part => { stderr += part })
      child.stdout.on('data', part => {
        stdout += part
        const lines = (partial + part).split('\n')
        partial = lines.pop()
        for (const line of lines) {
          let event
          try { event = JSON.parse(line) } catch { continue }
          events.push(event)
          if (event.type === 'result' && turns) next()
        }
      })
      next()
      const timer = setTimeout(() => child.kill(), timeout)
      const code = await new Promise((done, reject) => {
        child.once('error', reject)
        child.once('close', done)
      })
      clearTimeout(timer)
      return { code, stdout, stderr, events, init: events.find(event => event.subtype === 'init') }
    },
    /** A real terminal, closed with the lab. */
    async terminal(pty, { args = [], columns = 140, rows = 45, cwd = project, isReady } = {}) {
      const { Terminal } = createRequire(import.meta.url)('@xterm/headless')
      const view = new Terminal({ cols: columns, rows, allowProposedApi: true, scrollback: 2000 })
      const term = pty.spawn(process.execPath, [cli, '--model', 'claude-sonnet-4-6', ...args],
        { name: 'xterm-256color', cols: columns, rows, cwd, env })
      let raw = '', hasExited = false, exitCode
      term.onData(part => { raw += part; view.write(part) })
      view.onData(part => { if (!hasExited) term.write(part) })
      term.onExit(end => { hasExited = true; exitCode = end.exitCode })
      const screen = () => {
        const { active } = view.buffer
        return Array.from({ length: rows }, (_, row) => active.getLine(active.baseY + row)?.translateToString(true) ?? '')
          .join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()
      }
      const details = () => JSON.stringify({ failures, requests: requests.length, hasExited, exitCode }) + '\n' + screen()
      const terminal = {
        screen, details,
        get hasExited() { return hasExited },
        async type(text) { for (const letter of text) { term.write(letter); await pause(15) } },
        async press(keys, wait = 250) { term.write(keys); await pause(wait) },
        async submit(text) { term.write(text); await pause(300); term.write('\r') },
        /** The same number of rows, another width. */
        resize(width) { view.resize(width, rows); term.resize(width, rows) },
        /** Presses `keys` until `pattern` shows. A press waits for the last one to have moved
         * the pointer: a slow machine draws late. One that moved nothing is made again. */
        async pressUntil(pattern, keys, milliseconds = 20_000) {
          const pointer = () => screen().split('\n').filter(line => line.includes('❯')).join('\n')
          const until = Date.now() + milliseconds
          while (!pattern.test(screen())) {
            if (Date.now() > until) throw new Error(`Timed out pressing towards ${pattern}\n${details()}`)
            const before = pointer(), again = Date.now() + 2500
            term.write(keys)
            while (pointer() === before && Date.now() < again) await pause(40)
            await pause(100)
          }
        },
        /** Waits for a text, also one the terminal's width cut in two. */
        shows: (pattern, milliseconds = 20_000) =>
          waitFor(() => pattern.test(screen()) || pattern.test(screen().replace(/\s+/g, ' ')),
            `the screen to show ${pattern}`, milliseconds, details),
        hides: (pattern, milliseconds = 20_000) =>
          waitFor(() => !pattern.test(screen()), `the screen to drop ${pattern}`, milliseconds, details),
        /** Where the cursor is in the prompt box's text: its cell is drawn inverted. */
        caret() {
          for (let row = rows - 1; row >= 0; row--) {
            const line = view.buffer.active.getLine(view.buffer.active.baseY + row)
            const start = (line?.translateToString(true) ?? '').indexOf('❯')
            if (start < 0) continue
            for (let column = start + 2; column < columns; column++)
              if (line.getCell(column)?.isInverse()) return column - start - 2
            return undefined
          }
        },
        /** How a text is drawn: the row picked in a list can differ in colour alone. */
        look(text) {
          for (let row = rows - 1; row >= 0; row--) {
            const line = view.buffer.active.getLine(view.buffer.active.baseY + row)
            const column = (line?.translateToString(true) ?? '').indexOf(text)
            if (column < 0) continue
            const cell = line.getCell(column)
            return [cell.getFgColorMode(), cell.getFgColor(), cell.isBold(), cell.isDim(), cell.isInverse()].join()
          }
        },
        async exit() {
          if (hasExited) return
          await terminal.press(ESCAPE, 1500)
          await terminal.submit('/exit')
          await waitFor(() => hasExited, 'the exit', 20_000, details)
        },
        close() { if (!hasExited) term.kill() },
      }
      terminals.push(terminal)
      // `isReady` is asked with the screen, once what a first start asks is answered.
      const started = replStartupReady(term)
      const ready = isReady ? output => { started(output); return isReady(screen()) } : started
      await waitFor(() => ready(raw), 'the prompt', 60_000, details)
      return terminal
    },
    async close() {
      // Its servers end with it, on their closed pipes. None is killed by the logged
      // number: by now that may be another program's.
      for (const terminal of terminals) terminal.close()
      api.closeAllConnections()
      api.close()
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {})
    },
  }
  const terminals = []
  return lab
}

// node-pty is optional, and npm ships its macOS helper without the execute bit.
async function loadPty() {
  let pty
  try {
    const loaded = await import('node-pty')
    pty = loaded.default ?? loaded
  } catch {
    process.exit(PTY_MISSING)
  }
  if (process.platform === 'darwin') {
    const helper = join(dirname(createRequire(import.meta.url).resolve('node-pty/package.json')),
      'prebuilds', `darwin-${process.arch}`, 'spawn-helper')
    if (existsSync(helper)) chmodSync(helper, 0o755)
  }
  return pty
}

/**
 * One test per case, `{ title: async pty => {} }`, each in its own process:
 * ConPTY keeps native handles alive after its terminal exits, so the terminal
 * needs a process that can end without it.
 */
export async function terminalTests(moduleUrl, cases) {
  const flag = process.argv.indexOf('--terminal-case')
  if (flag !== -1) {
    const pty = await loadPty()
    try {
      await cases[process.argv[flag + 1]](pty)
      process.exit(0)
    } catch (error) {
      process.stderr.write(String(error.stack ?? error) + '\n', () => process.exit(1))
    }
    return
  }
  for (const title of Object.keys(cases))
    test(title, { timeout: 200_000 }, async t => {
      try {
        await execute(process.execPath, [fileURLToPath(moduleUrl), '--terminal-case', title],
          { env: process.env, timeout: 190_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
      } catch (error) {
        if (error.code !== PTY_MISSING) throw new Error(error.stderr || error.message)
        t.skip('node-pty is not installed')
      }
    })
}
