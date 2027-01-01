/**
 * Run: bun test src/services/compact/summaryPace.test.ts
 *
 * A chat works step by step as it does in the query loop, with sizes that the
 * test picks. What a summary brought is read from its messages alone.
 */
import { describe, expect, test } from 'bun:test'
import {
  createCommandInputMessage,
  createCompactBoundaryMessage,
  createUserMessage,
  formatCommandInputTags,
} from '../../utils/messages.js'
import { tokenCountWithEstimation } from '../../utils/tokens.js'
import { describeStop, describeWait, planSummary, type SummaryPlan } from './summaryPace.js'

type Chat = {
  steps: number
  /** Tokens right after a summary, and at the start. */
  left?: number
  /** Tokens each step adds: always the same, or by the number of the step. */
  growth: number | ((step: number) => number)
  /** Where automatic summaries start, and where they would without a limit set below that. */
  limit: number
  modelLimit: number
  /** The user picks another limit before this step. */
  picks?: { step: number; limit: number }
  /** The provider refuses the chat from this size on, whatever Tau counts. */
  refusedAt?: number
  /** The user writes before every n-th step. */
  writesEvery?: number
  /** The user tells Tau to go on whenever it stopped. */
  goesOn?: boolean
  /** The chat is closed and opened again before every step. */
  reopened?: boolean
}

let id = 0
const answer = (prompt: number, output: number) =>
  ({
    type: 'assistant', uuid: `answer-${++id}`, timestamp: '',
    message: {
      id: `message-${id}`, role: 'assistant', model: 'any', content: [{ type: 'tool_use', id: `call-${id}`, name: 'Read', input: {} }],
      usage: { input_tokens: 10, cache_read_input_tokens: prompt - 10, cache_creation_input_tokens: 0, output_tokens: output },
    },
  }) as never
const result = () =>
  createUserMessage({ content: [{ type: 'tool_result', tool_use_id: `call-${id}`, content: '' }], toolUseResult: {} }) as never
const compacted = (refills?: SummaryPlan['refills']) => {
  const boundary = createCompactBoundaryMessage('auto', 0)
  if (refills) (boundary.compactMetadata as Record<string, unknown>).refills = refills
  return [boundary, createUserMessage({ content: 'THE-SUMMARY', isCompactSummary: true, isVisibleInTranscriptOnly: true })] as never[]
}

/** The steps before which a summary was made, the ones at which Tau stopped, and how large the chat got. */
function work({ steps, left = 30_000, growth, limit: first, modelLimit, picks, refusedAt = Infinity, writesEvery, goesOn, reopened }: Chat) {
  let messages = [createUserMessage({ content: 'do it' })] as never[], size = left
  const summaries: number[] = [], stops: number[] = [], told: SummaryPlan[] = []
  let biggest = 0
  for (let step = 1; step <= steps; step++) {
    if (writesEvery && step > 1 && step % writesEvery === 1 % writesEvery) messages.push(createUserMessage({ content: 'go on' }) as never)
    if (reopened) messages = JSON.parse(JSON.stringify(messages))
    const tokens = tokenCountWithEstimation(messages), isRefused = size >= refusedAt
    const limit = picks && step >= picks.step ? picks.limit : first
    if (isRefused || tokens >= limit) {
      const ask = () => planSummary(messages, tokens, limit, isRefused ? 'provider' : tokens >= modelLimit ? 'model' : undefined)
      let plan = ask()
      if (plan.isNew) told.push(plan)
      if (plan.action === 'stop') {
        stops.push(step)
        if (!goesOn) return { summaries, told, stops, plan, biggest }
        messages.push(createUserMessage({ content: 'go on' }) as never)
        plan = ask()
      }
      if (plan.action === 'summarize') {
        summaries.push(step)
        messages = compacted(plan.refills)
        size = left
      }
    }
    const more = typeof growth === 'number' ? growth : growth(step)
    messages.push(answer(size, more), result())
    size += more
    biggest = Math.max(biggest, size)
  }
  return { summaries, told, stops, biggest }
}
/** When summaries came before there was a pace: as soon as the chat is full. */
function everyTime({ steps, left = 30_000, growth, limit }: Chat): number[] {
  const summaries: number[] = []
  for (let step = 1, size = 0; step <= steps; step++) {
    if (size >= limit) summaries.push(step)
    if (step === 1 || size >= limit) size = left
    size += typeof growth === 'number' ? growth : growth(step)
  }
  return summaries
}
/** Always the same sizes, as different as in real work. */
const uneven = (seed: number, from: number, to: number) => (step: number) =>
  Math.round(from + (to - from) * (((step + seed) * 2654435761) % 4294967296) / 4294967296)
