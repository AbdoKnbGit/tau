// Run after `node build.mjs`: node --test test/provider-flag-cli.test.mjs
// `tau --provider <id> --model <id>` runs one session on another provider and
// leaves the saved provider in ~/.claude.json alone. An unknown provider, and a
// provider without a model (the saved model belongs to the saved provider), are
// refused before anything starts.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { anthropicReply } from './mcp-instructions/anthropic-reply.mjs'

const execute = promisify(execFile)
const cli = resolve(process.env.PROBE_CLI ?? 'dist/cli.mjs')
const write = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value)) }

/** A sealed config whose saved provider is `saved`. */
function sandbox(saved) {
  const root = mkdtempSync(join(tmpdir(), 'tau provider flag '))
  const project = join(root, 'project'), config = join(root, 'config')
  const key = 'sk-ant-provider-flag-' + 'x'.repeat(24)
  mkdirSync(project)
  write(join(config, '.claude.json'), { theme: 'dark', hasCompletedOnboarding: true, lastOnboardingVersion: '99.0.0', activeProvider: saved,
    customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] }, projects: { [project]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } })
  return { root, project, config, key }
}

function sealedEnv({ config, root, key }, modelPort) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(CLAUDE|ANTHROPIC|OPENAI|GEMINI|TAU_|CLAUDEX|CODEX_)/i.test(name)))
  return Object.assign(env, { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_PLUGIN_CACHE_DIR: join(root, 'cache'), TAU_SKIP_PREFLIGHT: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
    ANTHROPIC_API_KEY: key, ANTHROPIC_BASE_URL: `http://127.0.0.1:${modelPort}`, NO_PROXY: '127.0.0.1,localhost', ENABLE_TOOL_SEARCH: 'false' })
}

const tau = (box, port, args) =>
  execute(process.execPath, [cli, ...args], { cwd: box.project, env: sealedEnv(box, port), timeout: 120_000, windowsHide: true })
    .then(result => ({ code: 0, stdout: result.stdout, stderr: result.stderr }), error => ({ code: error.code, stdout: String(error.stdout), stderr: String(error.stderr) }))
const savedProvider = box => JSON.parse(readFileSync(join(box.config, '.claude.json'), 'utf8')).activeProvider
const cleanUp = box => rmSync(box.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })

test('an unknown --provider is refused, with the providers to choose from', async () => {
  const box = sandbox('openai')
  try {
    const result = await tau(box, 9, ['--provider', 'nope', '--model', 'x', '-p', 'hi'])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /--provider "nope" is not a provider\. Use one of: .*deepseek/)
  } finally {
    cleanUp(box)
  }
})

test('--provider without --model is refused: the saved model belongs to the saved provider', async () => {
  const box = sandbox('openai')
  try {
    const result = await tau(box, 9, ['--provider', 'firstParty', '-p', 'hi'])
    assert.equal(result.code, 1)
    assert.match(result.stderr, /--provider needs --model too/)
  } finally {
    cleanUp(box)
  }
})

test('--provider runs this session on that provider and leaves the saved one alone', async () => {
  const box = sandbox('openai')
  const models = []
  const server = createServer(async (request, response) => {
    if (request.method === 'HEAD') return response.end()
    if (!request.url.includes('/messages') || request.url.includes('count_tokens')) return response.end('{"input_tokens":1}')
    let raw = ''
    for await (const part of request) raw += part
    const body = JSON.parse(raw)
    models.push(body.model)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(anthropicReply('pinned-ok', body.model))
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  try {
    // "Anthropic" is the display name: it resolves to firstParty, whose
    // requests go to this server, although the saved provider is OpenAI.
    const result = await tau(box, server.address().port, ['--provider', 'Anthropic', '--model', 'claude-sonnet-4-6', '-p', 'hi'])
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stdout, /pinned-ok/)
    assert.ok(models.includes('claude-sonnet-4-6'), `requests: ${JSON.stringify(models)}`)
    assert.equal(savedProvider(box), 'openai', 'the saved provider is unchanged')
  } finally {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    cleanUp(box)
  }
})
