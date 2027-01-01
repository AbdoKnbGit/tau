// Keys that a busy machine reads all at once do in a real terminal what they
// do one by one: "No" to a tool stays "No", a question that comes up behind
// another waits for its own answer, the prompt box keeps every letter, also
// while /branch switches, and the list of saved sessions loads each of them
// once. Run `node build.mjs` first.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { ESCAPE, openLab, pause, terminalTests, toolResults, waitFor, write } from './helpers/cli-lab.mjs'

const UP = '\x1b[A', DOWN = '\x1b[B', RIGHT = '\x1b[C'
const look = value => ({ name: 'mcp__bank__look', input: { value } })
/** The answer, behind its dot: macOS has one of its own. */
const DONE = /[●⏺] done/
/** The question about it; the chat above names both calls. */
const asks = value => new RegExp(`look\\(value: "${value}"\\)[^]*❯ 1\\. Yes`)

/** Waits for the prompt box to hold exactly this text. */
const boxHolds = (terminal, text) =>
  waitFor(() => /❯\s([^\n│]*)[^❯]*$/.exec(terminal.screen())?.[1].trimEnd() === text,
    `${JSON.stringify(text)} in the prompt box`, 20_000, terminal.details)

/** A lab with a server whose tool is asked about, and may run beside another. */
async function openBank(reply) {
  const lab = await openLab('typed keys', { reply })
  write(join(lab.project, '.claude/settings.json'), { enableAllProjectMcpServers: true })
  write(join(lab.project, '.mcp.json'), {
    mcpServers: {
      bank: lab.server('bank', {
        TOOLS: [{
          name: 'look',
          description: 'Looks',
          inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
          annotations: { readOnlyHint: true },
        }],
      }),
    },
  })
  return lab
}

