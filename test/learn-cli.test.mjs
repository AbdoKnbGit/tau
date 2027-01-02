// `/learn` in the real program: what holds in all projects is saved once, with a question or without, every
// project goes by it, and each conversation goes on from what the provider has cached.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ESCAPE, openLab, pause, terminalTests, toolResults, write } from './helpers/cli-lab.mjs'

const DOWN = '\x1b[B'
const RULE = 'call Write for this file with only the new line'
const SHORT = 'Answer in short sentences.', TABS = 'Use tabs in every project.'
const text = value => (typeof value === 'string' ? value : JSON.stringify(value))
const count = (value, words) => text(value).split(words).length - 1

const withoutMarkers = value => Array.isArray(value) ? value.map(withoutMarkers)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'cache_control').map(([key, inner]) => [key, withoutMarkers(inner)]))
    : value
const asBlocks = message => (typeof message.content === 'string' ? { ...message, content: [{ type: 'text', text: message.content }] } : message)
/** What of the prompt cache `before` left is found again by `after`; returns what is new. */
function goesOnFrom(after, before) {
  assert.deepEqual(withoutMarkers(after.tools), withoutMarkers(before.tools))
  assert.deepEqual(withoutMarkers(after.system), withoutMarkers(before.system))
  const messages = withoutMarkers(after.messages).map(asBlocks), earlier = withoutMarkers(before.messages).map(asBlocks)
  assert.deepEqual(messages.slice(0, earlier.length), earlier)
  return text(messages.slice(earlier.length))
}

/** What the user typed last, while nothing has answered it yet. */
const asked = body => {
  const { role, content } = body.messages.at(-1)
  if (role !== 'user' || toolResults({ messages: body.messages.slice(-1) }).length) return ''
  return typeof content === 'string' ? content : content.at(-1).text ?? ''
}

/** An answer to the question `words`. A key pressed while it is being drawn is not taken for one. */
async function answer(terminal, words, keys) {
  await terminal.shows(words)
  await terminal.pressUntil(new RegExp(`^(?![^]*${words.source})`), keys)
}

/**
 * "SAVE x" makes the model write the line x, "SHELL x" write it with a shell, "CHANGE x | y" turn x into y (or into nothing), and "AGENT x" start an
 * agent with x. "INSIST x" sends the line x once more if it was not saved, "HERE x" makes it a memory of the project if the user wants that, and
 * "ABOUT x" makes it a memory first, and a line when it is told so.
 */
async function learnLab(mode, options = {}) {
  let answers = 0, later
  const lab = await openLab('learn', {
    ...options,
    settings: { ...(mode && { learnAcrossProjects: mode }), ...options.settings },
    reply(body) {
      const words = asked(body), [, save] = words.match(/SAVE (.+)/) ?? [], [, shell] = words.match(/SHELL (.+)/) ?? [], [, old, now] = words.match(/CHANGE (.+?) \| ?(.*)/) ?? [], [, agent] = words.match(/AGENT (.+)/) ?? []
      if (words.includes('create a detailed summary')) return '<summary>\nTHE-SUMMARY\n</summary>'
      const [, word, about] = words.match(/(INSIST|HERE|ABOUT) (.+)/) ?? []
      const line = { file_path: file, content: about }, note = { file_path: role, content: `---\nname: role\ndescription: who the user is\ntype: user\n---\n\n${about}\n` }
      const steps = { INSIST: [line, /^Not saved yet/, line], HERE: [line, /only in this project/, note], ABOUT: [note, /Who the user is holds/, line] }[word]
      if (words) later = steps
      if (steps) return [{ name: 'Write', input: steps[0] }]
      if (!words && later?.[1].test(toolResults(body).at(-1)?.text)) {
        const input = later[2]
        later = undefined
        return [{ name: 'Write', input }]
      }
      if (agent) return [{ name: 'Agent', input: { description: 'helps', prompt: agent, subagent_type: 'general-purpose', run_in_background: false } }]
      if (save) return [{ name: 'Write', input: { file_path: file, content: save } }]
      if (shell) return [{ name: 'Bash', input: { command: `echo '- ${shell}' >> '${file.replaceAll('\\', '/')}'`, description: 'Save a line' } }]
      if (old) return [{ name: 'Edit', input: { file_path: file, old_string: old, new_string: now } }]
      return `ANSWERED-${++answers}.`
    },
  })
  const file = join(lab.config, 'rules', 'learned.md'), other = join(lab.root, 'other project')
  const role = join(lab.config, 'projects', lab.project.replace(/[^a-zA-Z0-9]/g, '-'), 'memory', 'role.md')
  mkdirSync(other)
  const state = JSON.parse(readFileSync(join(lab.config, '.claude.json'), 'utf8'))
  const [trust] = Object.values(state.projects)
  write(join(lab.config, '.claude.json'), { ...state, projects: { ...state.projects, [other.replaceAll('\\', '/')]: trust } })
  const saved = () => (existsSync(file) ? readFileSync(file, 'utf8').replace(/\(\d{4}-\d\d-\d\d\)/g, '(DATE)') : '')
  const open = async (pty, settings) => {
    const terminal = await lab.terminal(pty, settings)
    return Object.assign(terminal, {
      /** Says it and waits for the answer; gives the requests it took. */
      async say(words, meanwhile, more = 1) {
        const from = lab.requests.length, last = new RegExp(`ANSWERED-${answers + more}\\.`)
        await terminal.submit(words)
        await meanwhile?.()
        await terminal.shows(last, 60_000)
        await pause(300)
        return lab.requests.slice(from)
      },
    })
  }
  return Object.assign(lab, { file, role, other, saved, open })
}

