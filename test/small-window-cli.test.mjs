// A host that adds the longest answer a request asks for to its prompt, and refuses what is then
// larger than the model's window, as OpenRouter, DeepSeek, Kimi, Mistral and Together do. A job goes
// on through its summaries there, and every request goes on from the one before, so that the host
// finds it in its cache. In the built CLI.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { write } from './helpers/cli-lab.mjs'
import { openProviderLab } from './helpers/provider-lab.mjs'

const MODEL = 'acme-model', CUT_OFF = 'Output token limit hit'
const last = body => JSON.stringify(body.messages.at(-1))
const isSummary = ({ body }) => last(body).includes('create a detailed summary') || last(body).includes(CUT_OFF)
const limits = requests => [...new Set(requests.map(request => request.max))]

/**
 * A job that reads `steps` files of `growth` tokens, one after the other, on a model with `window`
 * tokens. The host counts a token for every four characters, as Tau estimates, times `ratio`.
 * `summary` lists the pieces of each summary: all but the last are cut off.
 */
async function job({ window, growth, steps, ratio = 1, summary = ['<summary>\nTHE-SUMMARY\n</summary>'] }) {
  const count = value => Math.ceil((JSON.stringify(value).length / 4) * ratio)
  const requests = []
  let read = 0
  const { lab, failures, close } = await openProviderLab('small window', 'deepseek', {
    env: { DISABLE_AUTO_COMPACT: '' },
    answer({ body }, writer) {
      const tokens = count([body.messages, body.tools]), max = body.max_tokens
      const request = { body, tokens, max, isRefused: tokens + max > window }
      requests.push(request)
      if (request.isRefused) {
        return writer.refuse(400, { message: `This model's maximum context length is ${window} tokens. However, you requested ${tokens + max} tokens (${tokens} in the messages, ${max} in the completion).`, type: 'invalid_request_error' })
      }
      const usage = { prompt_tokens: tokens, prompt_cache_hit_tokens: 0 }
      writer.begin()
      if (isSummary(request)) {
        const piece = body.messages.filter(message => JSON.stringify(message).includes(CUT_OFF)).length
        writer.text(summary[piece])
        return writer.end(usage, piece < summary.length - 1 ? 'length' : 'stop')
      }
      if (read < steps) writer.call('Read', { file_path: join(lab.project, `part-${++read}.txt`) })
      else writer.text('JOB-DONE')
      writer.end(usage)
    },
  })
  try {
    write(join(lab.config, 'cache', 'model-context-windows.json'), { version: 1, providers: { deepseek: { updatedAt: Date.now(), models: { [MODEL]: window } } } })
    for (let part = 1; part <= steps; part++) {
      let text = ''
      for (let line = 1; text.length < (growth / ratio) * 4; line++) text += `part ${part}, line ${line}: ${(part * 7919 + line * 104_729).toString(36)}\n`
      write(join(lab.project, `part-${part}.txt`), text)
    }
    const { events, stderr } = await lab.print('Read every part, one after the other.', ['--model', MODEL])
    assert.deepEqual(failures, [])
    assert.deepEqual(events.filter(event => event.type === 'result').map(event => event.result), ['JOB-DONE'], stderr)
    assert.equal(read, steps)
  } finally {
    await close()
  }

  // What a cache goes by: the same beginning, and the same of everything else but the answer's size.
  for (const [at, { body: before, ...request }] of requests.slice(0, -1).entries()) {
    const { messages, max_tokens, ...rest } = requests[at + 1].body
    const { messages: earlier, max_tokens: _, ...same } = before
    assert.deepEqual(rest, same)
    if (request.isRefused) {
      assert.ok(max_tokens < request.max)
      assert.deepEqual(messages, earlier, 'sent again as it was')
    } else if (!isSummary(requests[at]) || last(requests[at + 1].body).includes(CUT_OFF)) {
      assert.deepEqual(messages.slice(0, earlier.length), earlier, `request ${at + 2} goes on from the one before`)
    }
  }
  const taken = requests.filter(request => !request.isRefused)
  return { requests, refused: requests.length - taken.length, summaries: taken.filter(isSummary), steps: taken.filter(request => !isSummary(request)) }
}

describe('a host that adds the answer to the prompt', { concurrency: 2 }, () => {
  test('a job on 64K goes on through its summaries, and none is refused', async () => {
    const { refused, summaries, steps } = await job({ window: 65_536, growth: 3_000, steps: 20 })
    assert.equal(refused, 0)
    assert.deepEqual(limits(steps), [16_384], 'one size for every step')
    // Tau itself takes nearly half of it. Each summary still makes room for several steps.
    assert.ok(summaries.length >= 2 && summaries.length <= 6, `${summaries.length} summaries`)
    for (const { max } of summaries) assert.ok(max >= 10_240 && max <= 16_384, `${max} tokens for a summary`)
  })

  test('a large window asks for answers of the usual size, and its summary is not refused either', async () => {
    const { refused, summaries, steps } = await job({ window: 200_000, growth: 19_000, steps: 9 })
    assert.equal(refused, 0)
    assert.deepEqual(limits(steps), [32_000])
    assert.equal(summaries.length, 1)
    assert.ok(summaries[0].max >= 20_000, `${summaries[0].max} tokens for a summary`)
  })

  for (const window of [65_536, 81_920]) {
    test(`a job goes on where the host counts a third more than Tau estimates (${window})`, async () => {
      const { summaries } = await job({ window, growth: 3_000, steps: 16, ratio: 1.33 })
      assert.ok(summaries.length <= 12, `${summaries.length} summaries`)
    })
  }

  test('a summary cut off at its size goes on, and the chat gets all of it', async () => {
    const { summaries, steps } = await job({
      window: 65_536, growth: 3_000, steps: 8,
      summary: ['<analysis>\nlooked\n</analysis>\n<summary>\nTHE-FIRST-PART, ', 'THE-MIDDLE, ', 'THE-END\n</summary>'],
    })
    assert.equal(summaries.length, 3)
    const after = JSON.stringify(steps.at(-1).body.messages)
    assert.match(after, /THE-FIRST-PART, THE-MIDDLE, THE-END/)
    assert.doesNotMatch(after, new RegExp(CUT_OFF))
  })
})