await terminalTests(import.meta.url, {
  async 'arrows down to No and Enter, read together, turn a tool down'(pty) {
    const lab = await openBank((_, index) => [[look('one')], 'ALL-DONE'][index])
    try {
      const terminal = await lab.terminal(pty)
      await pause(1500)
      await terminal.submit('look at one')
      // An answer that needs two lines, as in a long temp folder, is drawn without the space: "2.Yes".
      await terminal.shows(/❯ 1\. Yes[^]*\d\.\s*No/, 60_000)
      const options = terminal.screen().match(/\d\.\s*(Yes|No)/g)
      assert.match(options.at(-1), /No/, terminal.screen())
      await pause(700)
      await terminal.pressUntil(/^(?![^]*1\. Yes)/, DOWN.repeat(options.length - 1) + '\r')
      await pause(1500)
      assert.equal(lab.requests.length, 1, `the tool ran\n${terminal.details()}`)
      assert.doesNotMatch(terminal.screen(), /ALL-DONE/)
    } finally {
      await lab.close()
    }
  },

  async 'a second Enter read with the first leaves the next question open'(pty) {
    const lab = await openBank((_, index) => [[look('one'), look('two')], 'ALL-DONE'][index])
    try {
      const terminal = await lab.terminal(pty)
      await pause(1500)
      await terminal.submit('look at both')
      await terminal.shows(asks('one'), 60_000)
      await pause(700)
      await terminal.pressUntil(asks('two'), '\r' + DOWN + UP + '\r')
      await pause(1500)
      assert.match(terminal.screen(), asks('two'))
      assert.equal(lab.requests.length, 1, terminal.details())
      await terminal.pressUntil(/ALL-DONE/, '\r')
      assert.deepEqual(toolResults(lab.requests[1]).map(result => result.isError), [false, false])
    } finally {
      await lab.close()
    }
  },

  async 'Enter right after the transcript leaves the question behind it open'(pty) {
    let ask
    const isTime = new Promise(done => { ask = done })
    const lab = await openBank(async (_, index) => {
      if (index === 0) await isTime
      return [[look('one')], 'ALL-DONE'][index]
    })
    try {
      const terminal = await lab.terminal(pty)
      await pause(1500)
      await terminal.submit('look at one')
      await waitFor(() => lab.requests.length === 1, 'the message', 60_000, terminal.details)
      // Ctrl+O opens the navigator, then the whole transcript, then leaves.
      await terminal.press('\x0f')
      await terminal.shows(/ctrl\+o full transcript/)
      await terminal.press('\x0f')
      await terminal.shows(/Showing detailed transcript/)
      ask()
      await pause(2000)
      await terminal.press('\x0f' + RIGHT + '\r')
      await terminal.shows(asks('one'))
      await pause(1500)
      assert.match(terminal.screen(), asks('one'))
      assert.equal(lab.requests.length, 1, terminal.details())
    } finally {
      await lab.close()
    }
  },

  async 'arrows near the end of the saved sessions load the next ones once'(pty) {
    const lab = await openLab('typed keys')
    try {
      const folder = join(lab.config, 'projects', lab.project.replace(/[^a-zA-Z0-9]/g, '-'))
      // 50 are loaded first, then 33 at a time in a terminal of this height. The last ones are not listed.
      for (let i = 0; i < 88; i++) {
        const sessionId = randomUUID(), path = join(folder, `${sessionId}.jsonl`), time = new Date(Date.now() - (i + 1) * 3_600_000)
        write(path, JSON.stringify({
          type: 'user', uuid: randomUUID(), parentUuid: null, isSidechain: i > 82, cwd: lab.project, sessionId,
          timestamp: time.toISOString(), message: { role: 'user', content: `Saved session ${i}` },
        }) + '\n')
        utimesSync(path, time, time)
      }
      const terminal = await lab.terminal(pty, { args: ['--resume'], isReady: screen => /\(1 of 50\)/.test(screen) })
      await pause(1500)
      // Past the end of what is loaded: the list waits there for the next ones.
      await terminal.press(DOWN.repeat(60))
      await terminal.shows(/\(50 of (?!50\))\d+\)/)
      await pause(1500)
      assert.match(terminal.screen(), /❯ Saved session 49\s/)
      assert.match(terminal.screen(), /\(50 of \d\d\)/)
      await terminal.press(DOWN)
      await terminal.shows(/❯ Saved session 50\s/)
      // Once all are loaded, the list goes round.
      await terminal.press(DOWN.repeat(32))
      await terminal.shows(/❯ Saved session 82\s/)
      await pause(1500)
      await terminal.press(DOWN)
      await terminal.shows(/❯ Saved session 0\s/)
    } finally {
      await lab.close()
    }
  },

  async 'the prompt box keeps every letter, and Enter runs what is typed'(pty) {
    const lab = await openLab('typed keys')
    try {
      const terminal = await lab.terminal(pty)
      await pause(1500)
      const holds = text => boxHolds(terminal, text)
      const letters = Array.from({ length: 60 }, (_, i) => String.fromCharCode(97 + i % 26))
      await terminal.press(letters.join(RIGHT))
      await holds(letters.join(''))
      await terminal.press('\x15abx\x7fc')
      await holds('abc')
      await terminal.press('\x15!ls\x7f\x7f\x7fno')
      await holds('no')
      await terminal.press('\x15/hel')
      await terminal.shows(/\/help\s+Show help/)
      await terminal.press('p\r')
      await terminal.shows(/For more help/)
      await terminal.press(ESCAPE)
      await terminal.hides(/For more help/)
      // Pressed again, as nothing happened: one message, and nothing left in the box.
      await terminal.press('hello\r\r')
      await waitFor(() => lab.requests.length === 1, 'the message', 20_000, terminal.details)
      assert.match(JSON.stringify(lab.requests[0].messages), /hello/)
      await terminal.shows(DONE)
      await holds('')
      assert.equal(lab.requests.length, 1)
    } finally {
      await lab.close()
    }
  },

  async 'a message typed while /branch switches stays in the prompt box, and Enter sends it'(pty) {
    const lab = await openLab('typed keys')
    try {
      // A hook makes the switch slow.
      const hook = join(lab.root, 'hook.mjs'), started = join(lab.root, 'started')
      write(hook, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(started)}, '')\nsetTimeout(() => {}, 2500)\n`)
      write(join(lab.config, 'settings.json'), {
        promptSuggestionEnabled: false,
        hooks: { SessionStart: [{ matcher: 'fork', hooks: [{ type: 'command', command: `node "${hook.replaceAll('\\', '/')}"` }] }] },
      })
      const terminal = await lab.terminal(pty)
      await pause(1500)
      await terminal.submit('hello')
      await terminal.shows(DONE)
      await terminal.submit('/branch')
      await waitFor(() => existsSync(started), 'the switch', 20_000, terminal.details)
      await terminal.press('and now')
      await terminal.shows(/You are now in the branch/)
      await boxHolds(terminal, 'and now')
      await terminal.press('\r')
      await waitFor(() => lab.requests.length === 2, 'the message', 20_000, terminal.details)
      assert.match(JSON.stringify(lab.requests[1].messages), /and now/)
    } finally {
      await lab.close()
    }
  },
})
