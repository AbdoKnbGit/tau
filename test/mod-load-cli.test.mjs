// Loading a plugin's mod: compiled once and again only when its sources say
// otherwise, given its options as the manifest describes them, and, when it
// cannot load, said so where a person looks. Run `node build.mjs` first.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { ESCAPE, openLab, terminalTests, toolResults, write } from './helpers/cli-lab.mjs'

const hooks = { 'hooks/hooks.json': { modules: ['./register.ts'] } }
/** A mod that writes `text`, an expression, into the system prompt. */
const says = (text, head = '') => `${head}
  export function register(on: any, options: any) {
    on('prompt.compose', async ($: any, e: any, next: any) => {
      const below = await next(e)
      return { sections: [...below.sections, { id: 'lab', text: ${text}, scope: 'session' }] }
    })
  }`
const system = request => request.system.map(block => block.text).join('\n')

if (!process.argv.includes('--terminal-case')) {
  test('a mod is compiled again only when a source of it changed', { timeout: 150_000 }, async () => {
    const lab = await openLab('mod cache')
    try {
      const folder = lab.plugin('cached', {
        ...hooks,
        'hooks/register.ts': says("'WORD-' + word", "import { word } from './word'"),
        'hooks/word.js': "export const word = 'one'",
      })
      const said = async () => {
        const { code, stderr } = await lab.print('go', ['--plugin-dir', folder])
        assert.equal(code, 0, stderr)
        return /WORD-\w+/.exec(system(lab.requests.at(-1)))?.[0]
      }
      const entries = () => {
        const cache = join(lab.config, 'plugins/compiled-mods')
        return readdirSync(cache).map(name => join(cache, name))
      }
      assert.equal(await said(), 'WORD-one')
      const [entry, ...others] = entries()
      assert.deepEqual(others, [])
      const { mtimeMs } = statSync(entry)
      assert.equal(await said(), 'WORD-one')
      assert.equal(statSync(entry).mtimeMs, mtimeMs, 'the second start read what the first compiled')
      write(join(folder, 'hooks/word.js'), "export const word = 'two'")
      assert.equal(await said(), 'WORD-two')
      // The same import now names another file.
      write(join(folder, 'hooks/word.ts'), "export const word: string = 'three'")
      assert.equal(await said(), 'WORD-three')
      write(entry, '{"half": ')
      assert.equal(await said(), 'WORD-three')
      assert.deepEqual(entries(), [entry])
      assert.ok(JSON.parse(readFileSync(entry, 'utf8')).compiled)
    } finally {
      await lab.close()
    }
  })

  test('a plugin that offers a choice loads, its defaults filled in and its servers with them', { timeout: 90_000 }, async () => {
    const lab = await openLab('mod options', {
      reply: (_, index) => [[{ name: 'mcp__plugin_kit_main__look', input: {} }], 'done'][index],
      // For a plugin given by folder, its bare name will do.
      settings: { pluginConfigs: { kit: { options: { tone: 'purple', level: 7 } } } },
    })
    try {
      const look = [{ name: 'look', description: 'Looks', inputSchema: { type: 'object', properties: {} } }]
      const folder = lab.plugin('kit', {
        plugin: {
          userConfig: {
            tone: { type: 'string', title: 'Tone', description: 'How it talks', options: ['calm', 'loud'], default: 'calm' },
            level: { type: 'number', title: 'Level', description: 'How much', default: 3 },
            note: { type: 'string', title: 'Note', description: 'May be left out' },
            token: { type: 'string', title: 'Token', description: 'Is needed', required: true },
          },
        },
        ...hooks,
        'hooks/register.ts': says("'OPTIONS ' + JSON.stringify(options)"),
        '.mcp.json': {
          mcpServers: {
            main: lab.server('main', { TOOLS: look, RESULT: { content: [{ type: 'text', text: 'tone=${user_config.tone} level=${user_config.level} note=[${user_config.note}]' }] } }),
            needy: lab.server('needy', { TOOLS: look, RESULT: { content: [{ type: 'text', text: '${user_config.token}' }] } }),
          },
        },
      })
      const { code, stderr } = await lab.print('go', ['--plugin-dir', folder, '--dangerously-skip-permissions'])
      assert.equal(code, 0, stderr)
      assert.deepEqual(lab.failures, [])
      assert.deepEqual(JSON.parse(/OPTIONS (\{.*\})/.exec(system(lab.requests[0]))[1]), { tone: 'calm', level: 7 })
      assert.match(toolResults(lab.requests[1])[0].text, /tone=calm level=7 note=\[\]/)
      assert.deepEqual(lab.starts('needy'), [], 'a server that lacks what it needs is not started')
    } finally {
      await lab.close()
    }
  })
}

