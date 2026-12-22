// /goal in the real CLI, in a real terminal, against a local Anthropic mock:
//   - the hidden "keep going" message stays in the conversation, so the first
//     request after a goal loop repeats every earlier request as a prefix and
//     reads it from the prompt cache;
//   - Esc pauses a running goal, and the next message does not restart it;
//   - /clear leaves the goal behind, and --resume brings it back, paused;
//   - a check command runs in the same POSIX shell as the Bash tool;
//   - a token budget sends one wrap-up message and then pauses the goal.
// Run `npm run build` first. PROBE_CLI picks another build (e.g. HEAD's).
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify, stripVTControlCharacters } from 'node:util'
import { test } from 'node:test'
import { replStartupReady } from './helpers/repl-startup.mjs'

const execute = promisify(execFile)
const cli = resolve(process.env.PROBE_CLI ?? 'dist/cli.mjs')
const pause = ms => new Promise(done => setTimeout(done, ms))
const PTY_MISSING = 77
const PROBE = '--goal-loop-probe'
const NUDGE = 'The goal is not complete yet.'
const COMPLETE = '<<<GOAL_COMPLETE>>>'
const BLOCKED = '<<<GOAL_BLOCKED>>>'

const write = (path, value) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
}

async function waitFor(check, label, milliseconds, details) {
  const until = Date.now() + milliseconds
  while (Date.now() < until) {
    if (check()) return
    await pause(40)
  }
  throw new Error(`Timed out waiting for ${label}\n${details()}`)
}

async function loadPty() {
  let pty
  try {
    const loaded = await import('node-pty')
    pty = loaded.default ?? loaded
  } catch {
    process.exit(PTY_MISSING)
  }
  if (process.platform === 'darwin') {
    const helper = join(
      dirname(createRequire(import.meta.url).resolve('node-pty/package.json')),
      'prebuilds',
      `darwin-${process.arch}`,
      'spawn-helper',
    )
    if (existsSync(helper)) chmodSync(helper, 0o755)
  }
  return pty
}

