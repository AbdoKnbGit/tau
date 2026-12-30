// A provider reuses its prompt cache only when a request starts with the same bytes as before, so a
// resumed session has to send the history it already sent. These run the built CLI twice in one
// folder, save a session, resume it, and compare what really went out.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { stopProcessTree } from './helpers/stop-process-tree.mjs'
import { anthropicReply } from './mcp-instructions/anthropic-reply.mjs'

const cli = resolve('dist/cli.mjs')
const root = mkdtempSync(join(tmpdir(), 'tau resume cache é-'))
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

const SESSION = '44444444-5555-4666-8777-888888888888'
const CONTINUATION = 'Continue from where you left off.'
const FAR_FUTURE = 4102444800000

const write = (path, data) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data))
}

let caseNumber = 0

function freshFolder(provider, files = {}) {
  const home = join(root, `case-${caseNumber++}`)
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  write(join(home, 'config', '.claude.json'), { hasCompletedOnboarding: true, lastOnboardingVersion: '99.0.0', activeProvider: provider })
  for (const [path, content] of Object.entries(files)) write(join(workspace, path), content)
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

/** A list of prompts is several turns of one process, each sent when the turn before it has ended.
 *  One that is not a text goes in as it is, together with the next. */
async function runPrint(place, env, prompt, args) {
  const turns = Array.isArray(prompt) ? [...prompt] : undefined
  const how = turns ? ['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'] : [prompt]
  const child = spawn(process.execPath, [cli, '-p', ...how, '--strict-mcp-config', '--setting-sources', 'project', ...args], {
    cwd: place.workspace, env, windowsHide: true, detached: process.platform !== 'win32', stdio: [turns ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  })
  const next = () => {
    if (!turns.length) return child.stdin.end()
    const turn = turns.shift()
    const isText = typeof turn === 'string'
    child.stdin.write(`${JSON.stringify(isText ? { type: 'user', message: { role: 'user', content: turn } } : turn)}\n`)
    if (!isText) next()
  }
  let output = ''
  let ended = 0
  child.stdout.on('data', part => {
    output += part
    for (; turns && ended < count(output, '"type":"result"'); ended++) next()
  })
  child.stderr.on('data', part => { output += part })
  if (turns) next()
  const timer = setTimeout(() => stopProcessTree(child), 60_000)
  try {
    const code = await new Promise((done, reject) => { child.once('error', reject); child.once('close', done) })
    assert.equal(code, 0, output.slice(-600))
  } finally {
    clearTimeout(timer)
  }
}

const withoutMarkers = value => {
  if (Array.isArray(value)) return value.map(withoutMarkers)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'cache_control').map(([key, inner]) => [key, withoutMarkers(inner)]))
}

/** A project in git, and what a day of work changes in it before the session is resumed. */
const PROJECT = { 'CLAUDE.md': 'FIRST-RULE answer briefly.\n', 'notes.txt': 'first line\n' }
const git = (folder, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: folder, stdio: 'ignore', windowsHide: true })
const startProject = folder => { git(folder, 'init', '-q'); git(folder, 'add', '-A'); git(folder, 'commit', '-qm', 'FIRST-COMMIT') }
const changeProject = folder => {
  appendFileSync(join(folder, 'notes.txt'), 'second line\n')
  git(folder, 'commit', '-qam', 'SECOND-COMMIT')
  appendFileSync(join(folder, 'CLAUDE.md'), 'SECOND-RULE use tabs.\n')
  writeFileSync(join(folder, 'NEW-FILE.txt'), 'new\n')
}
const FIRST_DAY = { CLAUDE_CODE_OVERRIDE_DATE: '2031-03-10' }
const NEXT_DAY = { CLAUDE_CODE_OVERRIDE_DATE: '2031-03-11' }

