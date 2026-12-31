/** Run: bun run src/services/api/endableEvents.test.ts */
import assert from 'node:assert/strict'
import { EndableEvents } from './endableEvents.js'

const STOP = new Error('stopped')
const wait = (ms: number) => new Promise(done => setTimeout(done, ms))

// What it hands on is what comes in, and the source is closed when the reader leaves.
{
  let closed = false
  const events = new EndableEvents((async function* () {
    try { yield 1; yield 2; yield 3 } finally { closed = true }
  })())
  const read: number[] = []
  for await (const event of events) { read.push(event); if (event === 2) break }
  assert.deepEqual(read, [1, 2])
  assert.equal(closed, true)
}

// An error of the source reaches the reader as it is.
await assert.rejects(async () => {
  for await (const _ of new EndableEvents((async function* () { yield 1; throw STOP })())) { /* read on */ }
}, error => error === STOP)

// `end` fails the read under way, though the source does not answer; the source closes behind it.
{
  let release!: () => void, closed = false
  const held = new Promise<void>(done => { release = done })
  const events = new EndableEvents((async function* () {
    try { yield 1; await held; yield 2 } finally { closed = true }
  })())
  const read: number[] = [], started = Date.now()
  setTimeout(() => events.end(STOP), 30)
  await assert.rejects(async () => { for await (const event of events) read.push(event) }, error => error === STOP)
  assert.deepEqual(read, [1])
  assert.ok(Date.now() - started < 1000)
  assert.equal(closed, false)
  release()
  await wait(5)
  assert.equal(closed, true)
}

// Ended before anybody reads, or between two reads: the next read fails, with the first reason.
{
  const events = new EndableEvents((async function* () { yield 1 })())
  events.end(STOP)
  events.end(new Error('a later reason'))
  await assert.rejects(async () => { for await (const _ of events) { /* nothing comes */ } }, error => error === STOP)
}

// A source that fails while it closes behind an ended read is nobody's unhandled error.
{
  const events = new EndableEvents<number>({
    [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}), return: () => Promise.reject(new Error('late')) }),
  })
  setTimeout(() => events.end(STOP), 5)
  await assert.rejects(async () => { for await (const _ of events) { /* nothing comes */ } }, error => error === STOP)
  await wait(20)
}
console.log('Endable events: passed')
