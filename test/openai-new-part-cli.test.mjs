// With a ChatGPT login each request carries only what is new; OpenAI remembers the rest on the
// connection. The stand-in refuses what it does not remember, as OpenAI does, and shows the whole
// conversation as the model reads it. In the built CLI.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { MODELS, openProviderLab } from './helpers/provider-lab.mjs'

const itemsOf = request => request.body.input.map(item => JSON.stringify(item))
const wholeOnes = requests => requests.map(request => request.sent === request.body.input.length)

/** Asks `questions`, then `later` in the same chat opened again; `answer(writer, number, lab)` replies to each request. */
async function chat(name, questions, answer, env = {}, later = [], state = {}) {
  const lab = await openProviderLab(`new part ${name}`, 'openai', {
    env, state, answer: (request, writer) => answer(writer, request.number, lab),
  })
  try {
    const runs = [await lab.lab.print(questions, ['--model', MODELS.openai])]
    if (later.length) runs.push(await lab.lab.print(later, ['--model', MODELS.openai, '--continue']))
    assert.deepEqual(lab.failures, [])
    assert.deepEqual(runs.map(run => run.code), runs.map(() => 0))
    const results = runs.flatMap(run => run.events).filter(event => event.type === 'result')
    assert.deepEqual(results.map(result => result.is_error), [...questions, ...later].map(() => false))
    return { requests: lab.requests, refused: lab.refused, said: results.map(result => result.result) }
  } finally {
    await lab.close()
  }
}

const say = (writer, text) => { writer.begin(); writer.text(text); writer.end() }
/** An answer as GPT gives it: it thinks, says what it does, and calls tools (Glob under its name there). */
const look = (writer, number, ...inputs) => {
  writer.begin()
  writer.reasoning(`THOUGHT-${number}`)
  writer.text(`LOOKING-${number}`)
  for (const input of inputs) writer.call('search_files', input)
  writer.end()
}

/** Two tool steps, an answer, two more questions; the connection is lost before the last one. */
const longChat = (writer, number, lab) => {
  if (number === 0) return look(writer, number, { pattern: '*.none' })
  if (number === 1) return look(writer, number, { pattern: '*.one' }, { pattern: '*.two' })
  say(writer, `ANSWER-${number}`)
  if (number === 3) lab.hangUp()
}
const QUESTIONS = ['FIRST-QUESTION', 'SECOND-QUESTION', 'THIRD-QUESTION']