async function startAnthropic(place, reply = body => anthropicReply('ANSWERED', body.model)) {
  const bodies = []
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const part of request) raw += part
    if (request.method !== 'POST' || !request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"input_tokens":1}')
      return
    }
    const body = JSON.parse(raw)
    bodies.push(body)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(reply(body))
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  return {
    bodies,
    env: { ...place.env, ANTHROPIC_API_KEY: 'sk-ant-resume-fixture-key', ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ENABLE_TOOL_SEARCH: 'false' },
    flags: ['--model', 'claude-sonnet-4-6'],
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}

async function saveAndResumeOnAnthropic(files = {}, inProject = false) {
  const place = freshFolder('firstParty', files)
  if (inProject) startProject(place.workspace)
  const { bodies, env, flags, close } = await startAnthropic(place)
  try {
    await runPrint(place, { ...env, ...(inProject && FIRST_DAY) }, 'FIRST-QUESTION', [...flags, '--session-id', SESSION])
    const original = bodies.at(-1)
    bodies.length = 0
    if (inProject) changeProject(place.workspace)
    await runPrint(place, { ...env, ...(inProject && NEXT_DAY) }, 'SECOND-QUESTION', [...flags, '--resume', SESSION])
    const resumed = bodies[0]
    if (!inProject) return { original, resumed, text: JSON.stringify(resumed) }
    bodies.length = 0
    await runPrint(place, { ...env, ...NEXT_DAY }, 'THIRD-QUESTION', [...flags, '--continue'])
    const again = bodies[0]
    bodies.length = 0
    await runPrint(place, { ...env, ...NEXT_DAY }, '/compact', [...flags, '--resume', SESSION])
    return { original, resumed, again, summary: bodies[0], text: JSON.stringify(resumed) }
  } finally {
    close()
  }
}

async function saveAndResumeOnAntigravity(files = {}, inProject = false) {
  const place = freshFolder('antigravity', files)
  if (inProject) startProject(place.workspace)
  write(join(place.home, '.config', 'claude-code', 'provider-keys.json'), {
    version: 1,
    keys: { gemini_oauth_antigravity: JSON.stringify({ accessToken: 'resume-fixture-google-token', refreshToken: 'resume-fixture-refresh', expiresAt: FAR_FUTURE }) },
    metadata: {},
  })
  const bodiesFile = join(place.home, 'bodies.jsonl')
  const env = {
    ...place.env,
    NODE_OPTIONS: `--import=${pathToFileURL(resolve('test/helpers/fake-antigravity-fetch.mjs')).href}`,
    TAU_TEST_FAKE_GOOGLE_RECORD: join(place.home, 'identities.txt'),
    TAU_TEST_FAKE_GOOGLE_BODIES: bodiesFile,
  }
  const read = () => (existsSync(bodiesFile) ? readFileSync(bodiesFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).request) : [])
  const flags = ['--model', 'gemini-3.8-flash-high']
  await runPrint(place, env, 'FIRST-QUESTION', [...flags, '--session-id', SESSION])
  const original = read().at(-1)
  writeFileSync(bodiesFile, '')
  if (inProject) changeProject(place.workspace)
  await runPrint(place, env, 'SECOND-QUESTION', [...flags, '--resume', SESSION])
  const resumed = read()[0]
  return { original, resumed, text: JSON.stringify(resumed) }
}

// Anthropic reads a plain string as one text block.
const asBlocks = message => (typeof message.content === 'string' ? { ...message, content: [{ type: 'text', text: message.content }] } : message)
const startsWith = (history, prefix) => assert.deepEqual(withoutMarkers(history.slice(0, prefix.length)).map(asBlocks), withoutMarkers(prefix).map(asBlocks))
const count = (text, phrase) => text.split(phrase).length - 1
const SKILLS = 'The following skills are available'

test('resuming on Anthropic sends the same system prompt, tools and history', { timeout: 150_000 }, async () => {
  const { original, resumed, text } = await saveAndResumeOnAnthropic()
  // The very first block carries a fingerprint of the first message, so this also pins that.
  assert.deepEqual(withoutMarkers(resumed.system), withoutMarkers(original.system))
  assert.deepEqual(withoutMarkers(resumed.tools), withoutMarkers(original.tools))
  startsWith(resumed.messages, original.messages)
  assert.match(text, /SECOND-QUESTION/)
  assert.equal(count(text, SKILLS), 1, 'the skills reminder is not sent a second time')
})

