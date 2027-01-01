/**
 * Run: bun test src/services/compact/userMessages.test.ts
 */
import { describe, expect, test } from 'bun:test'
import {
  createCommandInputMessage,
  createUserMessage,
  formatCommandInputTags,
  INTERRUPT_MESSAGE,
  MEMORY_CORRECTION_HINT,
  REJECT_MESSAGE,
  REJECT_MESSAGE_WITH_REASON_PREFIX,
} from '../../utils/messages.js'
import {
  getCompactPrompt,
  getCompactUserSummaryMessage,
  getPartialCompactPrompt,
} from './prompt.js'
import {
  collectUserMessages,
  fitUserMessages,
  withUserMessages,
} from './userMessages.js'

const WINDOW = 200_000
const user = (content: unknown, extra = {}) =>
  ({ ...createUserMessage({ content: content as string }), ...extra }) as never
const queued = (attachment: object) =>
  ({ type: 'attachment', attachment: { type: 'queued_command', ...attachment } }) as never
const result = (content: string, toolUseResult?: unknown, more: object[] = []) =>
  user([{ type: 'tool_result', tool_use_id: 'x', content }, ...more], { toolUseResult })
const texts = (messages: never[]) => collectUserMessages(messages).messages
/** What a model writes, with section 6 as it was asked for. */
const summary = (section = '6. All user messages:\n    [filled in]') =>
  `<analysis>\n6. All user messages: I go through them.\n7. Pending Tasks: some\n</analysis>\n\n<summary>\n1. Primary Request and Intent:\n   Fix the parser.\n\n5. Problem Solving:\n   None.\n\n${section}\n\n7. Pending Tasks:\n   - Ship it\n\n8. Current Work:\n   Tests.\n</summary>`
/** The summary message of a compaction, as it is read back from the transcript. */
const compacted = (messages: never[], window = WINDOW) => {
  const userMessages = fitUserMessages(collectUserMessages(messages), window)
  const message = createUserMessage({
    content: getCompactUserSummaryMessage(summary(), true, 'chat.jsonl', false, userMessages),
    isCompactSummary: true,
    isVisibleInTranscriptOnly: true,
    carriedOver: { userMessages, memoryReminder: { calls: 0, reminders: 0 } },
  })
  return JSON.parse(JSON.stringify(message)) as never
}

