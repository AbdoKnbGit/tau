// Saved notes and earlier conversations, in the real program: what saving a note costs, what the next
// requests begin with, and what an open conversation learns of a note another one saves.
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openLab, pause, terminalTests, toolResults } from './helpers/cli-lab.mjs'

const note = (name, description, type = 'project') => `---\nname: ${name}\ndescription: ${description}\ntype: ${type}\n---\nThe ${name} note itself.\n`
const text = value => (typeof value === 'string' ? value : JSON.stringify(value))
const count = (value, phrase) => text(value).split(phrase).length - 1
const CHANGED = 'MEMORY.md was modified'
const ADDED = 'Its line in MEMORY.md was added automatically.'

const withoutMarkers = value => Array.isArray(value) ? value.map(withoutMarkers)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'cache_control').map(([key, inner]) => [key, withoutMarkers(inner)]))
    : value
const asBlocks = message => (typeof message.content === 'string' ? { ...message, content: [{ type: 'text', text: message.content }] } : message)
/** Every part of the prompt cache that `before` left is found again by `after`. */
function goesOnFrom(after, before) {
  assert.deepEqual(withoutMarkers(after.tools), withoutMarkers(before.tools))
  assert.deepEqual(withoutMarkers(after.system), withoutMarkers(before.system))
  assert.deepEqual(withoutMarkers(after.messages.slice(0, before.messages.length)).map(asBlocks), withoutMarkers(before.messages).map(asBlocks))
}

/** The last thing the user typed, while nothing has answered it yet. */
const asked = body => {
  const { role, content } = body.messages.at(-1)
  if (role !== 'user' || toolResults({ messages: body.messages.slice(-1) }).length) return ''
  return typeof content === 'string' ? content : content.map(block => block.text ?? '').join('\n')
}

async function memoryLab(script, options) {
  let answers = 0
  const lab = await openLab('notes', {
    ...options,
    reply: body => {
      const words = asked(body)
      for (const [word, calls] of Object.entries(script)) if (words.includes(word)) return calls()
      return `ANSWERED-${++answers}.`
    },
  })
  const folder = join(lab.config, 'projects', lab.project.replace(/[^a-zA-Z0-9]/g, '-'))
  const memory = join(folder, 'memory')
  mkdirSync(memory, { recursive: true })
  return Object.assign(lab, {
    folder, memory,
    /** What the next plain answer will be. */
    nextAnswer: () => `ANSWERED-${answers + 1}.`,
    list: () => readFileSync(join(memory, 'MEMORY.md'), 'utf8'),
    /** What another session does: a note and its line. */
    saveElsewhere(file, name, description, newline = '\n') {
      writeFileSync(join(memory, file), note(name, description))
      appendFileSync(join(memory, 'MEMORY.md'), `- [${name}](${file}) — ${description}${newline}`)
    },
  })
}

