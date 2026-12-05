import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadMcpRuntime } from './helpers/mcp-built-runtime.mjs'

// The Ollama address /provider -> Ollama -> Set URL saves reaches every later
// session: the chat lane's base URL and the model list both read it, the
// environment still comes first, and nothing changes while none is saved.
const fixture = mkdtempSync(join(tmpdir(), 'tau-ollama-base-url-'))
Object.assign(process.env, {
  HOME: fixture,
  USERPROFILE: fixture,
  LOCALAPPDATA: fixture,
  XDG_CACHE_HOME: fixture,
  CLAUDE_CONFIG_DIR: fixture,
  DISABLE_TELEMETRY: '1',
  OLLAMA_NO_CLOUD: '1',
})
for (const key of ['OLLAMA_BASE_URL', 'OLLAMA_HOST', 'OLLAMA_API_KEY']) delete process.env[key]
globalThis.fetch = async url => { throw new Error(`offline test: ${url}`) }

const paths = [
  'src/utils/auth.ts', 'src/utils/model/ollamaCatalog.ts', 'src/utils/model/ollamaBaseUrl.ts',
  'src/services/api/auth/api_key_manager.ts',
]
const exports = ['getProviderBaseUrl', 'getOllamaCatalog', 'saveProviderKey', 'deleteProviderKey', 'ollamaServerRoot']
const session = () => loadMcpRuntime({ paths, exports })

/** The Ollama address the model list asked, served an empty list. */
async function listedFrom(r) {
  const asked = []
  const original = globalThis.fetch
  globalThis.fetch = async url => {
    asked.push(new URL(String(url)).origin)
    return new Response(JSON.stringify({ models: [] }), { headers: { 'content-type': 'application/json' } })
  }
  try {
    await r.getOllamaCatalog()
  } finally {
    globalThis.fetch = original
  }
  return [...new Set(asked)]
}

test('nothing saved: this machine, as before', async () => {
  const r = await session()
  assert.equal(r.getProviderBaseUrl('ollama'), 'http://localhost:11434/v1')
  assert.deepEqual(await listedFrom(r), ['http://localhost:11434'])
})

test('an address saved in one session is used by the next one, for chats and the model list', async () => {
  const first = await session()
  // What /provider -> Ollama -> Set URL stores: the address without /v1.
  first.saveProviderKey('ollama_base_url', 'http://ollama-box.lan:11434')
  const next = await session()
  assert.equal(next.getProviderBaseUrl('ollama'), 'http://ollama-box.lan:11434/v1')
  assert.deepEqual(await listedFrom(next), ['http://ollama-box.lan:11434'])
})

test('the environment still comes first', async () => {
  const r = await session()
  process.env.OLLAMA_BASE_URL = 'http://from-env:11434/v1'
  try {
    assert.equal(r.getProviderBaseUrl('ollama'), 'http://from-env:11434/v1')
    // The model list asks Ollama's own API root, never the /v1 base.
    assert.deepEqual(await listedFrom(r), ['http://from-env:11434'])
    process.env.OLLAMA_HOST = '127.0.0.1:11500'
    assert.deepEqual(await listedFrom(r), ['http://127.0.0.1:11500'])
  } finally {
    delete process.env.OLLAMA_BASE_URL
    delete process.env.OLLAMA_HOST
  }
})

test('a reset address is gone for the next session', async () => {
  const first = await session()
  first.deleteProviderKey('ollama_base_url')
  const next = await session()
  assert.equal(next.getProviderBaseUrl('ollama'), 'http://localhost:11434/v1')
})

test('an address is accepted with or without a scheme, a trailing slash or /v1', async () => {
  const r = await session()
  for (const raw of ['ollama-box.lan:11434', 'http://ollama-box.lan:11434/', 'http://ollama-box.lan:11434/v1', 'http://ollama-box.lan:11434/v1/']) {
    assert.equal(r.ollamaServerRoot(raw), 'http://ollama-box.lan:11434', raw)
  }
})
