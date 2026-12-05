import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { call, formatNewestTauRelease, TAU_CHANGELOG_URL } from './release-notes.js'

// The shape of Tau's CHANGELOG.md: newest release first.
const TAU_CHANGELOG = [
  '# Changelog',
  '',
  'All notable changes to **Tau**, from the first release to the latest.',
  '',
  '## v0.92.46 (2026-11-19)',
  '',
  '- Newest change one (6e714186)',
  '- Newest change two',
  '',
  '## v0.92.45 (2026-11-01)',
  '',
  '- Older change',
  '',
].join('\n')
const NEWEST = 'Version 0.92.46 (2026-11-19):\n· Newest change one (6e714186)\n· Newest change two'

const runtime = globalThis as typeof globalThis & { __TAU_PACKAGE_ROOT__?: unknown }
const launcherRoot = runtime.__TAU_PACKAGE_ROOT__
const roots: string[] = []
function packageRoot(changelog?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'tau-release-notes-'))
  roots.push(root)
  if (changelog !== undefined) writeFileSync(join(root, 'CHANGELOG.md'), changelog)
  return root
}
afterEach(() => {
  runtime.__TAU_PACKAGE_ROOT__ = launcherRoot
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test('only the newest release is shown', () => {
  expect(formatNewestTauRelease(TAU_CHANGELOG)).toBe(NEWEST)
})

test('a checkout with CRLF lines and a release with no bullets yet', () => {
  const unlisted = TAU_CHANGELOG
    .replace('## v0.92.46', '## v0.92.47 (2026-12-01)\n\nNothing listed yet.\n\n## v0.92.46')
    .replaceAll('\n', '\r\n')
  expect(formatNewestTauRelease(unlisted)).toBe(NEWEST)
  expect(formatNewestTauRelease('')).toBe('')
  expect(formatNewestTauRelease('# Changelog\n\nNo releases yet.\n')).toBe('')
})

test('/release-notes reads the CHANGELOG.md beside the running build', async () => {
  runtime.__TAU_PACKAGE_ROOT__ = packageRoot(TAU_CHANGELOG)
  expect(await call()).toEqual({ type: 'text', value: `${NEWEST}\n\nFull changelog: ${TAU_CHANGELOG_URL}` })
})

test('/release-notes links to the changelog when no copy was shipped', async () => {
  runtime.__TAU_PACKAGE_ROOT__ = packageRoot()
  expect(await call()).toEqual({ type: 'text', value: `See the full changelog at: ${TAU_CHANGELOG_URL}` })
  runtime.__TAU_PACKAGE_ROOT__ = undefined
  expect(await call()).toEqual({ type: 'text', value: `See the full changelog at: ${TAU_CHANGELOG_URL}` })
})
