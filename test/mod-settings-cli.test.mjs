// The /config menu as a mod has it: every row of $.config.list holds a value of
// its kind and takes it back, what does not fit is refused, and a plugin's own
// options are rows too. Run `node build.mjs` first.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { openLab } from './helpers/cli-lab.mjs'

const register = body => ({
  'hooks/hooks.json': { modules: ['./register.ts'] },
  'hooks/register.ts': `export function register(on: any) {
    on('session.start', async ($: any, e: any, next: any) => {
      const caught = async (call: () => Promise<unknown>) => { try { return await call() } catch (error: any) { return { threw: error.message } } }
      const seen: any = {}
      ${body}
      await $.fs.write(await $.session.cwd() + '/seen.json', JSON.stringify(seen))
      return next(e)
    })
  }`,
})

test('a mod lists the settings, and sets each as the menu would', { timeout: 120_000 }, async () => {
  // A sub-agent model of its own is a row whose words name the provider.
  const lab = await openLab('mod settings', { reply: () => 'done', settings: { subagentModel: { mode: 'custom' } } })
  try {
    const folder = lab.plugin('rows', {
      plugin: { userConfig: {
        tone: { type: 'string', title: 'Tone', description: 'How it talks', options: ['calm', 'loud'], default: 'calm' },
        token: { type: 'string', title: 'Token', description: 'A key', sensitive: true },
      } },
      ...register(`
      seen.rows = await $.config.list()
      seen.same = {}, seen.wrong = {}
      for (const { key, kind, value } of seen.rows) {
        seen.same[key] = await caught(() => $.config.set({ key, value }))
        seen.wrong[key] = await caught(() => $.config.set({ key, value: kind === 'boolean' ? 'yes' : true }))
      }
      seen.unknown = await caught(() => $.config.set({ key: 'nosuch', value: 1 }))
      seen.set = [await $.config.set({ key: 'verbose', value: true }), await $.config.set({ key: 'rows.tone', value: 'shrill' })]
      seen.verbose = (await $.config.list()).find((row: any) => row.key === 'verbose').value`),
    })
    const run = await lab.print('hello', ['--plugin-dir', folder])
    assert.equal(run.code, 0, run.stderr)
    const seen = JSON.parse(readFileSync(join(lab.project, 'seen.json'), 'utf8'))
    const keys = seen.rows.map(({ key }) => key)
    assert.equal(new Set(keys).size, keys.length, 'each key names one row')
    for (const row of seen.rows) {
      const fits = { boolean: 'boolean', number: 'number', choice: 'string', text: 'string' }[row.kind]
      assert.equal(typeof row.value, fits, JSON.stringify(row))
      if (row.options) assert.ok(row.options.includes(row.value), JSON.stringify(row))
      // Taken back as it is, unless only the row's own dialog changes it.
      const same = seen.same[row.key]
      if (same.deny) assert.match(same.deny, /^only its own dialog/, row.key)
      else assert.deepEqual(same, { value: row.value }, row.key)
      assert.match(seen.wrong[row.key].deny ?? '', /^takes /, row.key)
    }
    assert.deepEqual(seen.rows.find(({ key }) => key === 'rows.tone'), {
      key: 'rows.tone', label: 'Tone', description: 'How it talks', kind: 'choice', options: ['calm', 'loud'], value: 'calm',
      provider: { plugin: 'rows@inline', tier: 'user' }, isLocked: false,
    })
    assert.ok(!keys.includes('rows.token'), 'a secret is no row')
    assert.match(seen.rows.find(({ key }) => key === 'subagentModel').value, /^Custom: none for \S/)
    assert.match(seen.unknown.threw, /no \/config row with key nosuch/)
    assert.deepEqual(seen.set, [{ value: true }, { deny: 'takes one of: calm, loud' }])
    assert.equal(seen.verbose, true)
    assert.equal(JSON.parse(readFileSync(join(lab.config, '.claude.json'), 'utf8')).verbose, true)
  } finally {
    await lab.close()
  }
})

test('what a terminal does not draw answers so, and what is no theme is refused', { timeout: 120_000 }, async () => {
  const lab = await openLab('mod theme', { reply: () => 'done' })
  try {
    const folder = lab.plugin('dress', register(`
      seen.theme = await $.theme.set({ colors: { accent: '#ff8800' } })
      seen.scene = await $.theme.set({ backdrop: { scene: 'snow' } })
      seen.cleared = await $.theme.clear()
      seen.empty = await caught(() => $.theme.set({}))
      seen.unknown = await caught(() => $.theme.set({ sparkle: true }))
      seen.surfaces = await $.session.surfaces()`))
    const run = await lab.print('hello', ['--plugin-dir', folder])
    assert.equal(run.code, 0, run.stderr)
    const seen = JSON.parse(readFileSync(join(lab.project, 'seen.json'), 'utf8'))
    assert.deepEqual([seen.theme.isDrawn, seen.theme.requestId], [false, 'theme'])
    assert.deepEqual([seen.scene.isDrawn, seen.scene.requestId], [false, 'backdrop'])
    assert.equal(seen.cleared.isDrawn, false)
    assert.match(seen.empty.threw, /at least one of/)
    assert.match(seen.unknown.threw, /does not know the attribute "sparkle"/)
    assert.ok(Array.isArray(seen.surfaces))
  } finally {
    await lab.close()
  }
})
