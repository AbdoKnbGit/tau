// A mod is unloaded while one of its actions still runs. In a process of its
// own, as nothing else may keep that one alive: Node must not end before the
// unload is done. Run `node build.mjs` first.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import React from 'react'
import { loadBuiltRuntime, mount } from './helpers/ink-built-runtime.mjs'

const PROBE = '--unload-probe'

async function unloadWhileBusy(root) {
  const project = join(root, 'project'), plugin = join(root, 'busy'), started = join(project, 'started.txt')
  const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
  mkdirSync(project)
  write(join(plugin, '.claude-plugin/plugin.json'), '{"name":"busy","version":"1.0.0"}')
  write(join(plugin, 'hooks/hooks.json'), '{"modules":["./register.tsx"]}')
  write(join(plugin, 'hooks/register.tsx'), `export function register(on) {
    on('session.start', async ($, e, next) => { await $.ui.open({ id: 'pane', focus: true }); return next(e) })
    on('ui.render', { component: 'Pane', requestId: 'pane' }, async ($, e) => {
      const { Button } = $.ui.resolve(e)
      return <Button key="go" label="Go" onPress={async () => { await $.fs.write('started.txt', 'x'); await new Promise(() => {}) }} />
    })
  }`)
  Object.assign(process.env, {
    CLAUDE_CONFIG_DIR: join(root, 'config'), CLAUDE_CODE_PLUGIN_CACHE_DIR: join(root, 'cache'), CLAUDE_CODE_PLUGIN_DIRS: '',
    CLAUDE_CODE_SIMPLE: '0', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
  })
  process.chdir(project)
  // Wide enough for a pane that a mod opens by itself.
  Object.defineProperty(process.stdout, 'columns', { value: 200, configurable: true, writable: true })
  const r = await loadBuiltRuntime({
    paths: ['src/utils/hooks.ts', 'src/utils/plugins/mods/manager.ts', 'src/utils/plugins/mods/uiState.ts',
      'src/components/mods/ModSurface.tsx', 'src/utils/plugins/refresh.ts'],
    exports: ['startPluginMods', 'stopPluginMods', 'getModWarnings', 'setInlinePlugins', 'resetSettingsCache', 'clearAllCaches',
      'setOriginalCwd', 'setSessionTrustAccepted', 'setAllowedSettingSources', 'setIsInteractive', 'getManagedFilePath',
      'bindModSession', 'updateHooksConfigSnapshot', 'applyModControl', 'ModFocusedPane'],
  })
  r.getManagedFilePath.cache.set(undefined, join(root, 'managed'))
  r.setOriginalCwd(project)
  r.setSessionTrustAccepted(true, true)
  r.setAllowedSettingSources(['userSettings', 'projectSettings', 'localSettings'])
  r.setIsInteractive(false)
  const closeSession = r.bindModSession({
    getMessages: () => [], getModel: () => 'model', appendNotice: () => {}, canGiveKeyboard: () => true,
  })
  r.setInlinePlugins([plugin]); r.resetSettingsCache(); r.clearAllCaches(); r.updateHooksConfigSnapshot()
  await r.startPluginMods(true)
  assert.deepEqual(r.getModWarnings(), [])
  const view = await mount(r, React.createElement(r.ModFocusedPane), { columns: 80, rows: 30 })
  await view.waitFor(/Go/)
  const pressed = r.applyModControl('Pane:busy:pane', 'go', 'press').then(() => 'ended', () => 'ended')
  for (const until = Date.now() + 10_000; !existsSync(started) && Date.now() < until;) await new Promise(done => setTimeout(done, 5))
  assert.ok(existsSync(started), 'the action runs')
  view.close()
  const unloaded = r.stopPluginMods()
  closeSession()
  await unloaded
  assert.equal(await pressed, 'ended')
}

if (process.argv[2] === PROBE) {
  await unloadWhileBusy(process.argv[3])
  console.log('UNLOADED')
} else {
  test('unloading a mod whose action still runs holds the process until it is done', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tau-mod-unload-'))
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), PROBE, root],
        { timeout: 120_000, windowsHide: true })
      assert.match(stdout, /UNLOADED/)
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  })
}