test('resuming on Antigravity sends the same system prompt, tools and history', { timeout: 150_000 }, async () => {
  const { original, resumed, text } = await saveAndResumeOnAntigravity()
  assert.deepEqual(resumed.systemInstruction, original.systemInstruction)
  assert.deepEqual(resumed.tools, original.tools)
  startsWith(resumed.contents, original.contents)
  assert.match(text, /SECOND-QUESTION/)
  assert.equal(count(text, SKILLS), 1, 'the skills reminder is not sent a second time')
})

const toldOnce = text => {
  for (const change of ['?? NEW-FILE.txt', 'SECOND-COMMIT', '+SECOND-RULE use tabs.']) assert.equal(count(text, change), 1, `${change} is told once`)
}

test('a project that changed is told at the end, so resuming and compacting still find everything before it', { timeout: 280_000 }, async () => {
  const { original, resumed, again, summary, text } = await saveAndResumeOnAnthropic(PROJECT, true)
  assert.match(JSON.stringify(original.system), /FIRST-COMMIT/)
  assert.match(JSON.stringify(original.messages), /FIRST-RULE/)
  toldOnce(text)
  assert.equal(count(text, "Today's date is now 2031-03-11"), 1)
  // Each next request starts with the whole one before it, and says nothing twice.
  for (const [before, after] of [[original, resumed], [resumed, again], [again, summary]]) {
    assert.deepEqual(withoutMarkers(after.system), withoutMarkers(original.system))
    assert.deepEqual(withoutMarkers(after.tools), withoutMarkers(original.tools))
    startsWith(after.messages, before.messages)
    toldOnce(JSON.stringify(after))
  }
  assert.match(JSON.stringify(summary.messages.at(-1)), /detailed summary/)
})

/** Whether a request goes on from an earlier one: the same tools and system prompt, then the same messages. */
const goesOnFrom = (after, before) => {
  assert.deepEqual(withoutMarkers(after.tools), withoutMarkers(before.tools))
  assert.deepEqual(withoutMarkers(after.system), withoutMarkers(before.system))
  startsWith(after.messages, before.messages)
}

test('a model switched in the middle of a session is told at the end when it is resumed', { timeout: 280_000 }, async () => {
  const place = freshFolder('firstParty', PROJECT)
  startProject(place.workspace)
  const { bodies, env, close } = await startAnthropic(place)
  const switched = { type: 'control_request', request_id: '1', request: { subtype: 'set_model', model: 'claude-opus-4-8' } }
  const run = async (prompt, ...args) => {
    bodies.length = 0
    await runPrint(place, env, prompt, args)
    return bodies.slice()
  }
  const newModel = '+ - You are powered by the model named Opus 4.8'
  try {
    const [first, second] = await run(['FIRST-QUESTION', switched, 'SECOND-QUESTION'], '--model', 'claude-sonnet-4-6', '--session-id', SESSION)
    assert.deepEqual([first.model, second.model], ['claude-sonnet-4-6', 'claude-opus-4-8'])
    const opus = ['--model', 'claude-opus-4-8', '--resume', SESSION]
    const [resumed] = await run('THIRD-QUESTION', ...opus)
    goesOnFrom(resumed, second)
    assert.equal(count(JSON.stringify(resumed.messages), newModel), 1)
    const [again] = await run('FOURTH-QUESTION', ...opus)
    goesOnFrom(again, resumed)
    assert.equal(count(JSON.stringify(again.messages), newModel), 1, 'not told twice')
    const [summary] = await run('/compact', ...opus)
    goesOnFrom(summary, again)
    const [compacted] = await run('FIFTH-QUESTION', ...opus)
    goesOnFrom({ ...compacted, messages: [] }, { ...again, messages: [] })
    assert.equal(count(JSON.stringify(compacted.messages), newModel), 1, 'told again once the summary has taken its place')
  } finally {
    close()
  }
})