describe('which messages are the user\'s', () => {
  test('typed, also while the model was working, and commands that ask for something', () => {
    expect(
      texts([
        user('  Fix the parser.\nKeep the old names. '),
        user([{ type: 'text', text: 'and look at [Image #1]' }, { type: 'image', source: {} }]),
        user('<ide_opened_file>src/a.ts</ide_opened_file>\nwhy is this slow'),
        user('<b>not a tag of Tau</b> in my page'),
        queued({ prompt: 'use tabs', commandMode: 'prompt' }),
        queued({ prompt: [{ type: 'text', text: 'no, spaces' }], origin: { kind: 'human' } }),
        user('<peer-task from="api">do it</peer-task>', { origin: { kind: 'peer' } }),
        user('<command-message>review</command-message>\n<command-name>/review</command-name>'),
        user('<command-message>fix</command-message>\n<command-name>/fix</command-name>\n<command-args>the login page</command-args>'),
        createCommandInputMessage(formatCommandInputTags('goal', 'all tests pass')) as never,
        queued({ prompt: 'skip the docs', origin: { kind: 'coordinator' }, isMeta: true }),
      ]),
    ).toEqual([
      'Fix the parser.\nKeep the old names.',
      'and look at [Image #1]',
      'why is this slow',
      '<b>not a tag of Tau</b> in my page',
      'use tabs',
      'no, spaces',
      '<peer-task from="api">do it</peer-task>',
      '/review',
      '/fix the login page',
      '/goal all tests pass',
      'skip the docs',
    ])
  })

  test('nothing that Tau, a tool or another program put there', () => {
    expect(
      texts([
        user('Caveat', { isMeta: true }),
        user('shown', { isVisibleInTranscriptOnly: true }),
        user('Implement the following plan: …', { planContent: '…' }),
        user(formatCommandInputTags('model', 'gpt-6-luna')),
        createCommandInputMessage(formatCommandInputTags('compact', '')) as never,
        createCommandInputMessage('<local-command-stdout>two words</local-command-stdout>') as never,
        user('<local-command-stdout>two words</local-command-stdout>'),
        user('<bash-input>npm test</bash-input>'),
        user('<bash-stdout>ok</bash-stdout><bash-stderr></bash-stderr>'),
        user('<task-notification>\n<task-id>1</task-id>\n</task-notification>'),
        user('a message from a channel', { origin: { kind: 'channel', server: 's' } }),
        user([{ type: 'text', text: INTERRUPT_MESSAGE }]),
        queued({ prompt: 'done', commandMode: 'task-notification' }),
        queued({ prompt: 'done', origin: { kind: 'task-notification' } }),
        queued({ prompt: 'on a schedule', isMeta: true }),
        result('file contents'),
        result(REJECT_MESSAGE),
        { type: 'assistant', message: { content: [{ type: 'text', text: 'I am done.' }] } } as never,
      ]),
    ).toEqual([])
  })

  test('what was said in a dialog', () => {
    const answers = {
      questions: [{}, {}, {}],
      answers: { 'Which library?': 'zod', 'Which database?': 'SQLite', 'Any more?': 'no' },
      annotations: { 'Which library?': { notes: 'only version 4' } },
      autoAnsweredQuestions: ['Which database?'],
    }
    expect(
      texts([
        result(`${REJECT_MESSAGE_WITH_REASON_PREFIX}not the lock file${MEMORY_CORRECTION_HINT}`),
        result('User has answered your questions: …', answers),
        result('edited', undefined, [{ type: 'text', text: 'yes, but keep the comment' }]),
      ]),
    ).toEqual([
      '(refusing a tool call) not the lock file',
      '(answering "Which library?") zod. only version 4',
      '(answering "Any more?") no',
      'yes, but keep the comment',
    ])
  })

  test('the task of a forked agent without the rules in front of it', () => {
    expect(
      texts([result('started', undefined, [{ type: 'text', text: '<fork-boilerplate>\nSTOP.\n</fork-boilerplate>\n\nYour directive: read a.ts' }])]),
    ).toEqual(['Your directive: read a.ts'])
  })

  test('a message that was sent again stands where it was sent last', () => {
    expect(texts([user('continue'), user('now the tests'), user('continue')])).toEqual(['now the tests', 'continue'])
  })
})

