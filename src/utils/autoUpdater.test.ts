// The lowest version in the settings. Tau's own keeps an older release from being
// offered; the one Claude Code writes there must not hide a new Tau.
// Run via: bun test ./src/utils/autoUpdater.test.ts
import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const config = mkdtempSync(join(tmpdir(), 'tau-lowest-version-'))
process.env.CLAUDE_CONFIG_DIR = config
Object.assign(globalThis, { MACRO: { VERSION: '0.92.48' } })
const { shouldSkipVersion } = await import('./autoUpdater.js')
const { resetSettingsCache } = await import('./settings/settingsCache.js')
afterAll(() => rmSync(config, { recursive: true, force: true }))

function skips(offered: string, minimumVersion?: string): boolean {
  writeFileSync(join(config, 'settings.json'), JSON.stringify({ minimumVersion }))
  resetSettingsCache()
  return shouldSkipVersion(offered)
}

test('without a lowest version every release is offered', () => {
  expect(skips('0.92.49')).toBe(false)
  expect(skips('0.92.47')).toBe(false)
})

test('the version the user stayed on holds back older releases only', () => {
  expect(skips('0.92.47', '0.92.48')).toBe(true)
  expect(skips('0.92.48', '0.92.48')).toBe(false)
  expect(skips('0.92.49', '0.92.48')).toBe(false)
  expect(skips('0.92.45', '0.92.46')).toBe(true)
})

test('the lowest version of Claude Code does not hide a new Tau', () => {
  expect(skips('0.92.49', '2.1.358')).toBe(false)
  expect(skips('1.0.0', '2.1.358')).toBe(false)
})
