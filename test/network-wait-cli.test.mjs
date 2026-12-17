// Waiting for the network.
//
// A request that cannot connect at all is tried again past the usual retries,
// 5 seconds later and then up to once a minute, until the connection is back,
// instead of ending the turn. Exercised with the built CLI in print mode: the
// API's port answers nothing until Tau says it is waiting for the network, then
// a fake Messages API comes up on that port and the same turn finishes.
// TAU_WAIT_FOR_NETWORK=0 keeps the old limit. TAU_MCP_TEST_BUNDLE picks another build.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'
import { stopProcessTree } from './helpers/stop-process-tree.mjs'

const root = mkdtempSync(join(tmpdir(), 'tau-network-wait-'))
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
const cli = join(dirname(resolve(process.env.TAU_MCP_TEST_BUNDLE ?? 'dist/tau.mjs')), 'cli.mjs')
const fixtureKey = 'sk-ant-api03-network-wait-fixture-key-000000000000'

/** A port nothing listens on, so connecting to it is refused. */
async function freePort() {
  const probe = createServer()
  await new Promise(done => probe.listen(0, '127.0.0.1', done))
  const { port } = probe.address()
  await new Promise(done => probe.close(done))
  return port
}

function messagesStream(model) {
  const event = data => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`
  return [
    event({ type: 'message_start', message: { id: 'msg_network_wait', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }),
    event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'BACK ONLINE' } }),
    event({ type: 'content_block_stop', index: 0 }),
    event({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } }),
    event({ type: 'message_stop' }),
  ].join('')
}

/** The fake Messages API, started on `port` when the test decides the network is back. */
async function startApi(port) {
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const part of request) raw += part
    if (request.method !== 'POST' || !request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"input_tokens":1}')
      return
    }
    const body = JSON.parse(raw)
    if (body.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(messagesStream(body.model))
    } else {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ id: 'msg_network_wait_2', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }))
    }
  })
  await new Promise(done => server.listen(port, '127.0.0.1', done))
  return server
}

/**
 * Runs `tau -p` against `port`. `onStderr` sees stderr as it grows and may
 * start the API; the run ends on its own or after 90 seconds.
 */
async function cliRun(port, extraEnv, onStderr) {
  const home = mkdtempSync(join(root, 'case-'))
  const config = join(home, 'config')
  const workspace = join(home, 'workspace')
  mkdirSync(config, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeFileSync(join(config, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true, lastOnboardingVersion: '99.0.0', activeProvider: 'firstParty',
    customApiKeyResponses: { approved: [fixtureKey.slice(-20)], rejected: [] },
  }))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(CLAUDE|ANTHROPIC|OPENAI|GEMINI|GOOGLE_|TAU_|CLAUDEX|CODEX_|CI$|ENABLE_TOOL_SEARCH|NODE_OPTIONS$|SESSIONNAME$|WT_SESSION$|ConEmuPID$)/i.test(key)))
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: join(home, 'appdata'), LOCALAPPDATA: join(home, 'localappdata'),
    CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_PLUGIN_CACHE_DIR: join(home, 'cache'),
    NODE_ENV: 'production', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1', TAU_SKIP_PREFLIGHT: '1', NO_PROXY: '127.0.0.1,localhost',
    ANTHROPIC_API_KEY: fixtureKey, ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`, ENABLE_TOOL_SEARCH: 'false',
    // One usual retry, so the wait for the network starts within a second.
    CLAUDE_CODE_MAX_RETRIES: '1',
    ...extraEnv,
  })
  const child = spawn(process.execPath, [cli, '-p', 'Say hello.', '--setting-sources', 'project',
    '--no-session-persistence', '--model', 'claude-sonnet-4-6'], {
    cwd: workspace, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', part => { stdout += part })
  child.stderr.on('data', part => {
    stderr += part
    onStderr?.(stderr)
  })
  const timer = setTimeout(() => stopProcessTree(child), 90_000)
  try {
    const code = await new Promise((done, reject) => { child.once('error', reject); child.once('close', done) })
    return { code, stdout, stderr }
  } finally {
    clearTimeout(timer)
  }
}

test('a turn that cannot connect waits for the network and finishes once it is back', { timeout: 120_000 }, async () => {
  const port = await freePort()
  let api
  let waitingAt = 0
  const started = Date.now()
  try {
    const run = await cliRun(port, {}, stderr => {
      if (!api && /waiting for the network/.test(stderr)) {
        waitingAt = Date.now() - started
        api = startApi(port)
      }
    })
    assert.equal(run.code, 0, `exit ${run.code}\n${run.stderr.slice(-800)}`)
    assert.match(run.stdout, /BACK ONLINE/)
    assert.ok(waitingAt > 0, 'Tau never said it was waiting for the network')
    // The one usual retry, then the wait: "attempt 2, waiting for the network".
    assert.match(run.stderr, /Retrying in \d+s \(attempt 1 of 1\)/)
    assert.match(run.stderr, /Retrying in 5s \(attempt 2, waiting for the network\)/)
  } finally {
    if (api) (await api).close()
  }
})

test('TAU_WAIT_FOR_NETWORK=0 ends the turn after the usual retries', { timeout: 120_000 }, async () => {
  const port = await freePort()
  const started = Date.now()
  const run = await cliRun(port, { TAU_WAIT_FOR_NETWORK: '0' })
  assert.notEqual(run.code, 0, 'a refused connection must fail without the wait')
  assert.doesNotMatch(run.stderr, /waiting for the network/)
  assert.match(`${run.stdout}${run.stderr}`, /Unable to connect to API \(ECONNREFUSED\)/)
  assert.match(run.stderr, /Retrying in \d+s \(attempt 1 of 1\)/)
  assert.ok(Date.now() - started < 60_000, 'no waiting')
})
