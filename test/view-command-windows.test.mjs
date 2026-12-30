// /context, /statistics and the other view-only commands open a window, also
// while a reply is running: what they count then, and who can still run them.
// Through the built bundle: run `node build.mjs` first.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import { loadMcpRuntime } from './helpers/mcp-built-runtime.mjs'

const root = mkdtempSync(join(tmpdir(), 'tau-view-windows-'))
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
process.env.CLAUDE_CONFIG_DIR = join(root, 'config')

const r = await loadMcpRuntime({
  paths: [
    'src/commands.ts', 'src/commands/statistics/statistics.ts', 'src/utils/tokens.ts',
    'src/utils/analyzeContext.ts', 'src/utils/forcedProvider.ts', 'src/bootstrap/state.ts',
  ],
  exports: [
    'BRIDGE_SAFE_COMMANDS', 'isBridgeSafeCommand', 'getStatisticsText', 'tokenCountWithEstimation',
    'buildContextGrid', 'runWithForcedProvider', 'getSessionId', 'setOriginalCwd',
  ],
})

const statistics = (messages, fileHistory) =>
  r.getStatisticsText({ messages, getAppState: () => ({ fileHistory }) })

test('a phone can still run every command meant for it', () => {
  const commands = [...r.BRIDGE_SAFE_COMMANDS]
  assert.ok(commands.some(command => command.name === 'release-notes'))
  // One that opens a window in the terminal is refused, whatever the list says.
  assert.deepEqual(commands.filter(command => !r.isBridgeSafeCommand(command)).map(command => command.name), [])
})

