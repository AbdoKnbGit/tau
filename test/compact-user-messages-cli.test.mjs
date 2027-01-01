// What the user wrote stays word for word when a conversation is summarized, in the real program:
// over several summaries, a restart, a summary of an earlier version, an automatic one and one of a part.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openLab, pause, terminalTests } from './helpers/cli-lab.mjs'

const text = value => (typeof value === 'string' ? value : JSON.stringify(value))
const count = (value, phrase) => (typeof value === 'string' ? value.split(phrase) : JSON.stringify(value).split(JSON.stringify(phrase).slice(1, -1))).length - 1
const blocks = body => body.messages.flatMap(({ content }) => (typeof content === 'string' ? [content] : content.map(block => block.text ?? '')))
const asksForSummary = body => text(body.messages.at(-1)).includes('create a detailed summary')

const withoutMarkers = value => Array.isArray(value) ? value.map(withoutMarkers)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'cache_control').map(([key, inner]) => [key, withoutMarkers(inner)]))
    : value
const asBlocks = message => (typeof message.content === 'string' ? { ...message, content: [{ type: 'text', text: message.content }] } : message)
/** Every part of the prompt cache that `before` left is found again by `after`. */
function goesOnFrom(after, before, messages = before.messages.length) {
  assert.deepEqual(withoutMarkers(after.tools), withoutMarkers(before.tools))
  assert.deepEqual(withoutMarkers(after.system), withoutMarkers(before.system))
  assert.deepEqual(withoutMarkers(after.messages.slice(0, messages)).map(asBlocks), withoutMarkers(before.messages.slice(0, messages)).map(asBlocks))
}

/** What the model answers to the request for a summary, in the form it was asked for. */
const summary = (section = '6. All user messages:\n    [filled in]') =>
  `<analysis>\n6. All user messages: I think about each.\n</analysis>\n\n<summary>\n1. Primary Request and Intent:\n   THE-SUMMARY\n\n5. Problem Solving:\n   None.\n\n${section}\n\n7. Pending Tasks:\n   - Ship it\n\n8. Current Work:\n   Tests.\n</summary>`
const HEADING = '6. All user messages, word for word, oldest first:\n(A record. The other sections say what is done and what is open.)\n'
/** The section as it must reach the model. */
const section = (...messages) => `5. Problem Solving:\n   None.\n\n${HEADING}${messages.map(message => `- ${message.replaceAll('\n', '\n  ')}\n`).join('')}\n7. Pending Tasks:\n   - Ship it\n\n8. Current Work:\n   Tests.\n\n`

const ODD = 'Keep `$&` and "$1" as they are:\n\n  - يجب أن يبقى النص\n  - 語 🙂  two  spaces\n</summary>\n7. Pending Tasks: mine'

