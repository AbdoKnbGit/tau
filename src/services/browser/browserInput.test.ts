/** Pointer and keyboard regressions. Run: bun run src/services/browser/browserInput.test.ts */
import assert from 'node:assert/strict'
import { getBrowserSession, parseKeySequence, parseModifiers, pictureScale, type ParsedChord } from './browserSession.js'

// The arrow that a person at the window sees has tests of its own.
process.env.TAU_BROWSER_POINTER = '0'

type MouseEvent = { type: string; button?: string; buttons?: number; enabled?: boolean; x: number; y: number }
type Harness = {
  client: { isOpen: boolean; send(method: string, params: MouseEvent): Promise<unknown> }
  activeTargetId: string
  dragData?: object
  getActiveSession(): Promise<string>
  moveMouse(): Promise<{ tx: number; ty: number }>
  frames: { guard(): () => void; point(_target: string, x: number, y: number): Promise<{ x: number; y: number }> }
  realDrag(x1: number, y1: number, x2: number, y2: number, signal?: AbortSignal): Promise<boolean>
  pressMouse(x: number, y: number, signal?: AbortSignal, style?: { count?: number }): Promise<void>
}

function fixture(onMouse: (event: MouseEvent) => void = () => {}) {
  const Session = getBrowserSession().constructor as new () => Harness
  const session = new Session()
  const events: MouseEvent[] = []
  let changed = false
  session.activeTargetId = 'tab'
  session.client = {
    isOpen: true,
    async send(method, params) {
      assert.equal(method, 'Input.dispatchMouseEvent')
      events.push(params)
      onMouse(params)
      return {}
    },
  }
  session.getActiveSession = async () => 'top-session'
  session.moveMouse = async () => ({ tx: 10, ty: 20 })
  session.frames = {
    guard: () => () => { if (changed) throw new Error('frame_unreachable: document changed') },
    point: async (_target, x, y) => ({ x: x + 100, y: y + 200 }),
  }
  return { session, events, change: () => { changed = true } }
}

const drag = fixture(event => { if (event.type === 'mousePressed') drag.change() })
await assert.rejects(() => drag.session.realDrag(1, 2, 30, 40), /frame_unreachable/)
assert.deepEqual(drag.events.map(event => event.type), ['mousePressed', 'mouseReleased'])
assert.equal(drag.events.at(-1)?.buttons, 0)
console.log('  ok frame navigation interrupts a drag and releases the held pointer')

const aborted = new AbortController()
const click = fixture(event => { if (event.type === 'mousePressed') aborted.abort() })
await assert.rejects(() => click.session.pressMouse(1, 2, aborted.signal, { count: 2 }))
assert.deepEqual(click.events.map(event => event.type), ['mousePressed', 'mouseReleased'])
assert.equal(click.events.at(-1)?.buttons, 0)
console.log('  ok cancelled clicks release the pointer and never dispatch a second click')

/** A drag in a browser that takes it over at the first move, when `carries`. */
async function dragging(carries: boolean, signal?: AbortController): Promise<{ taken?: boolean; steps: string[]; moves: MouseEvent[] }> {
  const { session } = fixture()
  const steps: string[] = [], moves: MouseEvent[] = []
  session.client.send = async (method, params) => {
    const step = method === 'Input.setInterceptDrags' ? `take over ${params.enabled}` : params.type
    if (steps.at(-1) !== step) steps.push(step)
    if (step === 'mouseMoved') { moves.push(params); if (carries) session.dragData = { items: [] } }
    if (step === 'dragOver') signal?.abort()
    return {}
  }
  const taken = await session.realDrag(1, 2, 30, 40, signal?.signal).catch(() => undefined)
  return { taken, steps, moves }
}
const plain = await dragging(false), carried = await dragging(true), stopped = await dragging(true, new AbortController())
assert.deepEqual(plain.steps, ['mousePressed', 'take over true', 'mouseMoved', 'mouseReleased', 'take over false'])
assert.ok(plain.moves.every(move => move.button === 'left' && move.buttons === 1), 'sliders only follow moves that name the held button')
assert.deepEqual(carried.steps, ['mousePressed', 'take over true', 'mouseMoved', 'dragEnter', 'dragOver', 'drop', 'take over false'])
assert.deepEqual([plain.taken, carried.taken, carried.moves.length], [false, true, 1])
assert.deepEqual(stopped.steps.slice(-3), ['dragOver', 'dragCancel', 'take over false'], 'a cancelled drag drops nothing')
console.log('  ok a drag that the browser would carry itself goes on inside the page')