const upTo = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, at) => first + at)

const MODEL_1M = { limit: 967_000, modelLimit: 967_000 }
const MODEL_200K = { limit: 167_000, modelLimit: 167_000 }
const MODEL_64K = { limit: 31_000, modelLimit: 31_000 }
/** "Compact at 20%" with a cap of 100K, on a model with a million. */
const LOW_LIMIT = { limit: 16_000, modelLimit: 967_000 }

describe('a chat with room after its summaries', () => {
  for (const [name, chat] of Object.entries({
    'small steps': { ...MODEL_200K, steps: 2_000, left: 60_000, growth: uneven(1, 200, 5_000) },
    'big steps': { ...MODEL_200K, steps: 2_000, left: 60_000, growth: uneven(2, 5_000, 25_000) },
    'little room, small steps': { ...MODEL_200K, steps: 2_000, left: 143_000, growth: uneven(3, 200, 5_000) },
    'a million tokens': { ...MODEL_1M, steps: 5_000, left: 80_000, growth: uneven(4, 200, 9_000) },
    'a cap of 100K': { ...MODEL_1M, limit: 67_000, steps: 2_000, left: 35_000, growth: uneven(5, 200, 6_000) },
    'a small model, and few tools': { ...MODEL_64K, steps: 1_000, left: 9_000, growth: uneven(6, 200, 5_000) },
  }))
    test(`${name}: gets each summary when it always did`, () => {
      const { summaries, told, stops } = work(chat)
      expect(summaries).toEqual(everyTime(chat))
      expect(summaries.length).toBeGreaterThan(20)
      expect(told).toEqual([])
      expect(stops).toEqual([])
    })

  test('full again at once, now and then: every summary is made', () => {
    // Two huge steps in a row, then a long stretch of small ones.
    const chat = { ...MODEL_200K, steps: 1_000, left: 60_000, growth: (step: number) => (step % 60 < 2 ? 120_000 : 2_000) }
    const { summaries, told, stops } = work(chat)
    expect(summaries).toEqual(everyTime(chat))
    expect(told).toEqual([])
    expect(stops).toEqual([])
  })
})

describe('a limit below what a summary leaves', () => {
  const chat = { ...LOW_LIMIT, steps: 100, growth: 1_000 }
  const apart = [2, 3, 4, 14, 24, 34, 44, 54, 64, 74, 84, 94]

  test('three summaries in a row, then one every ten steps, said once', () => {
    expect(everyTime(chat).length).toBe(99)
    const { summaries, told, stops, biggest } = work(chat)
    expect(summaries).toEqual(apart)
    expect(told.length).toBe(1)
    expect(stops).toEqual([])
    expect(biggest).toBe(40_000)
  })

  test('the same when the user writes in between, or the chat is opened again', () => {
    for (const more of [{ writesEvery: 1 }, { writesEvery: 2 }, { writesEvery: 7 }, { reopened: true }, { reopened: true, writesEvery: 3 }])
      expect(work({ ...chat, ...more })).toMatchObject({ summaries: apart, told: [{}] })
  })

  test('said once, also where summaries help now and then', () => {
    const between = { ...MODEL_200K, limit: 36_000, steps: 3_000, growth: uneven(7, 200, 5_000) }
    for (const reopened of [false, true]) {
      const { summaries, told } = work({ ...between, reopened })
      expect(told.length).toBe(1)
      expect(summaries.length).toBeLessThan(everyTime(between).length / 2)
    }
  })

  test('said once, also where the model is full after two steps', () => {
    const { summaries, told, biggest } = work({ limit: 36_000, modelLimit: 50_000, left: 31_000, steps: 40, growth: 10_000, writesEvery: 1 })
    expect(summaries.slice(0, 6)).toEqual([2, 3, 4, 6, 8, 10])
    expect(told.length).toBe(1)
    expect(biggest).toBe(51_000)
  })

  test('a limit picked in the middle of a chat: nobody is left without the notice', () => {
    for (const [step, more] of [
      // Before the first summary, and after some: the last one left more than the new limit, too.
      [10, [11, 12, 22, 32]], [80, [81, 91, 101, 111]], [130, [131, 141, 151, 161]], [250, [251, 261, 271, 281]],
    ] as const) {
      const { summaries, told } = work({ ...MODEL_200K, steps: 300, left: 40_000, growth: 2_000, picks: { step, limit: 36_000 } })
      expect(summaries.filter(at => at >= step).slice(0, 5)).toEqual([step, ...more])
      expect(told.length).toBe(1)
    }
  })

  test('a raised limit counts at once', () => {
    const messages = [...compacted({ early: 7, quick: 0 }), ...[30_000, 31_000, 32_000, 33_000].flatMap(size => [answer(size, 1_000), result()])] as never[]
    expect(planSummary(messages, 34_000, 16_000, undefined).action).toBe('wait')
    expect(planSummary(messages, 34_000, 33_500, undefined)).toMatchObject({ action: 'summarize', refills: { early: 0, quick: 0 } })
  })

  test('with larger steps the next one comes after 30,000 new tokens', () => {
    const { summaries, told, stops, biggest } = work({ ...LOW_LIMIT, steps: 100, growth: 8_000 })
    expect(summaries.slice(0, 6)).toEqual([2, 3, 4, 8, 12, 16])
    expect(told.length).toBe(1)
    expect(stops).toEqual([])
    expect(biggest).toBe(62_000)
  })

  test('a summary that makes room for so many is always made', () => {
    for (const chat of [
      { ...LOW_LIMIT, steps: 100, growth: 40_000 },
      { ...MODEL_1M, limit: 67_000, steps: 100, left: 33_000, growth: 12_000 },
      { ...MODEL_200K, limit: 67_000, steps: 100, left: 33_000, growth: 40_000, writesEvery: 1 },
    ])
      expect(work(chat)).toMatchObject({ summaries: everyTime(chat), told: [], stops: [] })
  })
})

