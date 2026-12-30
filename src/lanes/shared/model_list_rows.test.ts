// Which rows of a gateway's live list reach the model picker.
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'tau-model-rows-'))
const keys = ['CLAUDE_CONFIG_DIR', 'HOME', 'USERPROFILE', 'TAU_CLINE_MODELS_DEV_CACHE'] as const
const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]))
const realFetch = globalThis.fetch
beforeAll(() => {
  for (const key of keys) process.env[key] = dir
  process.env.TAU_CLINE_MODELS_DEV_CACHE = join(dir, 'cline-models-dev.json')
})
afterAll(() => {
  globalThis.fetch = realFetch
  for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  rmSync(dir, { recursive: true, force: true })
})

/** Answers the model list with these rows and everything else with 404. */
function serve(path: string, rows: unknown[]): void {
  globalThis.fetch = (async (url: RequestInfo | URL) => String(url).endsWith(path)
    ? Response.json({ data: rows })
    : new Response('', { status: 404 })) as unknown as typeof fetch
}

test('OpenRouter rows that only the Batch API serves are left out', async () => {
  const { toOpenRouterModelInfo } = await import('../../utils/model/openrouterCatalog.js')
  const shown = (row: Record<string, unknown>) => toOpenRouterModelInfo(row)?.id ?? null
  expect(shown({ id: 'z-ai/glm-5.4:batch', endpoints: ['/api/v1/batches'] })).toBeNull()
  expect(shown({ id: 'z-ai/glm-5.4', endpoints: ['/api/v1/chat/completions', '/api/v1/batches'] })).toBe('z-ai/glm-5.4')
  // Other gateways reuse this mapping and state no endpoints.
  expect(shown({ id: 'acme/model' })).toBe('acme/model')
})

test('Cline leaves out OpenRouter batch rows', async () => {
  const { ClineLane } = await import('../cline/loop.js')
  serve('/ai/cline/models', [{ id: 'z-ai/glm-5.4' }, { id: 'z-ai/glm-5.4:batch' }, { id: 'acme/model:free' }])
  const ids = (await new ClineLane().listModels('cline')).map(m => m.id)
  expect(ids).toContain('z-ai/glm-5.4')
  expect(ids).toContain('acme/model:free')
  expect(ids).not.toContain('z-ai/glm-5.4:batch')
})

test('Kilo lists every model it serves, preferred ones first', async () => {
  const { KiloLane } = await import('../kilo/loop.js')
  const rows = Array.from({ length: 60 }, (_, i) => ({ id: `acme/model-${String(i).padStart(2, '0')}`, context_length: 200_000 }))
  serve('/models', [...rows, { id: 'zeta/preferred', preferredIndex: 0 }])
  const ids = (await new KiloLane().listModels()).map(m => m.id)
  expect(ids).toHaveLength(61)
  expect(ids[0]).toBe('zeta/preferred')
})
