/**
 * Pages that stop answering: a page busy with its own code, a crashed one and
 * an address that never answers must each cost their time once, and say why.
 *
 * Run: bun run src/services/browser/cdp.test.ts
 */
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import WebSocket, { WebSocketServer } from 'ws'

import { CdpClient, PageSilentError } from './cdp.js'

interface Question { id: number; method: string; sessionId?: string; params?: { expression?: string } }

/** Plays the browser: answers everything except what the test lets hang. */
const asked: Question[] = []
let socket: WebSocket | undefined
let hangs = (_question: Question) => false
const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
server.on('connection', ws => {
  socket = ws
  ws.on('message', data => {
    const question = JSON.parse(String(data)) as Question
    asked.push(question)
    if (!hangs(question)) reply(question)
  })
})
const reply = (question: Question) => socket!.send(JSON.stringify({ id: question.id, sessionId: question.sessionId, result: { result: { value: 1 } } }))
await new Promise<void>(resolve => server.once('listening', () => resolve()))
const client = await CdpClient.connect(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`)
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const look = (page: string, timeoutMs = 5_000) => client.send('Runtime.evaluate', { expression: '1' }, page, timeoutMs)
const failure = async (work: Promise<unknown>) => {
  const start = Date.now()
  const error = await work.then(() => undefined, (e: unknown) => e as Error)
  return { error, ms: Date.now() - start }
}

let passed = 0
async function check(name: string, run: () => Promise<void>): Promise<void> {
  asked.length = 0
  hangs = () => false
  await run()
  passed++
  console.log(`  ok ${name}`)
}

try {
  await check('a page that is busy costs its time once, then every question ends soon', async () => {
    hangs = question => question.sessionId === 'busy' && question.method === 'Runtime.evaluate'
    assert.match((await failure(look('busy', 50))).error?.message ?? '', /timed out after 50ms/)
    assert.equal(client.silence('busy'), 'busy')
    client.askAgain(60)
    const again = await failure(look('busy'))
    assert.ok(again.error instanceof PageSilentError && again.ms < 1_000, `${again.ms} ms: ${again.error?.message}`)
    assert.match(again.error.message, /has not answered for \d+ s: its own code keeps it busy/)
    const next = await failure(look('busy'))
    assert.ok(next.error instanceof PageSilentError && next.ms < 40, `${next.ms} ms`)
    assert.equal((await failure(look('other'))).error, undefined, 'other tabs go on')
    assert.equal((await failure(client.send('Page.navigate', { url: 'x' }, 'busy'))).error, undefined, 'and it can still be left')
  })

  await check('a late answer shows that the page is alive again', async () => {
    hangs = question => question.sessionId === 'slow'
    await failure(look('slow', 30))
    assert.equal(client.silence('slow'), 'busy')
    reply(asked[0]!)
    await pause(30)
    assert.equal(client.silence('slow'), undefined)
    hangs = () => false
    assert.equal((await failure(look('slow'))).error, undefined)
  })

  await check('a promise that is never kept says nothing about the page', async () => {
    hangs = () => true
    await failure(client.send('Runtime.evaluate', { expression: 'x', awaitPromise: true }, 'waits', 30))
    assert.equal(client.silence('waits'), undefined)
  })

  await check('a crash ends the waiting at once and is named', async () => {
    hangs = question => question.sessionId === 'dead'
    const waiting = failure(look('dead', 20_000))
    await pause(20)
    socket!.send(JSON.stringify({ method: 'Inspector.targetCrashed', sessionId: 'dead', params: {} }))
    const { error, ms } = await waiting
    assert.ok(ms < 2_000 && /The page crashed/.test(error?.message ?? ''), `${ms} ms: ${error?.message}`)
    client.askAgain(5_000)
    assert.match((await failure(look('dead'))).error?.message ?? '', /The page crashed/)
    client.forgetSilence('dead')
    hangs = () => false
    assert.equal((await failure(look('dead'))).error, undefined, 'another page has opened there')
  })

  await check('a tab that has gone ends its questions at once', async () => {
    hangs = question => question.sessionId === 'closed'
    const waiting = failure(client.send('Runtime.evaluate', { expression: 'x', awaitPromise: true }, 'closed', 20_000))
    const other = failure(look('open'))
    await pause(20)
    socket!.send(JSON.stringify({ method: 'Target.detachedFromTarget', params: { sessionId: 'closed' } }))
    const { error, ms } = await waiting
    assert.ok(ms < 2_000 && /was closed/.test(error?.message ?? ''), `${ms} ms: ${error?.message}`)
    assert.equal((await other).error, undefined)
  })

  await check('a key that closes the frame it was typed in is not waited for', async () => {
    hangs = question => question.method === 'Input.dispatchKeyEvent'
    const key = () => failure(client.send('Input.dispatchKeyEvent', { type: 'keyDown' }, 'page', 20_000))
    const lost = key()
    await pause(20)
    socket!.send(JSON.stringify({ method: 'Target.detachedFromTarget', sessionId: 'page', params: { sessionId: 'frame' } }))
    const { error, ms } = await lost
    assert.ok(!error && ms > 200 && ms < 2_000, `${ms} ms: ${error?.message}`)
    assert.equal(client.silence('page'), undefined, 'the page itself is fine')
    // One that is confirmed after all counts at once.
    const late = key()
    await pause(20)
    socket!.send(JSON.stringify({ method: 'Target.detachedFromTarget', sessionId: 'page', params: { sessionId: 'frame' } }))
    reply(asked.at(-1)!)
    assert.ok((await late).ms < 200)
  })

  await check('an address that does not answer is told from a page that is stuck', async () => {
    hangs = question => question.sessionId === 'arriving'
    const opened = await failure(client.send('Page.navigate', { url: 'x' }, 'arriving', 40))
    assert.match(opened.error?.message ?? '', /The address has not answered/)
    assert.equal(client.silence('arriving'), 'arriving')
    assert.ok((await failure(look('arriving'))).ms < 40, 'nothing more is asked until the next action')
  })
  console.log(`${passed} passed, 0 failed`)
} finally {
  client.close()
  server.close()
}
process.exit(0)
