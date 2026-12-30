// What the provider list in /models says about signing in to Anthropic, which takes an API key only.
import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'tau-provider-label-'))
const folders = ['HOME', 'USERPROFILE', 'CLAUDE_CONFIG_DIR'] as const
const clouds = ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'] as const
const credentials = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', ...clouds] as const
const saved = [...folders, ...credentials].map(key => [key, process.env[key]] as const)
for (const key of folders) process.env[key] = home
// Loaded out here: it brings in most of the program, which can outlast a test's time limit.
const { getProviderStatusLabel } = await import('./ProviderModelPicker.js')
afterAll(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(home, { recursive: true, force: true })
})

test('Anthropic asks for a login until there is a key or a token', () => {
  const label = (env: Partial<Record<(typeof credentials)[number], string>> = {}) => {
    for (const key of credentials) delete process.env[key]
    Object.assign(process.env, env)
    return getProviderStatusLabel('firstParty')
  }
  expect(label()).toBe('login required')
  expect(label({ ANTHROPIC_API_KEY: 'sk-ant-test-key' })).toBe('configured')
  // A gateway's token needs no login either.
  expect(label({ ANTHROPIC_AUTH_TOKEN: 'test-token' })).toBe('configured')
  // Cloud sessions bring credentials of their own.
  for (const cloud of clouds) expect(label({ [cloud]: '1' })).toBe('optional login')
})
