// Alibaba's limit per minute comes in the words of a used-up account. Tau waits and sends the same
// request again, says so in the window, and gives up after a little over a minute. What no minute
// lifts, and the same words from any other provider, is reported at once. In the built CLI.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { ESCAPE, pause, terminalTests, waitFor } from './helpers/cli-lab.mjs'
import { MODELS, openProviderLab } from './helpers/provider-lab.mjs'

const MINUTE = { message: 'You exceeded your current quota, please check your plan and billing details. For details, see: https://www.alibabacloud.com/help/en/model-studio/error-code#token-limit', type: 'insufficient_quota', param: null, code: 'insufficient_quota' }
const WEEK = { ...MINUTE, message: 'week allocated quota exceeded' }
/** The limit on requests, whose words do not sound like an unpaid bill. */
const REQUESTS = { message: 'Requests rate limit exceeded, please try again later.', type: 'limit_requests', param: null, code: 'limit_requests' }
const say = (writer, words) => { writer.begin(); writer.text(words); writer.end() }
/** Everything a request says; the two copies of one request are the same to the byte. */
const sent = request => JSON.stringify(request.body)
const answers = events => events.filter(event => event.type === 'result').map(event => [event.is_error, event.result ?? event.errors?.join('\n')])
const notices = events => events.filter(event => event.subtype === 'api_retry').map(event => [event.attempt, event.max_retries, event.error_status])

/** One or more questions in print mode; `refusals[number]` is what request `number` gets instead of an answer. */
async function printed(provider, questions, refusals, options = {}) {
  const lab = await openProviderLab(`minute ${provider}`, provider, {
    ...options,
    answer: (request, writer) => refusals[request.number] ? writer.refuse(429, refusals[request.number]) : say(writer, `ANSWER-${request.number}`),
  })
  try {
    const { events } = await lab.lab.print(questions, ['--model', MODELS[provider], '--include-partial-messages'])
    assert.deepEqual(lab.failures, [])
    const streamed = events.filter(event => event.type === 'stream_event').map(event => event.event.delta?.text ?? '').join('')
    return { requests: lab.requests, answers: answers(events), notices: notices(events), streamed }
  } finally {
    await lab.close()
  }
}

/** A chat with another model set up to take over: that answers, after at most `most` requests to the first. */
const fallsBack = (refusal, most) => async pty => {
  const lab = await openProviderLab('minute fallback', 'alibaba', {
    state: { fallbackEnabled: true, fallbackTargets: [{ provider: 'deepseek', model: 'deepseek-chat' }] },
    answer: (request, writer) => request.body.model.startsWith('qwen') ? writer.refuse(429, refusal) : say(writer, 'ANSWER-OF-THE-OTHER'),
  })
  try {
    const window = await lab.terminal(pty)
    await window.submit('FIRST-QUESTION')
    await window.shows(/ANSWER-OF-THE-OTHER/, 40_000)
    const models = lab.requests.map(request => request.body.model)
    assert.equal(models.pop(), 'deepseek-chat')
    assert.ok(models.length <= most && models.every(model => model === 'qwen3.8-flash'), models.join())
    assert.ok(lab.requests.at(-1).at - lab.requests[0].at < 8_000, `${lab.requests.at(-1).at - lab.requests[0].at} ms`)
  } finally {
    await lab.close()
  }
}

