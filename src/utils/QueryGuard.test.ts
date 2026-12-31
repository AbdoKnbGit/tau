/** Run: bun run src/utils/QueryGuard.test.ts */
import assert from 'node:assert/strict'
import { QueryGuard } from './QueryGuard.js'

// A cancelled query that is still ending is superseded once another one starts, and not before.
const guard = new QueryGuard()
const first = guard.tryStart()!
assert.equal(guard.isSuperseded(first), false, 'running')
guard.forceEnd()
assert.equal(guard.isSuperseded(first), false, 'cancelled, and nothing else has started: its last words are shown')
const second = guard.tryStart()!
assert.equal(guard.isSuperseded(first), true)
assert.equal(guard.isSuperseded(second), false)
assert.equal(guard.end(second), true)
assert.equal(guard.isSuperseded(second), false, 'over, and nothing else has started')
console.log('Query guard: passed')
