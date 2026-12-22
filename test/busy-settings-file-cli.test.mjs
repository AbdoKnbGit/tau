// A settings file that takes no writes, because a second Tau, a virus scanner
// or a read-only folder holds it, does not stop Tau: it goes on without the
// notes it keeps there for itself. Run `node build.mjs` first.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, renameSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { cli, openLab, terminalTests } from './helpers/cli-lab.mjs'

const execute = promisify(execFile)

/** A lab whose settings file, and nothing else, refuses to be written. */
async function openBusyLab(options) {
  const lab = await openLab('busy settings', { state: { mcpServers: { absent: { command: 'no-such-program-xyz', args: [] } } }, ...options })
  const file = join(lab.config, '.claude.json')
  let kept = file
  if (process.platform !== 'win32') {
    // Who may write a folder may replace a file in it, so this one gets a folder of its own.
    kept = join(lab.root, 'kept', '.claude.json')
    mkdirSync(dirname(kept))
    renameSync(file, kept)
    symlinkSync(kept, file)
    chmodSync(dirname(kept), 0o555)
  }
  chmodSync(kept, 0o444)
  const before = readFileSync(kept, 'utf8')
  return {
    ...lab,
    isUntouched: () => readFileSync(kept, 'utf8') === before,
    close() {
      if (kept !== file) chmodSync(dirname(kept), 0o755)
      chmodSync(kept, 0o644)
      return lab.close()
    },
  }
}

await terminalTests(import.meta.url, {
  'a first start does what it was asked, and keeps one id for all its requests': async () => {
    const lab = await openBusyLab({ reply: (_, index) => index === 0 ? [{ name: 'Glob', input: { pattern: '*.md' } }] : 'done' })
    try {
      const run = (...args) => execute(process.execPath, [cli, ...args], { cwd: lab.project, env: lab.env, windowsHide: true })
        .then(({ stdout }) => stdout, error => `exit ${error.code}: ${error.stdout}${error.stderr}`)
      const [got, list, answer] = await Promise.all([run('mcp', 'get', 'absent'), run('mcp', 'list'), lab.print('hello')])
      assert.match(got, /"no-such-program-xyz" was not found/)
      assert.match(list, /^absent: .*Failed to connect/m)
      assert.equal(answer.code, 0, answer.stderr)
      const ids = lab.requests.map(request => request.metadata.user_id)
      assert.equal(ids.length, 2)
      assert.equal(ids[0], ids[1])
      assert.ok(lab.isUntouched(), 'the settings file took no write')
    } finally { await lab.close() }
  },

  'a session opens, answers and ends': async pty => {
    const lab = await openBusyLab()
    try {
      const terminal = await lab.terminal(pty)
      await terminal.type('hello')
      await terminal.shows(/❯\shello/)
      await terminal.press('\r')
      await terminal.shows(/[●⏺] done/)
      await terminal.exit()
      assert.ok(lab.isUntouched(), 'the settings file took no write')
    } finally { await lab.close() }
  },
})