describe('an OpenAI request with only the new part', { concurrency: 3 }, () => {
  test('goes out at every step, and the whole chat after a lost connection is what OpenAI had', async () => {
    const { requests, refused, said } = await chat('steps', QUESTIONS, longChat)
    assert.deepEqual(said, ['ANSWER-2', 'ANSWER-3', 'ANSWER-4'])
    assert.deepEqual(wholeOnes(requests), [true, false, false, false, true])
    assert.deepEqual(requests.slice(1, 3).map(request => request.sent), [1, 2], 'one tool result, then two')
    assert.deepEqual(requests.map(request => request.connection), [1, 1, 1, 1, 2])
    assert.equal(refused.length, 0)
    // The prompt cache reads what equals an earlier prompt. The last request is Tau's own rebuild
    // of the conversation, the one before it is what OpenAI had put together from the parts.
    const had = [...itemsOf(requests[3]), JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ANSWER-3' }] })]
    assert.deepEqual(itemsOf(requests[4]).slice(0, had.length), had)
    assert.match(itemsOf(requests[4]).join('\n'), /THOUGHT-0.*\n.*LOOKING-0.*\n.*\*\.none.*\n.*function_call_output.*\n.*THOUGHT-1.*\n.*LOOKING-1/)
  })

  test('goes on when the chat is opened again, after one whole request with all that OpenAI had', async () => {
    const { requests, refused, said } = await chat('reopened', ['FIRST-QUESTION', 'SECOND-QUESTION'], (writer, number) =>
      number < 2 ? look(writer, number, { pattern: `*.${number}` }) : say(writer, `ANSWER-${number}`), {}, ['THIRD-QUESTION', 'FOURTH-QUESTION'])
    assert.deepEqual(said, ['ANSWER-2', 'ANSWER-3', 'ANSWER-4', 'ANSWER-5'])
    assert.deepEqual(wholeOnes(requests), [true, false, false, false, true, false])
    assert.equal(refused.length, 0)
    const had = [...itemsOf(requests[3]), JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ANSWER-3' }] })]
    assert.deepEqual(itemsOf(requests[4]).slice(0, had.length), had)
  })

  test('can be turned off, and the model reads the same chat', async () => {
    const [on, off] = await Promise.all([chat('on', QUESTIONS, longChat), chat('off', QUESTIONS, longChat, { TAU_CODEX_CONTINUE: '0' })])
    assert.deepEqual(wholeOnes(off.requests), [true, true, true, true, true])
    // Each run has a folder, a date and tool calls of its own.
    const chatOf = ({ requests }) => requests.map(request => itemsOf(request).slice(1).map(item => item.replace(/call_[\w-]+/g, 'CALL').replace(/new part (on|off)/g, 'new part')))
    assert.deepEqual(chatOf(on), chatOf(off))
  })

  test('is followed by the whole chat at once when OpenAI no longer remembers', async () => {
    const { requests, refused, said } = await chat('forgets', QUESTIONS, (writer, number, lab) => {
      say(writer, `ANSWER-${number}`)
      if (number === 0) lab.forget()
    })
    assert.deepEqual(said, ['ANSWER-0', 'ANSWER-1', 'ANSWER-2'])
    assert.equal(refused.length, 1)
    assert.deepEqual(wholeOnes(requests), [true, true, false], 'the one after goes on from there')
    assert.match(itemsOf(requests[1]).join('\n'), /FIRST-QUESTION.*\n.*ANSWER-0.*\n.*SECOND-QUESTION/)
  })

  test('is given up after three refusals in a row', async () => {
    const { requests, refused, said } = await chat('never remembers', ['1', '2', '3', '4', '5', '6'], (writer, number, lab) => {
      say(writer, `ANSWER-${number}`)
      lab.forget()
    })
    assert.equal(said.at(-1), 'ANSWER-5')
    assert.equal(refused.length, 3)
    assert.ok(wholeOnes(requests).every(Boolean))
  })

  test('waits for the next step when Tau writes a tool call differently', async () => {
    const { requests, refused, said } = await chat('rewritten', ['FIRST-QUESTION', 'SECOND-QUESTION'], (writer, number) =>
      number ? say(writer, `ANSWER-${number}`) : look(writer, number, '{ "pattern": "*.none" }'))
    assert.deepEqual(said, ['ANSWER-1', 'ANSWER-2'])
    assert.equal(refused.length, 0)
    assert.deepEqual(wholeOnes(requests), [true, true, false])
  })

  test('also asks for the summary of /compact, and the compacted chat starts anew', async () => {
    const { requests, refused } = await chat('compact', ['FIRST-QUESTION', '/compact', 'SECOND-QUESTION', 'THIRD-QUESTION'], (writer, number) =>
      say(writer, number === 1 ? '<summary>THE-SUMMARY</summary>' : `ANSWER-${number}`))
    assert.equal(refused.length, 0)
    assert.deepEqual(wholeOnes(requests), [true, false, true, false])
    assert.equal(requests[1].sent, 1, 'the request for the summary alone')
    assert.match(itemsOf(requests[2]).join('\n'), /THE-SUMMARY/)
    assert.doesNotMatch(itemsOf(requests[2]).join('\n'), /ANSWER-0/)
  })

  // GPT-6 Luna went on with its job instead: "write a summary" stood before the last result, and it may call tools.
  test('asks for a summary in the middle of a job after the last result, and lets it call nothing', async () => {
    const { requests, refused, said } = await chat('job', ['FIRST-QUESTION'], (writer, number) => {
      if (number) return say(writer, number === 1 ? '<summary>THE-SUMMARY</summary>' : `ANSWER-${number}`)
      writer.begin()
      writer.call('search_files', { pattern: '*.none' })
      writer.end({ input_tokens: 30_000 })
    }, { DISABLE_AUTO_COMPACT: '' }, [], { autoCompactWindowTokens: 100_000, autoCompactThresholdPercent: 20 })
    assert.deepEqual(said, ['ANSWER-2'])
    assert.equal(refused.length, 0)
    const [job, summary, next] = requests.map(request => request.body)
    assert.deepEqual(summary.input.slice(-2).map(item => item.type), ['function_call_output', 'message'])
    assert.match(JSON.stringify(summary.input.at(-1)), /create a detailed summary/)
    assert.deepEqual([job, summary, next].map(body => body.tool_choice), ['auto', 'none', 'auto'])
    // The cache reads on: the same tools, the same chat, and only the two new items on the way.
    assert.deepEqual(summary.tools, job.tools)
    assert.deepEqual(summary.input.slice(0, job.input.length), job.input)
    assert.equal(requests[1].sent, 2)
    assert.match(JSON.stringify(next.input), /THE-SUMMARY/)
  })
})
