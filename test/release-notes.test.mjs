// /release-notes shows Tau's own newest release, read from the CHANGELOG.md
// shipped beside the build. Claude Code shares ~/.claude with Tau, so its
// changelog can sit in the config cache; that file is never shown.
//
// Exercised through the built CLI. TAU_MCP_TEST_BUNDLE picks another build.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test, { after } from 'node:test'

const cli = join(dirname(resolve(process.env.TAU_MCP_TEST_BUNDLE ?? 'dist/tau.mjs')), 'cli.mjs')
const shippedChangelog = join(dirname(dirname(cli)), 'CHANGELOG.md')
const CHANGELOG_URL = 'https://github.com/AbdoKnbGit/tau/blob/master/CHANGELOG.md'
const root = mkdtempSync(join(tmpdir(), 'tau-release-notes-'))
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))

test("/release-notes prints Tau's newest release, not a cached Claude Code changelog", () => {
  const config = join(root, 'config')
  const workspace = join(root, 'workspace')
  for (const dir of [join(config, 'cache'), workspace, join(root, 'home'), join(root, 'appdata'), join(root, 'localappdata')]) {
    mkdirSync(dir, { recursive: true })
  }
  writeFileSync(join(config, 'cache', 'changelog.md'), '# Changelog\n\n## 2.1.337\n\n- A Claude Code change\n')
  writeFileSync(join(config, '.claude.json'), JSON.stringify({
    theme: 'dark', hasCompletedOnboarding: true,
    projects: { [workspace.replaceAll('\\', '/')]: { hasTrustDialogAccepted: true } },
  }))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(CLAUDE|ANTHROPIC|OPENAI|GEMINI|TAU_|CLAUDEX|CODEX_|ENABLE_TOOL_SEARCH|SESSIONNAME$|WT_SESSION$|ConEmuPID$)/i.test(key)))
  Object.assign(env, {
    HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'localappdata'),
    CI: 'true', NODE_ENV: 'production', CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1', TAU_SKIP_PREFLIGHT: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
    // /release-notes never reaches a model; nothing listens here.
    ANTHROPIC_API_KEY: 'sk-ant-release-notes-fixture', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost',
  })
  const run = spawnSync(process.execPath, [cli, '-p', '/release-notes', '--output-format', 'json', '--model', 'claude-sonnet-4-6'], {
    cwd: workspace, env, encoding: 'utf8', timeout: 120_000, windowsHide: true,
  })
  assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`)
  const shown = JSON.parse(run.stdout).result

  assert.doesNotMatch(shown, /Claude Code change|2\.1\.337/)
  if (!existsSync(shippedChangelog)) {
    assert.equal(shown, `See the full changelog at: ${CHANGELOG_URL}`)
    return
  }
  const newest = /^## v?([^\r\n]+)/m.exec(readFileSync(shippedChangelog, 'utf8'))[1].trim()
  assert.ok(shown.startsWith(`Version ${newest}:\n· `), shown.slice(0, 200))
  assert.ok(shown.endsWith(`\n\nFull changelog: ${CHANGELOG_URL}`), shown.slice(-200))
  // One release, not the history: this text joins the model's next request.
  assert.equal((shown.match(/^Version /gm) ?? []).length, 1)
})