const NOTICE = /limit per minute is reached\. Tau waits and asks again\.\s+Retrying in \d+ seconds?… \(attempt \d\/5\)/
await terminalTests(import.meta.url, {
  async 'the wait shows in the window from the start and goes with the answer'(pty) {
    const lab = await openProviderLab('minute window', 'alibaba', {
      answer: (request, writer) => request.number === 1 || request.number === 2 ? writer.refuse(429, MINUTE) : say(writer, `ANSWER-${request.number}`),
    })
    try {
      const window = await lab.terminal(pty)
      await window.submit('FIRST-QUESTION')
      await window.shows(/ANSWER-0\b/, 40_000)
      await pause(500)
      await window.submit('SECOND-QUESTION')
      await window.shows(NOTICE, 20_000)
      assert.doesNotMatch(window.screen(), /billing/, 'nothing to pay')
      await window.shows(/ANSWER-3\b/, 30_000)
      await pause(500)
      assert.doesNotMatch(window.screen(), /Retrying in|limit per minute/)
      assert.equal(sent(lab.requests[3]), sent(lab.requests[1]))
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async 'Escape ends the wait, and the next question goes out at once'(pty) {
    const lab = await openProviderLab('minute escape', 'alibaba', {
      answer: (request, writer) => /SECOND-QUESTION/.test(JSON.stringify(request.body.messages.at(-1))) ? writer.refuse(429, MINUTE) : say(writer, `ANSWER-${request.number}`),
    })
    try {
      const window = await lab.terminal(pty)
      await window.submit('FIRST-QUESTION')
      await window.shows(/ANSWER-0\b/, 40_000)
      await pause(500)
      await window.submit('SECOND-QUESTION')
      await window.shows(/attempt 2\/5/, 20_000)
      const asked = lab.requests.length
      await window.press(ESCAPE, 500)
      const box = () => window.screen().split('\n').filter(line => line.includes('❯')).at(-1) ?? ''
      await waitFor(() => box().includes('SECOND-QUESTION'), 'the question in the box', 10_000, window.details)
      await window.press('\x15', 200)
      await window.submit('THIRD-QUESTION')
      await window.shows(new RegExp(`ANSWER-${asked}\\b`), 20_000)
      await pause(6_000)
      assert.equal(lab.requests.length, asked + 1, 'the stopped request did not come back')
      assert.doesNotMatch(window.screen(), /Retrying in/)
    } finally {
      await lab.close()
    }
  },

  async '/compact waits it out too'(pty) {
    let refused = 0
    const lab = await openProviderLab('minute compact', 'alibaba', {
      answer(request, writer) {
        const summary = JSON.stringify(request.body.messages.at(-1)).includes('detailed summary')
        if (summary && refused++ < 1) return writer.refuse(429, MINUTE)
        say(writer, summary ? '<summary>THE-SUMMARY</summary>' : `ANSWER-${request.number}`)
      },
    })
    try {
      const window = await lab.terminal(pty)
      await window.submit('FIRST-QUESTION')
      await window.shows(/ANSWER-0\b/, 40_000)
      await pause(500)
      await window.submit('/compact')
      await window.shows(/Compacted/, 30_000)
      assert.equal(lab.requests.length, 3)
      assert.equal(sent(lab.requests[2]), sent(lab.requests[1]), 'the same request, so the same cache')
    } finally {
      await lab.close()
    }
  },

  'a chat with a fallback model goes on with that at once': fallsBack(MINUTE, 1),
  'a chat with a fallback model does not wait for a limit on requests either': fallsBack(REQUESTS, 3),
})

describe('a limit per minute', { concurrency: 3 }, () => {
  test('is waited out, and the chat goes on from the same request', async () => {
    const run = await printed('alibaba', ['FIRST-QUESTION', 'SECOND-QUESTION', 'THIRD-QUESTION'], { 1: MINUTE, 2: REQUESTS })
    assert.deepEqual(run.answers, [[false, 'ANSWER-0'], [false, 'ANSWER-3'], [false, 'ANSWER-4']])
    assert.deepEqual(run.notices, [[1, 5, 429], [2, 5, 429]])
    assert.equal(run.streamed, 'ANSWER-0ANSWER-3ANSWER-4', 'the answer after the wait comes word by word too')
    const [, refused, again, answered, next] = run.requests
    assert.equal(sent(again), sent(refused))
    assert.equal(sent(answered), sent(refused))
    assert.ok(again.at - refused.at >= 1_900 && answered.at - again.at >= 3_900, `${again.at - refused.at} ${answered.at - again.at}`)
    const before = answered.body.messages.slice(0, -1).map(row => JSON.stringify(row))
    assert.deepEqual(next.body.messages.slice(0, before.length).map(row => JSON.stringify(row)), before, 'the cache stays')
    assert.doesNotMatch(sent(next), /exceeded your current quota|limit per minute/, 'the refusal never joins the chat')
  })

  test('that stays is reported, with what helps and what Alibaba said', async () => {
    const run = await printed('alibaba', 'FIRST-QUESTION', Array(9).fill(MINUTE), { env: { CLAUDE_CODE_MAX_RETRIES: '1' } })
    assert.equal(run.requests.length, 2)
    const [[failed, words]] = run.answers
    assert.equal(failed, true)
    assert.match(words, /limit per minute is reached.*\/compact.*\/model.*You exceeded your current quota/s)
    assert.doesNotMatch(words, /[{}]/, words)
  })

  for (const [name, provider, refusal] of [['a limit of a week', 'alibaba', WEEK], ['the same words from another provider', 'deepseek', MINUTE]])
    test(`${name} is reported at once`, async () => {
      const run = await printed(provider, 'FIRST-QUESTION', Array(9).fill(refusal))
      assert.equal(run.requests.length, 1)
      assert.deepEqual(run.notices, [])
      assert.ok(run.answers[0][1].includes(refusal.message), run.answers[0][1])
      assert.doesNotMatch(run.answers[0][1], /limit per minute/)
    })
})
