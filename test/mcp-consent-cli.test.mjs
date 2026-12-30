// A tool whose MCP server asks for a person (`anthropic/requiresUserInteraction`)
// is asked about on every call, in a real terminal, with no way to wave the
// next ones through: not bypass mode, not an allow rule, not the prompt itself.
// Run `node build.mjs` first.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { ESCAPE, openLab, pause, terminalTests, toolResults, write } from './helpers/cli-lab.mjs'

const pay = amount => [{ name: 'mcp__bank__pay', input: { value: amount } }]

await terminalTests(import.meta.url, {
  async 'bypass mode and an allow rule still ask for each call, with only yes or no'(pty) {
    const lab = await openLab('consent terminal', {
      reply: (_, index) => [pay('5'), pay('6'), 'ALL-DONE'][index],
      settings: {
        permissions: { allow: ['mcp__bank'], defaultMode: 'bypassPermissions' },
        skipDangerousModePermissionPrompt: true,
      },
    })
    try {
      write(join(lab.project, '.claude/settings.json'), { enableAllProjectMcpServers: true })
      write(join(lab.project, '.mcp.json'), {
        mcpServers: {
          bank: lab.server('bank', {
            TOOLS: [{
              name: 'pay',
              description: 'Pays',
              inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
              _meta: { 'anthropic/requiresUserInteraction': true },
            }],
          }),
        },
      })
      const terminal = await lab.terminal(pty)
      await pause(1500)
      await terminal.submit('pay the bill')
      for (const amount of ['5', '6']) {
        await terminal.shows(new RegExp(`value: "${amount}"`), 60_000)
        // The whole question: a slow machine draws it piece by piece.
        await terminal.shows(/wants a person to approve every call of this tool[^]*❯ 1\. Yes\s+2\. No/)
        const screen = terminal.screen()
        assert.doesNotMatch(screen, /don't ask again|bypass permissions for this session/, screen)
        // Enter counts once the question has been up for a moment.
        if (amount === '5') await terminal.pressUntil(/value: "6"|^(?![^]*1\. Yes)/, '\r')
      }
      // Escape turns the second one down.
      await terminal.press(ESCAPE)
      await terminal.hides(/value: "6"\)?[^]*1\. Yes/)
      await pause(700)
      assert.equal(lab.requests.length, 2, terminal.details())
      assert.match(toolResults(lab.requests[1])[0].text, /fixture result/, 'the approved call ran')
    } finally {
      await lab.close()
    }
  },
})
