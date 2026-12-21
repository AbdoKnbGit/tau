/**
 * Gemini on Antigravity gets the file-write rules (file tools, not Python in
 * Eval); every other request on this lane keeps its system text unchanged.
 *
 * Run: bun run src/lanes/gemini/antigravity_file_writes.test.ts
 */
import assert from 'node:assert/strict'
import { mock } from 'bun:test'
import { mkdtempSync, realpathSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'

const sandbox = realpathSync(mkdtempSync(join(realpathSync(os.tmpdir()), 'tau-agy-writes-')))
mock.module('os', () => ({ ...os, homedir: () => sandbox, tmpdir: () => sandbox }))

const requests: Record<string, any>[] = []
mock.module('./api.js', () => ({
  TAU_STABLE_SESSION_ID_FIELD: '__tauStableSessionId',
  TAU_QUERY_SOURCE_FIELD: '__tauQuerySource',
  isGeminiRetryableNetworkError: () => false,
  geminiApi: {
    supportsServerCache: () => false,
    async *streamGenerateContent(request: Record<string, unknown>) {
      requests.push(structuredClone(request))
      yield {
        usageMetadata: { promptTokenCount: 30_000, candidatesTokenCount: 1 },
        candidates: [{ content: { role: 'model', parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }],
      }
    },
  },
}))
mock.module('./antigravity_claude_keepalive.js', () => ({
  cancelAntigravityClaudeKeepAlive: () => {},
  scheduleAntigravityClaudeKeepAlive: () => {},
}))

const { GeminiLane } = await import('./loop.js')
const { ANTIGRAVITY_FILE_WRITE_RULES } = await import('./antigravity_system_text.js')
const { GEMINI_TOOL_USAGE_RULES } = await import('../shared/mcp_bridge.js')
const { ANTIGRAVITY_MODEL_IDS } = await import('../../services/api/providers/gemini_code_assist.js')

const tool = (name: string) => ({
  name,
  description: `${name} tool`,
  input_schema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
})
const ALL_TOOLS = [tool('Eval'), tool('Write'), tool('Edit'), tool('Read')]

async function systemTextFor(model: string, providerHint: string, tools = ALL_TOOLS): Promise<string> {
  requests.length = 0
  for await (const _ of new GeminiLane().streamAsProvider({
    model,
    providerHint,
    sessionId: 'agy-writes-session',
    querySource: 'repl_main_thread',
    signal: new AbortController().signal,
    system: 'You are a coding agent.',
    messages: [{ role: 'user', content: 'Save the notes.' }],
    tools,
    max_tokens: 8_000,
    thinking: { type: 'disabled' },
  } as never)) {
    // drain
  }
  assert.equal(requests.length, 1, 'one request was built')
  return requests[0]!.systemInstruction.parts[0].text as string
}

const ids = [...ANTIGRAVITY_MODEL_IDS]
const agyGemini = ids.find(id => id.startsWith('gemini-'))!
const agyClaude = ids.find(id => id.includes('claude'))!
assert.ok(agyGemini && agyClaude, 'the Antigravity list has a Gemini and a Claude model')

let passed = 0
async function test(name: string, fn: () => Promise<void>) {
  await fn()
  passed++
  console.log(`  ok  ${name}`)
}

console.log('antigravity file writes:')
await test('Gemini on Antigravity gets the rules right after the tool-usage rules', async () => {
  const text = await systemTextFor(agyGemini, 'antigravity')
  assert.ok(text.startsWith(`${GEMINI_TOOL_USAGE_RULES}${ANTIGRAVITY_FILE_WRITE_RULES}\n`))
  assert.ok(ANTIGRAVITY_FILE_WRITE_RULES.includes('write_file') && ANTIGRAVITY_FILE_WRITE_RULES.includes('replace'))
  assert.equal(text.split('<FILE_WRITES>').length - 1, 1, 'once')
  // The rule names the tools by the names this request declares.
  const declared = requests[0]!.tools[0].functionDeclarations.map((d: { name: string }) => d.name)
  for (const name of ['write_file', 'replace', 'Eval']) assert.ok(declared.includes(name), `${name} is declared`)
  assert.ok(!declared.includes('Write') && !declared.includes('Edit'), 'no second name for the same tools')
})
await test('the same request twice carries the same text (cache-stable)', async () => {
  assert.equal(await systemTextFor(agyGemini, 'antigravity'), await systemTextFor(agyGemini, 'antigravity'))
})
await test('without Eval there is nothing to steer away from', async () => {
  const text = await systemTextFor(agyGemini, 'antigravity', [tool('Write'), tool('Edit'), tool('Read')])
  assert.ok(!text.includes('<FILE_WRITES>'))
})
await test('without a file tool the rules would name a missing tool, so none', async () => {
  const text = await systemTextFor(agyGemini, 'antigravity', [tool('Eval'), tool('Read')])
  assert.ok(!text.includes('<FILE_WRITES>'))
})
await test('Claude on Antigravity is left as it was', async () => {
  const text = await systemTextFor(agyClaude, 'antigravity')
  assert.ok(!text.includes('<FILE_WRITES>'))
  assert.ok(text.startsWith(`${GEMINI_TOOL_USAGE_RULES}\n`))
})
await test('the Gemini API provider is left as it was', async () => {
  const text = await systemTextFor('gemini-2.5-pro', 'gemini')
  assert.equal(text, `${GEMINI_TOOL_USAGE_RULES}\nYou are a coding agent.`)
})

console.log(`${passed} passed`)