test('compacting a session with a system prompt of its own reads it from the cache', { timeout: 150_000 }, async () => {
  const place = freshFolder('firstParty', PROJECT)
  startProject(place.workspace)
  const { bodies, env, flags, close } = await startAnthropic(place)
  const own = [...flags, '--system-prompt', 'OWN-SYSTEM-PROMPT']
  try {
    await runPrint(place, env, 'FIRST-QUESTION', [...own, '--session-id', SESSION])
    changeProject(place.workspace)
    await runPrint(place, env, '/compact', [...own, '--resume', SESSION])
    await runPrint(place, env, 'SECOND-QUESTION', [...own, '--resume', SESSION])
  } finally {
    close()
  }
  const [first, summary, next] = bodies
  assert.match(JSON.stringify(first.system), /OWN-SYSTEM-PROMPT/)
  goesOnFrom(summary, first)
  assert.match(JSON.stringify(summary.messages.at(-1)), /detailed summary/)
  goesOnFrom({ ...next, messages: [] }, { ...first, messages: [] })
  assert.doesNotMatch(JSON.stringify(bodies), /-COMMIT/, 'it never had a git status, so none is told')
})

test('a project that becomes a repository between two openings is told so at the end', { timeout: 150_000 }, async () => {
  const place = freshFolder('firstParty', PROJECT)
  const { bodies, env, flags, close } = await startAnthropic(place)
  try {
    await runPrint(place, env, 'FIRST-QUESTION', [...flags, '--session-id', SESSION])
    startProject(place.workspace)
    await runPrint(place, env, 'SECOND-QUESTION', [...flags, '--resume', SESSION])
    await runPrint(place, env, 'THIRD-QUESTION', [...flags, '--resume', SESSION])
  } finally {
    close()
  }
  const [first, resumed, again] = bodies
  goesOnFrom(resumed, first)
  goesOnFrom(again, resumed)
  for (const told of ['+  - Is a git repository: true', 'FIRST-COMMIT']) assert.equal(count(JSON.stringify(again), told), 1, `${told} is told once`)
})

// The switches are read only with Tau's background calls on. Without a name lookup those go nowhere; the server here has a number.
const OFFLINE = `--import=data:text/javascript,${encodeURIComponent("import dns from 'node:dns'; dns.lookup = (host, options, done) => (done ?? options)(Object.assign(new Error(host), { code: 'ENOTFOUND' }))")}`

test('switches that Claude Code stores in the config both share change neither the tools nor a compaction', { timeout: 200_000 }, async () => {
  const place = freshFolder('firstParty')
  const { bodies, env, flags, close } = await startAnthropic(place)
  const { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: _, DISABLE_TELEMETRY: __, ...online } = env
  const config = join(place.home, 'config', '.claude.json')
  const run = async (stored, prompt, ...args) => {
    const cachedGrowthBookFeatures = { tengu_agent_list_attach: stored, tengu_compact_cache_prefix: stored }
    write(config, { ...JSON.parse(readFileSync(config, 'utf8')), cachedGrowthBookFeatures })
    bodies.length = 0
    await runPrint(place, { ...online, NODE_OPTIONS: OFFLINE }, prompt, [...flags, ...args])
    return bodies.filter(body => body.tools?.length).at(-1)
  }
  try {
    const original = await run(true, 'FIRST-QUESTION', '--session-id', SESSION)
    const resumed = await run(false, 'SECOND-QUESTION', '--resume', SESSION)
    const summary = await run(false, '/compact', '--resume', SESSION)
    for (const [before, after] of [[original, resumed], [resumed, summary]]) {
      assert.deepEqual(withoutMarkers(after.tools), withoutMarkers(original.tools))
      assert.deepEqual(withoutMarkers(after.system), withoutMarkers(original.system))
      startsWith(after.messages, before.messages)
    }
    assert.match(JSON.stringify(summary.messages.at(-1)), /detailed summary/)
  } finally {
    close()
  }
})

