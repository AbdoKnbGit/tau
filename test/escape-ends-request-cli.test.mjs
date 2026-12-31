// Escape on a provider other than Anthropic, in the built CLI with a real
// terminal. The request ends at once, and the message typed next is sent, on
// top of a chat whose start is the same as before. Until 2026-12-31 the old
// request went on to its last word, and a message typed meanwhile was refused.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { ESCAPE, cli, pause, terminalTests, waitFor } from './helpers/cli-lab.mjs'
import { MODELS, openProviderLab } from './helpers/provider-lab.mjs'

/**
 * Asks one question, stops the second with Escape while its answer is due or
 * has begun, does `then`, and goes on asking.
 */
async function stopAndGoOn(pty, provider, { answerBegins = false, env = {}, then = async () => {} } = {}) {
  let stopped
  const lab = await openProviderLab(`escape ${provider}`, provider, {
    env,
    answer(request, writer) {
      // Never ends by itself, so only Escape can end the wait.
      if (request.number === 1) {
        stopped = request
        if (!answerBegins) return
        writer.begin()
        return writer.text('HALF-AN-ANSWER\n\n')
      }
      writer.begin()
      writer.text(`ANSWER-${request.number}`)
      writer.end()
    },
  })
  try {
    const window = await lab.terminal(pty)
    const box = () => window.screen().split('\n').filter(line => line.includes('❯')).at(-1) ?? ''
    await window.submit('FIRST-QUESTION')
    await window.shows(/ANSWER-0\b/, 40_000)
    await pause(500)
    await window.submit('SECOND-QUESTION')
    await lab.next(2, window.details)
    await pause(1000)
    await window.press(ESCAPE, 500)
    await then({ stopped, window })
    // With no part of an answer on the screen, the question returns to the box.
    if (!answerBegins) await waitFor(() => box().includes('SECOND-QUESTION'), 'the question in the box', 10_000, window.details)
    if (box().includes('SECOND-QUESTION')) await window.press('\x15', 200)
    await window.submit('THIRD-QUESTION')
    await window.shows(/ANSWER-2\b/, 20_000)
    await pause(300)
    await window.submit('FOURTH-QUESTION')
    await window.shows(/ANSWER-3\b/, 20_000)
    assert.deepEqual(lab.failures, [])
    assert.equal(lab.requests.length, 4)
    const [, second, third, fourth] = lab.requests.map(lab.rows)
    assert.deepEqual(third.slice(0, second.length - 1), second.slice(0, -1), 'the chat before the stopped question is unchanged')
    assert.match(third.at(-1), /THIRD-QUESTION/)
    assert.deepEqual(fourth.slice(0, third.length), third)
    return { stopped, second, third, routes: lab.requests.map(request => `${request.via} ${request.connection}`) }
  } finally {
    await lab.close()
  }
}

const endsAtOnce = ({ stopped, window }) =>
  waitFor(() => stopped.ended, 'the request to end', 5000, window.details)

