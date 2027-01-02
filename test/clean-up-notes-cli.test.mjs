// `/memory clean` and `/memory undo` in the real program: nothing changes without a yes, all of it can be
// taken back, and the conversation goes on from what the provider has cached.
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ESCAPE, openLab, terminalTests } from './helpers/cli-lab.mjs'

const RIGHT = '\x1b[C', DOWN = '\x1b[B'
const note = (name, body) => `---\nname: ${name}\ndescription: About ${name}\ntype: project\n---\n\n${body}\n`
const PROPOSED = `Here is what can go.
<join notes="1, 2">
---
name: Both clicks
description: What both tries found
---
Chrome stops drawing a covered page.
</join>
<remove note="3">Its branch is gone.</remove>
<remove note="4">The code says the same.</remove>`

const text = value => JSON.stringify(value)
const withoutMarkers = value => Array.isArray(value) ? value.map(withoutMarkers)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'cache_control').map(([key, inner]) => [key, withoutMarkers(inner)]))
    : value
const asBlocks = message => (typeof message.content === 'string' ? { ...message, content: [{ type: 'text', text: message.content }] } : message)
/** What of the prompt cache `before` left is found again by `after`; returns what is new. */
function goesOnFrom(after, before) {
  assert.deepEqual(withoutMarkers(after.tools), withoutMarkers(before.tools))
  assert.deepEqual(withoutMarkers(after.system), withoutMarkers(before.system))
  const messages = withoutMarkers(after.messages).map(asBlocks)
  const earlier = withoutMarkers(before.messages).map(asBlocks)
  assert.deepEqual(messages.slice(0, earlier.length), earlier)
  return text(messages.slice(earlier.length))
}

/** Five notes, and a model that answers the clean-up's questions with `propose`. */
async function notesLab(propose = () => PROPOSED, env = {}, settings = {}) {
  const questions = []
  const lab = await openLab('clean up', {
    env,
    settings,
    reply: (_, number) => `ANSWERED-${number}.`,
    aside(body) {
      if (!text(body.system).includes('You tidy the notes')) return '{"title":"Lab","name":"lab"}'
      questions.push(body)
      return propose(body)
    },
  })
  const memory = join(lab.config, 'projects', lab.project.replace(/[^a-zA-Z0-9]/g, '-'), 'memory')
  mkdirSync(memory, { recursive: true })
  const names = ['click-one', 'click-two', 'old-branch', 'said-twice', 'stays']
  names.forEach((name, i) => {
    const path = join(memory, `${name}.md`)
    writeFileSync(path, note(name, Array.from({ length: 60 }, (_, line) => `${name}, line ${line + 1}`).join('\n')))
    utimesSync(path, new Date(), new Date(Date.UTC(2026, 0, 1 + i)))
  })
  writeFileSync(join(memory, 'MEMORY.md'), names.map(name => `- [${name}](${name}.md) — About ${name}\n`).join(''))
  return Object.assign(lab, {
    questions,
    files: () => readdirSync(memory).sort(),
    list: () => readFileSync(join(memory, 'MEMORY.md'), 'utf8'),
    /** All of the folder: names, contents and ages. */
    folder: () => readdirSync(memory).sort().map(file =>
      [file, readFileSync(join(memory, file), 'utf8'), file === 'MEMORY.md' ? 0 : Math.round(statSync(join(memory, file)).mtimeMs)]),
  })
}

/** Enter on `question`, and what shows then. One Enter more would answer the next question, or
 * get into what is typed next. */
async function enter(terminal, question, pattern) {
  // A slow machine draws a question in pieces.
  await terminal.shows(new RegExp(question))
  await terminal.pressUntil(new RegExp(`^(?![^]*${question})`), '\r')
  await terminal.shows(pattern)
}

