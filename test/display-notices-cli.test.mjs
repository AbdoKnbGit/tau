// What two places on the screen say: the effort notice after a switch of models, and the line
// under LM Studio's address in /provider. In real terminals of the built CLI.
import assert from 'node:assert/strict'
import { openLab, pause, terminalTests, waitFor } from './helpers/cli-lab.mjs'

/** A lab whose programs have an empty home folder too: /provider shows what is signed in there.
 * npm looks for a newer Tau from that folder, and would hold it for a minute of retries. */
async function open(name) {
  const lab = await openLab(name)
  Object.assign(lab.env, { HOME: lab.root, USERPROFILE: lab.root, npm_config_fetch_retries: '0' })
  return lab
}

/** Goes down a list that marks its row with `>` to the row that reads `wanted`, and opens it. */
async function choose(window, wanted) {
  const row = () => window.screen().match(/^ *> (.+)$/m)?.[1] ?? ''
  await waitFor(row, 'a list', 20_000, window.details)
  for (let moves = 0; !wanted.test(row()); moves++) {
    assert.ok(moves < 60, `no row reads ${wanted}\n${window.details()}`)
    const before = row()
    await window.press('\x1b[B', 0)
    await waitFor(() => row() !== before, 'the next row', 20_000, window.details)
  }
  await window.press('\r', 0)
}

await terminalTests(import.meta.url, {
  async 'the effort notice follows a switch of models at once, and goes when its time is up'(pty) {
    const lab = await open('effort notice')
    try {
      const window = await lab.terminal(pty) // Sonnet 4.6, whose level is high
      await window.shows(/● high · \/effort/)
      await window.submit('/model opus') // Opus, whose level is medium
      await window.shows(/◐ medium · \/effort/)
      assert.doesNotMatch(window.screen(), /high · \/effort/)
      await pause(3000)
      // Each level shows for 12 seconds of its own, not for what is left of the one before.
      const sent = Date.now()
      await window.submit('/effort low')
      await window.shows(/○ low · \/effort/)
      assert.doesNotMatch(window.screen(), /medium · \/effort/)
      await window.hides(/· \/effort/, 30_000)
      assert.ok(Date.now() - sent > 11_000, `gone after ${Date.now() - sent} ms`)
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async "the line under LM Studio's address reads right"(pty) {
    const lab = await open('address screen')
    try {
      const window = await lab.terminal(pty)
      await window.submit('/provider')
      await choose(window, /^LM Studio/)
      await window.shows(/URL/)
      await choose(window, /URL/)
      await window.shows(/Set LM Studio base URL/)
      await window.shows(/Enter to submit · Esc to go back/)
      assert.doesNotMatch(window.screen(), /Â/)
    } finally {
      await lab.close()
    }
  },
})
