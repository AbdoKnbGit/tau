// The provider refuses a chat as too long although Tau counted it as fitting. Tau asks once more
// when the chat is far below the model's limit, then compacts it once and sends the turn again.
// In the built CLI.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { MODELS, openProviderLab } from './helpers/provider-lab.mjs'

const input = ({ body }) => body.input ?? body.messages
const text = request => JSON.stringify(input(request))
const asksForSummary = request => JSON.stringify(input(request).at(-1)).includes('detailed summary')
/** The chat alone is too long: with room left for a shorter answer, Tau would ask for that one. */
const TOO_LONG = { message: "This model's maximum context length is 65536 tokens. However, you requested 170000 tokens.", type: 'invalid_request_error', code: 'context_length_exceeded' }
const REFUSAL = /Prompt is too long|refused this chat as too long/
/** An answer after which the chat fills more than half of the 200,000 tokens Tau counts on, and is not yet due for compaction. */
const FULL = { prompt_tokens: 120_000, prompt_cache_hit_tokens: 110_000 }

/** Asks `questions`; `answer(writer, { summary, number, request })` replies to each request. */
async function chat(provider, questions, answer, { env = {}, refusal = TOO_LONG, inStream = provider === 'openai' } = {}) {
  const kinds = []
  const lab = await openProviderLab(`too long ${provider}`, provider, {
    env: { CLAUDE_CODE_MAX_RETRIES: '0', DISABLE_AUTO_COMPACT: '', ...env },
    answer(request, writer) {
      const summary = asksForSummary(request)
      const say = (words, usage) => { writer.begin(); writer.text(words); writer.end(usage) }
      const refuse = () => {
        kinds[kinds.length - 1] += ' refused'
        if (!inStream) return writer.refuse(400, refusal)
        writer.begin()
        writer.fail(refusal)
      }
      kinds.push(summary ? 'summary' : 'chat')
      return answer({ ...writer, say, refuse }, { summary, number: request.number, request, kinds })
    },
  })
  try {
    const { events, code } = await lab.lab.print(questions, ['--model', MODELS[provider]])
    assert.deepEqual(lab.failures, [])
    return {
      kinds, code, requests: lab.requests,
      results: events.filter(event => event.type === 'result').map(event => ({ failed: event.is_error, said: event.result ?? event.errors?.join('\n') })),
      boundaries: events.filter(event => event.subtype === 'compact_boundary').map(event => event.compact_metadata.trigger),
    }
  } finally {
    await lab.close()
  }
}