const cases = {
  async 'a note is saved in one step, and everything before it stays cached'(pty) {
    const lab = await memoryLab({
      'SAVE-TEA': () => [{ name: 'Write', input: { file_path: join(lab.memory, 'tea.md'), content: note('Tea', 'Green tea only, never black', 'user') } }],
      'EDIT-TEA': () => [{ name: 'Edit', input: { file_path: join(lab.memory, 'tea.md'), old_string: 'never black', new_string: 'never after six' } }],
    })
    try {
      lab.saveElsewhere('first.md', 'First', 'saved long ago')
      const before = '- [First](first.md) — saved long ago\n'
      assert.equal(lab.list(), before)
      const session = '11111111-2222-4333-8444-555555555555'
      let at = 0
      const run = await lab.print(['SAVE-TEA please', 'hello', 'EDIT-TEA please', 'bye'], ['--session-id', session])
      assert.equal(run.code, 0, run.stderr)
      const [first, saved, second, edit, edited, last] = lab.requests
      assert.equal(lab.requests.length, 6, 'one tool call for each change of a note')
      assert.match(text(first.messages), /- \[First\]\(first\.md\) — saved long ago/)
      assert.match(toolResults(saved).at(-1).text, /created successfully.*\n\nIts line in MEMORY\.md was added automatically\.$/s)
      assert.match(toolResults(edited).at(-1).text, /\n\nIts line in MEMORY\.md was updated automatically\./)
      assert.equal(lab.list(), `${before}- [Tea](tea.md) — Green tea only, never after six\n`)
      for (at = 1; at < 6; at++) goesOnFrom(lab.requests[at], lab.requests[at - 1])
      assert.equal(count(last.messages, CHANGED), 0, 'its own line is no news')

      // Opened again: the same beginning, and the new line told once at the end.
      lab.requests.length = 0
      await lab.print('again', ['--resume', session])
      await lab.print('and again', ['--continue'])
      const [again, andAgain] = lab.requests
      goesOnFrom(again, last)
      goesOnFrom(andAgain, again)
      assert.equal(count(andAgain.messages, '+- [Tea](tea.md) — Green tea only, never after six'), 1)
      assert.equal(count(andAgain.messages, CHANGED), 0)

      // A new conversation finds it in its list.
      lab.requests.length = 0
      await lab.print('new')
      assert.match(text(lab.requests[0].messages[0]), /- \[Tea\]\(tea\.md\) — Green tea only, never after six/)
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async 'a new conversation sees every note there is, and no other'(pty) {
    const lab = await memoryLab({})
    try {
      writeFileSync(join(lab.memory, 'unlisted.md'), note('Unlisted', 'saved by a program without a list'))
      await lab.print('no list yet')
      assert.match(text(lab.requests[0].messages[0]), /MEMORY\.md \(user's auto-memory.*- \[Unlisted\]\(unlisted\.md\) — saved by a program without a list/)
      assert.equal(existsSync(join(lab.memory, 'MEMORY.md')), false, 'reading writes nothing')

      lab.saveElsewhere('gone.md', 'Gone', 'deleted since')
      lab.saveElsewhere('kept.md', 'Kept', 'still there')
      rmSync(join(lab.memory, 'gone.md'))
      const file = lab.list()
      await lab.print('with a list')
      const front = text(lab.requests[1].messages[0])
      assert.match(front, /- \[Kept\]\(kept\.md\) — still there\\n- \[Unlisted\]/)
      assert.equal(count(front, 'gone.md'), 0)
      assert.equal(lab.list(), file, 'the file stays as it is')

      for (let i = 0; i < 300; i++) lab.saveElsewhere(`note-${i}.md`, `Number ${i}`, 'a description that is about as long as they usually are, or a bit longer than that')
      await lab.print('with many')
      const long = text(lab.requests[2].messages[0])
      for (let i = 0; i < 300; i++) assert.ok(long.includes(`(note-${i}.md)`), `note ${i} is on the list`)
      assert.match(long, /This list is long: \d+ older entries show only their title/)
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async 'without a window too, an open conversation is told of a note saved elsewhere, once'(pty) {
    const lab = await memoryLab({
      // The other session saves while this one is being answered.
      'FIRST-TURN': () => {
        lab.saveElsewhere('elsewhere.md', 'Elsewhere', 'from the other window')
        return 'Hello.'
      },
      'SAVE-OWN': () => [{ name: 'Write', input: { file_path: join(lab.memory, 'own.md'), content: note('Own', 'from this conversation') } }],
    })
    try {
      lab.saveElsewhere('first.md', 'First', 'saved long ago')
      await lab.print(['FIRST-TURN', 'two', 'SAVE-OWN', 'four', 'five'])
      const last = lab.requests.at(-1)
      assert.equal(count(lab.requests[1].messages, '[Elsewhere](elsewhere.md) — from the other window'), 1)
      for (let at = 1; at < lab.requests.length; at++) goesOnFrom(lab.requests[at], lab.requests[at - 1])
      assert.equal(count(last.messages, CHANGED), 1)
      assert.equal(count(last.messages, '[Elsewhere](elsewhere.md) — from the other window'), 1)
      assert.equal(count(last.messages, '[Own](own.md)'), 0, 'its own line is not told')
      assert.match(lab.list(), /Elsewhere.*\n- \[Own\]\(own\.md\) — from this conversation\n$/)
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async 'a window is told of a note saved in another one, also after /compact'(pty) {
    const lab = await memoryLab({
      'SAVE-OWN': () => [{ name: 'Write', input: { file_path: join(lab.memory, 'own.md'), content: note('Own', 'from this window') } }],
    })
    try {
      // A list that an editor on Windows saved.
      for (let i = 0; i < 20; i++) lab.saveElsewhere(`old-${i}.md`, `Old ${i}`, 'saved long ago', '\r\n')
      const terminal = await lab.terminal(pty)
      const say = async words => {
        const answer = lab.nextAnswer()
        await terminal.submit(words)
        await terminal.shows(new RegExp(answer.replace('.', '\\.')), 40_000)
        await pause(500)
        return lab.requests.at(-1)
      }
      const one = await say('one')
      assert.match(text(one.messages[0]), /- \[Old 3\]/)
      lab.saveElsewhere('second.md', 'Second', 'from the other window', '\r\n')
      const two = await say('two')
      goesOnFrom(two, one)
      assert.equal(count(two.messages, '[Second](second.md) — from the other window'), 1)
      assert.equal(count(two.messages, '[Old 3](old-3.md)'), 1, 'only what changed is told')
      const three = await say('three')
      goesOnFrom(three, two)
      assert.equal(count(three.messages, CHANGED), 1, 'told once')
      const own = await say('SAVE-OWN')
      assert.ok(toolResults(own).at(-1).text.endsWith(ADDED))
      const onward = await say('onward')
      goesOnFrom(onward, own)
      assert.equal(count(onward.messages, CHANGED), 1, 'its own line is no news')

      await terminal.submit('/compact')
      await terminal.shows(/Compacted|compacted/, 40_000)
      await pause(1000)
      const four = await say('four')
      assert.match(text(four.messages), /- \[Second\].*- \[Own\]/, 'the list is read anew')
      assert.equal(count(four.messages, CHANGED), 0)
      lab.saveElsewhere('third.md', 'Third', 'after the compaction', '\r\n')
      const five = await say('five')
      goesOnFrom(five, four)
      assert.equal(count(five.messages, '[Third](third.md) — after the compaction'), 1)
      assert.equal(count(five.messages, '[Old 3](old-3.md)'), 1)
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async 'a search of earlier conversations shows who said what when, and never itself'(pty) {
    const word = 'quokka' + '-plan-77'
    const search = (pattern, extra = {}) => () => [{ name: 'Grep', input: { pattern, path: lab.folder, ...extra } }]
    const lab = await memoryLab({
      'FIND-IT': search(word, { glob: '*.jsonl' }),
      'FIND-PLAIN': search(word),
      'FIND-NOTHING': search('never' + '-said-88'),
      'PRINT-IT': () => [{ name: 'Bash', input: { command: `echo "the tool printed ${word}"`, description: 'print' } }],
    })
    try {
      await lab.print([`We decided on the ${word}: ship on Friday, "no later", in C:\\work\\new.`, 'PRINT-IT'])
      lab.requests.length = 0
      const run = await lab.print(['FIND-IT', 'FIND-PLAIN', 'FIND-NOTHING', 'FIND-NOTHING'])
      assert.equal(run.code, 0, run.stderr)
      const results = toolResults(lab.requests.at(-1)).map(result => result.text)
      assert.equal(results.length, 4)
      const day = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
      assert.ok(results[0].startsWith(`Saved conversations (*.jsonl) in ${lab.folder}, newest first, tool output last:\n\n${day} `), results[0])
      assert.match(results[0], new RegExp(`user, [-0-9a-f]{36}\\.jsonl:\\d+\\nWe decided on the ${word}: ship on Friday, "no later", in C:\\\\work\\\\new\\.`))
      assert.match(results[0], new RegExp(`tool result, .*\\nthe tool printed ${word}`))
      assert.ok(results[0].indexOf('user, ') < results[0].indexOf('tool result, '))
      assert.ok(!/parentUuid|sessionId/.test(results[0]), 'nothing of the JSON')
      assert.equal(results[1], results[0], 'a second search does not find the first')
      for (const nothing of results.slice(2)) {
        assert.match(nothing, /: no match, not counting the messages you still see\. Conversations are deleted 30 days after their last use/)
      }
      assert.ok(results[0].length < 1500, `${results[0].length} characters`)
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },
}

await terminalTests(import.meta.url, cases)