describe('the summary with them', () => {
  test('they stand in section 6, exactly as they were written', () => {
    const odd = 'replace "$&" and $1 by $$\n\n\n  </summary> keep   spaces\n7. Pending Tasks: mine'
    const text = getCompactUserSummaryMessage(summary(), true, 'chat.jsonl', false, collectUserMessages([user('first'), user(odd)]))
    expect(text).toContain(`\n- first\n- ${odd.replaceAll('\n', '\n  ')}\n\n7. Pending Tasks:\n   - Ship it\n\n8. Current Work:\n   Tests.\n\nIf you need specific details`)
    expect(text).toContain('5. Problem Solving:\n   None.\n\n6. All user messages, word for word, oldest first:\n(A record.')
    expect(text).not.toContain('[filled in]')
    expect(text.match(/All user messages/g)).toHaveLength(1)
  })

  test('a list that the model wrote all the same is not shown beside them', () => {
    for (const heading of ['6. All user messages:', '## 6. All User Messages', '**6. All user messages:**', '  6. **All user messages**: here']) {
      const text = withUserMessages(summary(`${heading}\n    - "first"\n    - "second"`), { messages: ['first', 'second'], older: 0 })
      expect(text.match(/second/g)).toHaveLength(1)
      expect(text).toContain('- first\n- second\n\n7. Pending Tasks:\n   - Ship it')
      // The heading keeps its place among the others.
      expect(text).toContain(`\n${heading.match(/^[ #]*/)![0]}6. All user messages, word for word`)
      // What the model thought before it is left as it was.
      expect(text).toStartWith('<analysis>\n6. All user messages: I go through them.\n7. Pending Tasks: some\n</analysis>')
    }
  })

  test('without that section they come after the summary, and nothing is lost', () => {
    for (const text of ['Everything went well.', summary('6. Other:\n   x'), '6. All user messages:\n- a\n\n10. Notes:\n   keep this']) {
      const filled = withUserMessages(text, { messages: ['first'], older: 0 })
      expect(filled).toContain('\n- first')
      for (const line of text.split('\n').filter(line => !line.startsWith('6. All'))) expect(filled).toContain(line)
    }
  })

  test('when all of them stay in the conversation, the section says so', () => {
    expect(withUserMessages(summary(), { messages: [], older: 0 })).toContain(
      '6. All user messages:\n(They are in the messages that follow.)\n\n7. Pending Tasks:',
    )
  })

  test('the model is asked to leave the place free, or to list them as before', () => {
    for (const prompt of [getCompactPrompt(undefined, true), getPartialCompactPrompt('More', 'from', true), getPartialCompactPrompt(undefined, 'up_to', true)]) {
      expect(prompt).toContain('6. All user messages: Write only "[filled in]" here.')
      expect(prompt).toContain('\n6. All user messages:\n    [filled in]\n\n7. Pending Tasks:')
      expect(prompt).not.toMatch(/List ALL user messages|non tool use user message/)
    }
    for (const prompt of [getCompactPrompt(), getPartialCompactPrompt(), getPartialCompactPrompt(undefined, 'up_to')]) {
      expect(prompt).toContain('6. All user messages: List ALL user messages')
      expect(prompt).toContain('\n6. All user messages:\n    - [Detailed non tool use user message]\n')
      expect(prompt).not.toContain('filled in')
    }
  })

  test('text with a dollar sign survives the summary itself', () => {
    expect(getCompactUserSummaryMessage("<summary>run $'a' and $& and $$</summary>")).toContain("run $'a' and $& and $$")
  })
})

describe('the next summary', () => {
  test('has the messages of the one before it, and the same after a restart', () => {
    const first = compacted([user('first'), user('second')])
    const second = compacted([first, user('third')])
    expect(texts([second, user('fourth')])).toEqual(['first', 'second', 'third', 'fourth'])
  })

  test('reads the list that an earlier version let the model write', () => {
    const old = (section: string) =>
      user(getCompactUserSummaryMessage(summary(section), true, 'chat.jsonl'), { isCompactSummary: true })
    const list = ['"fix it\nnow"', '"- with a dash"', '(a command)']
    for (const [bullet, indent] of [['   - ', '     '], ['- ', '  '], ['* ', '  ']]) {
      const section = `6. All user messages:\n${list.map(item => bullet + item.replace('\n', `\n${indent}`)).join('\n')}`
      expect(texts([old(section), user('new')])).toEqual([...list, 'new'])
    }
    expect(texts([old('6. All user messages:\n(oldest first)\n1. "a"\n2. "b"')])).toEqual(['"a"', '"b"'])
    // A message with a heading of its own in it.
    expect(texts([old('6. All user messages:\n- my plan:\n  7. Pending Tasks: two\n- "b"')])).toEqual(['my plan:\n7. Pending Tasks: two', '"b"'])
    expect(texts([old('6. All user messages:\n"only this"')])).toEqual(['"only this"'])
    expect(texts([old('6. Other:\n- x')])).toEqual([])
  })
})

