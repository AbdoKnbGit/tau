// The view-only windows (/context, /statistics, /skills) in a real terminal.
// Opened while a reply runs, they leave the reply and the next request alone.
// Nobody asked for one that a mod runs, so that one is printed.
// Run `node build.mjs` first.
import assert from 'node:assert/strict'
import { stripVTControlCharacters } from 'node:util'
import { ESCAPE, openLab, pause, terminalTests, waitFor } from './helpers/cli-lab.mjs'

const CTRL_C = '\x03'
const REPORT = { context: /Estimated usage by category/, statistics: /Subagents: launches 0/, skills: /description tokens|No skills found/ }
const HINT = /Esc to close/

/** The conversation's requests: the others count tokens for /context. */
const turns = lab => lab.requests.filter(request => request.stream)
/** What a cached prefix is made of: the cache marks move and a text is also written as a block. */
const prefix = messages => JSON.parse(JSON.stringify(messages, (key, value) => (key === 'cache_control' ? undefined : value)))
  .map(({ role, content }) => ({ role, content: typeof content === 'string' ? [{ type: 'text', text: content }] : content }))
const gridColumns = terminal =>
  Math.max(...terminal.screen().split('\n').map(line => (/^\s*((?:[⛁⛀⛶⛝] )+)/u.exec(`${line} `)?.[1].length ?? 0) / 2))

await terminalTests(import.meta.url, {
  async 'they open during a reply, Esc and Ctrl+C close only them, and the next request keeps its prefix'(pty) {
    let finish
    const held = new Promise(done => { finish = () => done('FIRST ANSWER') })
    const lab = await openLab('view busy', { reply: request => (request.stream ? held : 'counted') })
    try {
      const terminal = await lab.terminal(pty)
      await terminal.submit('Take your time.')
      await waitFor(() => turns(lab).length === 1, 'the first request', 20_000, terminal.details)
      for (const [command, key] of [['context', ESCAPE], ['statistics', CTRL_C], ['skills', CTRL_C], ['context', CTRL_C]]) {
        await terminal.submit(`/${command} `)
        await terminal.shows(REPORT[command])
        await terminal.press(key)
        await terminal.hides(REPORT[command])
        assert.ok(!terminal.hasExited, `/${command}`)
      }
      finish()
      await terminal.shows(/FIRST ANSWER/)
      await terminal.submit('And now?')
      await waitFor(() => turns(lab).length === 2, 'the second request', 20_000, terminal.details)
      const [first, second] = turns(lab)
      assert.deepEqual(prefix(second.messages).slice(0, first.messages.length), prefix(first.messages))
      assert.deepEqual([second.system, second.tools], [first.system, first.tools])
      assert.doesNotMatch(JSON.stringify(second.messages), /dismissed|local-command/)
    } finally {
      await lab.close()
    }
  },

  async '/context opens before its numbers are there, stays closed once closed, and fits another width'(pty) {
    let finish
    const counting = new Promise(done => { finish = () => done('counted') })
    const lab = await openLab('view slow', { reply: request => (request.stream ? 'ANSWERED' : counting) })
    try {
      const terminal = await lab.terminal(pty)
      await terminal.submit('/context ')
      await terminal.shows(/Loading\.\.\./)
      await terminal.press(ESCAPE)
      await terminal.hides(/Loading\.\.\./)
      finish()
      await pause(1500)
      assert.doesNotMatch(terminal.screen(), REPORT.context)
      await terminal.submit('/context ')
      await terminal.shows(/Refreshed .*\d/)
      // The lab's model has a 1M window, which gets the wide grid.
      await waitFor(() => gridColumns(terminal) === 20, 'the grid', 10_000, terminal.details)
      const [refreshed] = /Refreshed .*\d/.exec(terminal.screen())
      terminal.resize(70)
      await waitFor(() => gridColumns(terminal) === 5, 'the narrow grid', 10_000, terminal.details)
      assert.ok(terminal.screen().includes(refreshed), 'the numbers were not counted again')
      terminal.resize(140)
      await waitFor(() => gridColumns(terminal) === 20, 'the wide grid', 10_000, terminal.details)
      await terminal.press(ESCAPE)
      await terminal.hides(REPORT.context)
    } finally {
      await lab.close()
    }
  },

  async 'one that a mod runs is printed, and the model reads it'(pty) {
    const lab = await openLab('view mod', { reply: () => 'ANSWERED' })
    const folder = lab.plugin('helper', {
      'hooks/hooks.json': { modules: ['./register.ts'] },
      'hooks/register.ts': `export function register(on: any) {
        on('session.start', async ($: any, e: any, next: any) => {
          await $.command.register({ name: 'both', description: 'Runs two commands' })
          return next(e)
        })
        on('command.run', { command: 'both' }, async ($: any) => {
          await $.command.run({ command: 'context' })
          await $.command.run({ command: 'statistics' })
          return { text: 'ASKED' }
        })
      }`,
    })
    try {
      const terminal = await lab.terminal(pty, { args: ['--plugin-dir', folder] })
      await terminal.submit('/both ')
      // The second one runs only because the first left no window behind.
      await terminal.shows(REPORT.statistics)
      assert.doesNotMatch(terminal.screen(), HINT)
      await terminal.submit('What did they show?')
      await waitFor(() => turns(lab).length === 1, 'the request', 20_000, terminal.details)
      const sent = stripVTControlCharacters(prefix(turns(lab)[0].messages).flatMap(message => message.content.map(block => block.text)).join(' '))
      assert.match(sent, REPORT.statistics)
      assert.match(sent, REPORT.context)
    } finally {
      await lab.close()
    }
  },
})
