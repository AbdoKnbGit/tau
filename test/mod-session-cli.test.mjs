// A session and its mods in a real terminal: a command typed before the mods
// are up waits for the one that brings it, and a phone on /remote is a client
// the mods hear of. Run `node build.mjs` first.
import assert from 'node:assert/strict'
import { createHmac, randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { ESCAPE, openLab, pause, terminalTests, waitFor, write } from './helpers/cli-lab.mjs'

const mod = body => ({ 'hooks/hooks.json': { modules: ['./register.ts'] }, 'hooks/register.ts': body })
/** A terminal whose mod, which brings `/bench`, loads until the test lets it be
 * up. It is past the part that keeps the process busy: keys typed then come in
 * together, as a paste does. */
const whileLoading = async (lab, pty) => {
  let answer
  const gate = createHttpServer((_, response) => { answer = () => response.end('go') })
  await new Promise(done => gate.listen(0, '127.0.0.1', done))
  const folder = lab.plugin('bench', mod(`
    export function register(on: any) {
      on('session.start', async ($: any, e: any, next: any) => {
        // A call in flight takes nothing from a hook's time; a sleep would.
        await $.http.fetch('http://127.0.0.1:${gate.address().port}/')
        await $.command.register({ name: 'bench', description: 'Opens the bench' })
        return next(e)
      })
      on('command.run', { command: 'bench' }, async ($: any, e: any) => ({ text: 'BENCH-OPEN ' + (e.args ?? '') }))
    }`))
  const terminal = await lab.terminal(pty, { args: ['--plugin-dir', folder] })
  await waitFor(() => answer, 'the mod to load', 20_000, terminal.details)
  await pause(400)
  return Object.assign(terminal, { finishLoading: () => { answer(); gate.close() } })
}

const freePort = () => new Promise((done, fail) => {
  const server = createServer()
  server.once('error', fail)
  server.listen(0, '0.0.0.0', () => {
    const { port } = server.address()
    server.close(() => done(port))
  })
})

await terminalTests(import.meta.url, {
  async 'a command typed while its mod still loads runs once it is up'(pty) {
    const lab = await openLab('mod early', { reply: () => 'ANSWERED' })
    try {
      const terminal = await whileLoading(lab, pty)
      // `/bench` is nearest to other commands by now; none of them may run.
      await terminal.type('/bench')
      await pause(300)
      await terminal.press('\r')
      await terminal.shows(/Loading mods/)
      terminal.finishLoading()
      await terminal.shows(/BENCH-OPEN/)
      assert.doesNotMatch(terminal.screen(), /Unknown skill/)
      assert.equal(lab.requests.length, 0, 'nothing went to the model')
    } finally {
      await lab.close()
    }
  },

  async 'with its argument too, and a name no mod brings is still unknown'(pty) {
    const lab = await openLab('mod early arguments', { reply: () => 'ANSWERED' })
    try {
      const terminal = await whileLoading(lab, pty)
      await terminal.submit('/bench number 7')
      await terminal.shows(/Loading mods/)
      terminal.finishLoading()
      await terminal.shows(/BENCH-OPEN number 7/)
      await terminal.submit('/nosuchthing')
      await terminal.shows(/Unknown skill: nosuchthing/)
    } finally {
      await lab.close()
    }
  },

  async 'an edit made while it waits is what counts'(pty) {
    const lab = await openLab('mod early edit', { reply: () => 'ANSWERED' })
    try {
      const HELP = /custom-commands/
      const terminal = await whileLoading(lab, pty)
      // The Enter that takes a row waits as well: a mod may bring the very name.
      await terminal.type('/hel')
      await terminal.shows(/\/help\s+Show help/)
      await terminal.press('\r')
      await terminal.shows(/Loading mods/)
      await terminal.type('p')
      await terminal.shows(/❯\s\/help/)
      terminal.finishLoading()
      await waitFor(() => !/Loading mods/.test(terminal.screen()), 'the mods to be up', 20_000, terminal.details)
      await pause(700)
      assert.doesNotMatch(terminal.screen(), HELP, 'the Enter was for another draft')
      await terminal.press('\r')
      await terminal.shows(HELP)
    } finally {
      await lab.close()
    }
  },

  async 'Enter pressed again while a mod loads runs its command once'(pty) {
    for (const typed of ['/bench', '/bench number 7']) {
      const lab = await openLab('mod early twice', { reply: () => 'ANSWERED' })
      try {
        const terminal = await whileLoading(lab, pty)
        await terminal.type(typed)
        await terminal.shows(new RegExp(`❯\\s${typed}\\s`))
        await terminal.press('\r')
        await terminal.shows(/Loading mods/)
        for (let again = 0; again < 2; again++) await terminal.press('\r', 700)
        terminal.finishLoading()
        await terminal.shows(/BENCH-OPEN/)
        await pause(1200)
        assert.equal(terminal.screen().match(/BENCH-OPEN/g).length, 1, terminal.screen())
        assert.doesNotMatch(terminal.screen(), /❯\s\/bench number 7\s*$/m, 'the draft is taken')
      } finally {
        await lab.close()
      }
    }
  },

  async 'while a mod loads /plugin opens at once, and what has to wait says so'(pty) {
    const lab = await openLab('mod early dialogs', { reply: () => 'ANSWERED' })
    try {
      const PLUGINS = /Installed\s+Marketplaces/
      const terminal = await whileLoading(lab, pty)
      await terminal.submit('/plugin')
      await terminal.shows(PLUGINS)
      assert.doesNotMatch(terminal.screen(), /Loading mods/)
      await terminal.press(ESCAPE)
      await terminal.hides(PLUGINS)
      await terminal.submit('/help')
      await terminal.shows(/Loading mods/)
      terminal.finishLoading()
      await terminal.shows(/custom-commands/)
      await terminal.press(ESCAPE)
      await terminal.hides(/custom-commands/)
      assert.doesNotMatch(terminal.screen(), /Loading mods/)
    } finally {
      await lab.close()
    }
  },

  async 'the model is not asked to write for a drawing nobody would see'(pty) {
    const lab = await openLab('mod undrawn', { reply: () => 'ANSWERED' })
    try {
      // Each asks the model for its own notation where the session draws.
      const guide = (text, component) => mod(`
        export function register(on: any) {
          on('session.start', async ($: any, e: any, next: any) => { const r = await next(e); $.ui.status('UP-${text}'); return r })
          on('ui.render', { component: '${component}' }, async ($: any, e: any, next: any) => next(e))
          on('prompt.compose', async ($: any, e: any, next: any) => {
            const { sections } = await next(e)
            return { sections: e.surfaces.includes('terminal') ? [...sections, { id: '${text}:guide', text: '${text}', scope: 'session' }] : sections }
          })
        }`)
      const folders = [lab.plugin('replies', guide('DRAWS-REPLIES', 'AssistantMessage')), lab.plugin('board', guide('DRAWS-A-PANE', 'Pane'))]
      const terminal = await lab.terminal(pty, { args: folders.flatMap(folder => ['--plugin-dir', folder]) })
      await terminal.shows(/UP-DRAWS-REPLIES/)
      await terminal.shows(/UP-DRAWS-A-PANE/)
      await terminal.submit('hello')
      await terminal.shows(/ANSWERED/)
      const system = JSON.stringify(lab.requests[0].system)
      assert.match(system, /DRAWS-A-PANE/)
      assert.doesNotMatch(system, /DRAWS-REPLIES/)
      await terminal.submit('/plugin')
      await terminal.shows(/Installed\s+Marketplaces/)
      await terminal.press('\t')
      await terminal.shows(/❯ (board|replies)/)
      await terminal.pressUntil(/❯ replies/, '\x1b[B')
      await terminal.press('\r')
      await terminal.shows(/what it draws for AssistantMessage does not show/)
    } finally {
      await lab.close()
    }
  },

  async 'a phone that joins, leaves, and is there at the end is told to the mods'(pty) {
    const port = await freePort(), origin = `http://127.0.0.1:${port}`
    const device = { id: randomBytes(16).toString('hex'), key: randomBytes(32).toString('hex'), name: 'Lab Phone', origin, pairedAt: new Date().toISOString() }
    const lab = await openLab('mod phone', { reply: () => 'ANSWERED', env: { TAU_REMOTE_HOST: '127.0.0.1', TAU_REMOTE_PORT: String(port) } })
    try {
      write(join(lab.config, 'remote/devices.json'), { version: 1, devices: [device] })
      const file = join(lab.project, 'seen.jsonl')
      // The mod writes the file whole each time: only finished lines count.
      const seen = () => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : [])
      const folder = lab.plugin('watcher', mod(`
        const seen: string[] = []
        const note = async ($: any, kind: string, e: any) => {
          seen.push(JSON.stringify({ kind, ...e, surfaces: await $.session.surfaces() }) + '\\n')
          await $.fs.write(${JSON.stringify(file.replaceAll('\\', '/'))}, seen.join(''))
        }
        export function register(on: any) {
          on('session.start', async ($: any, e: any, next: any) => { const r = await next(e); $.ui.status('MOD-UP'); return r })
          on('session.attach', async ($: any, e: any, next: any) => { const r = await next(e); await note($, 'attach', e); return r })
          on('session.detach', { surface: 'mobile' }, async ($: any, e: any, next: any) => { const r = await next(e); await note($, 'detach', e); return r })
        }`))
      const terminal = await lab.terminal(pty, { args: ['--remote-local', '--plugin-dir', folder] })
      await terminal.shows(/MOD-UP/)
      await waitFor(() => fetch(`${origin}/`).then(response => response.ok, () => false), 'the listener', 20_000, terminal.details)
      const join_ = async () => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?d=${device.id}`, { headers: { Origin: origin } })
        socket.on('error', () => {})
        await new Promise((done, fail) => {
          socket.on('close', code => fail(new Error(`closed ${code}`)))
          socket.on('message', raw => {
            const message = JSON.parse(String(raw))
            // As the page signs in: PROOF_CONTEXT of pageCrypto.ts.
            if (message.t === 'challenge') socket.send(JSON.stringify({
              t: 'auth', proof: createHmac('sha256', Buffer.from(device.key, 'hex')).update('tau-remote-auth|' + message.nonce).digest('hex'),
            }))
            if (message.t === 'hello') done()
          })
        })
        return socket
      }
      const first = await join_()
      await waitFor(() => seen().length === 1, 'the attach', 10_000, terminal.details)
      first.close()
      await waitFor(() => seen().length === 2, 'the detach', 10_000, terminal.details)
      await join_()
      await waitFor(() => seen().length === 3, 'the second attach', 10_000, terminal.details)
      await terminal.exit()
      const events = seen()
      assert.deepEqual(events.map(({ clientId: _, ...event }) => event), [
        { kind: 'attach', surface: 'mobile', surfaces: ['terminal', 'mobile'] },
        { kind: 'detach', surface: 'mobile', reason: 'detach', surfaces: ['terminal'] },
        { kind: 'attach', surface: 'mobile', surfaces: ['terminal', 'mobile'] },
        { kind: 'detach', surface: 'mobile', reason: 'end', surfaces: ['terminal'] },
      ])
      assert.equal(events[0].clientId, events[1].clientId)
      assert.equal(events[2].clientId, events[3].clientId)
      assert.notEqual(events[0].clientId, events[2].clientId)
    } finally {
      await lab.close()
    }
  },
})
