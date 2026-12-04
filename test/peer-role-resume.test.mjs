// A conversation that ran in an orchestrator (tau --orchestrate) and is continued in a session that is not
// one has to be told so once, after everything it already sent; a conversation that never ran in one has
// to resume exactly as before. --print can never be an orchestrator, so these run the built CLI with it
// against a fake Anthropic server and record the saved prompt's role the way an orchestrator saves it.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { stopProcessTree } from './helpers/stop-process-tree.mjs'
import { anthropicReply } from './mcp-instructions/anthropic-reply.mjs'

const cli = resolve('dist/cli.mjs')
const root = mkdtempSync(join(tmpdir(), 'tau peer role é-'))
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

const SESSION = '55555555-6666-4777-8888-999999999999'
const NOTICE = 'This session is not an orchestrator.'

const write = (path, data) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data))
}

let caseNumber = 0

function freshFolder() {
  const home = join(root, `case-${caseNumber++}`)
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  write(join(home, 'config', '.claude.json'), { hasCompletedOnboarding: true, lastOnboardingVersion: '99.0.0', activeProvider: 'firstParty' })
  // CI is left out on purpose: it changes which sign-ins are accepted, which is not what this tests.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(CLAUDE|ANTHROPIC|OPENAI|GEMINI|GOOGLE_|TAU_|CLAUDEX|CODEX_|CI$|ENABLE_TOOL_SEARCH|NODE_OPTIONS$|SESSIONNAME$|WT_SESSION$|ConEmuPID$)/i.test(key)))
  return {
    home, workspace,
    env: {
      ...env,
      HOME: home, USERPROFILE: home, APPDATA: join(home, 'appdata'), LOCALAPPDATA: join(home, 'localappdata'),
      CLAUDE_CONFIG_DIR: join(home, 'config'), CLAUDE_CODE_PLUGIN_CACHE_DIR: join(home, 'cache'),
      NODE_ENV: 'production', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1', TAU_SKIP_PREFLIGHT: '1', NO_PROXY: '127.0.0.1,localhost',
    },
  }
}

async function runPrint(place, env, prompt, args) {
  const child = spawn(process.execPath, [cli, '-p', prompt, '--strict-mcp-config', '--setting-sources', 'project', '--model', 'claude-sonnet-4-6', ...args], {
    cwd: place.workspace, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', part => { output += part })
  child.stderr.on('data', part => { output += part })
  const timer = setTimeout(() => stopProcessTree(child), 60_000)
  try {
    const code = await new Promise((done, reject) => { child.once('error', reject); child.once('close', done) })
    assert.equal(code, 0, output.slice(-600))
  } finally {
    clearTimeout(timer)
  }
}

async function withServer(place, run) {
  const bodies = []
  const server = createServer(async (request, response) => {
    let raw = ''
    request.setEncoding('utf8')
    for await (const part of request) raw += part
    if (request.method !== 'POST' || !request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"input_tokens":1}')
      return
    }
    const body = JSON.parse(raw)
    bodies.push(body)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(anthropicReply('ANSWERED', body.model))
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  try {
    const env = { ...place.env, ANTHROPIC_API_KEY: 'sk-ant-peer-role-fixture-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ENABLE_TOOL_SEARCH: 'false' }
    await run(env, bodies)
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

function transcriptPath(place) {
  const projects = join(place.home, 'config', 'projects')
  for (const folder of readdirSync(projects)) {
    const path = join(projects, folder, `${SESSION}.jsonl`)
    if (existsSync(path)) return path
  }
  throw new Error('no saved conversation')
}

const entries = place => readFileSync(transcriptPath(place), 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))

/** An orchestrator saves each prompt with the role it was sent in; that field is never sent. */
function sentByOrchestrator(place, prompt) {
  const path = transcriptPath(place)
  let marked = 0
  const lines = readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean).map(line => {
    const entry = JSON.parse(line)
    if (entry.type !== 'user' || entry.isMeta || !JSON.stringify(entry.message?.content).includes(prompt)) return line
    marked++
    return JSON.stringify({ ...entry, peerRole: 'orchestrator' })
  })
  assert.equal(marked, 1, 'the prompt was saved once')
  writeFileSync(path, lines.join('\n') + '\n')
}

const withoutMarkers = value => {
  if (Array.isArray(value)) return value.map(withoutMarkers)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'cache_control').map(([key, inner]) => [key, withoutMarkers(inner)]))
}
// The newest message carries the cache marker, which can turn its text into a block: compare them alike.
const shape = messages => withoutMarkers(messages).map(message =>
  typeof message.content === 'string' ? { ...message, content: [{ type: 'text', text: message.content }] } : message)
const startsWith = (history, prefix) => assert.deepEqual(shape(history.slice(0, prefix.length)), shape(prefix))
const count = (text, phrase) => text.split(phrase).length - 1
const roles = place => entries(place).filter(entry => entry.type === 'attachment' && entry.attachment?.type === 'peer_role')

test('an orchestrator conversation continued in a session that is not one is told so once, after what it sent', { timeout: 180_000 }, async () => {
  const place = freshFolder()
  await withServer(place, async (env, bodies) => {
    await runPrint(place, env, 'FIRST-QUESTION', ['--session-id', SESSION])
    const original = bodies.at(-1)
    sentByOrchestrator(place, 'FIRST-QUESTION')

    bodies.length = 0
    await runPrint(place, env, 'SECOND-QUESTION', ['--resume', SESSION])
    const resumed = bodies[0]
    const text = JSON.stringify(resumed.messages)
    assert.equal(count(text, NOTICE), 1, 'told once')
    startsWith(resumed.messages, original.messages)
    assert.ok(text.lastIndexOf(NOTICE) > text.lastIndexOf('ANSWERED'), 'it comes with the new turn, after the history')
    assert.deepEqual(roles(place).map(entry => [entry.attachment.orchestrator, entry.attachment.text.startsWith(NOTICE)]), [[false, true]],
      'the note is saved with its text')

    bodies.length = 0
    await runPrint(place, env, 'THIRD-QUESTION', ['--resume', SESSION])
    assert.equal(count(JSON.stringify(bodies[0].messages), NOTICE), 1, 'not told a second time')
    startsWith(bodies[0].messages, resumed.messages)
    assert.equal(roles(place).length, 1, 'nothing more saved')
  })
})

test('a conversation that never ran in an orchestrator resumes as before', { timeout: 180_000 }, async () => {
  const place = freshFolder()
  await withServer(place, async (env, bodies) => {
    await runPrint(place, env, 'FIRST-QUESTION', ['--session-id', SESSION])
    const original = bodies.at(-1)
    bodies.length = 0
    await runPrint(place, env, 'SECOND-QUESTION', ['--resume', SESSION])
    startsWith(bodies[0].messages, original.messages)
    assert.equal(count(JSON.stringify(bodies[0]), NOTICE), 0, 'no word about roles')
    assert.equal(roles(place).length, 0, 'nothing saved')
  })
})