describe('a chat the provider refuses as too long', { concurrency: 3 }, () => {
  for (const [name, provider, options] of [['deepseek', 'deepseek'], ['openai', 'openai'], ['openai, as an error event', 'openai', { inStream: false }]])
    test(`${name}: is compacted and sent again`, async () => {
      const { kinds, requests, results, boundaries } = await chat(provider, ['FIRST-QUESTION', 'SECOND-QUESTION', 'THIRD-QUESTION'], (writer, { summary, number }) => {
        if (summary) return writer.say('<summary>THE-SUMMARY</summary>')
        if (number === 1 || number === 2) return writer.refuse()
        writer.say(`ANSWER-${number}`)
      }, options)
      assert.deepEqual(kinds, ['chat', 'chat refused', 'chat refused', 'summary', 'chat', 'chat'])
      assert.deepEqual(boundaries, ['auto'])
      assert.deepEqual(results.map(result => [result.failed, result.said]), [[false, 'ANSWER-0'], [false, 'ANSWER-4'], [false, 'ANSWER-5']])
      assert.match(text(requests[3]), /FIRST-QUESTION.*ANSWER-0.*SECOND-QUESTION/, 'the summary is of all of it')
      assert.match(text(requests[4]), /THE-SUMMARY.*FIRST-QUESTION/, 'what the user wrote stays')
      assert.doesNotMatch(text(requests[4]), /ANSWER-0/)
      assert.doesNotMatch(text(requests[4]), REFUSAL, 'the refusal never joins the chat')
      const before = input(requests[4]).map(row => JSON.stringify(row))
      assert.deepEqual(input(requests[5]).slice(0, before.length).map(row => JSON.stringify(row)), before, 'the next request goes on from there')
    })

  for (const provider of ['deepseek', 'openai'])
    test(`${provider}: stays whole when the provider takes the same request a moment later`, async () => {
      const { kinds, requests, results, boundaries } = await chat(provider, ['FIRST-QUESTION', 'SECOND-QUESTION', 'THIRD-QUESTION'], (writer, { number }) =>
        number === 1 ? writer.refuse() : writer.say(`ANSWER-${number}`))
      assert.deepEqual(kinds, ['chat', 'chat refused', 'chat', 'chat'])
      assert.deepEqual(boundaries, [])
      assert.deepEqual(results.map(result => [result.failed, result.said]), [[false, 'ANSWER-0'], [false, 'ANSWER-2'], [false, 'ANSWER-3']])
      const { client_metadata: _first, ...refused } = requests[1].body, { client_metadata: _second, ...repeated } = requests[2].body
      assert.deepEqual(repeated, refused)
      assert.match(text(requests[3]), /FIRST-QUESTION.*ANSWER-0.*SECOND-QUESTION.*ANSWER-2.*THIRD-QUESTION/)
      assert.doesNotMatch(text(requests[3]), REFUSAL)
    })

  test('is compacted at once when it fills more than half of the window', async () => {
    const { kinds, results } = await chat('deepseek', ['FIRST-QUESTION', 'SECOND-QUESTION'], (writer, { summary, number }) => {
      if (summary) return writer.say('<summary>THE-SUMMARY</summary>')
      if (number === 1) return writer.refuse()
      writer.say(`ANSWER-${number}`, number ? {} : FULL)
    })
    assert.deepEqual(kinds, ['chat', 'chat refused', 'summary', 'chat'])
    assert.deepEqual(results.map(result => [result.failed, result.said]), [[false, 'ANSWER-0'], [false, 'ANSWER-3']])
  })

  test('is left alone when the refusal is about one field of the request', async () => {
    const { kinds, results } = await chat('deepseek', ['FIRST-QUESTION', 'SECOND-QUESTION'], (writer, { number }) =>
      number ? writer.refuse() : writer.say('ANSWER-0'),
    { refusal: { message: "Invalid 'messages[2].tool_calls[0].id': string too long. Expected a string with maximum length 40, but got a string with length 64 instead.", type: 'invalid_request_error', code: 'string_above_max_length' } })
    assert.deepEqual(kinds, ['chat', 'chat refused'])
    assert.match(results[1].said, /string too long/)
  })

  test('is compacted in the middle of a turn, and the turn goes on', async () => {
    const { kinds, results } = await chat('deepseek', ['READ-IT'], (writer, { summary, number }) => {
      if (summary) return writer.say('<summary>THE-SUMMARY</summary>')
      if (number === 0) { writer.begin(); writer.call('Glob', { pattern: '*.none' }); return writer.end(FULL) }
      if (number === 1) return writer.refuse()
      writer.say(`ANSWER-${number}`)
    })
    assert.deepEqual(kinds, ['chat', 'chat refused', 'summary', 'chat'])
    assert.deepEqual(results.map(result => [result.failed, result.said]), [[false, 'ANSWER-3']])
  })

  test('is compacted only once when it is refused again', async () => {
    const { code, kinds, results, boundaries } = await chat('deepseek', ['FIRST-QUESTION', 'SECOND-QUESTION'], (writer, { summary, number }) => {
      if (summary) return writer.say('<summary>THE-SUMMARY</summary>')
      if (number === 0) return writer.say('ANSWER-0', FULL)
      writer.refuse()
    })
    assert.deepEqual(kinds, ['chat', 'chat refused', 'summary', 'chat refused'])
    assert.equal(boundaries.length, 1)
    assert.equal(results[1].failed, true)
    assert.equal(code, 1)
    assert.match(results[1].said, /Prompt is too long/)
  })

  test('stays as it is when no summary comes, and the user reads the refusal', async () => {
    const { kinds, requests, results, boundaries } = await chat('deepseek', ['FIRST-QUESTION', 'SECOND-QUESTION', 'THIRD-QUESTION'], (writer, { summary, number, kinds }) => {
      if (summary) return writer.refuse()
      if (number === 0 || kinds.filter(kind => kind.startsWith('chat')).length > 2) return writer.say(`ANSWER-${number}`, FULL)
      writer.refuse()
    })
    assert.equal(boundaries.length, 0)
    assert.match(results[1].said, /Prompt is too long/)
    assert.equal(results[2].failed, false)
    assert.match(text(requests.at(-1)), /FIRST-QUESTION.*ANSWER-0.*SECOND-QUESTION.*THIRD-QUESTION/)
    assert.doesNotMatch(text(requests.at(-1)), REFUSAL)
    assert.ok(kinds.filter(kind => kind.startsWith('summary')).length <= 4, kinds.join(', '))
  })

  test('is left alone when automatic compaction is off', async () => {
    const { kinds, results } = await chat('deepseek', ['FIRST-QUESTION', 'SECOND-QUESTION'], (writer, { number }) =>
      number ? writer.refuse() : writer.say('ANSWER-0'), { env: { DISABLE_AUTO_COMPACT: '1' } })
    assert.deepEqual(kinds, ['chat', 'chat refused'])
    assert.match(results[1].said, /Prompt is too long/)
  })
})
