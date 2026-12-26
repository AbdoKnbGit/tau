import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadMcpRuntime } from './helpers/mcp-built-runtime.mjs'

// Tau writes an approved `sed -i` itself, from the text its dialog showed. The
// file must keep its encoding and its line endings.
const fixture = mkdtempSync(join(realpathSync(tmpdir()), 'tau-sed-edit-'))
process.env.CLAUDE_CONFIG_DIR = join(fixture, 'config')
process.env.DISABLE_TELEMETRY = '1'

const r = await loadMcpRuntime({ paths: ['src/tools/BashTool/BashTool.tsx'], exports: ['BashTool'] })

test.after(async () => {
  await r.disposeToolBridge()
  rmSync(fixture, { recursive: true, force: true })
})

const latin1 = text => Buffer.from(text, 'latin1')
const utf8 = text => Buffer.from(text, 'utf8')
const utf16 = text => Buffer.from(`\ufeff${text}`, 'utf16le')

async function sed(before, newContent) {
  const filePath = join(fixture, 'file.txt')
  writeFileSync(filePath, before)
  const context = {
    abortController: new AbortController(),
    getAppState: () => ({}),
    readFileState: new Map(),
    updateFileHistoryState() {},
  }
  const run = r.BashTool.call(
    { command: "sed -i 's/red/blue/' file.txt", _simulatedSedEdit: { filePath, newContent } },
    context,
  )
  return { run, onDisk: () => readFileSync(filePath) }
}

for (const [name, before, shown, after] of [
  ['UTF-8', utf8('prêt 日本\nred\n'), 'prêt 日本\nblue\n', utf8('prêt 日本\nblue\n')],
  ['Latin-1', latin1('caf\xe9\r\nred\r\n'), 'café\nblue\n', latin1('caf\xe9\r\nblue\r\n')],
  ['UTF-16', utf16('Málaga\r\nred\r\n'), '\ufeffMálaga\nblue\n', utf16('Málaga\r\nblue\r\n')],
]) {
  test(`an approved sed edit keeps a ${name} file as it is otherwise`, async () => {
    const { run, onDisk } = await sed(before, shown)
    await run
    assert.deepEqual(onDisk(), after)
  })
}

test('an approved sed edit is refused when the encoding of the file lacks a character', async () => {
  const before = latin1('caf\xe9\nred\n')
  const { run, onDisk } = await sed(before, 'café\n日本\n')
  await assert.rejects(run, /not UTF-8/)
  assert.deepEqual(onDisk(), before)
})