const cases = {
  async 'every change is shown before it is made, and the conversation stays cached'(pty) {
    const lab = await notesLab()
    try {
      const before = lab.folder()
      const terminal = await lab.terminal(pty)
      await terminal.submit('hello')
      await terminal.shows(/ANSWERED-0/)
      await terminal.submit('/memory clean')
      await terminal.shows(/There are 5 notes, and their list is 3% full\. Sonnet 4\.6 looks/)
      assert.equal(lab.questions.length, 0, 'nothing is asked before the start')
      await enter(terminal, 'Look for changes', /Change 1 of 3/)
      assert.equal(lab.questions.length, 1)
      assert.match(text(lab.questions[0].messages), /<note number=\\"5\\" kind=\\"project\\" changed=\\"2026-01-05\\">/)

      await terminal.shows(/Join 2 notes into one: .* become .*click-one\.md, click-two\.md.*New note: both-clicks\.md.*Chrome stops drawing a covered page\./)
      await terminal.pressUntil(/Old note 1 of 2: click-one\.md, page 1 of \d/, '\t')
      assert.match(terminal.screen(), /click-one, line 1\b/)
      await terminal.pressUntil(/Old note 1 of 2: click-one\.md, page 2 of \d/, RIGHT)
      assert.doesNotMatch(terminal.screen(), /click-one, line 1\b/)
      assert.deepEqual(lab.folder(), before, 'nothing is changed yet')

      // Yes, no, yes. Each screen shows its own change alone.
      await terminal.pressUntil(/Change 2 of 3/, '\r')
      await terminal.shows(/Remove 1 note \(.*\): Its branch is gone\..*Note: old-branch\.md/)
      assert.doesNotMatch(terminal.screen(), /click-one/)
      await terminal.pressUntil(/❯ 2\. No, keep it/, DOWN)
      await terminal.pressUntil(/Change 3 of 3/, '\r')
      await terminal.shows(/❯ 1\. Yes, remove it/)
      assert.deepEqual(lab.folder(), before, 'nothing is changed before the last answer')
      await enter(terminal, 'Change 3 of 3', /Joined 2 notes into 1 and removed 1 note\./)
      assert.deepEqual(lab.files(), ['MEMORY.md', 'both-clicks.md', 'old-branch.md', 'stays.md'])
      assert.equal(lab.list(), '- [Both clicks](both-clicks.md) — What both tries found\n- [old-branch](old-branch.md) — About old-branch\n- [stays](stays.md) — About stays\n')

      await terminal.submit('go on')
      await terminal.shows(/ANSWERED-1/)
      const told = goesOnFrom(lab.requests[1], lab.requests[0])
      assert.match(told, /both-clicks\.md takes the place of click-one\.md, click-two\.md.*removed: said-twice\.md/)
      assert.doesNotMatch(told, /MEMORY\.md was modified/, 'its own change is no news')

      await terminal.submit('/memory undo')
      await terminal.shows(/3 notes are back as before, 1 joined note is gone again\./)
      assert.deepEqual(lab.folder(), before)
      await terminal.submit('and on')
      await terminal.shows(/ANSWERED-2/)
      const undone = goesOnFrom(lab.requests[2], lab.requests[1])
      assert.match(undone, /There again: .*Gone: both-clicks\.md/)
      assert.doesNotMatch(undone, /MEMORY\.md was modified/)
      await terminal.submit('/memory undo')
      await terminal.shows(/There is no clean-up of notes to take back\./)
      assert.deepEqual(lab.failures, [])
      await terminal.exit()
    } finally {
      await lab.close()
    }
  },

  async 'a note that holds in all projects moves to their list, and comes back'(pty) {
    const lab = await notesLab(() => '<general note="5">Answer in short sentences.</general>', {}, { learnAcrossProjects: 'on' })
    const learned = join(lab.config, 'rules', 'learned.md')
    try {
      const before = lab.folder()
      const terminal = await lab.terminal(pty)
      await terminal.submit('hello')
      await terminal.shows(/ANSWERED-0/)
      await terminal.submit('/memory clean')
      await terminal.shows(/that it can join into one, move to what holds in all your projects, or remove\./)
      await enter(terminal, 'Look for changes', /Move 1 note \(.*\) to what holds in all your projects: Answer in short sentences\..*Note: stays\.md/)
      assert.match(text(lab.questions[0].system), /The list is still empty\./)
      await enter(terminal, 'Yes, move it', /Moved 1 note to what holds in all your projects\..*\/memory undo takes this back\./)
      assert.deepEqual(lab.files(), ['MEMORY.md', 'click-one.md', 'click-two.md', 'old-branch.md', 'said-twice.md'])
      assert.match(readFileSync(learned, 'utf8'), /^- Answer in short sentences\. \(\d{4}-\d\d-\d\d\)\n$/)

      await terminal.submit('go on')
      await terminal.shows(/ANSWERED-1/)
      const told = goesOnFrom(lab.requests[1], lab.requests[0])
      assert.match(told, /learned\.md now and no longer in stays\.md: Answer in short sentences\./)
      assert.doesNotMatch(told, /was modified/, 'its own changes are no news')
      await terminal.submit('/memory undo')
      await terminal.shows(/1 note is back as before\./)
      assert.deepEqual(lab.folder(), before)
      assert.equal(readFileSync(learned, 'utf8'), '')
      await terminal.submit('and on')
      await terminal.shows(/ANSWERED-2/)
      const undone = goesOnFrom(lab.requests[2], lab.requests[1])
      assert.match(undone, /There again: stays\.md.*learned\.md from these notes is no longer there/)
      assert.doesNotMatch(undone, /was modified/)
      assert.deepEqual(lab.failures, [])
      await terminal.exit()
    } finally {
      await lab.close()
    }
  },

  async 'escape changes nothing, at any time'(pty) {
    let isWaiting = false
    const lab = await notesLab(() => (isWaiting ? new Promise(() => {}) : PROPOSED))
    try {
      const before = lab.folder()
      const terminal = await lab.terminal(pty, { columns: 80, rows: 24 })
      // From the menu, and before anything is asked.
      await terminal.submit('/memory')
      await terminal.pressUntil(/❯ \d\. Clean up old notes/, DOWN)
      // Once: the row gets its tick before the notes are read, and a second Enter would answer the question.
      await terminal.press('\r')
      await terminal.shows(/Look for changes/)
      await terminal.press(ESCAPE, 600)
      await terminal.shows(/Nothing was changed\./)
      assert.equal(lab.questions.length, 0)

      // After a yes it asks once more.
      await terminal.submit('/memory clean')
      await terminal.shows(/Look for changes/)
      await enter(terminal, 'Look for changes', /Change 1 of 3/)
      await terminal.pressUntil(/Change 2 of 3/, '\r')
      await terminal.press(ESCAPE, 600)
      await terminal.shows(/You said yes to 1 change so far\./)
      await terminal.press(ESCAPE, 600)
      await terminal.hides(/You said yes/)
      assert.deepEqual(lab.folder(), before)

      // While the model thinks.
      isWaiting = true
      await terminal.submit('/memory clean')
      await terminal.shows(/Look for changes/)
      await enter(terminal, 'Look for changes', /Reading the notes: 0 of 1 part done/)
      await terminal.press(ESCAPE, 600)
      await terminal.hides(/Reading the notes/)
      await terminal.submit('hello')
      await terminal.shows(/ANSWERED-0/)
      assert.deepEqual(lab.folder(), before)
      assert.doesNotMatch(text(lab.requests[0].messages), /takes the place of/)
      await terminal.exit()
    } finally {
      await lab.close()
    }
  },

  async 'it says when there is nothing to change, and why it could not look'(pty) {
    let hasModel = true
    const lab = await notesLab(() => {
      if (hasModel) return 'I would leave all of them. <none/>'
      throw new Error('the model is away')
    }, { CLAUDE_CODE_MAX_RETRIES: '0' })
    try {
      const before = lab.folder()
      const terminal = await lab.terminal(pty)
      await terminal.submit('/memory clean')
      await terminal.shows(/Look for changes/)
      await enter(terminal, 'Look for changes', /Nothing was changed: the notes are fine as they are\./)
      hasModel = false
      await terminal.submit('/memory clean')
      await terminal.shows(/Look for changes/)
      await enter(terminal, 'Look for changes', /Nothing was changed\. Not all notes could be checked: .*the model is away/)
      assert.deepEqual(lab.folder(), before)
      await terminal.exit()
    } finally {
      await lab.close()
    }
  },
}

await terminalTests(import.meta.url, cases)