// An Anthropic Messages stream: text, or tool calls, with the usage given.
let sequence = 0
function streamReply(action, model, usage) {
  const blocks =
    typeof action === 'string'
      ? [{ type: 'text', text: action }]
      : action.map((call, i) => ({
          type: 'tool_use',
          id: `toolu_goal_${++sequence}_${i}`,
          name: call.name,
          input: call.input,
        }))
  const out = []
  const event = (type, data) =>
    out.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  event('message_start', {
    message: {
      id: `msg_goal_${++sequence}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: usage.input, output_tokens: 1 },
    },
  })
  blocks.forEach((block, index) => {
    if (block.type === 'text') {
      event('content_block_start', { index, content_block: { type: 'text', text: '' } })
      event('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } })
    } else {
      event('content_block_start', {
        index,
        content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
      })
      event('content_block_delta', {
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
      })
    }
    event('content_block_stop', { index })
  })
  event('message_delta', {
    delta: {
      stop_reason: typeof action === 'string' ? 'end_turn' : 'tool_use',
      stop_sequence: null,
    },
    usage: { output_tokens: usage.output },
  })
  event('message_stop', {})
  return out.join('')
}

// What a prefix comparison may ignore: where cache_control sits, and whether
// a lone text block is written as a string. Both depend only on position.
function comparable(messages) {
  return JSON.parse(
    JSON.stringify(messages, (key, value) =>
      key === 'cache_control' ? undefined : value,
    ),
  ).map(message => ({
    role: message.role,
    content:
      typeof message.content === 'string'
        ? [{ type: 'text', text: message.content }]
        : message.content,
  }))
}

function assertPrefix(earlier, later, label) {
  const a = comparable(earlier.messages)
  const b = comparable(later.messages)
  assert.ok(b.length > a.length, `${label}: the later request is longer`)
  for (let i = 0; i < a.length; i++) {
    assert.deepEqual(
      b[i],
      a[i],
      `${label}: message ${i} of ${a.length} differs, so the cached prefix is lost`,
    )
  }
  assert.deepEqual(later.system, earlier.system, `${label}: same system prompt`)
  assert.deepEqual(later.tools, earlier.tools, `${label}: same tools`)
}

const sent = body => JSON.stringify(body.messages)

// The goal the running session saved last (<config>/projects/*/<id>/goal.json).
function savedGoal(config) {
  let latest
  const projects = join(config, 'projects')
  if (!existsSync(projects)) return undefined
  for (const project of readdirSync(projects)) {
    const projectDir = join(projects, project)
    for (const entry of readdirSync(projectDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const file = join(projectDir, entry.name, 'goal.json')
      if (!existsSync(file)) continue
      try {
        const goal = JSON.parse(readFileSync(file, 'utf8'))
        if (!latest || goal.updatedAt > latest.updatedAt) latest = goal
      } catch {
        // Mid-write: read it on the next poll.
      }
    }
  }
  return latest
}

// One sealed Tau session against a scripted mock. `reply(body, n)` answers the
// n-th main request (1-based); `drive(session)` types into the terminal.
async function runSession(pty, { reply, drive, args = [], root: givenRoot }) {
  const temporaryRoot = realpathSync.native(tmpdir())
  const root =
    givenRoot ??
    realpathSync.native(mkdtempSync(join(temporaryRoot, 'tau goal loop ')))
  const project = join(root, 'project')
  const config = join(root, 'config')
  const key = 'sk-ant-goal-fixture-' + 'x'.repeat(24)
  if (!givenRoot) {
    mkdirSync(project)
    write(join(project, 'input.txt'), 'Read-only fixture input')
    write(join(project, '.claude', 'settings.json'), {
      promptSuggestionEnabled: false,
      permissions: { allow: ['Read'] },
      cleanupPeriodDays: 30,
      // No animated wordmark: an idle terminal stays quiet, so settle()
      // can tell when Tau is done drawing.
      prefersReducedMotion: true,
    })
    write(join(config, '.claude.json'), {
      theme: 'dark',
      hasCompletedOnboarding: true,
      lastOnboardingVersion: '99.0.0',
      activeProvider: 'firstParty',
      customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
      projects: {
        [project]: {
          hasTrustDialogAccepted: true,
          hasCompletedProjectOnboarding: true,
        },
      },
    })
    // No shell snapshot (a file where its folder would go): building one can
    // outlast its 10 s limit on Windows and leave Git Bash running after the
    // test. Commands still run in the same shell, as a login shell.
    write(join(config, 'shell-snapshots'), '')
  }
  const requests = []
  const failures = []
  const isMain = body => body.tools?.some(tool => tool.name === 'Read')
  const main = () => requests.filter(isMain)
  const server = createServer(async (request, response) => {
    try {
      if (request.method === 'HEAD') return response.end()
      if (!request.url.includes('/messages') || request.url.includes('count_tokens')) {
        return response.end('{"input_tokens":1}')
      }
      request.setEncoding('utf8')
      let raw = ''
      for await (const part of request) raw += part
      const body = JSON.parse(raw)
      requests.push(body)
      const answer = isMain(body)
        ? reply(body, main().length)
        : { value: JSON.stringify({ title: 'Goal fixture', name: 'goal-fixture' }) }
      if (answer.holdMs) await pause(answer.holdMs)
      if (response.destroyed || response.writableEnded) return
      const usage = { input: answer.input ?? 100, output: answer.output ?? 10 }
      if (body.stream) {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end(streamReply(answer.value, body.model, usage))
      } else {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            id: 'msg_goal_fixture',
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [{ type: 'text', text: String(answer.value) }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: usage.input, output_tokens: usage.output },
          }),
        )
      }
    } catch (error) {
      if (response.destroyed) return
      failures.push(String(error.stack ?? error))
      response.writeHead(500)
      response.end(JSON.stringify({ error: { message: String(error) } }))
    }
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(CLAUDE|ANTHROPIC|OPENAI|GEMINI|TAU_|CLAUDEX|CODEX_)/i.test(name),
    ),
  )
  Object.assign(env, {
    CLAUDE_CONFIG_DIR: config,
    TAU_SKIP_PREFLIGHT: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_AUTOUPDATER: '1',
    ANTHROPIC_API_KEY: key,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
    NO_PROXY: '127.0.0.1,localhost',
    ENABLE_TOOL_SEARCH: 'false',
    DISABLE_AUTO_COMPACT: '1',
  })
  let term
  let raw = ''
  let lastOutputAt = Date.now()
  let exited = false
  // Letters that already stand where they belong are not drawn again: the raw
  // output can lack some of a text that the terminal shows whole.
  const { Terminal } = createRequire(import.meta.url)('@xterm/headless')
  const view = new Terminal({ cols: 160, rows: 50, allowProposedApi: true })
  const rows = () => {
    const { active } = view.buffer
    return Array.from({ length: active.length }, (_, row) =>
      active.getLine(row).translateToString(true),
    )
  }
  const visible = () => rows().join('')
  // The prompt box, once it holds this text and no paste is on its way in:
  // until then Enter is not taken. With no TERM, Windows draws a plain pointer.
  const boxHolds = text => {
    const drawn = rows()
    const pointer = /^\s*│\s*[❯>]\s*/
    const box = drawn.slice(drawn.findLastIndex(row => pointer.test(row))).join('')
    return box.replace(pointer, '').startsWith(text) && !box.includes('Pasting text')
  }
  const shows = text =>
    [stripVTControlCharacters(raw), visible()].some(drawn =>
      drawn.replace(/\s+/g, '').includes(text.replace(/\s+/g, '')),
    )
  const details = () =>
    JSON.stringify({
      failures,
      requests: main().map(body => sent(body).slice(-700)),
      screen: stripVTControlCharacters(raw).slice(-3000),
    })
  const session = {
    root,
    project,
    config,
    requests,
    main,
    shows,
    details,
    // Where the output is now, to look only at what is drawn after it.
    mark: () => raw.length,
    showsSince: (from, text) =>
      stripVTControlCharacters(raw.slice(from))
        .replace(/\s+/g, '')
        .includes(text.replace(/\s+/g, '')),
    // Waits until the terminal has been quiet for a moment: the turn, or the
    // dialog that just closed, is done drawing, so typed keys reach the prompt.
    async settle(quietMs = 600, maxMs = 8_000) {
      const until = Date.now() + maxMs
      while (Date.now() < until && Date.now() - lastOutputAt < quietMs) {
        await pause(50)
      }
    },
    async type(text, { settle = true } = {}) {
      if (settle) await this.settle()
      term.write(`\x1b[200~${text}\x1b[201~`)
      await waitFor(() => boxHolds(text), `"${text}" in the prompt box`, 45_000, details)
      term.write('\r')
    },
    async press(keys, { settle = true } = {}) {
      if (settle) await this.settle()
      term.write(keys)
      await pause(300)
    },
    waitFor: (check, label, ms = 45_000) => waitFor(check, label, ms, details),
    waitForMain: (count, ms = 45_000) =>
      waitFor(() => main().length >= count, `main request ${count}`, ms, details),
    waitForScreen: (text, ms = 45_000) =>
      waitFor(() => shows(text), `"${text}" on screen`, ms, details),
  }
  try {
    term = pty.spawn(
      process.execPath,
      [
        cli,
        '--setting-sources',
        'project',
        '--model',
        'claude-sonnet-4-6',
        '--tools',
        'Read',
        ...args,
      ],
      { name: 'xterm-256color', cols: 160, rows: 50, cwd: project, env },
    )
    term.onData(value => {
      raw += value
      view.write(value)
      lastOutputAt = Date.now()
    })
    term.onExit(() => {
      exited = true
    })
    const ready = replStartupReady(term)
    await waitFor(() => ready(raw), 'REPL startup', 60_000, details)
    await pause(1500)
    await drive(session)
    assert.equal(failures.length, 0, details())
    term.write('/exit')
    await pause(250)
    term.write('\r')
    await waitFor(() => exited, 'clean exit', 20_000, details)
    term = undefined
    return session
  } finally {
    if (process.env.GOAL_PROBE_RAW) writeFileSync(process.env.GOAL_PROBE_RAW, raw)
    if (term) {
      term.kill()
      await pause(400)
    }
    server.closeAllConnections()
    await new Promise(done => server.close(done))
  }
}

async function removeRoot(root) {
  const temporaryRoot = realpathSync.native(tmpdir())
  const child = relative(temporaryRoot, root)
  assert.ok(child && !child.startsWith('..') && !isAbsolute(child))
  // Let ConPTY's asynchronous disposal release the working directory.
  await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
}

const scenarios = {
  // The loop's hidden message is kept: the request after the loop starts with
  // every message the loop's last request sent.
  async 'cache-prefix'(pty) {
    let achievedShown = false
    const session = await runSession(pty, {
      reply: (body, n) =>
        n === 1
          ? { value: 'Working on it.' }
          : n === 2
            ? { value: `Hello there.\n${COMPLETE}` }
            : { value: 'You are welcome.' },
      async drive(s) {
        await s.type('/goal say hello to the user')
        await s.waitForMain(2)
        assert.ok(sent(s.main()[1]).includes(NUDGE), 'the loop sent its nudge')
        await s.waitForScreen('Hello there.')
        await pause(2000)
        await s.type('thanks')
        await s.waitForMain(3)
        await s.waitForScreen('You are welcome.')
        achievedShown = s.shows('Goal achieved: say hello to the user')
        assert.ok(!s.shows(NUDGE), 'the nudge stays hidden in the terminal')
      },
    })
    const [first, second, third] = session.main()
    assertPrefix(first, second, 'loop request')
    assertPrefix(second, third, 'first request after the loop')
    assert.ok(sent(third).includes(NUDGE), 'the conversation kept the nudge')
    assert.ok(achievedShown, 'the user sees that the goal was achieved')
    await removeRoot(session.root)
  },

  // Esc during a goal turn pauses the goal; an unrelated message afterwards
  // gets an answer and nothing more.
  async 'esc-pauses'(pty) {
    const session = await runSession(pty, {
      reply: (body, n) =>
        n === 1 ? { value: 'Still counting.', holdMs: 15_000 } : { value: 'Paris.' },
      async drive(s) {
        await s.type('/goal count to three')
        await s.waitForMain(1)
        await pause(800)
        // While the model is still working: the spinner never goes quiet.
        await s.press('\x1b', { settle: false })
        await s.waitForScreen('Goal paused: you interrupted it.')
        await pause(1000)
        await s.type('what is the capital of France?')
        await s.waitForMain(2)
        await s.waitForScreen('Paris.')
        await pause(4000)
        assert.equal(s.main().length, 2, 'no goal turn followed the answer')
        assert.ok(!sent(s.main()[1]).includes(NUDGE))
        await s.type('/goal status')
        await s.waitForScreen('Status: paused')
      },
    })
    await removeRoot(session.root)
  },

  // /clear starts a conversation without the goal; /resume of the first
  // session (in the REPL, and at launch) brings the goal back, paused, with
  // a notice.
  async 'clear-and-resume'(pty) {
    const findGoalSession = config => {
      const projectDir = readdirSync(join(config, 'projects')).map(name =>
        join(config, 'projects', name),
      )[0]
      const id = readdirSync(projectDir)
        .filter(name => name.endsWith('.jsonl'))
        .map(name => name.slice(0, -'.jsonl'.length))
        .find(id =>
          readFileSync(join(projectDir, `${id}.jsonl`), 'utf8').includes('tidy up the fixtures'),
        )
      return { projectDir, id }
    }
    const first = await runSession(pty, {
      reply: () => ({ value: `I need the API key from you.\n${BLOCKED}` }),
      async drive(s) {
        await s.type('/goal tidy up the fixtures')
        await s.waitForScreen('Goal paused: the agent reported it is blocked')
        await s.type('/clear')
        await pause(2500)
        await s.type('/goal status')
        await s.waitForScreen('No goal set.')
        const { id } = findGoalSession(s.config)
        assert.ok(id, 'the first session was saved')
        await s.type(`/resume ${id}`)
        await s.waitForScreen('This session has a paused goal: tidy up the fixtures')
        await pause(1000)
        await s.type('/goal status')
        await s.waitForScreen('Status: paused')
      },
    })
    const { projectDir, id: goalSession } = findGoalSession(first.config)
    assert.ok(goalSession, 'the first session was saved')
    const saved = JSON.parse(readFileSync(join(projectDir, goalSession, 'goal.json'), 'utf8'))
    assert.equal(saved.status, 'paused')
    const resumed = await runSession(pty, {
      root: first.root,
      args: ['--resume', goalSession],
      reply: () => ({ value: 'unused' }),
      async drive(s) {
        await s.waitForScreen('This session has a paused goal: tidy up the fixtures')
        await s.type('/goal status')
        await s.waitForScreen('Status: paused')
      },
    })
    assert.equal(resumed.main().length, 0, 'resuming asks the model nothing')
    await removeRoot(first.root)
  },

  // Replacing an unfinished goal asks first; a finished one is replaced
  // without asking. /goal edit changes the text and keeps the goal paused.
  // Outcomes are read from the saved goal, not the screen: the terminal only
  // redraws the cells that change, so text that repeats where an earlier
  // line stood (like "third aim") never reaches the output whole.
  async 'replace-and-edit'(pty) {
    const session = await runSession(pty, {
      // Decided by the newest message: older goals stay in the history.
      reply: body =>
        JSON.stringify(body.messages.at(-1)).includes('Goal: second aim')
          ? { value: `Done.\n${COMPLETE}` }
          : { value: `I need a decision.\n${BLOCKED}` },
      async drive(s) {
        const goalIs = (description, status) => () => {
          const goal = savedGoal(s.config)
          return goal?.description === description && goal.status === status
        }
        const drawnSince = (from, text, label) =>
          s.waitFor(() => s.showsSince(from, text), label)

        await s.type('/goal first aim')
        await s.waitFor(goalIs('first aim', 'paused'), 'the first goal pauses')

        // Unfinished: the dialog asks; Esc keeps the current goal.
        let from = s.mark()
        await s.type('/goal other aim')
        await drawnSince(from, 'Replace the current goal?', 'the replace dialog')
        await s.press('\x1b')
        await drawnSince(from, 'Kept the current goal.', 'the goal kept')
        assert.ok(goalIs('first aim', 'paused')(), 'Esc changed nothing')

        // Asked again; Enter takes the first choice, "Replace it".
        from = s.mark()
        await s.type('/goal second aim')
        await drawnSince(from, 'Replace it and start the new goal', 'the replace dialog again')
        await s.press('\r')
        await s.waitFor(goalIs('second aim', 'achieved'), 'the new goal, done')

        // Finished goals cannot be edited, and are replaced without asking.
        from = s.mark()
        await s.type('/goal edit')
        await drawnSince(from, 'No unfinished goal to edit.', 'the edit refusal')
        await s.type('/goal third aim')
        await s.waitFor(goalIs('third aim', 'paused'), 'the third goal, started at once')

        // Esc leaves the goal as it was.
        from = s.mark()
        await s.type('/goal edit')
        await drawnSince(from, 'Change the text', 'the edit field')
        await s.press('\x1b')
        await drawnSince(from, 'Goal unchanged.', 'the edit cancelled')
        assert.ok(goalIs('third aim', 'paused')(), 'Esc changed nothing')

        // Typing reaches the field: "n", "y" and space are text here.
        from = s.mark()
        await s.type('/goal edit')
        await drawnSince(from, 'Change the text', 'the edit field again')
        for (const character of ' now') {
          await s.press(character)
        }
        await s.press('\r')
        await s.waitFor(goalIs('third aim now', 'paused'), 'the edited goal, still paused')
      },
    })
    const sentGoals = session.main().map(body => sent(body))
    assert.ok(
      !sentGoals.some(text => text.includes('Goal: other aim')),
      'the cancelled goal never started',
    )
    assert.ok(
      sentGoals.some(text => text.includes('Goal: third aim')),
      'the third goal started without a dialog',
    )
    await removeRoot(session.root)
  },

  // POSIX syntax in a check command, on every platform.
  async 'posix-check'(pty) {
    const session = await runSession(pty, {
      reply: () => ({ value: 'Checked.' }),
      async drive(s) {
        await s.type('/goal keep missing.txt away --check ! test -f missing.txt >/dev/null')
        await s.waitForMain(1)
        await s.waitForScreen('Checked.')
        await pause(4000)
        assert.equal(s.main().length, 1, 'the check passed after the first turn')
        await s.waitForScreen('Goal achieved: keep missing.txt away')
      },
    })
    await removeRoot(session.root)
  },

  // A token budget: one wrap-up message mid-turn, the goal pauses at the end
  // of the turn, and the next request still starts with what the loop sent.
  async 'token-budget'(pty) {
    const session = await runSession(pty, {
      reply: (body, n) =>
        n === 1
          ? {
              value: [{ name: 'Read', input: { file_path: 'input.txt' } }],
              input: 5_000,
            }
          : n === 2
            ? { value: 'Done what I could; the rest needs another run.' }
            : { value: 'Noted.' },
      async drive(s) {
        await s.type('/goal read everything --tokens 1k')
        await s.waitForMain(2)
        assert.ok(
          sent(s.main()[1]).includes('The token budget for the goal is used up'),
          'the wrap-up message went out after the tool round',
        )
        await s.waitForScreen('Goal paused: the token budget is used up')
        await pause(2000)
        assert.equal(s.main().length, 2, 'no goal turn after the budget')
        await s.type('ok')
        await s.waitForMain(3)
        await s.waitForScreen('Noted.')
      },
    })
    const [, second, third] = session.main()
    assertPrefix(second, third, 'first request after the budget stop')
    await removeRoot(session.root)
  },

  // No goal at all: dumps the main requests so two builds can be compared.
  async 'no-goal'(pty) {
    const session = await runSession(pty, {
      reply: (body, n) =>
        n === 1
          ? { value: [{ name: 'Read', input: { file_path: 'input.txt' } }] }
          : n === 2
            ? { value: 'It says it is a read-only fixture.' }
            : { value: 'Bye.' },
      async drive(s) {
        await s.type('what does input.txt say?')
        await s.waitForScreen('It says it is a read-only fixture.')
        await s.type('thanks, bye')
        await s.waitForMain(3)
        await s.waitForScreen('Bye.')
      },
    })
    const [first, second, third] = session.main()
    assertPrefix(first, second, 'tool round')
    assertPrefix(second, third, 'next turn')
    if (process.env.GOAL_PROBE_DUMP) {
      const text = JSON.stringify(session.main())
        .split(session.root.replace(/\\/g, '\\\\')).join('<ROOT>')
        .split(session.root).join('<ROOT>')
      writeFileSync(process.env.GOAL_PROBE_DUMP, text)
    }
    await removeRoot(session.root)
  },
}

const probeIndex = process.argv.indexOf(PROBE)
if (probeIndex !== -1) {
  const pty = await loadPty()
  try {
    await scenarios[process.argv[probeIndex + 1]](pty)
    process.exit(0)
  } catch (error) {
    process.stderr.write(String(error.stack ?? error) + '\n', () => process.exit(1))
  }
} else {
  for (const name of Object.keys(scenarios)) {
    test(`real REPL /goal: ${name}`, { timeout: 200_000 }, async t => {
      try {
        await execute(process.execPath, [fileURLToPath(import.meta.url), PROBE, name], {
          env: process.env,
          timeout: 190_000,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
        })
      } catch (error) {
        if (error.code !== PTY_MISSING) {
          throw new Error(`${error.message}\n${error.stderr ?? ''}`)
        }
        t.skip('node-pty is not installed')
      }
    })
  }
}
