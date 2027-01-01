// Summaries that do not help, in the built CLI: a limit below what Tau itself takes, files as large
// as the model's window, a provider that refuses every time. They then come further apart, or Tau
// stops and says why. A chat with room after its summaries notices nothing of it.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ESCAPE, openLab, pause, terminalTests, toolResults, waitFor } from './helpers/cli-lab.mjs'
import { MODELS, openProviderLab } from './helpers/provider-lab.mjs'

const RIGHT = '\x1b[C', S = 'summary', SUMMARY = '<summary>\nTHE-SUMMARY\n</summary>'
const TEN_STEPS = [30, 31, 32, 33, 34, 35, 36, 37, 38, 39]
const AGAIN = 'the chat was full again within 3 steps'
const WAITS = `Automatic summaries help little here: ${AGAIN}, 3 times in a row. They start at 16K tokens. One still leaves 30K tokens (Tau's own instructions and tools included). To save requests, each one now waits for 10 steps or 30K new tokens. /compact-settings shows and changes the limit.`
const STOPPED = `Tau stopped here, because summaries no longer help: ${AGAIN}`
const FULL = `${STOPPED}, 6 times in a row, and the model has no more room (200K window). One still leaves 30K tokens`

/** The lowest limit /compact-settings offers: summaries start at 16,000 tokens. */
const LOW_LIMIT = { state: { autoCompactWindowTokens: 100_000, autoCompactThresholdPercent: 20 } }
/** With 200,000 tokens: summaries start at 167,000, and one step with `LARGE_FILES` is enough. */
const MODEL_200K = ['--model', 'claude-haiku-4-5'], LARGE_FILES = 140_000
const times = (count, ...round) => Array.from({ length: count }, () => round).flat()
/** A job with them, until six summaries in a row did not help. */
const UNTIL_STOPPED = [...times(6, 30, 170, S), 30, 170]

const asksForSummary = body => JSON.stringify(body.messages.at(-1)).includes('create a detailed summary')
const offers = (body, name) => body.tools.some(tool => tool.name === name)

/**
 * Tau's own instructions and tools take 30,000 tokens and each step adds `growth`. A job has
 * `steps` steps. `kinds` tells the requests apart: the size in thousands, or a summary.
 */
async function paceLab({ growth, steps = Infinity, state, env }) {
  const kinds = []
  let made = 0
  const size = body => 30_000 + growth * body.messages.filter(({ role }) => role === 'assistant').length
  const lab = await openLab('pace', {
    state, env: { DISABLE_AUTO_COMPACT: '', ...env }, countTokens: size,
    reply: body => {
      if (asksForSummary(body)) { kinds.push(S); return SUMMARY }
      kinds.push(size(body) / 1000)
      // Or a job that nothing stops would run until the test does.
      if (kinds.length > 60) return 'GAVE-UP'
      return ++made % (steps + 1) ? [{ name: 'Glob', input: { pattern: `*.${made}` } }] : 'JOB-DONE'
    },
  })
  return Object.assign(lab, { kinds })
}

const withoutMarkers = value => Array.isArray(value) ? value.map(withoutMarkers)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'cache_control').map(([key, inner]) => [key, withoutMarkers(inner)]))
    : value
const asBlocks = message => (typeof message.content === 'string' ? { ...message, content: [{ type: 'text', text: message.content }] } : message)
/** Each request goes on from the one before, so the provider finds its cache again; after a summary a new one begins. */
function goOnFromEachOther(requests) {
  for (const [at, before] of requests.slice(0, -1).entries()) {
    if (asksForSummary(before)) continue
    const after = requests[at + 1]
    assert.deepEqual(withoutMarkers(after.tools), withoutMarkers(before.tools))
    assert.deepEqual(withoutMarkers(after.system), withoutMarkers(before.system))
    assert.deepEqual(withoutMarkers(after.messages.slice(0, before.messages.length)).map(asBlocks), withoutMarkers(before.messages).map(asBlocks))
  }
}
const results = events => events.filter(event => event.type === 'result').map(event => event.result)
const begins = (text, beginning) => assert.equal(text.slice(0, beginning.length), beginning)

