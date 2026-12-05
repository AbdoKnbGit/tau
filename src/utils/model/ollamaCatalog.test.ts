/**
 * The Ollama model picker sorts models on this machine by what Ollama says
 * they can do, not by their names, and lists the cloud models ollama.com
 * serves today, with nothing to pull.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configDir = mkdtempSync(join(tmpdir(), 'tau-ollama-catalog-'))
const saved = {
  config: process.env.CLAUDE_CONFIG_DIR,
  host: process.env.OLLAMA_HOST,
  base: process.env.OLLAMA_BASE_URL,
  noCloud: process.env.OLLAMA_NO_CLOUD,
  traffic: process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,
}
process.env.CLAUDE_CONFIG_DIR = configDir
process.env.OLLAMA_HOST = 'http://127.0.0.1:11999'
delete process.env.OLLAMA_BASE_URL
delete process.env.OLLAMA_NO_CLOUD
delete process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC

const { getOllamaCatalog, resetOllamaCatalogForTests } = await import('./ollamaCatalog.js')
const { CHECKED_MODELS, resetOllamaCloudCatalogForTests } = await import('./ollamaCloudCatalog.js')

afterAll(() => {
  for (const [key, value] of [
    ['CLAUDE_CONFIG_DIR', saved.config],
    ['OLLAMA_HOST', saved.host],
    ['OLLAMA_BASE_URL', saved.base],
    ['OLLAMA_NO_CLOUD', saved.noCloud],
    ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', saved.traffic],
  ] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(configDir, { recursive: true, force: true })
})

beforeEach(() => {
  resetOllamaCatalogForTests()
  resetOllamaCloudCatalogForTests()
  delete process.env.OLLAMA_NO_CLOUD
})

const TAGS = [
  { name: 'qwen3:4b', digest: 'd1' },
  { name: 'phi4-mini:latest', digest: 'd2' },
  { name: 'llama3.2-vision:11b', digest: 'd3' },
  { name: 'nomic-embed-text:latest', digest: 'd4' },
  { name: 'qwen2.5-old:7b', digest: 'd5' },
  { name: 'minimax-m2.7:cloud', digest: 'd6' },
  { name: 'qwen3-preview:cloud', digest: 'd7' },
  { name: 'kimi-k3:cloud', digest: 'd8' },
]
// What /api/show lists per model; undefined is an older Ollama with no list.
const CAPABILITIES: Record<string, string[] | undefined> = {
  'qwen3:4b': ['completion', 'tools', 'thinking'],
  'phi4-mini:latest': ['completion', 'tools'],
  'llama3.2-vision:11b': ['completion', 'vision'],
  'nomic-embed-text:latest': ['embedding'],
  'qwen2.5-old:7b': undefined,
  // A cloud alias pulled long ago that the Ollama app still describes.
  'minimax-m2.7:cloud': ['completion', 'tools'],
  // A cloud alias whose name says tools but which cannot call them.
  'qwen3-preview:cloud': ['completion'],
}

type CloudServer = {
  /** ollama.com's /api/tags rows, or undefined for a listing that fails. */
  tags?: unknown[]
  /** ollama.com's /api/show answers by model. */
  show?: Record<string, unknown>
}