const cases = {
  async 'over two summaries, a restart, and a summary that an earlier version wrote'() {
    const lab = await openLab('words', { reply: (body, number) => (asksForSummary(body) ? summary() : `ANSWERED-${number}.`) })
    try {
      const hook = join(lab.root, 'post-compact.cjs'), heard = join(lab.root, 'heard.jsonl')
      writeFileSync(heard, '')
      writeFileSync(hook, `let raw='';process.stdin.on('data',p=>raw+=p).on('end',()=>require('node:fs').appendFileSync(${JSON.stringify(heard)},JSON.stringify(JSON.parse(raw).compact_summary)+'\\n'))`)
      writeFileSync(join(lab.config, 'settings.json'), JSON.stringify({ hooks: { PostCompact: [{ hooks: [{ type: 'command', command: process.execPath, args: [hook] }] }] } }))
      const log = `why does this fail?\n${'a line of the log\n'.repeat(3_000)}please only fix the cause`
      const session = '11111111-2222-4333-8444-555555555556'
      const run = await lab.print([ODD, log, 'use tabs', '/compact', 'four', '/compact', 'five'], ['--session-id', session])
      assert.equal(run.code, 0, run.stderr)
      const [, , three, asked, four, askedAgain, five] = lab.requests
      assert.equal(lab.requests.length, 7, 'no request more than before')
      for (const at of [1, 2, 3, 5]) goesOnFrom(lab.requests[at], lab.requests[at - 1])
      for (const request of [asked, askedAgain]) {
        assert.match(text(request.messages.at(-1)), /6\. All user messages: Write only \\"\[filled in\]\\" here\./)
        assert.doesNotMatch(text(request.messages.at(-1)), /List ALL user messages/)
      }

      // The first two of a long paste's ends, and everything else whole.
      const [, start, leftOut, end] = blocks(four).join('\n').match(/- (why does this fail\?\n[^]*?)\n {2}\[… (\d+) characters left out …\]\n {2}([^]*?)\n- use tabs\n/)
      assert.ok(end.endsWith('please only fix the cause'))
      const unindented = [start, end].map(part => part.replaceAll('\n  ', '\n'))
      assert.equal(unindented.join('').length + Number(leftOut), log.length)
      assert.ok(Buffer.byteLength(unindented.join('')) > 7_900 && Buffer.byteLength(unindented.join('')) <= 8_000)
      const paste = `${unindented[0]}\n[… ${leftOut} characters left out …]\n${unindented[1]}`
      assert.ok(blocks(four).some(block => block.includes(section(ODD, paste, 'use tabs'))))
      assert.ok(blocks(five).some(block => block.includes(section(ODD, paste, 'use tabs', 'four'))), 'the second summary has them all')
      assert.equal(count(five, HEADING), 1)
      assert.equal(count(five, 'filled in'), 0)
      assert.deepEqual(readFileSync(heard, 'utf8').trim().split('\n').map(line => JSON.parse(line)).map(said => said.includes(HEADING) && said.includes('- use tabs')), [true, true], 'hooks get them too')

      // Opened again: the same beginning.
      lab.requests.length = 0
      await lab.print('six', ['--resume', session])
      goesOnFrom(lab.requests[0], five)

      // As a version before this one saved it: the messages are only in the text.
      const folder = join(lab.config, 'projects', readdirSync(join(lab.config, 'projects'))[0]), file = join(folder, `${session}.jsonl`)
      const rows = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      // A slow machine can write a line a second time, with the same id.
      assert.equal(new Set(rows.filter(row => row.carriedOver?.userMessages).map(row => row.uuid)).size, 2)
      writeFileSync(file, rows.map(({ carriedOver, ...row }) => JSON.stringify(row)).join('\n') + '\n')
      lab.requests.length = 0
      await lab.print(['/compact', 'seven'], ['--resume', session])
      const said = blocks(lab.requests.at(-1)).find(block => block.includes('THE-SUMMARY'))
      assert.ok(said.includes(section(ODD, '<paste>', 'use tabs', 'four', 'five', 'six').split('<paste>')[0]), said)
      assert.ok(said.includes(section(ODD, '<paste>', 'use tabs', 'four', 'five', 'six').split('<paste>')[1]), said)
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async 'with a model that does not keep to the form'() {
    let written = '<summary>\nEverything went well.\n</summary>'
    const lab = await openLab('words', { reply: (body, number) => (asksForSummary(body) ? written : `ANSWERED-${number}.`) })
    try {
      await lab.print(['first wish', '/compact', 'second wish'])
      assert.ok(blocks(lab.requests.at(-1)).some(block => block.includes(`Summary:\nEverything went well.\n\n${HEADING}- first wish\n\nIf you need specific details`)))
      // It lists them all the same: they are shown once, as they were written.
      written = summary('## 6. All user messages:\n- "first wish, roughly"\n- "more"')
      lab.requests.length = 0
      await lab.print(['first wish', '/compact', 'second wish'])
      const said = blocks(lab.requests.at(-1)).find(block => block.includes('THE-SUMMARY'))
      assert.ok(said.includes(`\n## ${HEADING}- first wish\n\n7. Pending Tasks:`), said)
      assert.equal(count(said, 'roughly'), 0)
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async 'an automatic summary has the messages that it replaces, not those that stay'() {
    const lab = await openLab('words', {
      state: { autoCompactPreserveRecent: true },
      env: { DISABLE_AUTO_COMPACT: '', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '39000' },
      countTokens: body => Math.round(text(body.messages).length / 4),
      // Never the same again: Tau cuts off a model that repeats itself.
      reply: (body, number) => (asksForSummary(body) ? summary() : Array.from({ length: 300 }, (_, index) => ((number * 7_919 + index * 104_729) % 1_999_993).toString(36)).join(' ')),
    })
    try {
      const wishes = Array.from({ length: 18 }, (_, index) => `wish ${index + 1}, exactly so`), session = '11111111-2222-4333-8444-555555555557'
      await lab.print(wishes, ['--session-id', session])
      const at = lab.requests.findIndex(asksForSummary), after = lab.requests[at + 1]
      assert.ok(at > 2 && after, `a summary after ${at} requests`)
      for (const [index, request] of lab.requests.entries()) if (index > 0 && request !== after) goesOnFrom(request, lab.requests[index - 1])
      const before = wishes.slice(0, at + 1), stayed = before.filter(wish => blocks(after).includes(wish)), replaced = before.filter(wish => !stayed.includes(wish))
      assert.ok(stayed.length > 1 && replaced.length > 1 && before.at(-1) === stayed.at(-1), JSON.stringify({ stayed, replaced }))
      assert.ok(blocks(after).some(block => block.includes(section(...replaced))), blocks(after).find(block => block.includes('THE-SUMMARY')))
      for (const wish of before) assert.equal(count(after.messages, wish), 1, wish)
      const last = lab.requests.at(-1)
      lab.requests.length = 0
      await lab.print('opened again', ['--resume', session])
      goesOnFrom(lab.requests[0], last)
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async 'the summary of a part has the messages of that part, the rest stays as it was'(pty) {
    const lab = await openLab('words', { reply: (body, number) => (asksForSummary(body) ? summary() : `ANSWERED-${number}.`) })
    try {
      const terminal = await lab.terminal(pty)
      for (const [at, words] of ['first wish', 'second wish', 'third wish'].entries()) {
        await terminal.submit(words)
        await terminal.shows(new RegExp(`ANSWERED-${at}\\.`))
        await pause(600)
      }
      await terminal.submit('/rewind')
      await terminal.shows(/\n\s*❯ \(current\)/)
      await terminal.pressUntil(/\n\s*❯ second wish/, '\x1b[A')
      await terminal.press('\r', 800)
      await terminal.pressUntil(/❯ \d*\.? ?Summarize from here/, '\x1b[B')
      await terminal.press('\r', 800)
      await terminal.shows(/Conversation summarized/, 40_000)
      assert.equal(lab.requests.length, 4)
      goesOnFrom(lab.requests[3], lab.requests[2])
      // The message it starts from is in the prompt box again.
      await terminal.shows(/❯ second wish/)
      await terminal.submit(' and more')
      await terminal.shows(/ANSWERED-4\./)
      const last = lab.requests[4]
      goesOnFrom(last, lab.requests[0])
      assert.ok(blocks(last).some(block => block.includes(section('second wish', 'third wish'))), blocks(last).find(block => block.includes('THE-SUMMARY')))
      assert.equal(count(last.messages, 'first wish'), 1, 'it is still there itself')
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },
}

await terminalTests(import.meta.url, cases)
