// What print mode really sends, through the built CLI. The sign-in cases read the credentials off the
// wire. The Antigravity cases run against a stand-in that refuses the identity Google refuses.
import assert from 'node:assert/strict'
import { stopProcessTree } from './helpers/stop-process-tree.mjs'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { anthropicReply } from './mcp-instructions/anthropic-reply.mjs'

const cli = resolve('dist/cli.mjs')
const root = mkdtempSync(join(tmpdir(), 'tau print requests é-'))
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

const envKey = 'sk-ant-print-mode-fixture-key'
const savedKey = 'sk-ant-print-mode-saved-key'
const sdkIdentity = "You are a Claude agent, built on Anthropic's Claude Agent SDK."
const tauIdentity = 'You are Tau, a multi-provider AI coding CLI.'

const write = (path, data) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data))
}

const saveKeys = (home, keys) => write(join(home, '.config', 'claude-code', 'provider-keys.json'), { version: 1, keys, metadata: {} })

let caseNumber = 0

function freshCase(config) {
  const home = join(root, `case-${caseNumber++}`)
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  write(join(home, 'config', '.claude.json'), { hasCompletedOnboarding: true, lastOnboardingVersion: '99.0.0', ...config })
  return { home, workspace, configDir: join(home, 'config') }
}

// CI is left out on purpose: under CI the key always wins, which is not what these cases are about.
function cleanEnv({ home, configDir }, extra) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(CLAUDE|ANTHROPIC|OPENAI|GEMINI|GOOGLE_|TAU_|CLAUDEX|CODEX_|CI$|ENABLE_TOOL_SEARCH|NODE_OPTIONS$|SESSIONNAME$|WT_SESSION$|ConEmuPID$)/i.test(key)))
  return {
    ...env,
    HOME: home, USERPROFILE: home, APPDATA: join(home, 'appdata'), LOCALAPPDATA: join(home, 'localappdata'),
    CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_PLUGIN_CACHE_DIR: join(home, 'cache'),
    NODE_ENV: 'production', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1', TAU_SKIP_PREFLIGHT: '1', NO_PROXY: '127.0.0.1,localhost',
    ...extra,
  }
}