test('after a compaction in the middle of a turn, the next turns still find everything since it', { timeout: 150_000 }, async () => {
  const place = freshFolder('firstParty', PROJECT)
  const isSummary = body => JSON.stringify(body.messages.at(-1)).includes('detailed summary')
  const { bodies, env, flags, close } = await startAnthropic(place, body => {
    if (isSummary(body)) return anthropicReply('<summary>SUMMARY-MARKER</summary>', body.model)
    if (!JSON.stringify(body.messages).includes('FILLING-QUESTION')) return anthropicReply('ANSWERED', body.model)
    // The instructions change while the turn runs, and this answer leaves the context nearly full.
    appendFileSync(join(place.workspace, 'CLAUDE.md'), 'SECOND-RULE use tabs.\n')
    const readNotes = [{ name: 'Read', input: { file_path: join(place.workspace, 'notes.txt') } }]
    return anthropicReply(readNotes, body.model).replace('"input_tokens":100', '"input_tokens":190000')
  })
  try {
    const small = { ...env, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' }
    await runPrint(place, small, ['FILLING-QUESTION', 'SECOND-QUESTION'], [...flags, '--session-id', SESSION])
    await runPrint(place, small, 'THIRD-QUESTION', [...flags, '--resume', SESSION])
  } finally {
    close()
  }
  const since = bodies.slice(bodies.findIndex(isSummary) + 1)
  assert.equal(since.length, 3, 'the rest of the turn, the next one, and the one after resuming')
  const compacted = JSON.stringify(since[0].messages)
  assert.match(compacted, /SUMMARY-MARKER/)
  assert.match(compacted, /SECOND-RULE/, 'the new instructions come with the summary')
  for (const [at, body] of since.entries()) {
    assert.deepEqual(withoutMarkers(body.system), withoutMarkers(since[0].system))
    assert.deepEqual(withoutMarkers(body.tools), withoutMarkers(bodies[0].tools))
    if (at > 0) startsWith(body.messages, since[at - 1].messages)
  }
})

test('on Antigravity too, a project that changed is told at the end', { timeout: 150_000 }, async () => {
  const { original, resumed, text } = await saveAndResumeOnAntigravity(PROJECT, true)
  assert.match(JSON.stringify(original), /FIRST-COMMIT/)
  assert.deepEqual(resumed.systemInstruction, original.systemInstruction)
  assert.deepEqual(resumed.tools, original.tools)
  startsWith(resumed.contents, original.contents)
  toldOnce(text)
})

test('context a hook added to a prompt is still in place after resuming', { timeout: 150_000 }, async () => {
  const { original, resumed, text } = await saveAndResumeOnAnthropic({
    'prompt-hook.mjs': "process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'HOOK-CONTEXT-MARKER' } }))",
    '.claude/settings.json': { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node prompt-hook.mjs' }] }] } },
  })
  assert.match(JSON.stringify(original.messages), /HOOK-CONTEXT-MARKER/)
  startsWith(resumed.messages, original.messages)
  assert.match(text, /SECOND-QUESTION/)
})

test('a Stop hook that ends the turn does not read as an interruption on resume', { timeout: 150_000 }, async () => {
  const { resumed, text } = await saveAndResumeOnAnthropic({
    'stop-hook.mjs': "process.stdout.write(JSON.stringify({ continue: false, stopReason: 'STOP-HOOK-MARKER' }))",
    '.claude/settings.json': { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node stop-hook.mjs' }] }] } },
  })
  assert.match(text, /STOP-HOOK-MARKER/, 'the model saw the hook stop the turn, so it stays in the history')
  assert.equal(text.includes(CONTINUATION), false, 'no invented request to carry on')
  assert.match(JSON.stringify(resumed.messages.at(-1)), /SECOND-QUESTION/)
})
