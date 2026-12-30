// Run after `node build.mjs`. A session opened again in a real terminal goes on with the tools and
// system prompt it was cached with. What print mode cannot show: a window opens before its servers
// have connected, composes the prompt before the first message, and takes an agent as its own.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { openLab, pause, terminalTests, waitFor, write } from './helpers/cli-lab.mjs'

const isSummary = request => JSON.stringify(request.messages).includes('create a detailed summary')
const withoutMarkers = value => JSON.parse(JSON.stringify(value, (key, inner) => (key === 'cache_control' ? undefined : inner)))
// Anthropic reads a plain string as one text block.
const asBlocks = ({ role, content }) => ({ role, content: typeof content === 'string' ? [{ type: 'text', text: content }] : content })
const sameFront = (after, before) => {
  assert.deepEqual(after.tools.map(tool => tool.name), before.tools.map(tool => tool.name))
  assert.deepEqual(withoutMarkers(after.tools), withoutMarkers(before.tools))
  assert.deepEqual(withoutMarkers(after.system), withoutMarkers(before.system))
}
const goesOnFrom = (after, before) => {
  sameFront(after, before)
  assert.deepEqual(withoutMarkers(after.messages.slice(0, before.messages.length)).map(asBlocks), withoutMarkers(before.messages).map(asBlocks))
}

/** Opens the session with these flags, compacts it as the first thing after opening it again, and goes on twice. */
async function openCompactAndOpen(pty, lab, args) {
  const ask = async (terminal, text) => {
    const before = lab.requests.length
    await terminal.submit(text)
    await waitFor(() => lab.requests.length > before, `the request of ${text}`, 30_000, terminal.details)
    await terminal.shows(new RegExp(text === '/compact' ? 'Compacted' : `ANSWER-${before}\\b`))
    await pause(500)
    return lab.requests[before]
  }
  const session = await lab.terminal(pty, { args })
  const first = await ask(session, 'FIRST-QUESTION')
  await session.exit()
  const again = await lab.terminal(pty, { args: [...args, '--continue'] })
  const summary = await ask(again, '/compact')
  assert.ok(isSummary(summary))
  const compacted = await ask(again, 'SECOND-QUESTION')
  await again.exit()
  const third = await lab.terminal(pty, { args: [...args, '--continue'] })
  const last = await ask(third, 'THIRD-QUESTION')
  await third.exit()
  goesOnFrom(summary, first)
  sameFront(compacted, first)
  goesOnFrom(last, compacted)
  return first
}

const reply = (request, before) => (isSummary(request) ? '<summary>SUMMARY-MARKER</summary>' : `ANSWER-${before}`)

await terminalTests(import.meta.url, {
  async 'compacting right after --continue waits for slow servers, and keeps the prompt of the chosen agent'(pty) {
    const lab = await openLab('resume agent', { reply })
    try {
      write(join(lab.project, '.claude/agents/boss.md'), '---\nname: boss\ndescription: The boss\n---\nBOSS-PROMPT answer briefly.\n')
      write(join(lab.root, 'mcp.json'), { mcpServers: { late: lab.server('late', { CONNECT_DELAY_MS: 4000 }) } })
      const first = await openCompactAndOpen(pty, lab, ['--agent', 'boss', '--mcp-config', join(lab.root, 'mcp.json')])
      assert.match(JSON.stringify(first.system), /BOSS-PROMPT/)
      assert.ok(first.tools.some(tool => tool.name.startsWith('mcp__late__')), 'the first message has the tools of the slow server')
    } finally {
      await lab.close()
    }
  },
  async 'an extra folder is named from the first message on, also after a compaction and --continue'(pty) {
    const lab = await openLab('resume folder', { reply })
    try {
      const extra = join(lab.root, 'extra-folder')
      mkdirSync(extra)
      const first = await openCompactAndOpen(pty, lab, ['--add-dir', extra])
      const lines = first.system.flatMap(block => block.text.split('\n'))
      assert.equal(lines[lines.indexOf(' - Additional working directories:') + 1], `  - ${extra}`)
    } finally {
      await lab.close()
    }
  },
})
