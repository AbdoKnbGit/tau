// A machine that fell behind reads several keys at once, and a reply of the
// terminal can come between them. Handled one after the other, each goes by
// what the last one changed. Tested on the real App, fed raw terminal bytes.
// Run `node build.mjs` first.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { after, test } from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import React, { useEffect, useLayoutEffect, useState } from 'react'
import { loadBuiltRuntime, mount } from './helpers/ink-built-runtime.mjs'

const configDir = mkdtempSync(join(tmpdir(), 'tau-typed-keys-'))
process.env.CLAUDE_CONFIG_DIR = configDir
after(() => rmSync(configDir, { recursive: true, force: true }))
const r = await loadBuiltRuntime({
  paths: ['src/ink/ink.tsx', 'src/ink/hooks/use-input.ts', 'src/ink/hooks/use-stdin.ts', 'src/components/BaseTextInput.tsx', 'src/hooks/useTextInput.ts', 'src/hooks/useSearchInput.ts',
    'src/components/CustomSelect/select.tsx'],
  exports: ['Ink', 'Box', 'Text', 'Select', 'useInput: use_input_default', 'useStdin: use_stdin_default', 'BaseTextInput', 'useTextInput', 'useSearchInput'],
})
const h = React.createElement
const DOWN = '\x1b[B', ESCAPE = '\x1b[27u', REPLY = '\x1b[?61;6c'
const until = async check => {
  for (const end = Date.now() + 5000; !check() && Date.now() < end;) await pause(5)
}
const letters = count => Array.from({ length: count }, (_, i) => String.fromCharCode(97 + i % 26)).join('')

/** Long enough for a question to have been seen; the App's own timers have run. */
const isSeen = async () => {
  await pause(300)
  await new Promise(setImmediate)
}

/** The App showing `element`, and `feed` for what the terminal sends. */
async function show(element, stdin = new PassThrough()) {
  const stdout = Object.assign(new Writable({ write: (_, __, done) => done() }), { isTTY: true, columns: 80, rows: 24 })
  let isListening = false
  Object.assign(stdin, { isTTY: true, setRawMode: isRaw => { isListening ||= isRaw }, ref: () => stdin, unref: () => stdin })
  const ink = new r.Ink({ stdin, stdout, stderr: stdout, patchConsole: false, exitOnCtrlC: false })
  ink.render(element)
  await until(() => isListening)
  await pause(30)
  return {
    /** Each piece is one read, the next one following before anything else runs. */
    async feed(...pieces) {
      for (const piece of pieces) {
        stdin.write(piece)
        for (let tick = 0; tick < 4; tick++) await new Promise(process.nextTick)
      }
      await pause(30)
    },
    close() {
      stdout.isTTY = false
      ink.unmount()
      stdin.destroy()
    },
  }
}

/** Like the prompt box: a key goes by the text drawn last, and an effect looks
 * up what to suggest for that text. */
function Prompt({ state }) {
  const [text, setText] = useState('')
  const [list, setList] = useState('')
  useEffect(() => setList(`list for ${text}`), [text])
  Object.assign(state, { text, list })
  r.useInput((input, key) => {
    if (key.return) (state.entered ??= []).push({ text, list })
    else if (input) setText(text + input)
  })
  return h(r.Text, null, text)
}

test('letters with terminal replies between them all arrive, past the number of drawings React allows in a row', async () => {
  const state = {}, app = await show(h(Prompt, { state }))
  try {
    await app.feed([...letters(120)].join(REPLY))
    assert.equal(state.text, letters(120))
    assert.equal(state.list, `list for ${letters(120)}`)
  } finally { app.close() }
})

test('a second read right behind the first finds the first one drawn, suggestions and all', async () => {
  const state = {}, app = await show(h(Prompt, { state }))
  try {
    await app.feed('/l' + REPLY, 'ab', '\r')
    assert.deepEqual(state.entered, [{ text: '/lab', list: 'list for /lab' }])
  } finally { app.close() }
})

test('Enter takes the option the arrows before it went to, and counts each time it is pressed', async () => {
  const chosen = []
  function Menu() {
    const [at, setAt] = useState(1)
    r.useInput((_, key) => {
      if (key.downArrow) setAt(Math.min(4, at + 1))
      if (key.return) chosen.push(at)
    })
    return h(r.Text, null, String(at))
  }
  const app = await show(h(Menu))
  try {
    await app.feed(DOWN + DOWN + DOWN + '\r')
    assert.deepEqual(chosen, [4])
    await app.feed('\r\r')
    assert.deepEqual(chosen, [4, 4, 4])
  } finally { app.close() }
})

test('a key read right after a screen was drawn goes to that screen', async () => {
  const stdin = new PassThrough(), heard = []
  let open
  function Second() {
    r.useInput(() => heard.push('second'))
    // Slow to draw, so that its effects wait for the next turn, and pressed at once.
    useLayoutEffect(() => {
      stdin.write('\r')
      for (const end = performance.now() + 30; performance.now() < end;);
    }, [])
    return h(r.Text, null, 'second')
  }
  function Screens() {
    const [isOpen, setIsOpen] = useState(false)
    open = () => setIsOpen(true)
    r.useInput(() => heard.push('first'), { isActive: !isOpen })
    return isOpen ? h(Second) : h(r.Text, null, 'first')
  }
  const app = await show(h(Screens), stdin)
  try {
    open()
    await until(() => heard.length)
    assert.deepEqual(heard, ['second'])
  } finally { app.close() }
})

