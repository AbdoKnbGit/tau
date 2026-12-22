// A local MCP server that stops by itself in an interactive session is started
// again, and the model's tool list does not move while it is: a changed list
// would cost the whole prompt cache. Real CLI, real terminal, real servers.
// Run `node build.mjs` first.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { isAlive, openLab, pause, terminalTests, toolResults, waitFor, write } from './helpers/cli-lab.mjs'

const call = (server, tool) => [{ name: `mcp__${server}__${tool}`, input: { value: 'x' } }]

async function openServers(name, reply) {
  const lab = await openLab(name, { reply, settings: { permissions: { allow: ['mcp__flaky', 'mcp__steady'] } } })
  write(join(lab.project, '.claude/settings.json'), { enableAllProjectMcpServers: true })
  write(join(lab.project, '.mcp.json'), {
    mcpServers: { flaky: lab.server('flaky', { EXIT_ON_CALL: 'tool_1' }), steady: lab.server('steady') },
  })
  return lab
}
const toolBlock = request => JSON.stringify(request.tools)

await terminalTests(import.meta.url, {
  async 'a crashed local server comes back with the same tools, mid-turn and between turns'(pty) {
    const script = [call('flaky', 'tool_1'), call('flaky', 'tool_0'), 'FIRST-DONE', call('flaky', 'tool_0'), 'SECOND-DONE']
    const lab = await openServers('crash', (_, index) => script[index])
    try {
      const terminal = await lab.terminal(pty)
      await pause(1500)
      await terminal.submit('use the flaky server')
      await terminal.shows(/FIRST-DONE/, 60_000)
      const [crashed, retried] = toolResults(lab.requests[2])
      assert.ok(crashed.isError, `the call the server died on is an error: ${crashed.text}`)
      assert.match(retried.text, /fixture result/, 'the next call reached the restarted server')
      assert.equal(lab.starts('flaky').length, 2, terminal.details())

      const [, second] = lab.starts('flaky')
      process.kill(second)
      await waitFor(() => lab.starts('flaky').length === 3, 'the restart between turns', 20_000, terminal.details)
      await terminal.submit('again')
      await terminal.shows(/SECOND-DONE/, 60_000)
      assert.match(toolResults(lab.requests[4]).at(-1).text, /fixture result/)

      assert.equal(lab.requests.length, 5)
      assert.match(toolBlock(lab.requests[0]), /mcp__flaky__tool_0.*mcp__flaky__tool_1.*mcp__steady__tool_0/)
      for (const request of lab.requests) assert.equal(toolBlock(request), toolBlock(lab.requests[0]), 'the tool list moved')
      assert.equal(lab.starts('steady').length, 1, 'the other server was left alone')

      // The last runs only: the number of one long gone may be another program's.
      const last = [lab.starts('flaky').at(-1), lab.starts('steady').at(-1)]
      await terminal.exit()
      for (const pid of last) await waitFor(() => !isAlive(pid), 'the servers to end with the session', 20_000, terminal.details)
      await pause(1500)
      assert.equal(lab.starts('flaky').length, 3, 'a server closed by the exit is not started again')
    } finally {
      await lab.close()
    }
  },

  async 'a server that keeps stopping is left alone after a few restarts, and /mcp says why'(pty) {
    const restarts = 5
    const lab = await openServers('crash loop')
    try {
      const terminal = await lab.terminal(pty)
      const runs = () => lab.starts('flaky')
      for (let stopped = 0; stopped <= restarts; stopped++) {
        // Once connected: a server that dies while starting is another matter.
        await waitFor(() => lab.lists('flaky').length > stopped, `run ${stopped + 1} of the server`, 20_000, terminal.details)
        await pause(700)
        process.kill(runs().at(-1))
      }
      await pause(2500)
      assert.equal(runs().length, restarts + 1, 'the sixth stop is the last')
      assert.equal(lab.starts('steady').length, 1)
      await terminal.submit('/mcp')
      await terminal.shows(/flaky.*failed/)
      await terminal.press('\r')
      await terminal.shows(/Problem:\s+it stopped 6 times within 10 minutes/)
    } finally {
      await lab.close()
    }
  },
})