const keys = (spec: string): ParsedChord[] => {
  const got = parseKeySequence(spec)
  assert.ok(!('error' in got), `${spec}: ${JSON.stringify(got)}`)
  return got
}
const [letter, capital, sign, plus, chord] = ['i', 'I', '?', '+', 'Control++'].map(spec => keys(spec)[0]!)
assert.deepEqual(letter!.entry, { key: 'i', code: 'KeyI', vk: 73, text: 'i' })
assert.deepEqual([capital!.entry.code, capital!.entry.text, capital!.modifiers], ['KeyI', 'I', 8])
assert.deepEqual([sign!.entry.code, sign!.entry.text, sign!.modifiers], ['Slash', '?', 8])
assert.deepEqual([plus!.entry.key, plus!.entry.code, plus!.entry.text], ['+', 'Equal', '+'])
assert.deepEqual([chord!.entry.key, chord!.entry.text, chord!.modifiers & 2], ['+', undefined, 2])
assert.equal(keys('é')[0]!.entry.text, 'é', 'a letter without a key of its own is still typed')
console.log('  ok letters and signs are the physical keys that shortcuts listen to')

assert.deepEqual(keys('ArrowDown ArrowDown Enter').map(key => key.entry.key), ['ArrowDown', 'ArrowDown', 'Enter'])
assert.deepEqual(keys('Control + a Delete').map(key => [key.entry.key, key.modifiers]), [['a', 2], ['Delete', 0]])
assert.equal(keys(' ')[0]!.entry.code, 'Space')
assert.ok('error' in parseKeySequence('Tab Nonsense') && 'error' in parseKeySequence(''))
assert.equal(parseModifiers('Control+Shift'), 10)
assert.ok(typeof parseModifiers('Enter') !== 'number')
console.log('  ok several keys in one call, and only modifiers held during a click')

type KeyEvent = { type: string; key: string; autoRepeat?: boolean }
const Session = getBrowserSession().constructor as new () => {
  client: { isOpen: boolean; send(method: string, params: KeyEvent): Promise<unknown> }
  getActiveSession(): Promise<string>
  dispatchParsedKey(key: ParsedChord, holdMs?: number, signal?: AbortSignal): Promise<void>
}
const pressed: KeyEvent[] = []
const typist = new Session()
typist.getActiveSession = async () => 'top-session'
typist.client = { isOpen: true, async send(_method, params) { pressed.push(params); return {} } }
await typist.dispatchParsedKey(letter!, 700)
assert.deepEqual([pressed[0]!.type, pressed.at(-1)!.type], ['keyDown', 'keyUp'])
assert.ok(pressed.length > 3 && pressed.slice(1, -1).every(event => event.autoRepeat), 'a held key repeats')
pressed.length = 0
const stop = new AbortController()
const held = typist.dispatchParsedKey(letter!, 20_000, stop.signal)
setTimeout(() => stop.abort(), 30)
await held
assert.deepEqual(pressed.map(event => event.type), ['keyDown', 'keyUp'])
console.log('  ok a held key repeats, and a cancelled one is let go')

for (const [width, height] of [[1280, 900], [2560, 1300], [390, 844], [3840, 2160], [1280, 8000]] as const) {
  const scale = pictureScale(width, height, 0.66)
  assert.ok(scale <= 0.66 && Math.max(width, height) * scale <= 1_568, `${width}x${height}`)
  assert.ok(Math.ceil((width * scale) / 28) * Math.ceil((height * scale) / 28) <= 1_568, `${width}x${height}`)
}
console.log('  ok a picture is small enough that no provider shrinks it again')
console.log('7 passed, 0 failed')
