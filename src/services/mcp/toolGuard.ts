import { ToolSchema } from '@modelcontextprotocol/sdk/types.js'
import { createHash } from 'crypto'
import {
  findSchemaProblem,
  pointerSteps,
  type SchemaProblem,
} from './contractValidation.js'
import { buildMcpToolName } from './mcpStringUtils.js'
import { normalizeNameForMCP } from './normalization.js'

/**
 * One MCP server's tool list, made safe for every provider.
 *
 * An API that refuses one tool refuses the whole request, so a single bad
 * name, schema or entry from a server fails every turn of the session. Each
 * is repaired here where its meaning survives, and otherwise left out with a
 * reason, before any provider lane sees it. A tool that is already fine keeps
 * its bytes, so the prompt cache of an ordinary session does not move.
 */

type Json = Record<string, unknown>

export type ListedTool = Json & {
  name: string
  description?: string
  inputSchema: Json
}
export type DroppedTool = { name: string; reason: string }
/** A tool that was sent without the parts of its schema that are no schema. */
export type MendedTool = { name: string; removed: string[] }

/** The strictest limits among the APIs Tau speaks: the function names of the
 * OpenAI-style ones, and the parameter names the Anthropic API takes. */
const NAME_LIMIT = 64
const PARAMETER_NAME = /^[a-zA-Z0-9_.-]{1,64}$/
const DIGEST_LENGTH = 8
/** What a shortened server name keeps, so its tools share a readable prefix. */
const SERVER_ROOM = 24
const COMBINATORS = ['allOf', 'anyOf', 'oneOf'] as const
/** A schema with more mistakes than this is not worth guessing at. */
const MOST_MENDS = 100

const isRecord = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []

/** `text` within `room`: its start, then a digest of the whole of it. */
function fit(text: string, room: number): string {
  if (text.length <= room) return text
  const digest = createHash('sha256')
    .update(text)
    .digest('hex')
    .slice(0, DIGEST_LENGTH)
  // A trailing underscore would read as the `__` between server and tool.
  const start = text.slice(0, room - DIGEST_LENGTH - 1).replace(/_+$/, '')
  return `${start}_${digest}`
}

const fullNames = new Map<string, string>()

/**
 * The name the model calls a server's tool by. One over the limit is
 * shortened the same way in every session; the tool's own name is kept whole
 * where it fits, being what the model chooses by.
 */
export function wireMcpToolName(serverName: string, toolName: string): string {
  const full = buildMcpToolName(serverName, toolName)
  if (full.length <= NAME_LIMIT) return full
  const server = normalizeNameForMCP(serverName)
  const tool = normalizeNameForMCP(toolName)
  const room = NAME_LIMIT - 'mcp____'.length
  const own = fit(tool, Math.max(room - server.length, room - SERVER_ROOM))
  const wire = `mcp__${fit(server, room - own.length)}__${own}`
  fullNames.set(wire, full)
  return wire
}

/**
 * The full `mcp__server__tool` name behind a shortened one, and any other
 * name as it is. Hooks, permission rules and mods are written against full
 * names, and must match whatever the model was shown.
 */
export function fullMcpToolName(name: string): string {
  return fullNames.get(name) ?? name
}

/** A branch that only points elsewhere in the schema, as what it points at. */
function follow(schema: Json, branch: unknown): unknown {
  const ref = isRecord(branch) ? branch.$ref : undefined
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return branch
  return pointerSteps(ref).reduce<unknown>(
    (value, step) => (value as Json | undefined)?.[step],
    schema,
  )
}

/** A union at the root of a schema becomes one object, as no API takes one
 * there. Which parameters belong together is said in the description. */
function flattenRoot(schema: Json): { schema: Json; note?: string } {
  const used = COMBINATORS.filter(key => Array.isArray(schema[key]))
  if (!used.length) return { schema }

  const { allOf: _allOf, anyOf: _anyOf, oneOf: _oneOf, ...rest } = schema
  const properties: Json = isRecord(rest.properties)
    ? { ...rest.properties }
    : {}
  const required = new Set(strings(rest.required))
  const notes: string[] = []
  for (const key of used) {
    const groups: string[] = []
    for (const item of schema[key] as unknown[]) {
      const branch = follow(schema, item)
      if (!isRecord(branch)) continue
      const own = isRecord(branch.properties) ? branch.properties : {}
      for (const [name, value] of Object.entries(own)) properties[name] ??= value
      const needs = strings(branch.required)
      if (key === 'allOf') for (const name of needs) required.add(name)
      else groups.push(needs.join(' + ') || Object.keys(own).join(', ') || '(none)')
    }
    if (groups.length)
      notes.push(
        `Pass ${key === 'oneOf' ? 'exactly one' : 'at least one'} of these parameter groups: ${groups.join(' | ')}.`,
      )
  }
  return {
    schema: {
      ...rest,
      type: 'object',
      properties,
      ...(required.size ? { required: [...required] } : {}),
    },
    ...(notes.length ? { note: notes.join(' ') } : {}),
  }
}