await terminalTests(import.meta.url, {
  async 'with a limit below what Tau takes, a job goes on with a summary every ten steps, also in a chat opened again'() {
    const lab = await paceLab({ ...LOW_LIMIT, growth: 1_000, steps: 16 })
    try {
      const session = '11111111-2222-4333-8444-555555555561'
      const run = await lab.print('do it', ['--session-id', session])
      assert.equal(run.code, 0, run.stderr)
      assert.deepEqual(results(run.events), ['JOB-DONE'])
      assert.deepEqual(lab.kinds, [30, S, 30, S, 30, S, ...TEN_STEPS, S, 30, 31, 32, 33])
      goOnFromEachOther(lab.requests)

      lab.kinds.length = 0
      const again = await lab.print('and more', ['--resume', session])
      assert.deepEqual(results(again.events), ['JOB-DONE'])
      assert.deepEqual(lab.kinds, [34, 35, 36, 37, 38, 39, S, ...TEN_STEPS, S, 30])
      goOnFromEachOther(lab.requests)

      assert.ok(!JSON.stringify(lab.requests).includes(AGAIN), 'the model never reads it')
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async 'files as large as the window stop a job after six summaries, and the next message goes on'() {
    const lab = await paceLab({ growth: LARGE_FILES })
    try {
      const { code, events } = await lab.print(['do it', 'go on'], MODEL_200K)
      assert.deepEqual(lab.kinds, [...UNTIL_STOPPED, /* go on */ ...times(6, S, 30, 170)])
      assert.equal(code, 1)
      assert.equal(results(events).length, 2)
      for (const said of results(events)) {
        begins(said, FULL)
        assert.match(said, /\/model.*\/clear\. Your next message lets Tau go on\.$/)
      }
      goOnFromEachOther(lab.requests)
      assert.ok(!JSON.stringify(lab.requests).includes(AGAIN), 'the model never reads it')
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async 'an agent that stops so gives the reason to the conversation it works for'() {
    let asked = 0
    const isAgent = body => !offers(body, 'Agent')
    const kinds = []
    const lab = await openLab('pace', {
      // A model with a million tokens, held at 200,000 by the environment: full at 177,000.
      env: { DISABLE_AUTO_COMPACT: '', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000' },
      countTokens: body => 30_000 + (isAgent(body) ? 150_000 * body.messages.filter(({ role }) => role === 'assistant').length : 0),
      reply: body => {
        kinds.push(`${isAgent(body) ? 'agent' : 'main'}${asksForSummary(body) ? ' summary' : ''}`)
        if (asksForSummary(body)) return SUMMARY
        if (isAgent(body)) return kinds.length > 60 ? 'GAVE-UP' : [{ name: 'Glob', input: { pattern: `*.${kinds.length}` } }]
        return asked++ ? 'MAIN-DONE' : [{ name: 'Agent', input: { description: 'look', prompt: 'look at everything', subagent_type: 'general-purpose' } }]
      },
    })
    try {
      const { code, events } = await lab.print('use an agent')
      assert.equal(code, 0)
      assert.deepEqual(results(events), ['MAIN-DONE'])
      assert.equal(kinds.filter(kind => kind === 'agent summary').length, 6)
      begins(toolResults(lab.requests.at(-1)).at(-1).text, FULL)
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  ...Object.fromEntries(Object.keys(MODELS).map(provider => [`${provider}: a provider that refuses after every summary ends the turn`, async () => {
    const TOO_LONG = { message: "This model's maximum context length is 32768 tokens. However, you requested 70000 tokens.", type: 'invalid_request_error', code: 'context_length_exceeded' }
    const kinds = []
    const lab = await openProviderLab('pace', provider, {
      env: { CLAUDE_CODE_MAX_RETRIES: '0', DISABLE_AUTO_COMPACT: '' },
      answer({ body }, writer) {
        const rows = body.input ?? body.messages
        const say = text => { writer.begin(); writer.text(text); writer.end() }
        if (JSON.stringify(rows.slice(-3)).includes('create a detailed summary')) { kinds.push(S); return say(SUMMARY) }
        if (kinds.length > 60) return say('GAVE-UP')
        if (rows.some(row => row.type === 'function_call' || row.tool_calls)) {
          kinds.push('refused')
          if (provider !== 'openai') return writer.refuse(400, TOO_LONG)
          writer.begin()
          return writer.fail(TOO_LONG)
        }
        kinds.push('call')
        writer.begin()
        writer.call('Glob', { pattern: `*.${kinds.length}` })
        writer.end()
      },
    })
    try {
      const { code, events } = await lab.lab.print(['do it', 'go on'], ['--model', MODELS[provider]])
      // Far below the limit, each refusal is asked about once more.
      const refused = ['refused', 'refused'], step = [S, 'call', ...refused]
      assert.deepEqual(kinds, ['call', ...refused, ...step, ...step, ...step, /* go on */ ...refused, ...step, ...step, ...step])
      assert.equal(code, 1)
      assert.equal(results(events).length, 2)
      for (const said of results(events)) begins(said, `${STOPPED}, 3 times in a row, and the provider takes no more.`)
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  }])),

  async 'a chat with room after its summaries has each of them when it is full, and nothing is noted'() {
    const lab = await paceLab({ state: { autoCompactWindowTokens: 100_000 }, growth: 9_000, steps: 29 })
    try {
      const session = '11111111-2222-4333-8444-555555555562', round = [30, 39, 48, 57, 66, 75]
      const run = await lab.print('do it', ['--session-id', session])
      assert.deepEqual(results(run.events), ['JOB-DONE'])
      assert.deepEqual(lab.kinds, [...round, S, ...round, S, ...round, S, ...round, S, ...round])
      const folder = join(lab.config, 'projects'), file = readdirSync(folder, { recursive: true }).find(name => name.endsWith(`${session}.jsonl`))
      const saved = readFileSync(join(folder, file), 'utf8')
      assert.ok(saved.includes('"compact_boundary"') && !saved.includes('"refills"'), 'saved as before')
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async 'a window says it once, and /compact-settings warns of the limit until it is raised'(pty) {
    const lab = await paceLab({ ...LOW_LIMIT, growth: 1_000, steps: 16 })
    try {
      const terminal = await lab.terminal(pty, { columns: 110, rows: 60 })
      const shown = text => terminal.screen().replace(/\s+/g, ' ').split(text).length - 1
      await terminal.submit('do it')
      await terminal.shows(/JOB-DONE/, 60_000)
      await waitFor(() => shown(WAITS) === 1, 'the notice', 20_000, terminal.details)
      assert.deepEqual(lab.kinds, [30, S, 30, S, 30, S, ...TEN_STEPS, S, 30, 31, 32, 33])

      const warning = /Low: Tau's own instructions and tools already take about \d+K tokens here, which leaves nothing for the chat\. Summaries would come often, and each one costs a request\./
      await terminal.submit('/compact-settings')
      await terminal.shows(/Compact at 20%[^]*Esc cancel/)
      await terminal.shows(warning)
      await terminal.pressUntil(/Compact at +90%/, RIGHT)
      await terminal.hides(/Low: Tau/)
      await terminal.press(ESCAPE)
      await terminal.hides(/Esc cancel/)
      await terminal.submit('/compact-settings status')
      await terminal.shows(warning)
      assert.equal(shown('Automatic summaries help little here'), 1, 'said once')
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },

  async 'a goal pauses when Tau stops, and /goal resume goes on'(pty) {
    const lab = await paceLab({ growth: LARGE_FILES })
    try {
      const terminal = await lab.terminal(pty, { args: MODEL_200K, columns: 110, rows: 60 })
      const screen = () => terminal.screen().replace(/\s+/g, ' ')
      await terminal.submit('/goal every file is checked')
      await waitFor(() => screen().includes('Goal paused: the turn ended with a full context window.'), 'the pause', 60_000, terminal.details)
      assert.ok(screen().includes(FULL), terminal.details())
      await pause(1500)
      assert.deepEqual(lab.kinds, UNTIL_STOPPED, 'nothing more by itself')
      await terminal.submit('/goal resume')
      await waitFor(() => lab.kinds.length >= UNTIL_STOPPED.length + 18, 'six more summaries', 60_000, terminal.details)
      await pause(1500)
      assert.deepEqual(lab.kinds, [...UNTIL_STOPPED, ...times(6, S, 30, 170)])
      assert.deepEqual(lab.failures, [])
    } finally {
      await lab.close()
    }
  },
})