async function catalogWith(cloud: CloudServer = {}): Promise<{ catalog: Awaited<ReturnType<typeof getOllamaCatalog>>; shown: string[]; asked: string[] }> {
  const shown: string[] = []
  const asked: string[] = []
  const oldFetch = globalThis.fetch
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const target = new URL(String(url))
    if (target.host === 'ollama.com') {
      asked.push(`${init?.method ?? 'GET'} ${target.pathname}`)
      if (target.pathname === '/api/tags') {
        return cloud.tags ? Response.json({ models: cloud.tags }) : new Response('unavailable', { status: 503 })
      }
      if (target.pathname === '/api/show') {
        const model = JSON.parse(String(init?.body)).model as string
        const answer = cloud.show?.[model]
        return answer ? Response.json(answer) : new Response('not found', { status: 404 })
      }
      return new Response('not found', { status: 404 })
    }
    if (target.pathname === '/api/tags') return Response.json({ models: TAGS })
    if (target.pathname === '/api/show') {
      const model = JSON.parse(String(init?.body)).model as string
      shown.push(model)
      const capabilities = CAPABILITIES[model]
      return Response.json(capabilities ? { capabilities } : { model_info: {} })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch
  try {
    return { catalog: await getOllamaCatalog(), shown, asked }
  } finally {
    globalThis.fetch = oldFetch
  }
}

const ids = (models: Array<{ id: string }>) => models.map(model => model.id)

describe('models on this machine', () => {
  test("are sorted by Ollama's own capabilities, not by name", async () => {
    const { catalog } = await catalogWith()
    // phi4-mini is not on the name list but has tools; llama3.2-vision is on
    // it (llama3.2) but has none.
    expect(ids(catalog.local)).toContain('phi4-mini:latest')
    expect(ids(catalog.toolless)).toContain('llama3.2-vision:11b')
    const qwen = catalog.local.find(model => model.id === 'qwen3:4b')
    expect(qwen).toMatchObject({ supportsTools: true, supportsThinking: true })
  })

  test('a model that cannot chat (an embedding model) is left out', async () => {
    const { catalog } = await catalogWith()
    const all = [...catalog.local, ...catalog.toolless, ...catalog.cloud]
    expect(ids(all)).not.toContain('nomic-embed-text:latest')
  })

  test('an older Ollama with no capabilities falls back to the name list', async () => {
    const { catalog } = await catalogWith()
    expect(catalog.local.find(model => model.id === 'qwen2.5-old:7b')).toMatchObject({ supportsTools: true, supportsThinking: false })
  })

  test('capabilities are read once per model version', async () => {
    const first = await catalogWith()
    const second = await catalogWith()
    const local = ['qwen3:4b', 'phi4-mini:latest', 'llama3.2-vision:11b', 'nomic-embed-text:latest']
    for (const model of local) expect(first.shown).toContain(model)
    for (const model of local) expect(second.shown).not.toContain(model)
  })

  test('no cloud alias is ever listed as a model on this machine', async () => {
    const { catalog } = await catalogWith()
    for (const model of [...catalog.local, ...catalog.toolless]) expect(model.id).not.toMatch(/[:-]cloud$/)
  })
})

describe('Ollama Cloud models', () => {
  test('without a listing, the checked models, by the name the Ollama app uses, with nothing to pull', async () => {
    const { catalog } = await catalogWith()
    const cloud = ids(catalog.cloud)
    for (const model of CHECKED_MODELS) {
      expect(cloud).toContain(model.id.includes(':') ? `${model.id}-cloud` : `${model.id}:cloud`)
    }
    expect(catalog.cloud.find(model => model.id === 'kimi-k3:cloud')).toMatchObject({
      category: 'cloud', supportsTools: true, supportsThinking: true, vision: true, contextWindow: 1_048_576,
    })
    expect(catalog.cloud.find(model => model.id === 'gpt-oss:120b-cloud')).toMatchObject({ vision: false, contextWindow: 131_072 })
    for (const model of catalog.cloud) expect('pulled' in model).toBe(false)
  })

  test('a pulled alias still described as a tool-calling chat model is kept; one that is not is left out', async () => {
    const { catalog } = await catalogWith()
    expect(catalog.cloud.find(model => model.id === 'minimax-m2.7:cloud')).toMatchObject({ category: 'cloud', supportsTools: true })
    const all = ids([...catalog.cloud, ...catalog.local, ...catalog.toolless])
    expect(all).not.toContain('qwen3-preview:cloud')
    // A pulled alias of a listed model is listed once.
    expect(all.filter(id => id === 'kimi-k3:cloud')).toHaveLength(1)
  })

  test("ollama.com's listing decides: its tool-calling chat models, a new one with Ollama's own facts", async () => {
    const tags = [
      { name: 'kimi-k3', capabilities: ['completion', 'tools', 'thinking', 'vision'] },
      { name: 'brand-new:70b', capabilities: ['completion', 'tools', 'thinking'] },
      { name: 'clef:27b', capabilities: ['decision', 'vision'] },
    ]
    const show = {
      'brand-new:70b': {
        capabilities: ['completion', 'tools', 'thinking'],
        model_info: { 'brand.context_length': 524_288 },
        thinking: { values: [false, 'low', 'high'], default: 'high' },
      },
    }
    const { catalog, asked } = await catalogWith({ tags, show })
    expect(ids(catalog.cloud)).toEqual(['brand-new:70b-cloud', 'kimi-k3:cloud', 'minimax-m2.7:cloud'])
    expect(catalog.cloud.find(model => model.id === 'brand-new:70b-cloud')).toMatchObject({ contextWindow: 524_288, supportsThinking: true, vision: false })
    // Asked about the new model only: the checked one is already known.
    expect(asked).toEqual(['GET /api/tags', 'POST /api/show'])
  })

  test('with Ollama cloud turned off, no cloud model is listed and ollama.com is not asked', async () => {
    process.env.OLLAMA_NO_CLOUD = '1'
    const { catalog, asked } = await catalogWith({ tags: [{ name: 'kimi-k3', capabilities: ['completion', 'tools'] }] })
    expect(catalog.cloud).toEqual([])
    expect(asked).toEqual([])
    expect(ids(catalog.local)).toContain('qwen3:4b')
  })
})