function takeOut(schema: Json, { path, kind }: SchemaProblem): void {
  const key = path.at(-1)!
  const holder = path
    .slice(0, -1)
    .reduce((value, step) => value[step] as Json, schema)
  if (kind === 'repeat') holder[key] = [...new Set(holder[key] as unknown[])]
  else if (kind === 'subschema') holder[key] = {}
  else if (Array.isArray(holder)) holder.splice(Number(key), 1)
  else delete holder[key]
}

/**
 * The schema without what is not JSON Schema in it. An API refuses the whole
 * request for one wrong keyword in one tool (`"type": "int"`, `"required":
 * true`). The server checks what it is sent itself, so the keyword is all
 * that has to go.
 */
function mend(schema: Json): { schema: Json; removed: string[] } | string {
  const removed: string[] = []
  let mended = schema
  for (;;) {
    const problem = findSchemaProblem(mended)
    if (!problem) return { schema: mended, removed }
    if (mended === schema) {
      mended = structuredClone(schema)
      continue
    }
    const place = problem.path.join('.')
    if (!place || removed.length === MOST_MENDS)
      return `its input schema is not valid JSON Schema: ${place} ${problem.message}`
    takeOut(mended, problem)
    removed.push(place)
  }
}

/** A tool's input schema as every API takes it, with what the description
 * has to add to it, or why none would take it. */
export function guardInputSchema(
  given: unknown,
): { schema: Json; note?: string; removed: string[] } | { reason: string } {
  if (!isRecord(given))
    return { reason: 'its input schema is missing or is not an object' }
  if (given.type !== undefined && given.type !== 'object')
    return {
      reason: `its input schema is of type ${JSON.stringify(given.type)}, not "object"`,
    }

  const flat = flattenRoot(given)
  const mended = mend(flat.schema)
  if (typeof mended === 'string') return { reason: mended }
  const { schema, removed } = mended
  const refused = Object.keys(
    isRecord(schema.properties) ? schema.properties : {},
  ).find(key => !PARAMETER_NAME.test(key))
  if (refused !== undefined)
    return {
      reason: `its parameter ${JSON.stringify(refused)} has a name model APIs refuse (1 to 64 letters, digits, "_", "." or "-")`,
    }
  return {
    schema: schema.type === 'object' ? schema : { ...schema, type: 'object' },
    ...(flat.note ? { note: flat.note } : {}),
    removed,
  }
}

/** Why no API would take this entry, or the tool as it can be sent. */
function guardTool(
  listed: unknown,
): { tool: ListedTool; removed: string[] } | DroppedTool {
  // The SDK's own reading, where it has one, spells a schema's keys in the
  // order requests have always had. It refuses more than an API would (a
  // malformed output schema or icon, say), and those are read as they are.
  const parsed = ToolSchema.safeParse(listed)
  const item: unknown = parsed.success ? parsed.data : listed
  const name =
    isRecord(item) && typeof item.name === 'string' && item.name
      ? item.name
      : '(unnamed)'
  if (!isRecord(item) || name === '(unnamed)')
    return { name, reason: 'it has no name' }

  const { description: given, inputSchema, ...rest } = item
  const guarded = guardInputSchema(inputSchema)
  if ('reason' in guarded) return { name, reason: guarded.reason }
  const { schema, note, removed } = guarded
  const own = typeof given === 'string' ? given : undefined
  const description = note ? (own ? `${note} ${own}` : note) : own
  return {
    tool: {
      ...rest,
      name,
      ...(description === undefined ? {} : { description }),
      inputSchema: schema,
    },
    removed,
  }
}

export function guardListedTools(items: readonly unknown[]): {
  tools: ListedTool[]
  dropped: DroppedTool[]
  mended: MendedTool[]
} {
  const tools: ListedTool[] = []
  const dropped: DroppedTool[] = []
  const mended: MendedTool[] = []
  for (const item of items) {
    const guarded = guardTool(item)
    if ('reason' in guarded) {
      dropped.push(guarded)
      continue
    }
    const { tool, removed } = guarded
    tools.push(tool)
    if (removed.length) mended.push({ name: tool.name, removed })
  }
  return { tools, dropped, mended }
}

const droppedByServer = new Map<string, readonly DroppedTool[]>()

/** Remembers what a server's latest listing lost, for /mcp and the CLI. */
export function noteDroppedMcpTools(
  server: string,
  dropped: readonly DroppedTool[],
): void {
  if (dropped.length) droppedByServer.set(server, dropped)
  else droppedByServer.delete(server)
}

export function getDroppedMcpTools(server: string): readonly DroppedTool[] {
  return droppedByServer.get(server) ?? []
}
