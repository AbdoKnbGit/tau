/** Run: bun test ./src/services/mcp/toolGuard.test.ts */
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js'
import Ajv2020 from 'ajv/dist/2020.js'
import { describe, expect, test } from 'bun:test'
import {
  fullMcpToolName,
  getDroppedMcpTools,
  guardListedTools,
  noteDroppedMcpTools,
  wireMcpToolName,
} from './toolGuard.js'

const object = (properties: Record<string, unknown> = {}, rest = {}) => ({
  type: 'object',
  properties,
  ...rest,
})

describe('names', () => {
  test('one that fits is not touched', () => {
    const tool = 't'.repeat(64 - 'mcp__github__'.length)
    expect(wireMcpToolName('github', tool)).toBe(`mcp__github__${tool}`)
    expect(fullMcpToolName(`mcp__github__${tool}`)).toBe(`mcp__github__${tool}`)
    expect(fullMcpToolName('Bash')).toBe('Bash')
  })

  test('a long one is shortened to the limit, the same way every time, and maps back', () => {
    const server = 'plugin_a-very-long-plugin-name_a-very-long-server-name'
    const wire = wireMcpToolName(server, 'create_pull_request_review')
    expect(wire.length).toBeLessThanOrEqual(64)
    expect(wire).toMatch(/^mcp__plugin_a-very-long.*_[0-9a-f]{8}__create_pull_request_review$/)
    expect(wireMcpToolName(server, 'create_pull_request_review')).toBe(wire)
    expect(fullMcpToolName(wire)).toBe(`mcp__${server}__create_pull_request_review`)
  })

  test('a long tool name is shortened too, and tools that only differ at the end stay apart', () => {
    const names = ['a', 'b'].map(end => wireMcpToolName('s'.repeat(80), 'tool_'.repeat(20) + end))
    expect(new Set(names).size).toBe(2)
    for (const name of names) {
      expect(name.length).toBeLessThanOrEqual(64)
      // The server and the tool are told apart by the only `__` after the first.
      expect(name.slice('mcp__'.length).split('__')).toHaveLength(2)
      expect(name).toMatch(/^[a-zA-Z0-9_-]+$/)
    }
  })

  test('every split of a long pair stays inside the limit', () => {
    for (let server = 1; server < 100; server += 3)
      for (let tool = 1; tool < 140; tool += 7)
        expect(wireMcpToolName('s'.repeat(server), 't'.repeat(tool)).length).toBeLessThanOrEqual(64)
  })
})

