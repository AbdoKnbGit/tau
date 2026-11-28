// An orchestrator (tau --orchestrate) is told up front that it delegates: its
// system prompt carries one extra section, after the boundary, and SendMessage
// is loaded from the first turn instead of being deferred. A plain session
// gets neither, on every provider.
// Runs against the built bundle: node --test test/orchestrator-awareness.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { loadBuiltRuntime } from './helpers/ink-built-runtime.mjs'

const original = process.cwd()
const root = mkdtempSync(join(tmpdir(), 'tau-orchestrator-awareness-'))
const project = join(root, 'project')
mkdirSync(join(project, '.git'), { recursive: true })
Object.assign(process.env, {
  CLAUDE_CONFIG_DIR: join(root, 'config'),
  CLAUDE_CODE_TMPDIR: join(root, 'tmp'),
  CLAUDEX_DISABLE_MODEL_PRICING: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  DISABLE_AUTOUPDATER: '1',
})
process.chdir(project)
const r = await loadBuiltRuntime({
  paths: [
    'src/constants/prompts.ts',
    'src/constants/systemPromptSections.ts',
    'src/services/peers/prompt.ts',
    'src/services/peers/runtime.ts',
    'src/tools/ToolSearchTool/prompt.ts',
    'src/tools/SendMessageTool/SendMessageTool.ts',
    'src/tools/ListPeersTool/ListPeersTool.ts',
    'src/tools/WebFetchTool/WebFetchTool.ts',
    'src/utils/model/providerRegistry.ts',
    'src/utils/forcedProvider.ts',
  ],
  exports: [
    'getSystemPrompt', 'clearSystemPromptSections', 'SYSTEM_PROMPT_DYNAMIC_BOUNDARY',
    'peerOrchestratorPromptSection', 'PEER_ORCHESTRATOR_PROMPT', 'setOrchestrator',
    'isDeferredTool', 'SendMessageTool', 'ListPeersTool', 'WebFetchTool',
    'API_PROVIDERS', 'runWithForcedProvider', 'SYSTEM_BOUNDARY_SPLITTING_PROVIDERS',
  ],
})
after(async () => {
  process.chdir(original)
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(root, { recursive: true, force: true })
      return
    } catch (error) {
      if (attempt >= 100 || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) throw error
      await new Promise(resolve => setTimeout(resolve, 200))
    }
  }
})

const MODEL = 'claude-sonnet-4-6'
// What an orchestrator's request carries; ListPeers is enabled only there.
const tools = () => [r.SendMessageTool, r.ListPeersTool, r.WebFetchTool]
const both = new Set(['SendMessage', 'ListPeers'])

async function promptFor(provider, toolList = tools()) {
  return r.runWithForcedProvider({ provider }, async () => {
    r.clearSystemPromptSections()
    return r.getSystemPrompt(toolList, MODEL)
  })
}
const deferred = (provider, tool) => r.runWithForcedProvider({ provider }, () => r.isDeferredTool(tool))

// The role is process-wide and never switched off, so the plain session goes first.
const plain = new Map()
test('a plain session gets no orchestrator section on any provider', async () => {
  assert.equal(r.peerOrchestratorPromptSection(both), null)
  for (const provider of r.API_PROVIDERS) {
    const entries = await promptFor(provider)
    assert.ok(!entries.includes(r.PEER_ORCHESTRATOR_PROMPT), provider)
    assert.ok(!entries.join('\n').includes('This session is an orchestrator'), provider)
    plain.set(provider, entries)
  }
})

test('a plain session defers SendMessage as before', async () => {
  assert.equal(await deferred('firstParty', r.SendMessageTool), true)
  assert.equal(await deferred('firstParty', r.WebFetchTool), true)
})

test('an orchestrator gets the section and nothing else changes, on every provider', async () => {
  r.setOrchestrator()
  assert.equal(r.peerOrchestratorPromptSection(both), r.PEER_ORCHESTRATOR_PROMPT)
  for (const provider of r.API_PROVIDERS) {
    const entries = await promptFor(provider)
    const at = entries.indexOf(r.PEER_ORCHESTRATOR_PROMPT)
    assert.ok(at >= 0, `${provider}: section missing`)
    // Lanes that split there (Gemini/Antigravity and others) keep what follows
    // out of the cached prefix, in a frozen leading block.
    const boundary = entries.indexOf(r.SYSTEM_PROMPT_DYNAMIC_BOUNDARY)
    if (r.SYSTEM_BOUNDARY_SPLITTING_PROVIDERS.has(provider)) assert.ok(boundary >= 0, `${provider}: no boundary`)
    if (boundary >= 0) assert.ok(at > boundary, `${provider}: section before the boundary`)
    assert.deepEqual(entries.filter((_, i) => i !== at), plain.get(provider), provider)
  }
})

test('the section names the tools that run the session', () => {
  for (const name of ['ListPeers', 'SendMessage', 'OpenPeer', 'peer:<name>', 'Eval']) {
    assert.ok(r.PEER_ORCHESTRATOR_PROMPT.includes(name), name)
  }
})

test('no section when the peer tools are not in the request (cheap mode)', async () => {
  assert.equal(r.peerOrchestratorPromptSection(new Set(['SendMessage'])), null)
  assert.equal(r.peerOrchestratorPromptSection(new Set(['ListPeers'])), null)
  const entries = await promptFor('firstParty', [r.WebFetchTool])
  assert.ok(!entries.includes(r.PEER_ORCHESTRATOR_PROMPT))
})

test('an orchestrator loads SendMessage from the first turn; other tools keep their deferral', async () => {
  assert.equal(await deferred('firstParty', r.SendMessageTool), false)
  assert.equal(await deferred('firstParty', r.WebFetchTool), true)
})