await terminalTests(import.meta.url, {
  'a request that waits for its answer ends, and the next message goes out': pty =>
    stopAndGoOn(pty, 'deepseek', { then: endsAtOnce }),

  'an answer that has begun ends, and the next message goes out': pty =>
    stopAndGoOn(pty, 'deepseek', { answerBegins: true, then: endsAtOnce }),

  // Terminals that show an answer as it comes: what was read is part of the chat.
  ...Object.fromEntries(['deepseek', 'openai'].map(provider => [`${provider}: the part of an answer that was on the screen stays in the chat`, async pty => {
    const { second, third } = await stopAndGoOn(pty, provider, {
      answerBegins: true, env: { TAU_STREAM_TEXT_INLINE: '1' },
      then: ({ window }) => window.shows(/HALF-AN-ANSWER[^]*Interrupted/),
    })
    assert.deepEqual(third.slice(0, second.length), second)
    assert.match(third[second.length], /"role":"assistant".*HALF-AN-ANSWER/)
  }])),

  '/compact: the request for the summary ends, and the chat is as it was': async pty => {
    let summary
    const lab = await openProviderLab('escape compact', 'deepseek', {
      answer(request, writer) {
        if (/detailed summary/.test(lab.rows(request).at(-1))) return void (summary = request)
        writer.begin()
        writer.text(`ANSWER-${request.number}`)
        writer.end()
      },
    })
    try {
      const window = await lab.terminal(pty)
      await window.submit('FIRST-QUESTION')
      await window.shows(/ANSWER-0\b/, 40_000)
      await pause(500)
      await window.submit('/compact')
      await lab.next(2, window.details)
      await pause(700)
      await window.press(ESCAPE, 300)
      await endsAtOnce({ stopped: summary, window })
      await pause(500)
      await window.press('\x15', 200)
      await window.submit('SECOND-QUESTION')
      await window.shows(/ANSWER-2\b/, 20_000)
      const [first, , next] = lab.requests.map(lab.rows)
      assert.deepEqual(next.slice(0, first.length), first)
      assert.match(next.at(-1), /SECOND-QUESTION/)
      assert.doesNotMatch(next.join('\n'), /detailed summary/)
    } finally {
      await lab.close()
    }
  },

  'a subagent: its request ends with the turn': async pty => {
    let waiting
    const lab = await openProviderLab('escape agent', 'deepseek', {
      answer(request, writer) {
        const last = lab.rows(request).at(-1)
        if (/SUBAGENT-TASK/.test(last)) return void (waiting = request)
        writer.begin()
        if (/FIRST-QUESTION/.test(last)) writer.call('Agent', { description: 'Look around', prompt: 'SUBAGENT-TASK', subagent_type: 'general-purpose' })
        else writer.text(`ANSWER-${request.number}`)
        writer.end()
      },
    })
    try {
      const window = await lab.terminal(pty)
      await window.submit('FIRST-QUESTION')
      await waitFor(() => waiting, 'the subagent to ask', 40_000, window.details)
      await pause(700)
      await window.press(ESCAPE, 300)
      await endsAtOnce({ stopped: waiting, window })
      await pause(500)
      await window.press('\x15', 200)
      await window.submit('SECOND-QUESTION')
      await window.shows(/ANSWER-2\b/, 20_000)
      assert.match(lab.rows(lab.requests[2]).at(-1), /SECOND-QUESTION/)
    } finally {
      await lab.close()
    }
  },

  'print mode: an interrupt ends the request, and the next turn goes on': async () => {
    for (const provider of ['deepseek', 'openai']) {
      let stopped
      const lab = await openProviderLab(`interrupt ${provider}`, provider, {
        answer(request, writer) {
          if (request.number === 1) return void (stopped = request)
          writer.begin()
          writer.text(`ANSWER-${request.number}`)
          writer.end()
        },
      })
      const child = spawn(process.execPath, [cli, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', MODELS[provider]],
        { cwd: lab.lab.project, env: lab.lab.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
      let output = ''
      child.stdout.setEncoding('utf8').on('data', part => { output += part })
      const results = () => output.split('\n').filter(line => line.startsWith('{') && line.includes('"type":"result"') && line.endsWith('}')).map(line => JSON.parse(line))
      const ask = content => child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n')
      const until = (check, what, milliseconds = 30_000) => waitFor(check, what, milliseconds, () => output.slice(-2000))
      try {
        ask('FIRST-QUESTION')
        await until(() => results().length === 1, 'the first answer')
        ask('SECOND-QUESTION')
        await until(() => stopped, 'the second request')
        await pause(300)
        child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'stop', request: { subtype: 'interrupt' } }) + '\n')
        await until(() => stopped.ended, 'the request to end', 5000)
        await until(() => results().length === 2, 'the end of the turn', 5000)
        ask('THIRD-QUESTION')
        await until(() => results().length === 3, 'the third answer')
        assert.equal(results()[2].result, 'ANSWER-2')
        const [first, , third] = lab.requests.map(lab.rows)
        assert.deepEqual(third.slice(0, first.length), first)
      } finally {
        child.kill()
        await lab.close()
      }
    }
  },

  'OpenAI: a request that waits ends with its connection': async pty => {
    const { routes } = await stopAndGoOn(pty, 'openai', { then: endsAtOnce })
    assert.deepEqual(routes, ['socket 1', 'socket 1', 'socket 2', 'socket 2'])
  },

  'OpenAI: the connection stays with the chat once the stopped answer is over': async pty => {
    const { routes } = await stopAndGoOn(pty, 'openai', {
      answerBegins: true,
      async then({ stopped }) {
        assert.equal(stopped.ended, false)
        stopped.writer.text('the rest that nobody reads')
        stopped.writer.end()
        await pause(300)
      },
    })
    assert.deepEqual(routes, Array(4).fill('socket 1'))
  },

  'OpenAI: a message typed before that gets a new connection': async pty => {
    const { routes, stopped } = await stopAndGoOn(pty, 'openai', { answerBegins: true })
    assert.deepEqual(routes, ['socket 1', 'socket 1', 'socket 2', 'socket 2'])
    assert.equal(stopped.ended, true)
  },
})
