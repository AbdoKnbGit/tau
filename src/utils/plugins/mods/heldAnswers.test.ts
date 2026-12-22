/** Run: bun test ./src/utils/plugins/mods/heldAnswers.test.ts */
import { afterEach, describe, expect, test } from 'bun:test'
import {
  applyWordingChange,
  askToolsAgain,
  dropModAnswers,
  holdPromptAnswer,
  modToolPlacement,
  setToolDescriber,
  type ToolDescriber,
  wordTool,
} from './heldAnswers.js'

afterEach(() => setToolDescriber(undefined))

describe('what mods answered about a prompt', () => {
  test('is asked once per prompt, until the conversation starts over', async () => {
    let asked = 0
    const ask = async () => ++asked
    expect(await holdPromptAnswer('a', ask)).toBe(1)
    expect(await holdPromptAnswer('a', ask)).toBe(1)
    expect(await holdPromptAnswer('b', ask)).toBe(2)
    dropModAnswers()
    expect(await holdPromptAnswer('a', ask)).toBe(3)
  })

  test('one asker giving up does not fail the others who wait for the same answer', async () => {
    const stopped = holdPromptAnswer('a', async () => {
      await Bun.sleep(5)
      throw new Error('stopped')
    })
    const others = [holdPromptAnswer('a', async () => 'mine'), holdPromptAnswer('a', async () => 'theirs')]
    await expect(stopped).rejects.toThrow('stopped')
    // The first of them asks for itself, and its answer is held for the rest.
    expect(await Promise.all(others)).toEqual(['mine', 'mine'])
    expect(await holdPromptAnswer('a', async () => 'later')).toBe('mine')
  })

  test('one that failed for everybody is asked for again', async () => {
    const fail = async () => { throw new Error('no') }
    await expect(holdPromptAnswer('a', fail)).rejects.toThrow('no')
    expect(await holdPromptAnswer('a', async () => 'yes')).toBe('yes')
  })
})

describe('how mods word a tool', () => {
  const tool = { name: 'Read' } as Parameters<typeof wordTool>[0]
  const describer = (ask: ToolDescriber['ask']): ToolDescriber => ({
    facts: (of, description) => ({ tool: of.name, description, provider: { plugin: 'engine', tier: 'core' } }),
    ask,
  })

  test('holds for the conversation, unless the mod would pay for the prompt again', async () => {
    let words = 'one', breakPromptCache = false
    setToolDescriber(describer(async () => ({ description: words, breakPromptCache })))
    expect(await wordTool(tool, 'own')).toEqual({ description: 'one' })
    words = 'two'
    expect(await wordTool(tool, 'own')).toEqual({ description: 'one' })
    askToolsAgain()
    expect(await wordTool(tool, 'own')).toEqual({ description: 'one' })
    breakPromptCache = true
    askToolsAgain()
    expect(await wordTool(tool, 'own')).toEqual({ description: 'two' })
  })

  test('a mod that fails leaves the tool as it is, and one that moves it is remembered', async () => {
    setToolDescriber(describer(async () => { throw new Error('no') }))
    expect(await wordTool(tool, 'own')).toEqual({ description: 'own' })
    expect(modToolPlacement('Read')).toBeUndefined()
    setToolDescriber(describer(async ({ description }) => ({ description, isDeferred: true })))
    await wordTool(tool, 'own')
    expect(modToolPlacement('Read')).toBe(true)
    setToolDescriber(undefined)
    expect(modToolPlacement('Read')).toBeUndefined()
  })

  test('a late answer of a mod since replaced moves nothing', async () => {
    let answer = (_: { description: string; isDeferred: boolean }) => {}
    setToolDescriber(describer(() => new Promise(resolve => { answer = resolve })))
    const asked = wordTool(tool, 'own')
    setToolDescriber(describer(async ({ description }) => ({ description })))
    answer({ description: 'old', isDeferred: true })
    expect(await asked).toEqual({ description: 'old' })
    expect(modToolPlacement('Read')).toBeUndefined()
  })

  test('text put around a description stays around a lane\'s own, and a new one replaces it', () => {
    expect(applyWordingChange('lane', undefined)).toBe('lane')
    expect(applyWordingChange('lane', { engine: 'own', worded: 'before own after' })).toBe('before lane after')
    expect(applyWordingChange('lane', { engine: 'own', worded: 'new' })).toBe('new')
    expect(applyWordingChange('lane', { engine: '', worded: 'new' })).toBe('new')
  })
})
