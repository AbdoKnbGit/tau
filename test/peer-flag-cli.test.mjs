// Run after `node build.mjs`: node --test test/peer-flag-cli.test.mjs
// `tau --peer` starts a session that takes tasks from orchestrators at once, as
// /peers on does, and /peers off stops it. It refuses --print (no session to
// take tasks), --orchestrate (a session either takes tasks or sends them) and
// --peer-of (tasks from one orchestrator only).
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { replStartupReady } from './helpers/repl-startup.mjs'
import { anthropicReply } from './mcp-instructions/anthropic-reply.mjs'

const execute = promisify(execFile)
const PTY_MISSING = 77
const cli = resolve(process.env.PROBE_CLI ?? 'dist/cli.mjs')
const pause = ms => new Promise(done => setTimeout(done, ms))
const write = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value)) }

// node-pty is optional, and npm ships its macOS helper without the execute bit.
async function loadPty() {
  let pty
  try {
    const loaded = await import('node-pty')
    pty = loaded.default ?? loaded
  } catch { process.exit(PTY_MISSING) }
  if (process.platform === 'darwin') {
    const helper = join(dirname(createRequire(import.meta.url).resolve('node-pty/package.json')), 'prebuilds', `darwin-${process.arch}`, 'spawn-helper')
    if (existsSync(helper)) chmodSync(helper, 0o755)
  }
  return pty
}

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'tau peer flag '))
  const project = join(root, 'project'), config = join(root, 'config')
  const key = 'sk-ant-peer-flag-' + 'x'.repeat(24)
  mkdirSync(project)
  write(join(config, '.claude.json'), { theme: 'dark', hasCompletedOnboarding: true, lastOnboardingVersion: '99.0.0', activeProvider: 'firstParty',
    customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] }, projects: { [project]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } })
  return { root, project, config, key }
}

function sealedEnv({ config, root, key }, modelPort) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CLAUDE|ANTHROPIC|OPENAI|GEMINI|TAU_|CLAUDEX|CODEX_)/i.test(name)))
  return Object.assign(env, { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_PLUGIN_CACHE_DIR: join(root, 'cache'), TAU_SKIP_PREFLIGHT: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
    ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: `http://127.0.0.1:${modelPort}`, NO_PROXY: '127.0.0.1,localhost', ENABLE_TOOL_SEARCH: 'false' })
}

/** The cards of sessions that take tasks, as ListPeers reads them. */
function cards(config) {
  const dir = join(config, 'tau-peers', 'cards')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => name.endsWith('.json')).flatMap(name => {
    try { return [JSON.parse(readFileSync(join(dir, name), 'utf8'))] } catch { return [] }
  })
}

async function workerScenario(pty) {
  const box = sandbox()
  const model = createServer(async (request, response) => {
    if (request.method === 'HEAD') return response.end()
    if (!request.url.includes('/messages') || request.url.includes('count_tokens')) return response.end('{"input_tokens":1}')
    let raw = ''
    for await (const part of request) raw += part
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(anthropicReply('ok', JSON.parse(raw).model))
  })
  await new Promise(done => model.listen(0, '127.0.0.1', done))
  const env = sealedEnv(box, model.address().port)
  const args = ['--setting-sources', 'project', '--strict-mcp-config', '--model', 'claude-sonnet-4-6', '--peer', '-n', 'api']
  let term, raw = '', exited = false
  async function until(check, label, ms = 60_000) {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (check()) return
      if (exited) break
      await pause(100)
    }
    throw new Error(`${exited ? 'Tau exited' : 'timed out'} waiting for ${label}\ncards: ${JSON.stringify(cards(box.config))}\n${raw.slice(-1500)}`)
  }
  const submit = async text => { term.write(text); await pause(350); term.write('\r') }
  try {
    term = pty.spawn(process.execPath, [cli, ...args], { name: 'xterm-256color', cols: 140, rows: 45, cwd: box.project, env })
    term.onData(data => { raw += data })
    term.onExit(() => { exited = true })
    const ready = replStartupReady(term)
    await until(() => ready(raw), 'REPL')
    await until(() => cards(box.config).some(card => card.name === 'api' && card.status), 'the card --peer publishes, under the -n name')
    await pause(1000)
    await submit('/peers off')
    await until(() => cards(box.config).length === 0, '/peers off to take the card back')
    await submit('/exit')
    await until(() => exited, 'exit', 20_000)
    term = undefined
  } finally {
    if (term) { term.kill(); await pause(500) }
    model.closeAllConnections()
    await new Promise(done => model.close(done))
    rmSync(box.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
}

// ConPTY keeps native handles alive after its terminal exits, so the terminal gets
// its own process and the test worker can finish.
const probe = process.argv.indexOf('--peer-flag-probe')
if (probe !== -1) {
  const pty = await loadPty()
  try { await workerScenario(pty); process.exit(0) }
  catch (error) { process.stderr.write(String(error.stack ?? error) + '\n', () => process.exit(1)) }
} else {
  // -p in each: the clash is reported before the session would be refused as non-interactive.
  const refused = [
    [['--peer', '-p', 'hi'], /--peer needs an interactive session/],
    [['--peer', '--orchestrate', '-p', 'hi'], /--peer and --orchestrate cannot be used together/],
    [['--peer', '--peer-of', '11111111-1111-4111-8111-111111111111', '-p', 'hi'], /--peer cannot be used with --peer-of/],
  ]
  for (const [args, message] of refused) {
    test(`tau ${args.slice(0, -2).join(' ')} is refused`, async () => {
      const box = sandbox()
      try {
        const result = await execute(process.execPath, [cli, ...args], { cwd: box.project, env: sealedEnv(box, 9), timeout: 60_000, windowsHide: true })
          .then(() => ({ code: 0, stderr: '' }), error => ({ code: error.code, stderr: String(error.stderr) }))
        assert.equal(result.code, 1)
        assert.match(result.stderr, message)
      } finally {
        rmSync(box.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
      }
    })
  }

  test('tau --peer takes tasks from the start, under its -n name, until /peers off', { timeout: 240_000 }, async t => {
    try {
      await execute(process.execPath, [fileURLToPath(import.meta.url), '--peer-flag-probe'], { env: process.env, timeout: 230_000, windowsHide: true })
    } catch (error) {
      if (error.code !== PTY_MISSING) throw error
      t.skip('node-pty is not installed')
    }
  })
}
