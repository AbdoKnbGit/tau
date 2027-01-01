// The prompt box in a real terminal with a mod on it: what is typed reaches
// the mod, and the box shows what the mod leaves of it; its rows join the
// typeahead; a settings change it refuses is not made. Run `node build.mjs` first.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ESCAPE, openLab, pause, terminalTests, waitFor } from './helpers/cli-lab.mjs'

const mod = body => ({
  'hooks/hooks.json': { modules: ['./register.ts'] },
  'hooks/register.ts': `
    const seen: string[] = []
    const note = async ($: any, kind: string, value: unknown) => {
      seen.push(JSON.stringify({ kind, value }) + '\\n')
      await $.fs.write(await $.session.cwd() + '/seen.jsonl', seen.join(''))
    }
    export function register(on: any) {
      on('session.start', async ($: any, e: any, next: any) => { const r = await next(e); $.ui.status('MOD-UP'); return r })
      ${body}
    }`,
})
/** What the mod noted. It writes the file whole each time, so a read can meet
 * it half written: only finished lines count. */
const seen = lab => {
  const file = join(lab.project, 'seen.jsonl')
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : []
}
/** Up: its session.start ran, and the engine has taken it up since. */
const isUp = async terminal => {
  await terminal.shows(/MOD-UP/)
  await pause(700)
}

