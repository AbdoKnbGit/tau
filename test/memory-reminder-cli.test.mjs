// The reminder to save a memory, in the real program: when it comes, that it is only ever added at the
// end, and where it has no place.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { openLab, pause, terminalTests, toolResults, write } from './helpers/cli-lab.mjs'

const text = value => (typeof value === 'string' ? value : JSON.stringify(value))
const REMINDER = 'since a memory was last saved'
const reminders = body => text(body.messages).split(REMINDER).length - 1

const withoutMarkers = value => Array.isArray(value) ? value.map(withoutMarkers)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'cache_control').map(([key, inner]) => [key, withoutMarkers(inner)]))
    : value
// The stand-in's calls all end in the same moment: opened again, their results can have another order.
const asBlocks = ({ content, ...message }) => ({
  ...message,
  content: typeof content === 'string' ? [{ type: 'text', text: content }]
    : content.every(block => block.type === 'tool_result') ? content.toSorted((a, b) => (a.tool_use_id < b.tool_use_id ? -1 : 1)) : content,
})
/** Every part of the prompt cache that `before` left is found again by `after`. */
function goesOnFrom(after, before) {
  assert.deepEqual(withoutMarkers(after.tools), withoutMarkers(before.tools))
  assert.deepEqual(withoutMarkers(after.system), withoutMarkers(before.system))
  assert.deepEqual(withoutMarkers(after.messages.slice(0, before.messages.length)).map(asBlocks), withoutMarkers(before.messages).map(asBlocks))
}

/** What the user typed last, while nothing has answered it yet. */
const asked = body => {
  const { role, content } = body.messages.at(-1)
  if (role !== 'user' || toolResults({ messages: body.messages.slice(-1) }).length) return ''
  return typeof content === 'string' ? content : content.at(-1).text ?? ''
}

/** "JOB n" makes the model call n tools, five at a time; "KEEP x" saves the memory x. */
async function reminderLab(options) {
  let answers = 0, left = 0
  const lab = await openLab('reminder', {
    ...options,
    reply: body => {
      const words = asked(body), [, job] = words.match(/JOB (\d+)/) ?? [], [, kept] = words.match(/KEEP (\w+)/) ?? []
      if (words.includes('create a detailed summary')) return '<summary>\nTHE-SUMMARY\n</summary>'
      if (kept) return [{ name: 'Write', input: { file_path: join(memory, `${kept}.md`), content: `---\nname: ${kept}\ndescription: about ${kept}\ntype: project\n---\n${kept}\n` } }]
      if (job) left = Number(job)
      const now = Math.min(5, left)
      left -= now
      return now ? Array.from({ length: now }, (_, at) => ({ name: 'Glob', input: { pattern: `*.${left + at}` } })) : `ANSWERED-${++answers}.`
    },
  })
  const memory = join(lab.config, 'projects', lab.project.replace(/[^a-zA-Z0-9]/g, '-'), 'memory')
  mkdirSync(memory, { recursive: true })
  const open = async (pty, settings) => {
    const terminal = await lab.terminal(pty, settings)
    return Object.assign(terminal, {
      /** Says it and waits for the answer; gives the requests it took. */
      async say(words) {
        const from = lab.requests.length, answer = new RegExp(`ANSWERED-${answers + 1}\\.`)
        await terminal.submit(words)
        await terminal.shows(answer, 60_000)
        await pause(500)
        const made = lab.requests.slice(from)
        for (const [at, request] of made.entries()) {
          const before = made[at - 1] ?? (words === '/compact' ? undefined : lab.requests[from - 1])
          if (before && !asked(before).includes('create a detailed summary')) goesOnFrom(request, before)
        }
        return made
      },
    })
  }
  return Object.assign(lab, { memory, open })
}

const cases = {
  async 'comes once after a big job, and more rarely while nothing is saved'(pty) {
    const lab = await reminderLab()
    try {
      const terminal = await lab.open(pty)
      const job = await terminal.say('JOB 20')
      assert.equal(job.length, 5)
      assert.equal(reminders(job.at(-1)), 0, 'not while the job ends')
      const [thanks] = await terminal.say('thanks')
      assert.equal(reminders(thanks), 1)
      // In the same message as what the user wrote, in words that only the model sees.
      const [reminder, typed] = thanks.messages.at(-1).content.map(block => block.text)
      assert.match(reminder, /^<system-reminder>\nMany tool calls have passed.*Do not mention this reminder\.\n<\/system-reminder>\n$/)
      assert.equal(typed, 'thanks')
      assert.ok(!terminal.screen().includes(REMINDER), terminal.screen())
      assert.equal(reminders((await terminal.say('JOB 35')).at(-1)), 1, 'not again')
      assert.equal(reminders((await terminal.say('JOB 5')).at(-1)), 1, 'nothing was saved: not so soon')
      assert.equal(reminders((await terminal.say('next')).at(-1)), 2)
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async 'starts anew after a saved memory, and counts on in a conversation opened again'(pty) {
    const lab = await reminderLab()
    try {
      const session = '11111111-2222-4333-8444-555555555557'
      const terminal = await lab.open(pty, { args: ['--session-id', session] })
      await terminal.say('JOB 20')
      assert.equal(reminders((await terminal.say('KEEP this')).at(-1)), 1)
      await terminal.say('JOB 19')
      const last = (await terminal.say('next')).at(-1)
      assert.equal(reminders(last), 1)
      await terminal.exit()

      const reopened = await lab.open(pty, { args: ['--resume', session] })
      const [first] = await reopened.say('JOB 1')
      goesOnFrom(first, last)
      assert.equal(reminders(first), 1)
      assert.equal(reminders((await reopened.say('next')).at(-1)), 2)
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async 'comes within a long job with the tool results, and counts on after /compact'(pty) {
    const lab = await reminderLab()
    try {
      const terminal = await lab.open(pty)
      const job = await terminal.say('JOB 70')
      assert.deepEqual(job.map(reminders), [...Array(12).fill(0), 1, 1, 1])
      assert.equal(toolResults({ messages: job[12].messages.slice(-1) }).length, 5, 'with the results')
      await terminal.submit('/compact')
      await terminal.shows(/Compacted|compacted/, 40_000)
      await pause(1000)
      // 10 calls before the summary, and one reminder that led to nothing: due at 40.
      await terminal.say('JOB 29')
      assert.equal(reminders((await terminal.say('JOB 1')).at(-1)), 0)
      assert.equal(reminders((await terminal.say('next')).at(-1)), 1)
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async 'does not come in a script'() {
    const lab = await reminderLab()
    try {
      await lab.print(['JOB 65', 'next'])
      assert.deepEqual(lab.requests.map(reminders), Array(15).fill(0))
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },
}

// Where a memory must not be written, or the instructions for one are missing.
for (const [title, args, settings = {}] of [
  ['in a plan', ['--permission-mode', 'plan']],
  ['with memory switched off', [], { autoMemoryEnabled: false }],
  ['with other instructions', ['--system-prompt', 'Be brief.']],
  ['in a window of an agent', ['--agent', 'helper']],
]) {
  cases[`does not come ${title}`] = async pty => {
    const lab = await reminderLab({ settings })
    try {
      write(join(lab.project, '.claude/agents/helper.md'), '---\nname: helper\ndescription: helps\n---\nYou help.\n')
      const terminal = await lab.open(pty, { args })
      await terminal.say('JOB 20')
      await terminal.say('next')
      assert.deepEqual(lab.requests.map(reminders), Array(6).fill(0))
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  }
}

await terminalTests(import.meta.url, cases)