async function runPrint(workspace, env, args) {
  const child = spawn(process.execPath, [cli, '-p', 'hello', '--strict-mcp-config', '--setting-sources', 'project', '--no-session-persistence', '--tools', 'Read', ...args], {
    cwd: workspace, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', part => { stdout += part })
  child.stderr.on('data', part => { stderr += part })
  const timer = setTimeout(() => stopProcessTree(child), 60_000)
  try {
    const code = await new Promise((done, reject) => { child.once('error', reject); child.once('close', done) })
    return { code, stdout, stderr }
  } finally {
    clearTimeout(timer)
  }
}

async function anthropicRun({ decision, saved, env = {}, args = [], model = 'claude-sonnet-4-6', answer = () => 'ANSWERED' }) {
  const place = freshCase({
    activeProvider: 'firstParty',
    customApiKeyResponses: { approved: decision === 'approved' ? [envKey.slice(-20)] : [], rejected: decision === 'rejected' ? [envKey.slice(-20)] : [] },
  })
  if (saved) saveKeys(place.home, { firstParty: savedKey })
  // Claude Code's plan login, in the folder both share. No case may use it.
  write(join(place.configDir, '.credentials.json'), {
    claudeAiOauth: { accessToken: 'print-mode-fixture-plan-token', refreshToken: 'print-mode-fixture-refresh', expiresAt: Date.now() + 86_400_000, scopes: ['user:inference'], subscriptionType: 'max', rateLimitTier: null },
  })
  const seen = []
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const part of request) raw += part
    if (request.method !== 'POST' || !request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"input_tokens":1}')
      return
    }
    const body = JSON.parse(raw)
    const { authorization, 'x-api-key': apiKey, 'user-agent': userAgent, 'anthropic-beta': betas = '' } = request.headers
    const reply = answer(seen.length, place.workspace)
    seen.push({ authorization, apiKey, userAgent, betas, system: body.system, messages: body.messages })
    if (reply.error) {
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: reply.error } }))
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(anthropicReply(reply, body.model))
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  try {
    const result = await runPrint(place.workspace, cleanEnv(place, {
      ANTHROPIC_API_KEY: envKey,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      ENABLE_TOOL_SEARCH: 'false',
      ...env,
    }), ['--model', model, ...args])
    assert.equal(result.code, 0, `stdout: ${result.stdout.slice(-400)}\nstderr: ${result.stderr.slice(-800)}`)
    assert.match(result.stdout, /ANSWERED/)
    assert.ok(seen.length > 0, 'no model request reached the server')
    return { ...seen.at(-1), requests: seen, stdout: result.stdout, stderr: result.stderr }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

test('a key refused at the prompt gives way to the key saved with /login', { timeout: 90_000 }, async () => {
  const sent = await anthropicRun({ decision: 'rejected', saved: true })
  assert.equal(sent.apiKey, savedKey)
  assert.equal(sent.authorization, undefined)
})

test('a key never answered at the prompt is still used, which is what CI relies on', { timeout: 90_000 }, async () => {
  const sent = await anthropicRun({ decision: 'none', saved: true })
  assert.equal(sent.apiKey, envKey)
  assert.equal(sent.authorization, undefined)
})

test('an approved key is still used over the saved one', { timeout: 90_000 }, async () => {
  const sent = await anthropicRun({ decision: 'approved', saved: true })
  assert.equal(sent.apiKey, envKey)
  assert.equal(sent.authorization, undefined)
})

test('a refused key is still used when there is no saved one to fall back on', { timeout: 90_000 }, async () => {
  const sent = await anthropicRun({ decision: 'rejected', saved: false })
  assert.equal(sent.apiKey, envKey)
  assert.equal(sent.authorization, undefined)
})

test('print mode on Anthropic is Tau, not Claude Code', { timeout: 90_000 }, async () => {
  // The API holds whatever calls itself Claude Code to that app's version, and an API key cannot use its private betas.
  const sent = await anthropicRun({ decision: 'none', model: 'claude-opus-5-6' })
  assert.ok(sent.system.some(block => block.text === tauIdentity), 'Tau did not name itself')
  assert.ok(!sent.system.some(block => block.text === sdkIdentity), 'the Agent SDK identity was sent')
  assert.match(sent.userAgent, /^tau\//)
  assert.doesNotMatch(sent.betas, /claude-code-|oauth-|redact-thinking|prompt-caching-scope/)
})

test('Claude 5 thinking goes back as it came, and stays out once the API ties it to another conversation', { timeout: 90_000 }, async () => {
  const read = (workspace, name) => {
    write(join(workspace, name), 'A line.\n')
    return { name: 'Read', input: { file_path: join(workspace, name) } }
  }
  const { requests } = await anthropicRun({
    decision: 'none',
    model: 'claude-sonnet-5-6',
    answer: (call, workspace) => [
      () => [{ signature: 'before-the-change' }, read(workspace, 'one.txt')],
      () => ({ error: 'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.' }),
      () => [{ signature: 'after-the-change' }, read(workspace, 'two.txt')],
      () => 'ANSWERED',
    ][call](),
  })
  const thinking = requests.map(({ messages }) => messages.flatMap(({ content }) => Array.isArray(content) ? content : []).filter(block => block.type === 'thinking'))
  const block = signature => ({ type: 'thinking', thinking: '', signature })
  assert.deepEqual(thinking, [[], [block('before-the-change')], [], [block('after-the-change')]])
})

test('piped output stays clean in a Windows terminal session', { timeout: 90_000 }, async () => {
  // Windows sets these in every terminal, and JSON piped into another program has to stay parseable.
  const terminal = { SESSIONNAME: 'Console', WT_SESSION: '11111111-1111-4111-8111-111111111111' }
  const { stdout, stderr } = await anthropicRun({ decision: 'none', env: terminal, args: ['--output-format', 'json'] })
  assert.equal(JSON.parse(stdout).result, 'ANSWERED')
  assert.doesNotMatch(stderr, /\u001b/)
})

test('another provider runs on its own key alone, in CI too, and nothing of it reaches Anthropic', { timeout: 120_000 }, async () => {
  const seen = []
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const part of request) raw += part
    seen.push({ address: `${request.method} ${request.url}`, sent: JSON.stringify(request.headers) + raw })
    response.writeHead(200, { 'content-type': request.method === 'POST' ? 'text/event-stream' : 'application/json' })
    response.end(request.method === 'POST'
      ? `data: ${JSON.stringify({ id: 'answer', model: 'deepseek-chat', choices: [{ index: 0, delta: { content: 'ANSWERED' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
      : '{"data":[]}')
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const address = `http://127.0.0.1:${server.address().port}`
  try {
    for (const [keys, extra] of [[{}, {}], [{}, { CI: 'true' }], [{ firstParty: savedKey }, { CI: 'true', ANTHROPIC_API_KEY: envKey }]]) {
      const place = freshCase({ activeProvider: 'deepseek' })
      saveKeys(place.home, { ...keys, deepseek: 'print-mode-fixture-deepseek-key' })
      const { code, stdout, stderr } = await runPrint(place.workspace, cleanEnv(place, {
        DEEPSEEK_BASE_URL: `${address}/deepseek`, ANTHROPIC_BASE_URL: `${address}/anthropic`, ...extra,
      }), ['--model', 'deepseek-chat'])
      assert.equal(code, 0, `stdout: ${stdout.slice(-400)}\nstderr: ${stderr.slice(-800)}`)
      assert.match(stdout, /ANSWERED/)
    }
  } finally {
    server.close()
    server.closeAllConnections()
  }
  assert.ok(seen.length >= 3, 'no model request reached the server')
  for (const { address, sent } of seen) {
    assert.match(address, /^\w+ \/deepseek\//)
    assert.doesNotMatch(sent, /sk-ant-/)
  }
})

async function antigravityRun(args = []) {
  const place = freshCase({ activeProvider: 'antigravity' })
  saveKeys(place.home, { gemini_oauth_antigravity: JSON.stringify({ accessToken: 'print-mode-fixture-google-token', refreshToken: 'print-mode-fixture-google-refresh', expiresAt: Date.now() + 86_400_000 }) })
  const record = join(place.home, 'system-prompts.txt')
  writeFileSync(record, '')
  const fake = pathToFileURL(resolve('test/helpers/fake-antigravity-fetch.mjs')).href
  const result = await runPrint(place.workspace, cleanEnv(place, {
    NODE_OPTIONS: `--import=${fake}`,
    TAU_TEST_FAKE_GOOGLE_RECORD: record,
    ANTHROPIC_API_KEY: envKey,
  }), ['--model', 'gemini-3.8-flash-high', ...args])
  return { ...result, identities: readFileSync(record, 'utf8').split('\n').filter(Boolean) }
}

test('print mode on Antigravity gets an answer, with the identity the interactive CLI sends', { timeout: 90_000 }, async () => {
  const { code, stdout, stderr, identities } = await antigravityRun()
  assert.equal(code, 0, `stdout: ${stdout.slice(-400)}\nstderr: ${stderr.slice(-800)}`)
  assert.match(stdout, /ANSWERED/)
  assert.doesNotMatch(stdout, /429/)
  assert.ok(identities.length > 0, 'no model request was made')
  for (const line of identities) assert.equal(line, tauIdentity)
})

test('print mode on Antigravity with an appended prompt keeps the identity Google accepts', { timeout: 90_000 }, async () => {
  const { code, stdout, stderr, identities } = await antigravityRun(['--append-system-prompt', 'Be brief.'])
  assert.equal(code, 0, `stdout: ${stdout.slice(-400)}\nstderr: ${stderr.slice(-800)}`)
  assert.match(stdout, /ANSWERED/)
  assert.ok(identities.length > 0, 'no model request was made')
  for (const line of identities) assert.equal(line, `${tauIdentity.slice(0, -1)}, running within the Claude Agent SDK.`)
})
