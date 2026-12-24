/** Tool-boundary regressions; uses the real flow code with an in-memory session.
 * Run: bun run src/tools/BrowserTool/BrowserTool.test.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserTool } from './BrowserTool.js'
import { getBrowserSession } from '../../services/browser/browserSession.js'
import { saveFlow, type Flow } from '../../services/browser/flows.js'
import { runWithCwdOverride } from '../../utils/cwd.js'
import { zodToJsonSchema } from '../../utils/zodToJsonSchema.js'
import type { ObservedElementLike } from '../../services/browser/flowRunner.js'
import type { FlowFieldMetadata } from '../../services/browser/flowSafety.js'

const directory = mkdtempSync(join(tmpdir(), 'tau-browser-tool-'))
const session = getBrowserSession() as unknown as Record<string, unknown>
const originals = new Map<string, unknown>()
const events: string[] = []
const recorded: Flow['steps'] = []
let running = true
let typedValue = ''
let effectUrlChanged = false
let effectPatch: Record<string, unknown> = {}
const observation = {
  url: 'https://app.test/', title: 'App', text_sample: '',
  interactive_elements: [{ id: 12, tag: 'iframe', text: 'Embedded' }, { id: 13, tag: 'input', text: 'Search' }],
}
let cachedElements: ObservedElementLike[] = observation.interactive_elements
let freshField: FlowFieldMetadata = { type: 'text' }
let beforeQueuedRun: (() => Promise<void>) | undefined
function patch(name: string, value: unknown): void {
  if (!originals.has(name)) originals.set(name, session[name])
  session[name] = value
}
patch('isRunning', () => running)
patch('claimActiveTab', () => undefined)
patch('getCachedElement', (ref: number) => { events.push('cachedElement'); return cachedElements.find(element => element.id === ref) })
patch('getCachedElements', () => { events.push('cachedElements'); return cachedElements })
patch('flowFieldForRef', async () => { events.push('fieldMetadata'); return freshField })
patch('focusedFlowField', async () => { events.push('focusedMetadata'); return freshField })
patch('getLastKnownUrl', () => observation.url)
patch('drainSessionNotes', () => [])
patch('drainWatchAlerts', () => [])
patch('recordStep', (step: Flow['steps'][number]) => { events.push('record'); recorded.push(step) })
patch('recordedFlow', () => ({ startUrl: observation.url, steps: recorded }))
patch('ensureStarted', async () => { events.push('start'); running = true })
patch('observe', async () => { events.push('observe'); return { observation, warnings: [] } })
patch('navigate', async () => { events.push('navigate') })
patch('prepareFlowScope', () => { events.push('scope:top') })
patch('click', async () => { events.push('click'); return { ok: true, observation, warnings: [] } })
patch('press', async () => { events.push('press'); return { ok: true, observation, warnings: [] } })
patch('fill', async (_ref: number, value: string) => {
  events.push('fill'); typedValue = value; return { ok: true, observation, warnings: [] }
})
patch('switchFrame', async (ref?: number) => {
  events.push(ref === undefined ? 'frame:top' : `frame:${ref}`)
  return { ok: true, observation, warnings: [] }
})
patch('withEffect', async (_action: string, run: () => Promise<unknown>) => {
  events.push('effect')
  await beforeQueuedRun?.()
  const result = await run()
  events.push('queue:finished')
  return { result, effect: { step: 1, ms: 0, url: observation.url, urlChanged: effectUrlChanged, docChanged: false, domChanged: true, scrolled: false, noop: false, ...effectPatch } }
})
const context = { abortController: new AbortController() }
const call = (input: Record<string, unknown>) => runWithCwdOverride(directory, async () =>
  (await BrowserTool.call(input as never, context as never)).data)
const definition = async () => JSON.stringify({
  description: await BrowserTool.description(), prompt: await BrowserTool.prompt(),
  schema: zodToJsonSchema(BrowserTool.inputSchema),
})
const initialDefinition = await definition()
let passed = 0
async function check(name: string, run: () => Promise<void>): Promise<void> {
  events.length = 0
  recorded.length = 0
  await run()
  console.log(`  ok ${name}`)
  passed++
}
const baseFlow = (name: string): Flow => ({
  version: 1, name, createdAt: '2026-01-01T00:00:00.000Z', parameters: ['term'],
  steps: [{ action: 'navigate', url: observation.url }, { action: 'fill', target: { text: 'Search' }, value: '{{term}}' }],
})
try {
  await check('successful actions append their recording before leaving the action queue', async () => {
    const output = await call({ action: 'frame', ref: 12 })
    assert.equal(output.ok, true)
    assert.ok(events.indexOf('record') > events.indexOf('frame:12'))
    assert.ok(events.indexOf('record') < events.indexOf('queue:finished'))
  })
  await check('frame enters the observed ref and records a durable target', async () => {
    running = true
    const output = await call({ action: 'frame', ref: 12 })
    assert.equal(output.ok, true)
    assert.ok(events.includes('frame:12'))
    assert.deepEqual(recorded, [{ action: 'frame', target: { text: 'Embedded', tag: 'iframe' } }])
    assert.equal(BrowserTool.isReadOnly({ action: 'frame' } as never), false)
    assert.equal(BrowserTool.isDestructive({ action: 'frame' } as never), false)
  })
  await check('frame without a ref returns to the top document', async () => {
    const output = await call({ action: 'frame' })
    assert.equal(output.ok, true)
    assert.ok(events.includes('frame:top'))
    assert.deepEqual(recorded, [{ action: 'frame' }])
  })
  await check('queued actions record the latest cache after earlier actions finish', async () => {
    let entered!: () => void
    const queued = new Promise<void>(resolve => { entered = resolve })
    let resume!: () => void
    const wait = new Promise<void>(resolve => { resume = resolve })
    beforeQueuedRun = async () => { entered(); await wait }
    const pending = call({ action: 'click', ref: 13 })
    try {
      await queued
      assert.equal(events.includes('cachedElement'), false)
      cachedElements = [{ id: 13, tag: 'button', text: 'Latest label' }]
      resume()
      assert.equal((await pending).ok, true)
      assert.equal(recorded[0]?.target?.text, 'Latest label')
    } finally {
      resume(); beforeQueuedRun = undefined; cachedElements = observation.interactive_elements
    }
  })
  await check('fresh sensitive field metadata overrides a stale cached text type before fill', async () => {
    running = true
    cachedElements = [{ id: 13, tag: 'input', text: 'Entry', type: 'text' }]
    freshField = { type: 'password' }
    try {
      const output = await call({ action: 'fill', ref: 13, value: 'harmless' })
      assert.equal(output.ok, true)
      assert.ok(events.indexOf('fieldMetadata') < events.indexOf('fill'))
      assert.ok(recorded[0]?.unreplayable?.includes('sensitive'))
      assert.equal(JSON.stringify(recorded).includes('harmless'), false)
    } finally {
      freshField = { type: 'text' }; cachedElements = observation.interactive_elements
    }
  })
  await check('fresh fill metadata preserves repeated target ordinals', async () => {
    cachedElements = [{ id: 13, tag: 'input', text: 'Entry' }, { id: 14, tag: 'input', text: 'Entry' }]
    try {
      const output = await call({ action: 'fill', ref: 14, value: 'harmless' })
      assert.equal(output.ok, true)
      assert.equal(recorded[0]?.target?.nth, 2)
    } finally {
      cachedElements = observation.interactive_elements
    }
  })
  await check('printable key recording inspects the focused field before pressing', async () => {
    freshField = { type: 'password' }
    try {
      const output = await call({ action: 'press', key: 'a' })
      assert.equal(output.ok, true)
      assert.ok(events.indexOf('focusedMetadata') < events.indexOf('press'))
      assert.ok(recorded[0]?.unreplayable)
      assert.equal(recorded[0]?.key, undefined)
    } finally {
      freshField = { type: 'text' }
    }
  })
  await check('a later missing flow parameter prevents probes, startup and navigation', async () => {
    running = false
    saveFlow(directory, baseFlow('missing'))
    const output = await call({ action: 'flow', mode: 'run', name: 'missing' })
    assert.equal(output.ok, false)
    assert.equal(output.reason, 'flow_unreplayable')
    assert.deepEqual(events, [])
  })
  await check('flow save parameterizes input and needs no browser startup', async () => {
    running = false
    recorded.push({ action: 'fill', target: { text: 'Search' }, value: 'recorded query' })
    const output = await call({ action: 'flow', mode: 'save', name: 'search', fields: { term: 'recorded query' } })
    assert.equal(output.ok, true)
    assert.equal(events.includes('start'), false)
    const saved = readFileSync(output.savedPath!, 'utf8')
    assert.ok(saved.includes('{{term}}'))
    assert.equal(saved.includes('recorded query'), false)
  })
  await check('valid flow resolves values only at runtime and keeps traces parameterized', async () => {
    running = false
    saveFlow(directory, baseFlow('valid'))
    const output = await call({ action: 'flow', mode: 'run', name: 'valid', fields: { term: 'runtime query' } })
    assert.equal(output.ok, true)
    assert.equal(typedValue, 'runtime query')
    assert.ok(events.indexOf('start') < events.indexOf('navigate'))
    assert.equal(JSON.stringify(output).includes('runtime query'), false)
    assert.equal(readFileSync(join(directory, '.tau', 'flows', 'valid.json'), 'utf8').includes('runtime query'), false)
  })
  await check('local flow listing leaves a closed browser closed', async () => {
    running = false
    const output = await call({ action: 'flow', mode: 'list' })
    assert.equal(output.ok, true)
    assert.equal(events.includes('start'), false)
    assert.equal(running, false)
  })
  await check('flow replay resets frame scope before its first observation or click', async () => {
    running = true
    saveFlow(directory, { version: 1, name: 'click-only', createdAt: '2026-01-01T00:00:00.000Z', steps: [{ action: 'click', target: { text: 'Search' } }] })
    const output = await call({ action: 'flow', mode: 'run', name: 'click-only' })
    assert.equal(output.ok, true)
    assert.ok(events.indexOf('scope:top') < events.indexOf('observe'))
    assert.ok(events.indexOf('scope:top') < events.indexOf('click'))
  })
  await check('flow output redacts page echoes and encoded runtime values', async () => {
    running = true
    const previousUrl = observation.url
    observation.url = 'https://app.test/?q=runtime%20query'
    effectUrlChanged = true
    observation.interactive_elements.push({ id: 14, tag: 'button', text: 'runtime query' })
    try {
      const output = await call({ action: 'flow', mode: 'run', name: 'valid', fields: { term: 'runtime query' } })
      assert.equal(output.ok, true)
      assert.equal(JSON.stringify(output).includes('runtime query'), false)
      assert.equal(JSON.stringify(output).includes('runtime%20query'), false)
      assert.ok(output.receipt?.includes('[parameter]'))
      assert.equal(output.action, 'flow')
    } finally {
      observation.url = previousUrl
      effectUrlChanged = false
      observation.interactive_elements.pop()
    }
  })
  await check('an unencodable runtime value does not break output handling', async () => {
    const output = await call({ action: 'flow', mode: 'run', name: 'valid', fields: { term: '\uD800' } })
    assert.equal(output.ok, true)
  })
  await check('frame and flow state never change the static tool definition', async () => {
    assert.equal(await definition(), initialDefinition)
    assert.equal(Object.keys(BrowserTool.inputSchema.shape).length, 46)
    assert.equal(BrowserTool.inputSchema.safeParse({ action: 'frame', ref: 12 }).success, true)
  })
  await check('a call that was closed inside the name of the action is understood, and nothing else is guessed', async () => {
    const read = (action: unknown) => BrowserTool.inputSchema.safeParse({ action }).data?.action
    for (const action of ['observe}', 'observe"}', 'observe}}\n', 'observe']) assert.equal(read(action), 'observe')
    for (const action of ['look}', '}', '', 'observe} click', 5, undefined]) assert.equal(read(action), undefined, String(action))
    const { action } = (zodToJsonSchema(BrowserTool.inputSchema) as { properties: Record<string, { type?: string; enum?: string[] }> }).properties
    assert.ok(action!.type === 'string' && action!.enum!.includes('observe'))
  })
  const refused = async (input: Record<string, unknown>) => {
    const verdict = await BrowserTool.validateInput!(input as never, context as never)
    return verdict.result === false ? verdict.message : undefined
  }
  await check('an action that lacks its target is refused with what it needs', async () => {
    assert.match((await refused({ action: 'drag', ref: 1 })) ?? '', /where from and where to/)
    assert.match((await refused({ action: 'hover', x: 5 })) ?? '', /needs a target/)
    assert.match((await refused({ action: 'click', ref: 1, key: 'Enter' })) ?? '', /cannot be held during a click/)
    for (const input of [
      { action: 'drag', path: 'M10 10 L90 40' }, { action: 'drag', ref: 1, path: 'M10 10 h9' },
      { action: 'drag', ref: 1, toRef: 2 }, { action: 'drag', x: 1, y: 2, toX: 3, toY: 4 }, { action: 'drag', ref: 1, toX: 3, toY: 4 },
      { action: 'hover', x: 5, y: 6 }, { action: 'click', ref: 1, key: 'Control+Shift', button: 'right' }, { action: 'press', key: 'Tab Tab Enter', ms: 50 },
    ]) assert.equal(await refused(input), undefined, JSON.stringify(input))
  })
  await check('a drawing goes to the page as it is, and names no file', async () => {
    const path = 'M10 10 L90 40 M20 60 L50 60'
    let asked: unknown[] = []
    patch('draw', async (...input: unknown[]) => {
      asked = input.slice(0, 2)
      return { ok: true, strokes: 2, warnings: [] }
    })
    const drawn = await call({ action: 'drag', path, ref: 7 })
    assert.deepEqual(asked, [path, 7])
    assert.match(drawn.message, /^Drew 2 strokes\./)
    assert.equal((await BrowserTool.checkPermissions({ action: 'drag', path } as never, context as never)).behavior, 'allow')
    assert.equal((BrowserTool.toAutoClassifierInput({ action: 'drag', path } as never) as { path?: string }).path, undefined)
    assert.equal((BrowserTool.toAutoClassifierInput({ action: 'pdf', path: 'a.pdf' } as never) as { path?: string }).path, 'a.pdf')
  })
  await check('controls with equal names are told with their row, and a form that was not sent with its reason', async () => {
    const before = observation.interactive_elements
    observation.interactive_elements = [{ id: 1, tag: 'a', text: 'Choose', row: '09:15 €23' }, { id: 2, tag: 'button', text: 'Send' }] as never
    assert.match((await call({ action: 'observe' })).elementsText!, /@1 a "Choose" \(row: 09:15 €23\)\n@2 button "Send"$/)
    effectPatch = { unsent: { field: '@4', why: 'Please fill out this field.', shown: true } }
    assert.match((await call({ action: 'click', ref: 2 })).warnings.join(), /The form was not sent\. At @4 the browser says: "Please fill out this field\."/)
    assert.doesNotMatch((await call({ action: 'press', key: 'a' })).warnings.join(), /not sent/)
    effectPatch = {}
    observation.interactive_elements = before
  })
  await check('whatever presses a risky control asks first, in every way to press it', async () => {
    const before = cachedElements
    cachedElements = [{ id: 1, tag: 'button', text: 'Delete all files' }, { id: 2, tag: 'button', text: 'Attach' }, { id: 3, tag: 'input', type: 'file', text: 'Files to delete' }] as never
    let atPoint = cachedElements[0]
    patch('elementAtPoint', () => atPoint)
    let question: string | undefined
    patch('pendingQuestion', () => question)
    const asks = async (input: Record<string, unknown>) => (await BrowserTool.checkPermissions(input as never, context as never)).behavior
    for (const input of [{ action: 'click', ref: 1 }, { action: 'click', x: 9, y: 9 }, { action: 'upload', ref: 1, files: ['a'] }, { action: 'drag', x: 9, y: 9, toX: 9, toY: 9 }, { action: 'drag', ref: 1, toRef: 2 }]) {
      assert.equal(await asks(input), 'ask', JSON.stringify(input))
    }
    atPoint = undefined as never
    for (const input of [{ action: 'click', ref: 2 }, { action: 'upload', ref: 2, files: ['a'] }, { action: 'upload', ref: 3, files: ['a'] }, { action: 'click', x: 9, y: 9 }]) {
      assert.equal(await asks(input), 'allow', JSON.stringify(input))
    }
    question = 'Delete these 14 files?'
    assert.equal(await asks({ action: 'click', ref: 2 }), 'ask', 'the page asked, and the same action again would say yes')
    cachedElements = before
  })
  // A call the way the model makes it: its reply holds the call, and `messages` is what it has seen.
  const asModel = async (id: string, messages: unknown[], input: Record<string, unknown>) =>
    (await BrowserTool.call(input as never, { ...context, toolUseId: id, messages } as never, undefined as never, { message: { content: [{ type: 'tool_use', id, name: 'Browser', input }] } } as never)).data
  const listed = observation.interactive_elements
  await check('after an action only new and changed elements are sent, while the model still has the list', async () => {
    const row = (id: number, text = `Row ${id}`) => ({ id, tag: 'button', text })
    observation.interactive_elements = Array.from({ length: 30 }, (_, i) => row(100 + i))
    const start: unknown[] = []
    const whole = (await asModel('one', start, { action: 'observe' })).elementsText!
    assert.equal(whole.split('\n').length, 30)
    observation.interactive_elements = [...observation.interactive_elements.slice(0, 28), row(128, 'Renamed'), row(140, 'New')]
    const short = await asModel('two', start, { action: 'click', ref: 101 })
    assert.match(short.elementsText!, /^@128 button "Renamed".*\n@140 button "New".*\nLeft the list: @129$/)
    assert.match(short.elementsNote!, /2 new or changed; the other 28 are as before/)
    // Compacted or trimmed away: the model no longer has that list.
    const forgotten = await asModel('three', [{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'one', content: '[cleared]' }] } }], { action: 'click', ref: 101 })
    assert.equal(forgotten.elementsText!.split('\n').length, 30)
    const kept = await asModel('four', [{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'three', content: `x\n${forgotten.elementsText}` }] } }], { action: 'click', ref: 101 })
    assert.equal(kept.elementsText, '(no change)')
    assert.equal((await call({ action: 'click', ref: 101 })).elementsText!.split('\n').length, 30, 'a script gets the whole list')
  })
  await check('the address is named when it is new, and again once the model no longer has it', async () => {
    const at = observation.url, start: unknown[] = []
    const held = (id: string, content: string) => [{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } }]
    const first = (await asModel('p1', start, { action: 'observe' })).message
    assert.ok(first.includes(at), first)
    assert.ok(!(await asModel('p2', held('p1', first), { action: 'click', ref: 13 })).message.includes(at))
    assert.ok((await asModel('p3', held('p1', '[cleared]'), { action: 'click', ref: 13 })).message.includes(at))
    observation.url = 'https://example.test/next'
    effectUrlChanged = true
    const moved = await asModel('p4', held('p3', at), { action: 'click', ref: 13 })
    assert.match(moved.message, /example\.test\/next/)
    assert.match(moved.receipt!, /url changed/)
    assert.match((await call({ action: 'click', ref: 13 })).receipt!, /url → /, 'a script gets the whole line')
    observation.url = at
    effectUrlChanged = false
  })
  await check('a small page tells its words, less what the list says, and a page full of controls does not', async () => {
    const words = observation.text_sample
    observation.text_sample = 'Payment failed Try again The card was declined by the bank'
    observation.interactive_elements = [{ id: 13, tag: 'button', text: 'Try again' }]
    assert.equal((await call({ action: 'observe' })).pageWords, 'Payment failed The card was declined by the bank')
    assert.equal((await call({ action: 'fill', ref: 13, value: '1' })).pageWords, undefined, 'the page is the one from before')
    observation.interactive_elements = Array.from({ length: 13 }, (_, i) => ({ id: 13 + i, tag: 'button', text: `Row ${i}` }))
    assert.equal((await call({ action: 'observe' })).pageWords, undefined)
    observation.text_sample = words
    observation.interactive_elements = listed
  })
  await check('after a failed call the rest of the same reply is not run', async () => {
    patch('click', async () => ({ ok: false, reason: 'no_match', error: 'Nothing matches.', observation, warnings: [] }))
    const reply: unknown[] = []
    assert.equal((await asModel('five', reply, { action: 'click', text: 'Gone' })).ok, false)
    events.length = 0
    const skipped = await asModel('six', reply, { action: 'fill', ref: 13, value: 'x' })
    assert.equal(skipped.reason, 'skipped')
    assert.ok(!events.includes('fill'))
    assert.equal((await asModel('seven', reply, { action: 'observe' })).ok, true, 'looking is still allowed')
    assert.equal((await asModel('eight', [], { action: 'fill', ref: 13, value: 'x' })).ok, true, 'the next reply goes on')
  })
  await check('text that an action brings up is named, and what the list shows already is not repeated', async () => {
    observation.interactive_elements = [{ id: 13, tag: 'button', text: 'Try again' }]
    effectPatch = { fresh: ['Card number is not valid', 'Try again', 'x'] }
    assert.equal((await call({ action: 'fill', ref: 13, value: '1' })).newText, '"Card number is not valid"')
    effectPatch = {}
  })
  observation.interactive_elements = listed
  console.log(`${passed} browser tool checks passed`)
} finally {
  for (const [name, value] of originals) session[name] = value
  rmSync(directory, { recursive: true, force: true })
}