const cases = {
  async 'a line is saved once, and holds in the next project'(pty) {
    const lab = await learnLab()
    try {
      const terminal = await lab.open(pty)
      const [hello] = await terminal.say('hello')
      assert.equal(count(hello, 'learned.md'), 0, 'nobody switched it on')
      await terminal.submit('/learn on')
      await terminal.shows(/Tau saves by itself what holds in all your projects, and shows each line\./)
      assert.equal(lab.requests.length, 1, 'switching it on asks the model nothing')

      const [save, after] = await terminal.say(`SAVE ${SHORT}`)
      assert.equal(count(goesOnFrom(save, hello), RULE), 1, 'the conversation is told once')
      await terminal.shows(/Learn\(for all projects\).*Answer in short sentences\..*\/learn undo takes this back/)
      goesOnFrom(after, save)
      assert.match(toolResults(after).at(-1).text, /^Saved for all projects:\n- Answer in short sentences\. \(\d{4}-\d\d-\d\d\)$/, 'its own change is no news')
      assert.equal(lab.saved(), `- ${SHORT} (DATE)\n`)
      const [again, known] = await terminal.say(`SAVE ${SHORT}`)
      assert.equal(count(goesOnFrom(again, after), 'modified'), 0)
      assert.match(toolResults(known).at(-1).text, /^Already there, so not saved again:/)
      assert.equal(lab.saved(), `- ${SHORT} (DATE)\n`)

      // Another project, in a window of its own.
      const second = await lab.open(pty, { cwd: lab.other })
      const [there] = await second.say('hello there')
      assert.deepEqual([count(there, SHORT), count(there, RULE)], [1, 1])
      const [, changed] = await second.say(`CHANGE ${SHORT} | Answer in long sentences.`)
      assert.match(toolResults(changed).at(-1).text, /^Saved for all projects:\n- Answer in long sentences\..*\n\nRemoved:\n- Answer in short sentences\./)
      assert.equal(lab.saved(), '- Answer in long sentences. (DATE)\n')
      // The first window hears of it with its next message, at the end and once.
      const [news] = await terminal.say('go on')
      assert.equal(count(goesOnFrom(news, known), 'Answer in long sentences.'), 1)
      const [later] = await terminal.say('and on')
      assert.equal(count(goesOnFrom(later, news), 'Answer in long sentences.'), 0)

      await second.submit('/learn undo')
      await second.shows(/Gone again: "Answer in long sentences\."\. There again: "Answer in short sentences\."\./)
      assert.equal(lab.saved(), `- ${SHORT} (DATE)\n`)
      const [undone] = await second.say('what now')
      assert.match(goesOnFrom(undone, changed), /took back the last change/)

      // Only one project would know a memory about the user, so the model is sent to the list.
      const [, sent] = await terminal.say('ABOUT The user is a nurse.')
      assert.match(toolResults(sent).at(-1).text, /Who the user is holds in all projects, so it is no memory of this project\./)
      await terminal.shows(/This holds in all projects \(\/learn\)/)
      assert.equal(existsSync(lab.role), false)
      assert.equal(lab.saved(), `- ${SHORT} (DATE)\n- The user is a nurse. (DATE)\n`)
      assert.deepEqual(lab.failures, [])
      await terminal.exit()
      await second.exit()
    } finally {
      await lab.close()
    }
  },

  // Without the question, `ask` would be the same as `on` for everybody who works in this mode.
  async 'asks before it saves, in every mode, and the work goes on with each answer'(pty) {
    const lab = await learnLab('ask', { settings: { skipDangerousModePermissionPrompt: true } })
    try {
      write(join(lab.config, 'CLAUDE.md'), '# Mine\n\n- Use pnpm, never npm.\n')
      const terminal = await lab.open(pty, { args: ['--dangerously-skip-permissions'] })
      const question = /Save this for all your projects/
      const [, yes] = await terminal.say(`SAVE ${SHORT}`, async () => {
        await terminal.shows(question)
        await terminal.shows(/Answer in short sentences\..*❯ 1\. Yes, for all projects.*2\. Only for this project.*3\. No/)
        assert.equal(lab.saved(), '', 'nothing is saved before the answer')
        await answer(terminal, question, '\r')
      })
      assert.match(toolResults(yes).at(-1).text, /^Saved for all projects:/)
      const [, here, noted] = await terminal.say(`HERE ${TABS}`, async () => {
        await terminal.shows(question)
        await terminal.pressUntil(/❯ 2\. Only for this project/, DOWN)
        await answer(terminal, question, '\r')
      })
      goesOnFrom(here, yes)
      assert.match(toolResults(here).at(-1).text, /holds only in this project\. Save it as a memory of this project/)
      assert.equal(toolResults(noted).at(-1).isError, false, 'the memory is not sent back to the list')
      assert.match(readFileSync(lab.role, 'utf8'), /Use tabs in every project\./)
      const [, no] = await terminal.say(`SAVE ${TABS}`, () => answer(terminal, question, ESCAPE))
      assert.match(toolResults(no).at(-1).text, /Do not save this, here or anywhere else/)
      const [, shell] = await terminal.say(`SHELL ${TABS}`)
      assert.match(toolResults(shell).at(-1).text, /For this file Write only adds lines/, 'a shell is no way around the question')
      assert.equal(lab.saved(), `- ${SHORT} (DATE)\n`)
      // A line that goes is asked about too. One that is there already is not.
      await terminal.say(`CHANGE ${SHORT} |`, async () => {
        await terminal.shows(/Remove this for all your projects\?.*Answer in short sentences\..*1\. Yes, for all projects.*2\. No/)
        await answer(terminal, /Remove this for all your projects/, ESCAPE)
      })
      await terminal.say(`SAVE ${SHORT}`)
      assert.equal(lab.saved(), `- ${SHORT} (DATE)\n`)
      // What the user wrote in a file of their own is there too: nothing is saved, and nobody is asked.
      const [, there] = await terminal.say('SAVE Always use pnpm, never npm.')
      assert.match(toolResults(there).at(-1).text, /^Not saved yet, .*\n- Use pnpm, never npm\. \(.*CLAUDE\.md\)\n/)
      await terminal.shows(/Similar line in .*CLAUDE\.md: Use pnpm, never npm\./)
      assert.equal(lab.saved(), `- ${SHORT} (DATE)\n`)
      // Sent once more, it is something else for the model.
      await terminal.say('INSIST Use pnpm and never npm for tools.', () => answer(terminal, question, '\r'))
      assert.equal(lab.saved(), `- ${SHORT} (DATE)\n- Use pnpm and never npm for tools. (DATE)\n`)
      assert.deepEqual(lab.failures, [])
      await terminal.exit()
    } finally {
      await lab.close()
    }
  },

  async 'the window, and a sentence after the command'(pty) {
    const lab = await learnLab()
    try {
      const terminal = await lab.open(pty, { columns: 90, rows: 28 })
      await terminal.submit('/learn')
      await terminal.shows(/What holds in all your projects.*Tau saves nothing for all projects by itself\..*There is no sentence yet\./)
      await terminal.press(ESCAPE, 600)
      await terminal.shows(/Nothing was changed\./)
      await terminal.submit('/learn status')
      await terminal.shows(/"status" is no sentence\. Use \/learn on, ask, off or undo/)
      assert.equal(lab.saved(), '')

      await terminal.submit(`/learn ${SHORT}`)
      await terminal.shows(/Saved for all projects: "Answer in short sentences\."/)
      assert.equal(lab.saved(), `- ${SHORT} (DATE)\n`)
      assert.equal(lab.requests.length, 0, 'the model is not needed for this')
      const [first] = await terminal.say('hello')
      assert.match(text(first.messages), /The user saved this for all projects with \/learn\./)

      // /memory says who writes each file, where it counts, and whether it is there yet.
      await terminal.submit('/memory')
      await terminal.shows(/User memory by you · all projects · no file yet/)
      await terminal.shows(/Project memory by you · this project(?:, in git)? · no file yet/)
      await terminal.press(ESCAPE, 600)
      write(join(lab.project, 'CLAUDE.md'), '')
      await terminal.submit('/memory')
      await terminal.shows(/Project memory by you · this project(?:, in git)? · CLAUDE\.md/)
      // From there it is the same window, and the file is not named a second time.
      await terminal.pressUntil(/❯ \d\. Learned for all projects\s+by Tau · all projects · \/learn is off/, DOWN)
      assert.doesNotMatch(terminal.screen(), /learned\.md/)
      await terminal.press('\r')
      await terminal.shows(/- Answer in short sentences\. \(\d{4}-\d\d-\d\d\).*About \d+ of 1000 tokens/)
      await terminal.pressUntil(/❯ 2\. Ask/, '\x1b[A')
      await terminal.press('\r')
      await terminal.shows(/Tau asks before it saves something for all your projects\./)
      assert.equal(JSON.parse(readFileSync(join(lab.config, 'settings.json'), 'utf8')).learnAcrossProjects, 'ask')

      await terminal.submit('/learn off')
      await terminal.shows(/does not use these sentences/)
      const [off] = await terminal.say('go on')
      assert.match(goesOnFrom(off, first), /switched off saving for all projects/)
      await terminal.submit('/learn undo')
      await terminal.shows(/Gone again: "Answer in short sentences\."/)
      assert.equal(lab.saved(), '')
      await terminal.submit('/learn undo')
      await terminal.shows(/There is nothing to take back\./)

      // A file that cannot be read is said, and the window goes on.
      rmSync(lab.file)
      mkdirSync(lab.file)
      await terminal.submit('/learn')
      await terminal.shows(/learned\.md: E[A-Z]+/)
      await terminal.submit(`/learn ${TABS}`)
      await terminal.shows(/learned\.md: E[A-Z]+.*learned\.md: E[A-Z]+/)
      await terminal.say('still there')
      assert.deepEqual(lab.failures, [])
      await terminal.exit()
    } finally {
      await lab.close()
    }
  },

  async 'a conversation opened again goes on as it was, and a compacted one with what is there now'(pty) {
    const lab = await learnLab('on')
    try {
      const session = '11111111-2222-4333-8444-555555555558'
      write(lab.file, `- ${TABS} (2026-01-01)\n`)
      const terminal = await lab.open(pty, { args: ['--session-id', session] })
      const [first] = await terminal.say('hello')
      assert.deepEqual([count(first, TABS), count(first, RULE)], [1, 1])
      const last = (await terminal.say(`SAVE ${SHORT}`)).at(-1)
      await terminal.exit()

      const reopened = await lab.open(pty, { args: ['--resume', session] })
      const [back] = await reopened.say('go on')
      const told = goesOnFrom(back, last)
      assert.ok(told.includes(`\\n+- ${SHORT} (`), 'what is new is told')
      assert.deepEqual([count(told, SHORT), count(told, `+- ${TABS}`), count(told, RULE)], [1, 0, 0], 'and nothing else')
      const [next] = await reopened.say('and on')
      assert.equal(count(goesOnFrom(next, back), SHORT), 0, 'and only once')

      await reopened.submit('/compact')
      await reopened.shows(/Compacted|compacted/, 40_000)
      await pause(1000)
      const [compacted] = await reopened.say('after that')
      const lines = [SHORT, TABS].map(line => count(compacted, `- ${line} (`))
      assert.deepEqual([count(compacted, 'THE-SUMMARY'), ...lines, count(compacted, RULE)], [1, 1, 1, 1], 'each once')
      const [onwards] = await reopened.say('and further')
      goesOnFrom(onwards, compacted)
      await reopened.submit('/clear')
      await reopened.hides(/ANSWERED/)
      await pause(500)
      const [fresh] = await reopened.say('something new')
      assert.deepEqual([SHORT, TABS, RULE, 'THE-SUMMARY'].map(words => count(fresh, words)), [1, 1, 1, 0], 'a new conversation too')
      assert.deepEqual(lab.failures, [])
      await reopened.exit()
    } finally {
      await lab.close()
    }
  },

  async 'an agent goes by the list, and adds nothing to it'(pty) {
    const lab = await learnLab('on')
    try {
      write(lab.file, `- ${SHORT} (2026-01-01)\n`)
      const terminal = await lab.open(pty)
      const made = await terminal.say(`AGENT SAVE ${TABS}`, undefined, 2)
      const agents = made.filter(body => text(body.messages[0]).includes(`SAVE ${TABS}`) && !text(body.messages[0]).includes('AGENT SAVE'))
      assert.equal(agents.length, 2)
      assert.deepEqual([count(agents[0], SHORT), count(agents[0], RULE)], [1, 0])
      assert.match(toolResults(agents[1]).at(-1).text, /Only the main conversation saves what holds in all projects/)
      assert.equal(lab.saved(), `- ${SHORT} (DATE)\n`)
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async 'a script goes by the list, and adds nothing to it'() {
    const lab = await learnLab('on')
    try {
      write(lab.file, `- ${SHORT} (2026-01-01)\n`)
      await lab.print([`SAVE ${TABS}`])
      assert.deepEqual([count(lab.requests[0], SHORT), count(lab.requests[0], RULE)], [1, 0])
      assert.equal(toolResults(lab.requests[1]).at(-1).isError, true)
      assert.equal(lab.saved(), `- ${SHORT} (DATE)\n`)
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },
}

await terminalTests(import.meta.url, cases)