describe('schemas', () => {
  test('an ordinary tool keeps its bytes', () => {
    const tool = {
      name: 'search',
      title: 'Search',
      description: 'Find things',
      inputSchema: {
        $schema: 'x',
        additionalProperties: false,
        ...object({ query: { anyOf: [{ type: 'string' }, { type: 'null' }] } }, { required: ['query'] }),
      },
      annotations: { readOnlyHint: true },
      _meta: { a: 1 },
    }
    const { tools, dropped } = guardListedTools([tool])
    expect(dropped).toEqual([])
    expect(tools[0]).toEqual(tool)
    const [read] = ListToolsResultSchema.parse({ tools: [tool] }).tools
    expect(JSON.stringify(tools[0]!.inputSchema)).toBe(JSON.stringify(read!.inputSchema))
  })

  test('what only the SDK minds does not cost a tool', () => {
    const { tools, dropped } = guardListedTools([
      { name: 'a', inputSchema: object(), outputSchema: { type: 'array' }, icons: 'none', description: 5 },
    ])
    expect(dropped).toEqual([])
    expect(tools[0]).toMatchObject({ name: 'a', inputSchema: object() })
    expect(tools[0]!.description).toBeUndefined()
  })

  test('entries no API takes are left out with a reason, and cost the others nothing', () => {
    const { tools, dropped } = guardListedTools([
      { name: 'first', inputSchema: object() },
      { inputSchema: object() },
      null,
      { name: 'none' },
      { name: 'text', inputSchema: 'object' },
      { name: 'list', inputSchema: { type: 'array' } },
      { name: 'spaced', inputSchema: object({ 'has space': {} }) },
      { name: 'last', inputSchema: {} },
    ])
    expect(tools.map(tool => tool.name)).toEqual(['first', 'last'])
    expect(tools[1]!.inputSchema).toEqual({ type: 'object' })
    expect(dropped.map(tool => tool.name)).toEqual(['(unnamed)', '(unnamed)', 'none', 'text', 'list', 'spaced'])
    expect(dropped.find(tool => tool.name === 'list')!.reason).toContain('"array"')
    expect(dropped.find(tool => tool.name === 'spaced')!.reason).toContain('"has space"')
  })

  test('a mistake deep in a schema costs what is wrong, not the tool or the request', () => {
    const given = object(
      {
        count: { type: 'int', description: 'How many' },
        size: { type: ['string', 'whole'] },
        note: 'string',
        tag: { type: 'string', description: null, required: true, exclusiveMinimum: true },
        at: { type: 'array', items: [{ type: 'number' }] },
        any: { anyOf: [{ type: 'str' }, { type: 'null' }] },
      },
      { required: ['count', 'count', 'note'], $schema: null },
    )
    const { tools, dropped, mended } = guardListedTools([
      { name: 'odd', inputSchema: given },
      // What a PHP server writes for no parameters.
      { name: 'none', inputSchema: { type: 'object', properties: [], required: null } },
      { name: 'fine', inputSchema: object({ a: { type: 'string', format: 'odd', example: 1 } }) },
    ])
    expect(dropped).toEqual([])
    expect(tools.map(tool => tool.inputSchema)).toEqual([
      object(
        {
          count: { description: 'How many' },
          size: { type: ['string'] },
          note: {},
          tag: { type: 'string' },
          at: { type: 'array', items: {} },
          any: { anyOf: [{}, { type: 'null' }] },
        },
        { required: ['count', 'note'] },
      ),
      { type: 'object' },
      object({ a: { type: 'string', format: 'odd', example: 1 } }),
    ])
    expect(mended.map(tool => tool.name)).toEqual(['odd', 'none'])
    expect(mended[0]!.removed).toContain('properties.size.type.1')
    expect(mended[1]!.removed.sort()).toEqual(['properties', 'required'])
    const ajv = new Ajv2020({ strict: false })
    for (const tool of tools) expect(ajv.validateSchema(tool.inputSchema)).toBe(true)
    expect(given.properties.count, 'the server\'s own list is not changed').toEqual({ type: 'int', description: 'How many' })
  })

  test('a schema is judged by the dialect it says it is written in', () => {
    const tuple = { at: { type: 'array', items: [{ type: 'number' }] } }
    const schemas = [
      { $schema: 'http://json-schema.org/draft-07/schema#', ...object(tuple) },
      { $schema: 'http://json-schema.org/draft-04/schema#', ...object({ n: { minimum: 0, exclusiveMinimum: true } }) },
    ]
    const read = guardListedTools(schemas.map((inputSchema, index) => ({ name: `t${index}`, inputSchema })))
    expect(read.mended).toEqual([])
    expect(read.tools.map(tool => tool.inputSchema)).toEqual(schemas)
    const wrong = { $schema: schemas[0]!.$schema, ...object({ n: { type: 'int' } }) }
    expect(guardListedTools([{ name: 'n', inputSchema: wrong }]).mended).toEqual([{ name: 'n', removed: ['properties.n.type'] }])
  })

  test('a schema that is mistakes all through is left out with the first of them', () => {
    const properties = Object.fromEntries(Array.from({ length: 150 }, (_, index) => [`p${index}`, { type: 'x' }]))
    const { tools, dropped } = guardListedTools([{ name: 'junk', inputSchema: object(properties) }])
    expect(tools).toEqual([])
    expect(dropped[0]!.reason).toMatch(/^its input schema is not valid JSON Schema: properties\.p\d+\.type must be /)
  })

  test('a union of references says what each of them needs', () => {
    const { tools } = guardListedTools([
      {
        name: 'fetch',
        description: 'Fetch.',
        inputSchema: {
          $defs: {
            ByUrl: object({ url: { type: 'string' } }, { required: ['url'] }),
            ById: object({ id: { $ref: '#/$defs/Id' } }, { required: ['id'] }),
            Id: { type: 'string' },
          },
          anyOf: [{ $ref: '#/$defs/ByUrl' }, { $ref: '#/$defs/ById' }, { $ref: '#/$defs/Gone' }],
        },
      },
    ])
    expect(tools[0]!.inputSchema).toMatchObject(object({ url: { type: 'string' }, id: { $ref: '#/$defs/Id' } }))
    expect(tools[0]!.description).toBe('Pass at least one of these parameter groups: url | id. Fetch.')
  })

  test('a union at the root becomes one object and says which parameters belong together', () => {
    const { tools } = guardListedTools([
      {
        name: 'open',
        description: 'Open a page.',
        inputSchema: {
          type: 'object',
          properties: { tab: { type: 'number' } },
          anyOf: [
            { properties: { url: { type: 'string' } }, required: ['url'] },
            { properties: { id: { type: 'string' }, tab: { type: 'string' } }, required: ['id', 'tab'] },
          ],
        },
      },
      {
        name: 'both',
        inputSchema: {
          allOf: [
            { properties: { a: { type: 'string' } }, required: ['a'] },
            { properties: { b: { type: 'string' } } },
          ],
        },
      },
      { name: 'one', inputSchema: { oneOf: [{ required: ['x'] }, { properties: { y: {} } }, 'junk'] } },
    ])
    expect(tools[0]!.inputSchema).toEqual({
      type: 'object',
      properties: { tab: { type: 'number' }, url: { type: 'string' }, id: { type: 'string' } },
    })
    expect(tools[0]!.description).toBe('Pass at least one of these parameter groups: url | id + tab. Open a page.')
    expect(tools[1]!.inputSchema).toEqual({
      type: 'object',
      properties: { a: { type: 'string' }, b: { type: 'string' } },
      required: ['a'],
    })
    expect(tools[1]!.description).toBeUndefined()
    expect(tools[2]!.description).toBe('Pass exactly one of these parameter groups: x | y.')
  })
})

test('what a listing lost is remembered until the next listing', () => {
  noteDroppedMcpTools('s', [{ name: 'a', reason: 'b' }])
  expect(getDroppedMcpTools('s')).toHaveLength(1)
  noteDroppedMcpTools('s', [])
  expect(getDroppedMcpTools('s')).toEqual([])
})