test('a list stays where the last key took it when its parent hands an older place back', async () => {
  const told = [], options = ['a', 'b', 'c', 'd', 'e', 'f'].map(value => ({ label: `row ${value}`, value }))
  let handBack
  function Parent() {
    const [kept, setKept] = useState('none')
    handBack = setKept
    return h(r.Box, { flexDirection: 'column' }, h(r.Text, null, `kept ${kept}`),
      h(r.Select, { options, visibleOptionCount: 6, defaultFocusValue: kept, onFocus: value => told.push(value) }))
  }
  const screen = await mount(r, h(Parent))
  const place = async kept => {
    handBack(kept)
    await screen.waitFor(new RegExp(`kept ${kept}`))
    await pause(50)
    return /[❯>] .*row (\w)/.exec(screen.frame())?.[1]
  }
  try {
    for (let i = 0; i < 3; i++) await screen.press(DOWN)
    assert.deepEqual(told, ['a', 'b', 'c', 'd'])
    for (const value of ['a', 'c', 'd']) assert.equal(await place(value), 'd', `after ${value} came back`)
    // A place the list never told of is a request to go there.
    assert.equal(await place('f'), 'f')
  } finally { screen.close() }
})

test('a text field takes a typed piece apart, and leaves pasted text whole', async t => {
  let text, sent
  function Field() {
    const [value, onChange] = useState('')
    const [offset, onOffsetChange] = useState(0)
    const inputState = r.useTextInput({
      value, onChange, externalOffset: offset, onOffsetChange, columns: 60, multiline: true, focus: true,
      onSubmit: line => { sent.push(line); onChange(''); onOffsetChange(0) },
      cursorChar: ' ', invert: string => string, themeText: string => string,
    })
    text = value
    return h(r.BaseTextInput, { inputState, focus: true, showCursor: true, terminalFocus: true, value, onPaste: pasted => onChange(`[${pasted}]`) })
  }
  for (const [keys, box, submitted = []] of [
    ['abc\x7fd', 'abd'],
    ['abc\x7f\x7fd', 'ad'],
    ['abc\x15def', 'def'],
    ['hello\r', '', ['hello']],
    ['hello\r\r', '', ['hello', '']],
    ['hello\x7f\r\r', '', ['hell', '']],
    ['hello\x7f\r', '', ['hell']],
    ['word\\\r', 'word\n'],
    ['one\rtwo', 'one\ntwo'],
    ['one\rtwo\r', 'one\ntwo'],
    ['a\tb', 'a\tb'],
    ['\x1b[200~ab\x7fc\r\x1b[201~', '[ab\x7fc\r]'],
    [`${letters(900)}\x7f\r`, `[${letters(900)}\x7f\r]`],
  ])
    await t.test(JSON.stringify(keys.length > 40 ? `${keys.length} characters` : keys).replaceAll('\x7f', '\\x7f'), async () => {
      sent = []
      const app = await show(h(r.AppStoreContext.Provider, { value: r.createStore(r.getDefaultAppState()) }, h(Field)))
      try {
        await app.feed(keys)
        await until(() => text === box) // what is pasted waits for more of it
        assert.deepEqual({ text, sent }, { text: box, sent: submitted })
      } finally { app.close() }
    })
})

test('a search box takes a typed piece apart too, and each Backspace of one held down counts', async () => {
  let query, exits = 0
  function Search() {
    ({ query } = r.useSearchInput({ isActive: true, onExit: () => { exits++ } }))
    return h(r.Text, null, query)
  }
  const app = await show(h(Search))
  try {
    for (const [keys, box, left] of [['abx\x7fcd', 'abcd', 0], ['\x7f\x7f', 'ab', 0], ['\x1b[200~x\x7fy\x1b[201~', 'abx\x7fy', 0], ['\x15z\r', 'z', 1]]) {
      await app.feed(keys)
      assert.deepEqual({ query, exits }, { query: box, exits: left })
    }
  } finally { app.close() }
})

/** Questions one after the other, as the permission queue shows them. */
function Questions({ answers, onShown }) {
  const [at, setAt] = useState(1)
  const { internal_ignoreEarlyKeys } = r.useStdin()
  useLayoutEffect(internal_ignoreEarlyKeys, [at])
  useLayoutEffect(() => onShown?.(at), [at])
  r.useInput((_, key) => {
    if (!key.return && !key.escape) return
    answers.push(`${at} ${key.return ? 'yes' : 'no'}`)
    setAt(at + 1)
  })
  return h(r.Text, null, `question ${at}`)
}

test('what was typed before a question showed does not answer it, except to say no', async () => {
  const answers = [], stdin = new PassThrough()
  stdin.write('\r')
  const app = await show(h(Questions, { answers }), stdin)
  try {
    assert.deepEqual(answers, [], 'that was before the first one')
    await isSeen()
    await app.feed('\r' + REPLY + '\r', DOWN, '\r', ESCAPE)
    assert.deepEqual(answers, ['1 yes', '2 no'])
    await isSeen()
    await app.feed('\r')
    assert.deepEqual(answers, ['1 yes', '2 no', '3 yes'])
  } finally { app.close() }
})

test('a key typed while the machine stood still does not answer the question that came up before', async () => {
  // A socket keeps what comes in until the event loop turns again, as a terminal does.
  const server = createServer()
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const terminal = connect(server.address().port, '127.0.0.1')
  const stdin = await new Promise(done => server.once('connection', done))
  const answers = []
  const onShown = at => {
    if (at !== 2) return
    terminal.write('\r')
    for (const end = performance.now() + 400; performance.now() < end;);
  }
  const app = await show(h(Questions, { answers, onShown }), stdin)
  try {
    await isSeen()
    terminal.write('\r')
    await until(() => answers.length)
    await isSeen()
    assert.deepEqual(answers, ['1 yes'])
    terminal.write('\r')
    await until(() => answers.length > 1)
    assert.deepEqual(answers, ['1 yes', '2 yes'])
  } finally {
    app.close()
    terminal.destroy()
    server.close()
  }
})