await terminalTests(import.meta.url, {
  async 'typing goes through prompt.edit, and other changes through prompt.change'(pty) {
    const lab = await openLab('mod edit', { reply: () => 'ANSWERED' })
    try {
      const folder = lab.plugin('typist', mod(`
        on('prompt.edit', async ($: any, e: any, next: any) => {
          await note($, 'edit', e)
          // One letter is eaten, one is changed, the rest pass; keys pressed
          // faster than they are read come as one edit.
          if (e.inputText === 'q') return { text: e.text, cursor: e.cursor }
          return next({ ...e, inputText: e.inputText.replaceAll('q', '').replaceAll('z', 'Zed') })
        })
        on('prompt.change', async ($: any, e: any, next: any) => { await note($, 'change', e); return next(e) })`))
      const terminal = await lab.terminal(pty, { args: ['--plugin-dir', folder] })
      await isUp(terminal)
      let events = []
      const edits = () => (events = seen(lab)).filter(({ kind }) => kind === 'edit')
      for (const [key, box] of [['a', /❯\sa\s/], ['q', /❯\sa\s/], ['b', /❯\sab\s/], ['z', /❯\sabZed\s/], ['\x7f', /❯\sabZe\s/]]) {
        const before = edits().length
        await terminal.press(key)
        await waitFor(() => edits().length > before, `the mod to get ${JSON.stringify(key)}`, 20_000, terminal.details)
        await terminal.shows(box)
        await pause(250)
      }
      await terminal.press('\r')
      await terminal.shows(/ANSWERED/)
      await waitFor(() => (events = seen(lab)).some(({ kind }) => kind === 'change'), 'the change to be noted', 10_000, terminal.details)
      await terminal.type('one qzq two')
      await terminal.shows(/❯\sone Zed two/)
      assert.deepEqual(events.filter(({ kind }) => kind === 'edit').map(({ value }) => [value.text, value.start, value.end, value.inputText, value.key?.key]), [
        ['', 0, 0, 'a', 'a'], ['a', 1, 1, 'q', 'q'], ['a', 1, 1, 'b', 'b'], ['ab', 2, 2, 'z', 'z'], ['abZed', 4, 5, '', 'backspace'],
      ])
      const cleared = events.find(({ kind }) => kind === 'change')?.value
      assert.equal(cleared?.text, '', JSON.stringify(events))
      assert.equal(lab.requests[0].messages.at(-1).role, 'user')
      assert.match(JSON.stringify(lab.requests[0].messages), /abZe/)
    } finally {
      await lab.close()
    }
  },

  async 'a mod adds rows to the typeahead: Tab takes one, Enter too, Escape drops them'(pty) {
    const lab = await openLab('mod rows box', { reply: () => 'ANSWERED' })
    try {
      const folder = lab.plugin('emoji', mod(`
        on('prompt.autocomplete', async ($: any, e: any, next: any) => {
          const below = await next(e)
          if (e.token !== ':sm') return below
          return { suggestions: [...below.suggestions, { text: ':smile:', label: 'SMILE-ROW', description: 'a smile' }, { text: ':smirk:', label: 'SMIRK-ROW' }] }
        })`))
      const terminal = await lab.terminal(pty, { args: ['--plugin-dir', folder] })
      await isUp(terminal)
      await terminal.type('hi :sm')
      await terminal.shows(/SMILE-ROW/)
      assert.match(terminal.screen(), /a smile/)
      assert.match(terminal.screen(), /SMIRK-ROW/)
      await terminal.press('\t')
      await terminal.shows(/❯\shi :smile:/)
      await terminal.hides(/SMIRK-ROW/)
      await terminal.type(' :sm')
      await terminal.shows(/SMIRK-ROW/)
      // No row is highlighted until Down picks one, or Enter would never send.
      for (const row of ['SMILE-ROW', 'SMIRK-ROW']) {
        const plain = terminal.look(row)
        await terminal.press('\x1b[B')
        await waitFor(() => terminal.look(row) !== plain, `Down to pick ${row}`, 20_000, terminal.details)
      }
      await terminal.press('\r')
      await terminal.shows(/❯\shi :smile: :smirk:/)
      await terminal.hides(/SMIRK-ROW/)
      assert.equal(lab.requests.length, 0, 'Enter took the row and sent nothing')
      await terminal.type(' :sm')
      await terminal.shows(/SMIRK-ROW/)
      await terminal.press(ESCAPE)
      await terminal.hides(/SMIRK-ROW/)
      await terminal.press('\r')
      await terminal.shows(/ANSWERED/)
      assert.match(JSON.stringify(lab.requests[0].messages), /hi :smile: :smirk: :sm/)
    } finally {
      await lab.close()
    }
  },

  async 'a mod writes into the box: at the cursor, after the text, or all of it'(pty) {
    const lab = await openLab('mod fill', { reply: () => 'ANSWERED' })
    try {
      const folder = lab.plugin('filler', mod(`
        const fills: Record<string, (box: any) => any> = {
          '1': () => ({ text: '[AT]', mode: 'insert' }),
          '2': () => ({ text: '[END]', mode: 'append' }),
          '3': box => ({ text: box.text.toUpperCase(), cursor: 1 }),
        }
        on('prompt.edit', async ($: any, e: any, next: any) => {
          const fill = fills[e.inputText]
          if (!fill) return next(e)
          // The digit is a command: it leaves the draft as it was.
          $.clock.after(50, async () => note($, 'filled', await $.prompt.fill(fill(await $.prompt.read()))))
          return { text: e.text, cursor: e.cursor }
        })`))
      const terminal = await lab.terminal(pty, { args: ['--plugin-dir', folder] })
      await isUp(terminal)
      await terminal.type('hello')
      await terminal.shows(/❯\shello\s/)
      for (const place of [4, 3]) {
        await terminal.press('\x1b[D')
        await waitFor(() => terminal.caret() === place, `the cursor to be at ${place}`, 20_000, terminal.details)
      }
      await terminal.press('1')
      await terminal.shows(/❯\shel\[AT\]lo\s/)
      // What is typed next goes where the write left the cursor.
      await terminal.press('x', 300)
      await terminal.shows(/❯\shel\[AT\]xlo\s/)
      await terminal.press('2', 300)
      await terminal.shows(/❯\shel\[AT\]xlo\[END\]\s/)
      await terminal.press('y', 300)
      await terminal.shows(/❯\shel\[AT\]xlo\[END\]y\s/)
      await terminal.press('3', 300)
      await terminal.shows(/❯\sHEL\[AT\]XLO\[END\]Y\s/)
      await terminal.press('z', 300)
      await terminal.shows(/❯\sHzEL\[AT\]XLO\[END\]Y\s/)
      const filled = () => seen(lab).filter(({ kind }) => kind === 'filled').map(({ value }) => [value.isFilled, value.text, value.cursor])
      // The box shows a write before the mod has its answer.
      await waitFor(() => filled().length === 3, 'the last write to be noted', 20_000, terminal.details)
      assert.deepEqual(filled(), [[true, 'hel[AT]lo', 7], [true, 'hel[AT]xlo[END]', 15], [true, 'HEL[AT]XLO[END]Y', 1]])
    } finally {
      await lab.close()
    }
  },

  async 'a /config row a mod refuses keeps its value, one it alters takes the altered one'(pty) {
    const lab = await openLab('mod config rows', { reply: () => 'ANSWERED' })
    try {
      const folder = lab.plugin('rows', mod(`
        on('config.set', async ($: any, e: any, next: any) => {
          await note($, 'set', e)
          return e.key === 'verbose' ? { deny: 'NOT-TODAY' } : next(e)
        })`))
      const terminal = await lab.terminal(pty, { args: ['--plugin-dir', folder] })
      await isUp(terminal)
      const saved = () => JSON.parse(readFileSync(join(lab.config, '.claude.json'), 'utf8'))
      const toggle = async (search, row) => {
        await terminal.submit('/config')
        await terminal.shows(/Auto-compact/)
        await terminal.type(search)
        await terminal.shows(new RegExp(`⌕\\s+${search}\\s`))
        await terminal.press('\r')
        await terminal.shows(new RegExp(`❯\\s*${row}`))
        await terminal.press(' ')
      }
      await toggle('verbose', 'Verbose output')
      await terminal.shows(/NOT-TODAY/)
      assert.match(terminal.screen(), /Verbose output\s+false/)
      assert.notEqual(saved().verbose, true)
      const { value } = seen(lab).find(({ kind }) => kind === 'set')
      assert.deepEqual({ key: value.key, value: value.value, previous: value.previous, origin: value.origin },
        { key: 'verbose', value: true, previous: false, origin: { kind: 'composer' } })
    } finally {
      await lab.close()
    }
  },

  async 'a settings change a mod refuses is not made, one it alters is made as altered'(pty) {
    const lab = await openLab('mod config box', { reply: () => 'ANSWERED' })
    try {
      const folder = lab.plugin('keeper', mod(`
        on('config.set', { key: 'theme' }, async ($: any, e: any, next: any) => {
          await note($, 'set', e)
          if (e.value === 'light') return { deny: 'DARK-ONLY' }
          return next({ ...e, value: 'lucent-orng' })
        })`))
      const terminal = await lab.terminal(pty, { args: ['--plugin-dir', folder] })
      await isUp(terminal)
      const theme = () => JSON.parse(readFileSync(join(lab.config, '.claude.json'), 'utf8')).theme
      const pick = async name => {
        await terminal.submit('/theme')
        await terminal.shows(/❯ 1\. Tau dark ✔/)
        await terminal.pressUntil(new RegExp(`❯ \\d+\\. ${name}`), '\x1b[B')
        await terminal.press('\r', 900)
      }
      await pick('Tau white')
      await terminal.shows(/DARK-ONLY/)
      const { value } = seen(lab).find(({ kind }) => kind === 'set')
      assert.deepEqual({ key: value.key, value: value.value, previous: value.previous }, { key: 'theme', value: 'light', previous: 'dark' })
      assert.notEqual(theme(), 'light')
      await pick('Catppuccin Macchiato')
      await terminal.shows(/Theme set to lucent-orng/)
      assert.equal(theme(), 'lucent-orng')
    } finally {
      await lab.close()
    }
  },

  async 'a theme a mod sets is saved, and is the one on screen'(pty) {
    const lab = await openLab('mod theme box', { reply: () => 'ANSWERED' })
    try {
      const folder = lab.plugin('painter', mod(`
        on('command.run', { command: 'paint' }, async ($: any) => {
          await $.config.set({ key: 'theme', value: 'light' })
          return { text: 'PAINTED' }
        })
        on('session.start', async ($: any, e: any, next: any) => {
          await $.command.register({ name: 'paint', description: 'Paints it white' })
          return next(e)
        })`))
      const terminal = await lab.terminal(pty, { args: ['--plugin-dir', folder] })
      await isUp(terminal)
      await terminal.submit('/paint')
      await terminal.shows(/PAINTED/)
      assert.equal(JSON.parse(readFileSync(join(lab.config, '.claude.json'), 'utf8')).theme, 'light')
      await terminal.submit('/theme')
      await terminal.shows(/Tau white ✔/)
    } finally {
      await lab.close()
    }
  },
})