const reply = (id, prompt) => ({
  type: 'assistant', uuid: id,
  message: {
    id, role: 'assistant', model: 'view-fixture', content: [{ type: 'text', text: 'An answer of some length.' }],
    usage: { input_tokens: prompt, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  },
})
const question = id => ({ type: 'user', uuid: id, message: { role: 'user', content: 'A question.' } })
/** The second reply is streaming, or was cut: its prompt is not counted yet. */
const midReply = [question('q1'), reply('a1', 54_000), question('q2'), reply('a2', 0)]
const overview = async (provider, messages) => {
  const text = await r.runWithForcedProvider({ provider }, () => statistics(messages))
  const [, context, growth] = /context ([\d,]+) \| growth ([+-]?[\d,]+)/.exec(text)
  return { context: Number(context.replaceAll(',', '')), growth: Number(growth.replaceAll(',', '')) }
}

test('/statistics keeps the last measured context while a reply is not counted yet', async () => {
  for (const provider of ['openrouter', 'openai', 'deepseek', 'ollama']) {
    const { context, growth } = await overview(provider, midReply)
    assert.ok(context > 54_020 && context < 54_100, `${provider}: context ${context}`)
    assert.ok(growth > 0 && growth < 100, `${provider}: growth ${growth}`)
    const counted = await overview(provider, [...midReply.slice(0, 3), reply('a2', 55_000)])
    assert.equal(counted.context, 55_020, `${provider}: a new measurement counts at once`)
  }
})

test('/statistics counts growth from the first reply, also when its first part has no count', async () => {
  const part = (uuid, id, prompt) => ({ ...reply(id, prompt), uuid })
  const messages = [question('q1'), part('p1', 'a1', 0), part('p2', 'a1', 54_000), question('q2'), part('p3', 'a2', 0), part('p4', 'a2', 55_000)]
  // As a provider sends it: a part without a count has no output tokens either.
  for (const message of messages) if (message.message.usage?.input_tokens === 0) message.message.usage.output_tokens = 0
  for (const provider of ['deepseek', 'firstParty']) {
    const { growth } = await overview(provider, messages)
    assert.ok(growth >= 1000 && growth < 1100, `${provider}: growth ${growth}`)
  }
})

test('/statistics shows what the cache served where it has a price of its own', async () => {
  const cached = reply('a1', 1_000)
  Object.assign(cached.message.usage, { cache_read_input_tokens: 8_000, cache_creation_input_tokens: 1_000 })
  const line = async provider => /view-fixture: (.*)/.exec(
    await r.runWithForcedProvider({ provider }, () => statistics([question('q1'), cached])))[1]
  const detailed = 'uncached 1,000 | read 8,000 | write 1,000 | total 10,000 | output 20 | cache 80%'
  for (const provider of ['firstParty', 'together']) assert.equal(await line(provider), detailed)
  for (const provider of ['bedrock', 'deepseek']) assert.equal(await line(provider), 'input 1,000 | output 20 | cache 80%')
})

test('the count that decides on compaction is untouched, and so are other providers', async () => {
  assert.equal(r.tokenCountWithEstimation(midReply), 20)
  assert.equal((await overview('antigravity', midReply)).context, 20)
  assert.equal(r.tokenCountWithEstimation(midReply.slice(0, 2)), r.tokenCountWithEstimation(midReply.slice(0, 2), { skipUnmeasured: true }))
})

test('the /context grid is drawn again for another width from the same counts', () => {
  const categories = [
    { name: 'System prompt', tokens: 20_000, color: 'promptBorder' },
    { name: 'MCP tools (deferred)', tokens: 90_000, color: 'inactive', isDeferred: true },
    { name: 'Messages', tokens: 60_000, color: 'claude' },
    { name: 'Compact buffer', tokens: 8_000, color: 'inactive' },
    { name: 'Free space', tokens: 112_000, color: 'promptBorder' },
  ]
  const kept = JSON.stringify(categories)
  for (const [contextWindow, width, columns, rows] of [
    [200_000, 120, 10, 10], [200_000, 80, 10, 10], [200_000, 79, 5, 5], [200_000, undefined, 10, 10],
    [1_000_000, 120, 20, 10], [1_000_000, 79, 5, 10],
  ]) {
    const grid = r.buildContextGrid(categories, contextWindow, width)
    const label = `${contextWindow} at ${width}`
    assert.deepEqual([grid.length, ...new Set(grid.map(row => row.length))], [rows, columns], label)
    const names = grid.flat().map(square => square.categoryName)
    const share = names.filter(name => name === 'Messages').length / names.length
    assert.ok(Math.abs(share - 60_000 / contextWindow) < 0.03, `${label}: Messages fill ${share}`)
    assert.ok(!names.includes('MCP tools (deferred)'), label)
    assert.equal(names.at(-1), 'Compact buffer', label)
  }
  assert.equal(JSON.stringify(categories), kept)
})

test('/statistics does not freeze on a file rewritten from top to bottom', async () => {
  r.setOriginalCwd(root)
  const backups = join(process.env.CLAUDE_CONFIG_DIR, 'file-history', r.getSessionId())
  mkdirSync(backups, { recursive: true })
  const tracked = {}
  const track = (name, before, now) => {
    writeFileSync(join(backups, `${name}@v1`), before)
    writeFileSync(join(root, name), now)
    tracked[name] = { backupFileName: `${name}@v1`, version: 1 }
  }
  const lines = (word, count) => Array.from({ length: count }, (_, index) => `${word} ${index}\n`).join('')
  // Compared line by line this pair takes over ten seconds.
  track('rewritten.txt', lines('old', 8000), lines('new', 7000))
  track('small.txt', 'a\nb\nc\nd\n', 'a\nB\nc\n')
  const started = performance.now()
  const text = await statistics([], { trackedFiles: new Set(Object.keys(tracked)), snapshots: [{ trackedFileBackups: tracked }] })
  const took = performance.now() - started
  assert.ok(took < 5000, `took ${Math.round(took)} ms`)
  assert.match(text, /rewritten\.txt: modified \| \+0 ~7,000 -1,000/)
  assert.match(text, /small\.txt: modified \| \+0 ~1 -1/)
})
