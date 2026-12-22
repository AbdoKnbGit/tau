/** Run: bun test ./src/services/mcp/connectionFailure.test.ts */
import { describe, expect, test } from 'bun:test'
import { describeConnectionFailure } from './connectionFailure.js'
import { createRestartBudget } from './restartBudget.js'
import {
  describeInvalidMcpServer,
  McpServerConfigSchema,
  type ScopedMcpServerConfig,
} from './types.js'

const closed = new Error('Connection closed')
const local = (config: Record<string, unknown> = {}) =>
  ({ command: process.execPath, args: [], scope: 'user', ...config }) as unknown as ScopedMcpServerConfig
const remote = (config: Record<string, unknown> = {}) =>
  ({ type: 'http', url: 'http://127.0.0.1:9/mcp', scope: 'user', ...config }) as unknown as ScopedMcpServerConfig

describe('why a server did not connect', () => {
  test('a program that is not installed', () => {
    const config = local({ command: 'no-such-program-xyz' })
    const expected = '"no-such-program-xyz" was not found. Install it, or give its full path as the server\'s command.'
    expect(describeConnectionFailure(config, Object.assign(new Error('spawn'), { code: 'ENOENT' }))).toBe(expected)
    // Windows starts it through cmd.exe, which only says so on stderr.
    if (process.platform === 'win32') expect(describeConnectionFailure(config, closed, 'non reconnu')).toBe(expected)
  })

  test("the server's last words, without the secrets it was given", () => {
    const said = describeConnectionFailure(
      local({ env: { API_KEY: 'sk-secret-123', SHORT: 'on' } }),
      closed,
      '\u001b[31mfirst\u001b[0m\n\nsecond\r\nthird on\nbad key sk-secret-123\n',
    )
    expect(said).toBe('Connection closed. The server said: second / third on / bad key [API_KEY]')
    expect(describeConnectionFailure(local(), closed, 'x'.repeat(5000)).length).toBeLessThan(400)
    expect(describeConnectionFailure(local(), closed)).toBe('Connection closed')
  })

  test('the network, whose reason is in the cause', () => {
    const refused = Object.assign(new Error('fetch failed'), {
      cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }),
    })
    expect(describeConnectionFailure(remote(), refused)).toBe('fetch failed (ECONNREFUSED)')
    expect(describeConnectionFailure(remote(), Object.assign(new Error('fetch failed'), { cause: new Error('bad port') }))).toBe(
      'fetch failed (bad port)',
    )
    expect(describeConnectionFailure(remote(), new Error('HTTP 500'))).toBe('HTTP 500')
  })

  test('the variables nobody set', () => {
    const config = remote({ headers: { Authorization: 'Bearer ${LAB_TOKEN}', 'X-Team': '${LAB_TEAM}' }, url: 'https://x/${LAB_TOKEN}' })
    expect(describeConnectionFailure(config, new Error('HTTP 401'))).toBe(
      'Its config uses LAB_TOKEN, LAB_TEAM, which are not set. HTTP 401',
    )
  })
})

describe('server entries', () => {
  const parse = (entry: unknown) => McpServerConfigSchema().safeParse(entry)

  test('the spellings other clients use for a remote server are http', () => {
    for (const entry of [
      { type: 'streamable-http', url: 'https://x' },
      { type: 'streamableHttp', url: 'https://x' },
      { url: 'https://x' },
    ])
      expect(parse(entry).data).toEqual({ type: 'http', url: 'https://x' })
    expect(parse({ type: 'http', url: 'https://x' }).data).toEqual({ type: 'http', url: 'https://x' })
    expect(parse({ command: 'node' }).data).toEqual({ command: 'node', args: [] })
  })

  test('a refused entry is described by what is wrong with it', () => {
    for (const [entry, reason] of [
      ['npx foo', 'not an object'],
      [{}, 'neither a command to run nor a url'],
      [{ type: 'grpc', url: 'x' }, '"grpc" is not one of stdio, http, sse or ws'],
      [{ command: 5 }, 'command'],
      [{ command: 'node', args: 'x' }, 'args'],
      [{ type: 'http' }, 'url'],
    ] as const) {
      expect(parse(entry).success).toBe(false)
      expect(describeInvalidMcpServer(entry)).toContain(reason)
    }
  })
})

test('a server is restarted five times in ten minutes, and again once those have passed', () => {
  const budget = createRestartBudget()
  const minute = 60_000
  for (let i = 0; i < 5; i++) expect(budget.take('a', i * minute)).toBe(true)
  expect(budget.take('a', 5 * minute)).toBe(false)
  expect(budget.take('b', 5 * minute)).toBe(true)
  expect(budget.take('a', 10 * minute)).toBe(true)
  expect(budget.take('a', 10 * minute)).toBe(false)
  budget.reset('a')
  expect(budget.take('a', 10 * minute)).toBe(true)
})
