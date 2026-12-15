#!/usr/bin/env node
// Refresh src/utils/model/commandCodeRegistrySeed.json from Command Code's
// public client catalog, the one its own CLI reads, plus the routes each model
// answers on, which only the plain /models list carries (`supported_endpoints`).
// Run when Command Code adds models or changes prices:
//
//   node scripts/refresh-commandcode-models.mjs
//
// Keeps only the fields Tau reads (commandCodeRegistry.ts), one model per line.
import { writeFileSync } from 'node:fs'

const CATALOG_URL = 'https://api.commandcode.ai/provider/v1/models?view=client'
const ROUTES_URL = 'https://api.commandcode.ai/provider/v1/models'
const OUT = new URL('../src/utils/model/commandCodeRegistrySeed.json', import.meta.url)

async function listed(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  const body = await response.json()
  const rows = Array.isArray(body?.data) ? body.data : []
  if (rows.length === 0) throw new Error(`${url} listed no models`)
  return { body, rows }
}

const [{ body, rows }, routes] = await Promise.all([listed(CATALOG_URL), listed(ROUTES_URL)])
const endpointsById = new Map(routes.rows
  .filter(row => typeof row?.id === 'string' && Array.isArray(row.supported_endpoints))
  .map(row => [row.id, row.supported_endpoints]))

const data = rows
  .filter(row => typeof row?.id === 'string')
  .map(row => ({
    id: row.id,
    ...(row.name ? { name: row.name } : {}),
    ...(row.aliases?.length ? { aliases: row.aliases } : {}),
    context_length: row.context_length,
    inputModalities: row.inputModalities,
    ...(row.pricing ? { pricing: row.pricing } : {}),
    ...(row.display?.badge ? { display: { badge: row.display.badge } } : {}),
    ...(endpointsById.has(row.id) ? { supported_endpoints: endpointsById.get(row.id) } : {}),
  }))

const today = new Date().toISOString().slice(0, 10)
writeFileSync(OUT, [
  '{',
  `  "source": ${JSON.stringify(`${CATALOG_URL} on ${today}`)},`,
  `  "endpointsSource": ${JSON.stringify(`${ROUTES_URL} on ${today}`)},`,
  `  "catalogVersion": ${JSON.stringify(body.catalogVersion ?? null)},`,
  '  "data": [',
  data.map(row => `    ${JSON.stringify(row)}`).join(',\n'),
  '  ]',
  '}',
  '',
].join('\n'))
console.log(`${data.length} models, ${data.filter(row => row.pricing).length} priced, ${data.filter(row => row.supported_endpoints).length} routed`)