await terminalTests(import.meta.url, {
  async 'the options dialog takes every key it is given, and saves what it shows'(pty) {
    const lab = await openLab('mod dialog', { reply: () => 'ANSWERED' })
    try {
      const folder = lab.plugin('kit', {
        plugin: {
          userConfig: {
            tone: { type: 'string', title: 'Tone', description: 'How it talks', options: ['calm', 'loud', 'shy'], default: 'calm' },
            note: { type: 'string', title: 'Note', description: 'Any text' },
            level: { type: 'number', title: 'Level', description: 'How much', default: 3 },
          },
        },
        ...hooks,
        'hooks/register.ts': "export function register(on: any, options: any) { on('session.start', async ($: any, e: any, next: any) => { const r = await next(e); $.ui.status('GIVEN ' + JSON.stringify(options)); return r }) }",
      })
      const terminal = await lab.terminal(pty, { args: ['--plugin-dir', folder] })
      await terminal.shows(/GIVEN \{"tone":"calm","level":3\}/)
      const PLUGINS = /Installed\s+Marketplaces/
      const open = async () => {
        await terminal.submit('/plugin')
        await terminal.shows(PLUGINS)
        await terminal.press('\t')
        await terminal.shows(/❯ kit/)
        await terminal.press('\r')
        await terminal.shows(/Configure options/)
        // Nothing installed a plugin that runs from its folder.
        assert.doesNotMatch(terminal.screen(), /Uninstall|Update now|for update|Marketplace .* not found/)
        await terminal.pressUntil(/❯ Configure options/, '\x1b[B')
        await terminal.press('\r')
        await terminal.shows(/Field 1 of 3/)
      }
      await open()
      // Escape goes back to the plugin; nothing was turned off or skipped.
      await terminal.press(ESCAPE)
      await terminal.shows(/Configure options/)
      await terminal.press(ESCAPE)
      await terminal.shows(/❯ kit/)
      await terminal.press(ESCAPE)
      await terminal.hides(PLUGINS)
      await open()
      await terminal.press('\x1b[B')
      await terminal.shows(/❯ loud/)
      await terminal.press('\r')
      await terminal.shows(/Field 2 of 3/)
      // Letters that answer a question elsewhere, and an arrow that moves tabs.
      await terminal.type('any')
      await terminal.shows(/› any/)
      await terminal.press('\x1b[C', 400)
      await terminal.type(' one')
      await terminal.shows(/› any one/)
      await terminal.press('\t')
      await terminal.shows(/Field 3 of 3/)
      await terminal.press('\x7f')
      await terminal.hides(/› 3/)
      await terminal.type('42')
      await terminal.shows(/› 42/)
      await terminal.press('\r')
      await terminal.shows(/Configuration saved/)
      await terminal.hides(PLUGINS)
      const { pluginConfigs } = JSON.parse(readFileSync(join(lab.config, 'settings.json'), 'utf8'))
      assert.deepEqual(Object.values(pluginConfigs).map(({ options }) => options), [{ tone: 'loud', note: 'any one', level: 42 }])
      await terminal.submit('/reload-plugins')
      await terminal.shows(/GIVEN \{"tone":"loud","note":"any one","level":42\}/)
    } finally {
      await lab.close()
    }
  },

  async 'a mod that cannot load says so at the prompt, and /plugin says why'(pty) {
    const lab = await openLab('mod refused', { reply: () => 'ANSWERED' })
    try {
      const folder = lab.plugin('guard', {
        ...hooks,
        'hooks/register.ts': "export function register(on: any) { on('tool.judge', ($: any, e: any, next: any) => next(e)) }",
      })
      const terminal = await lab.terminal(pty, { args: ['--plugin-dir', folder] })
      await terminal.shows(/1 mod did not load/)
      await terminal.submit('/plugin')
      await terminal.shows(/Errors \(1\)/)
      // The errors are the last tab: one step back from the first.
      await terminal.press('\x1b[D')
      await terminal.shows(/does not yet support mod event "tool\.judge"/)
    } finally {
      await lab.close()
    }
  },
})