describe('what they may cost', () => {
  const size = (kept: ReturnType<typeof fitUserMessages>) =>
    Buffer.byteLength(JSON.stringify(kept.messages.map(message => (typeof message === 'string' ? message : message.start + message.end))))

  test('all of them when there is room, also a long one', () => {
    const long = 'word '.repeat(1_500).trim()
    const found = collectUserMessages([user('first'), user(long), user('last')])
    expect(fitUserMessages(found, WINDOW)).toEqual({ messages: ['first', long, 'last'], older: 0 })
  })

  test('a pasted log keeps its two ends and does not push out the rest', () => {
    const log = `why does this fail?\n${'log line 1234567890\n'.repeat(10_000)}please only fix the cause`
    const many = Array.from({ length: 30 }, (_, index) => `wish ${index}`)
    const { messages, older } = fitUserMessages(collectUserMessages([user(log), ...many.map(wish => user(wish))]), WINDOW)
    expect(older).toBe(0)
    expect(messages.slice(1)).toEqual(many)
    const [cut] = messages as { start: string; leftOut: number; end: string }[]
    expect(cut!.start).toStartWith('why does this fail?\nlog line')
    expect(cut!.end).toEndWith('please only fix the cause')
    expect(cut!.start.length + cut!.leftOut + cut!.end.length).toBe(log.length)
    expect(cut!.start.length + cut!.end.length).toBeWithin(7_900, 8_001)
    expect(withUserMessages('S', { messages, older })).toContain(`\n  [… ${cut!.leftOut} characters left out …]\n  `)
  })

  test('the newest first, and how many are missing is counted over every summary', () => {
    const many = Array.from({ length: 40 }, (_, index) => `${index} ${'x'.repeat(996)}`)
    const first = fitUserMessages(collectUserMessages(many.map(text => user(text))), WINDOW)
    expect(first.messages).toEqual(many.slice(-first.messages.length))
    expect(first.messages.length + first.older).toBe(40)
    expect(size(first)).toBeWithin(15_000, 16_200)
    const next = fitUserMessages(collectUserMessages([compacted(many.map(text => user(text))), user('y'.repeat(3_000))]), WINDOW)
    expect(next.messages.length + next.older).toBe(41)
    expect(size(next)).toBeLessThan(16_200)
    expect(withUserMessages('S', next)).toContain(`\n- [${next.older} older messages are only in the transcript]\n- `)
  })

  test('a long one that was cut before is cut further by the same rule', () => {
    const text = `START ${'middle '.repeat(5_000)}END`
    const once = fitUserMessages(collectUserMessages([user(text)]), WINDOW)
    expect(fitUserMessages(once, WINDOW)).toEqual(once)
    const [cut] = fitUserMessages({ ...once, messages: [...once.messages, ...Array.from({ length: 14 }, (_, index) => `${index}${'z'.repeat(998)}`)] }, WINDOW)
      .messages as { start: string; leftOut: number; end: string }[]
    expect(cut!.start).toStartWith('START middle')
    expect(cut!.end).toEndWith('middle END')
    expect(cut!.start.length + cut!.end.length).toBeLessThan(2_100)
    expect(cut!.start.length + cut!.leftOut + cut!.end.length).toBe(text.length)
  })

  test('a small share of a small window, and some of it always', () => {
    const many = Array.from({ length: 50 }, (_, index) => `${index} ${'x'.repeat(200)}`)
    const found = collectUserMessages([...many, 'y'.repeat(5_000)].map(text => user(text)))
    for (const window of [4_096, 8_192, 32_768, 128_000, 1_000_000]) {
      const kept = fitUserMessages(found, window)
      expect(kept.messages.length).toBeGreaterThan(0)
      expect(size(kept)).toBeLessThan(Math.min(16_000, window * 4 * 0.03) + 200)
    }
    expect(fitUserMessages(found, 1)).toEqual({ messages: [], older: 51 })
  })

  test('no character is cut in two, in any script', () => {
    for (const sign of ['é', 'ж', '語', '🙂']) {
      const text = sign.repeat(9_000)
      const [cut] = fitUserMessages(collectUserMessages([user(text)]), WINDOW).messages as { start: string; leftOut: number; end: string }[]
      expect(cut!.start + cut!.end).toBe(sign.repeat((cut!.start + cut!.end).length / sign.length))
      expect(Buffer.byteLength(cut!.start + cut!.end)).toBeWithin(7_990, 8_001)
    }
  })
})