describe('at the limit of the model itself', () => {
  test('every summary is made when it always was, until a million tokens went into useless ones', () => {
    for (const [chat, tries] of [
      [{ ...MODEL_200K, left: 50_000, growth: 130_000 }, 6],
      [{ limit: 95_000, modelLimit: 95_000, left: 34_000, growth: 70_000 }, 10],
      [{ ...MODEL_64K, growth: 2_000 }, 31],
      // 32,000 tokens: Tau itself takes them all.
      [{ limit: 27_800, modelLimit: 27_800, left: 31_000, growth: 500 }, 32],
      [{ ...MODEL_1M, left: 50_000, growth: 950_000 }, 3],
    ] as const) {
      const { summaries, told, stops, plan } = work({ ...chat, steps: 400 })
      expect(summaries).toEqual(upTo(2, tries + 1))
      expect(stops).toEqual([tries + 2])
      expect(plan?.refills.quick).toBe(tries)
      expect(told).toEqual([])
    }
  })

  test('a message lets it go on for as long again, and with one in between nothing stops', () => {
    const chat = { ...MODEL_200K, steps: 20, left: 50_000, growth: 130_000 }
    for (const reopened of [false, true]) {
      const { summaries, stops } = work({ ...chat, goesOn: true, reopened })
      expect(stops).toEqual([8, 14, 20])
      expect(summaries).toEqual(upTo(2, 20))
    }
    expect(work({ ...chat, steps: 200, writesEvery: 5 })).toMatchObject({ summaries: upTo(2, 200), stops: [] })
  })

  test('a summary that brought more than a few steps starts the count anew', () => {
    // On a small model: twenty rounds of one step, then a longer one.
    const chat = { ...MODEL_64K, steps: 400, left: 22_000, growth: (step: number) => (step % 30 < 20 ? 9_500 : 1_500) }
    const { summaries, stops } = work(chat)
    expect(summaries).toEqual(everyTime(chat))
    expect(stops).toEqual([])
  })
})

describe('a provider that refuses every step as too long', () => {
  test('ends after three summaries', () => {
    expect(work({ ...MODEL_200K, steps: 400, growth: 5_000, refusedAt: 33_000 })).toMatchObject({ summaries: [2, 3, 4], stops: [5] })
  })

  test('no order of refusals and full chats goes on without end', () => {
    for (let pattern = 0; pattern < 256; pattern++) {
      let messages = [...compacted(), answer(30_000, 10_000), result()] as never[], made = 0
      for (let step = 0; step < 100; step++) {
        const isRefused = Boolean(pattern & (1 << step % 8))
        const plan = planSummary(messages, isRefused ? 15_000 : 40_000, 35_000, isRefused ? 'provider' : 'model')
        if (plan.action !== 'summarize') break
        made++
        messages = [...compacted(plan.refills), answer(30_000, 10_000), result()] as never[]
      }
      expect(made).toBeLessThanOrEqual(25)
    }
  })
})

