// /compact in the built CLI when the provider fails. The request for a summary
// goes on top of the chat as it is, so the provider reads the chat from its
// cache. It is repeated as it was when the provider could not answer just now;
// only one that it refuses is followed by a request of another shape, which
// sends the whole chat at full price.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { MODELS, openProviderLab } from './helpers/provider-lab.mjs'

const input = ({ body }) => body.input ?? body.messages
/** What a provider's cache is keyed on, for either format. */
const start = ({ body }) => JSON.stringify([body.model, body.instructions, body.tools, body.reasoning, body.reasoning_effort, body.thinking, body.input ?? body.messages])

/** A chat of two turns, /compact answered by `summary(writer, howManyBefore, request)`, and one more turn. */
async function compact(provider, summary, { image } = {}) {
  const asked = []
  const lab = await openProviderLab(`compact ${provider}`, provider, {
    env: { CLAUDE_CODE_MAX_RETRIES: '0', TAU_WAIT_FOR_NETWORK: '0', CLAUDE_STREAM_IDLE_TIMEOUT_MS: '3000' },
    answer(request, writer) {
      if (JSON.stringify(input(request).at(-1)).includes('detailed summary')) {
        asked.push(request)
        return summary(writer, asked.length - 1, request)
      }
      writer.begin()
      writer.text(`ANSWER-${request.number}`)
      writer.end()
    },
  })
  try {
    const first = image
      ? [{ type: 'text', text: 'FIRST-QUESTION' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } }]
      : 'FIRST-QUESTION'
    const { events, code } = await lab.lab.print([first, 'SECOND-QUESTION', '/compact', 'THIRD-QUESTION'], ['--model', MODELS[provider]])
    assert.deepEqual(lab.failures, [])
    assert.equal(code, 0)
    const chat = lab.requests.filter(request => !asked.includes(request))
    return {
      asked, chat,
      /** Whether each request for a summary went on top of the chat as it was. */
      onTheChat: asked.map(request => start(request) === start(asked[0]) && request.body.tools.length === chat[0].body.tools.length),
      error: events.filter(event => event.type === 'result').map(event => event.errors?.join('\n')).filter(Boolean).join('\n'),
      compacted: events.some(event => event.subtype === 'compact_boundary'),
    }
  } finally {
    await lab.close()
  }
}
const summarize = writer => {
  writer.begin()
  writer.text('<summary>THE-SUMMARY</summary>')
  writer.end()
}
const breakOff = writer => {
  writer.begin()
  writer.text('<summary>half of')
  setTimeout(() => writer.cut(), 200)
}

describe('/compact when the provider fails', { concurrency: 3 }, () => {
for (const provider of ['deepseek', 'openai']) {
  test(`${provider}: a summary cut off on the way is asked for again, on top of the cached chat`, async () => {
    const { asked, chat, onTheChat, error, compacted } = await compact(provider, (writer, before) => {
      if (before) summarize(writer)
      else breakOff(writer)
    })
    assert.equal(error, '')
    assert.ok(compacted)
    assert.deepEqual(onTheChat, [true, true])
    const before = input(chat[1]).map(row => JSON.stringify(row))
    assert.deepEqual(input(asked[1]).slice(0, before.length).map(row => JSON.stringify(row)), before, 'the chat itself is the start of it')
    assert.match(JSON.stringify(input(chat[2])), /THE-SUMMARY/)
  })

  test(`${provider}: a provider that stays down is asked the same twice, and what it said is shown`, async () => {
    const { onTheChat, error, compacted, chat } = await compact(provider, writer =>
      writer.refuse(500, { message: 'The engine is on fire', type: 'server_error' }, { 'retry-after': '0.05' }))
    assert.equal(compacted, false)
    assert.deepEqual([...new Set(onTheChat)], [true])
    assert.match(error, /The engine is on fire/)
    assert.match(JSON.stringify(input(chat[2])), /FIRST-QUESTION/, 'the chat is as it was')
  })

  test(`${provider}: an account without credit is told so after one request`, async () => {
    const { asked, error } = await compact(provider, writer =>
      writer.refuse(402, { message: 'Insufficient Balance', type: 'billing_error' }))
    assert.equal(asked.length, 1)
    assert.match(error, /Insufficient Balance/)
  })

  test(`${provider}: a request the provider refuses is followed by a smaller one`, async () => {
    let tools
    const { asked, onTheChat, error, compacted } = await compact(provider, (writer, _before, { body }) => {
      tools ??= body.tools.length
      if (body.tools.length < tools) return summarize(writer)
      writer.refuse(400, { message: 'I do not take this request', type: 'invalid_request_error' })
    })
    assert.equal(error, '')
    assert.ok(compacted)
    // OpenAI got only the new part, so the whole chat is tried before that.
    assert.deepEqual(onTheChat, provider === 'openai' ? [true, true, false] : [true, false])
  })
}

test('a chat with a picture is sent without it once the provider has failed twice', async () => {
  const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const { asked, onTheChat, error, compacted } = await compact('openai', (writer, before) =>
    before < 2 ? breakOff(writer) : summarize(writer), { image: pixel })
  assert.equal(error, '')
  assert.ok(compacted)
  assert.deepEqual(onTheChat, [true, true, false])
  assert.ok(JSON.stringify(asked[1].body).includes(pixel))
  assert.ok(!JSON.stringify(asked[2].body).includes(pixel))
})
})