describe('what counts as a step', () => {
  const kept = (messages: never[]) => {
    const [boundary, summary] = compacted({ early: 5, quick: 5 }) as unknown as [{ compactMetadata: object }, object]
    return [{ ...boundary, compactMetadata: { ...boundary.compactMetadata, preservedSegment: { headUuid: 'x', anchorUuid: 'x', tailUuid: (messages.at(-1) as unknown as { uuid: string }).uuid } } }, summary, ...messages] as never[]
  }

  test('not the answers that the summary kept, nor the message that the user wrote before it', () => {
    const old = [createUserMessage({ content: 'an old wish' }), answer(160_000, 10), result(), answer(161_000, 10), result()] as never[]
    expect(planSummary(kept(old), 200_000, 167_000, 'model')).toMatchObject({ action: 'summarize', refills: { early: 0, quick: 0 } })
    expect(planSummary([...kept(old), answer(60_000, 110_000), result()] as never[], 170_000, 167_000, 'model')).toMatchObject({ action: 'stop', left: 60_000 })
  })

  test('one answer with many tool calls is one', () => {
    const many = Array.from({ length: 12 }, () => answer(30_000, 1_000)).map(row => ({ ...(row as object), message: { ...(row as { message: object }).message, id: 'one' } }))
    const messages = [...compacted({ early: 2, quick: 2 }), ...many.flatMap(row => [row, result()])] as never[]
    expect(planSummary(messages, 31_000, 16_000, undefined)).toMatchObject({ action: 'wait', isNew: true })
  })

  test('a provider that reports no tokens: only the steps count', () => {
    const row = answer(0, 0) as unknown as { message: object }
    const unmeasured = { ...row, message: { ...row.message, usage: { input_tokens: 0, output_tokens: 0 } } }
    const plan = planSummary([...compacted({ early: 5, quick: 5 }), unmeasured, result()] as never[], 40_000, 16_000, undefined)
    expect(plan).toMatchObject({ action: 'wait', isNew: true })
    expect(plan.left).toBeUndefined()
  })

  test('a summary by hand starts anew', () => {
    const messages = [...compacted(), answer(30_000, 1_000), result()] as never[]
    expect(planSummary(messages, 31_000, 16_000, undefined)).toMatchObject({ action: 'summarize', refills: { early: 1, quick: 1 } })
  })

  test('a word typed while the model works, or a command, counts as the user, a finished task does not', () => {
    const queued = (attachment: object) => ({ type: 'attachment', uuid: 'q', attachment: { type: 'queued_command', prompt: 'and the docs too', ...attachment } })
    const next = (...more: object[]) =>
      planSummary([...compacted({ early: 5, quick: 5 }), answer(50_000, 130_000), result(), ...more] as never[], 180_000, 167_000, 'model')
    expect(next().action).toBe('stop')
    expect(next(queued({ commandMode: 'prompt' }))).toMatchObject({ action: 'summarize', refills: { quick: 0 } })
    expect(next(queued({ commandMode: 'task-notification' })).action).toBe('stop')
    expect(next(createCommandInputMessage(formatCommandInputTags('goal', 'resume'))).action).toBe('summarize')
  })
})

test('what the user reads', () => {
  const plan = { action: 'wait', refills: { early: 3, quick: 3 }, isNew: true, left: 30_400 } as const
  expect(describeWait(plan, 16_000)).toBe(
    "Automatic summaries help little here: the chat was full again within 3 steps, 3 times in a row. They start at 16K tokens. One still leaves 30K tokens (Tau's own instructions and tools included). To save requests, each one now waits for 10 steps or 30K new tokens. /compact-settings shows and changes the limit.",
  )
  expect(describeWait({ ...plan, left: undefined }, 16_000)).toContain(' They start at 16K tokens. To save requests, each one now waits')
  expect(describeStop({ ...plan, refills: { early: 6, quick: 6 } }, 200_000, 'model')).toBe(
    "Tau stopped here, because summaries no longer help: the chat was full again within 3 steps, 6 times in a row, and the model has no more room (200K window). One still leaves 30K tokens (Tau's own instructions and tools included). Ask for smaller files or outputs, choose a model with a larger window (/model), or start fresh with /clear. Your next message lets Tau go on.",
  )
  expect(describeStop(plan, 200_000, 'provider')).toContain('3 times in a row, and the provider takes no more.')
})
