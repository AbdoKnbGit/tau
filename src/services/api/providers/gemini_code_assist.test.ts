/**
 * Code Assist SSE parser tests.
 *
 * Run: bun run src/services/api/providers/gemini_code_assist.test.ts
 */

import {
  ANTIGRAVITY_MODEL_IDS,
  ANTIGRAVITY_MODELS,
  ANTIGRAVITY_PICKER_MODELS,
  antigravityLoadCodeAssistHeaders,
  antigravityOnboardUserBody,
  antigravityOnboardUserHeaders,
  checkCodeAssistAccountAccess,
  codeAssistAntigravityOnboardTierId,
  codeAssistEligibilityErrorMessage,
  codeAssistOwnTierIds,
  codeAssistValidationNotice,
  codeAssistGenerationBases,
  codeAssistHasEligibleTier,
  antigravityGenerationHostCount,
  codeAssistGenerationBasesForModel,
  codeAssistOnboardingDecision,
  describeAntigravityEntitlementGap,
  executorForModel,
  recordAntigravityGeminiHostExhausted,
  _resetAntigravityGeminiHostCooldownForTest,
  getAntigravityModelDisplayName,
  isAntigravityGeminiModel,
  isAntigravityModelId,
  isHiddenAntigravityPickerModel,
  parseCodeAssistSSE,
  resolveAntigravityWireModel,
  wrapForCodeAssist,
} from './gemini_code_assist.js'
import {
  ANTIGRAVITY_API_VERSION,
  ANTIGRAVITY_HUB_USER_AGENT,
} from '../../../constants/antigravity.js'
import type { GeminiStreamChunk } from '../adapters/gemini_to_anthropic.js'

let passed = 0
let failed = 0

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn()
    passed++
    console.log(`  ok  ${name}`)
  } catch (e: any) {
    failed++
    console.log(`  FAIL ${name}: ${e?.message ?? String(e)}`)
  }
}

function assert(cond: unknown, hint: string): void {
  if (!cond) throw new Error(hint)
}

function streamFromStrings(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    },
  })
}

async function collect(chunks: string[]): Promise<GeminiStreamChunk[]> {
  const parsed: GeminiStreamChunk[] = []
  for await (const chunk of parseCodeAssistSSE(streamFromStrings(chunks))) {
    parsed.push(chunk)
  }
  return parsed
}

async function main(): Promise<void> {
  console.log('gemini code assist sse parser:')

  await test('wire normalization leaves caller configuration and Claude history unchanged', () => {
    const input = {
      generationConfig: { maxOutputTokens: 128, temperature: 0 },
      contents: [{ role: 'model', parts: [
        { functionResponse: { name: 'lookup', response: { result: 'ok' } } },
        { thoughtSignature: 'original-signature' },
      ] }],
    }
    const before = JSON.stringify(input)
    const gemini = wrapForCodeAssist('gemini-3.8-flash-low', 'project', input)
    assert((gemini.request.generationConfig as any).maxOutputTokens === undefined, 'Gemini wire normalization missing')
    const claude = wrapForCodeAssist('claude-sonnet-4-6', 'project', input)
    assert((claude.request.contents as any)[0].role === 'user', 'Claude tool response role was not normalized')
    assert(JSON.stringify(input) === before, 'wire normalization mutated caller input')
  })

  await test('parses multi-line usage event with cache reads', async () => {
    const chunks = await collect([
      'data: {"response":{\n',
      'data: "usageMetadata":{\n',
      'data: "promptTokenCount":35862,\n',
      'data: "cachedContentTokenCount":15105,\n',
      'data: "candidatesTokenCount":90\n',
      'data: }}}\n\n',
    ])

    assert(chunks.length === 1, `expected 1 chunk, got ${chunks.length}`)
    const usage = chunks[0]?.usageMetadata
    assert(usage?.promptTokenCount === 35862, `promptTokenCount=${usage?.promptTokenCount}`)
    assert(usage?.cachedContentTokenCount === 15105, `cachedContentTokenCount=${usage?.cachedContentTokenCount}`)
    assert(usage?.candidatesTokenCount === 90, `candidatesTokenCount=${usage?.candidatesTokenCount}`)
  })

  await test('keeps single-line event and done handling intact', async () => {
    const chunks = await collect([
      'data: {"response":{"candidates":[{"content":{"parts":[{"text":"o',
      'k"}]}}]}}\n\n',
      'data: [DONE]\n\n',
      'data: {"response":{"usageMetadata":{"promptTokenCount":1}}}\n\n',
    ])

    assert(chunks.length === 1, `expected 1 chunk, got ${chunks.length}`)
    const text = chunks[0]?.candidates?.[0]?.content?.parts?.[0]?.text
    assert(text === 'ok', `text=${text}`)
  })

  await test('flushes final unterminated event', async () => {
    const chunks = await collect([
      'data: {"response":{"usageMetadata":{"promptTokenCount":10,"cachedContentTokenCount":4}}}',
    ])

    assert(chunks.length === 1, `expected 1 chunk, got ${chunks.length}`)
    assert(chunks[0]?.usageMetadata?.cachedContentTokenCount === 4, 'cache read tokens missing')
  })

  await test('routes Gemini 3.5 Flash variants through Antigravity', async () => {
    assert(
      ANTIGRAVITY_MODELS.some(model => model.id === 'gemini-3.5-flash-high'),
      'missing Gemini 3.5 Flash High from Antigravity catalog',
    )
    assert(
      ANTIGRAVITY_MODELS.some(model => model.id === 'gemini-3.5-flash-medium'),
      'missing Gemini 3.5 Flash Medium from Antigravity catalog',
    )
    assert(
      ANTIGRAVITY_MODELS.some(model => model.id === 'gemini-3.5-flash-low'),
      'missing Gemini 3.5 Flash Low from Antigravity catalog',
    )
    assert(executorForModel('gemini-3.5-flash-high') === 'antigravity', 'high variant must use Antigravity')
    assert(executorForModel('gemini-3.5-flash-medium') === 'antigravity', 'medium variant must use Antigravity')
    assert(executorForModel('gemini-3.5-flash-low') === 'antigravity', 'low variant must use Antigravity')
    assert(executorForModel('gemini-3-flash') === 'antigravity', 'Gemini 3 Flash must use Antigravity')
    assert(executorForModel('gemini-3-flash-agent') === 'cli', 'backend wire key must not be exposed as a public model id')
    assert(executorForModel('gemini-3.5-flash-extra-low') === 'cli', 'backend wire key must not be exposed as a public model id')
    assert(
      getAntigravityModelDisplayName('claude-opus-4-6-thinking') === 'Claude Opus 4.6',
      'Claude Opus label should not include thinking/via suffix',
    )
  })

  await test('preserves 3.7 Flash wire ids while keeping 3.6 and 3.8 tiered', async () => {
    for (const generation of ['3.6', '3.7', '3.8'] as const) {
      for (const [level, label] of [['high', 'High'], ['medium', 'Medium'], ['low', 'Low']] as const) {
        const id = `gemini-${generation}-flash-${level}`
        const wireId = generation === '3.7' ? id : `gemini-${generation}-flash-tiered`
        const name = `Gemini ${generation} Flash (${label})`
        const pickerModel = ANTIGRAVITY_PICKER_MODELS.find(model => model.id === id)
        assert(getAntigravityModelDisplayName(id) === name, `${id} lost its display name`)
        assert(generation === '3.8' ? pickerModel?.name === name : pickerModel === undefined,
          `${id} has the wrong picker visibility`)
        assert(executorForModel(id) === 'antigravity', `${id} must use Antigravity`)
        assert(
          resolveAntigravityWireModel(id) === wireId,
          `${id} must use ${wireId}`,
        )
        assert(resolveAntigravityWireModel(id.toUpperCase()) === wireId, `${id} must normalize case`)
        const thinkingConfig = { thinkingLevel: level, includeThoughts: false }
        const wrapped = wrapForCodeAssist(id, 'project', { generationConfig: { thinkingConfig } })
        assert(wrapped.model === wireId, `${id} envelope must use ${wireId}`)
        assert(
          (wrapped.request.generationConfig as any).thinkingConfig.thinkingLevel === level,
          `${id} must preserve its thinking level`,
        )
        // Membership in the Antigravity Gemini set is what turns on the
        // implicit-cache discipline (prefix pad, commit-window pacing,
        // per-session endpoint affinity) for these ids.
        assert(isAntigravityGeminiModel(id), `${id} must get the Antigravity cache discipline`)
      }
    }
  })

  await test('gemini-3-flash is hidden from the picker but stays routable', async () => {
    // Hidden from selection: its channel commits the implicit cache slowly
    // and misses replicas often (measured 64-71% vs 85-93% on 3.5/Claude).
    assert(
      !ANTIGRAVITY_PICKER_MODELS.some(model => model.id === 'gemini-3-flash'),
      'gemini-3-flash must not appear in the model picker',
    )
    assert(
      ANTIGRAVITY_PICKER_MODELS.some(model => model.id === 'gemini-3.8-flash-low'),
      'picker must keep the healthy Antigravity models',
    )
    // Still fully routable for saved configs / explicit --model:
    assert(ANTIGRAVITY_MODEL_IDS.has('gemini-3-flash'), 'gemini-3-flash must stay routable')
    assert(executorForModel('gemini-3-flash') === 'antigravity', 'routing must be unchanged')
    assert(
      isAntigravityGeminiModel('gemini-3-flash'),
      'cache discipline must still cover explicit gemini-3-flash use',
    )
  })

  await test('picker offers only Gemini 4 and 3.8 Flash while retired Gemini sessions keep cache routing', () => {
    const visible = ANTIGRAVITY_PICKER_MODELS.filter(model => model.id.startsWith('gemini-'))
    const expected = [
      ['gemini-4-neon', ['xhigh', 'high', 'medium', 'low']],
      ['gemini-4-carbon', ['high', 'medium', 'low']],
      ['gemini-4-argon', ['high', 'medium', 'low']],
      ['gemini-helium', ['xhigh', 'high', 'medium', 'low']],
      ['gemini-4-hydrogen', ['xhigh', 'high', 'medium', 'low']],
      ['gemini-3.8-flash', ['high', 'medium', 'low']],
    ].flatMap(([model, levels]) => (levels as string[]).map(level => `${model}-${level}`))
    assert(JSON.stringify(visible.map(model => model.id)) === JSON.stringify(expected),
      `unexpected Gemini picker rows: ${visible.map(model => model.id).join(', ')}`)
    for (const id of [
      ...['3.7', '3.6', '3.5'].flatMap(version =>
        ['high', 'medium', 'low'].map(level => `gemini-${version}-flash-${level}`)),
      'gemini-3.1-pro-high', 'gemini-3.1-pro-low',
    ]) {
      assert(!visible.some(model => model.id === id), `${id} must be hidden`)
      assert(isHiddenAntigravityPickerModel(`models/${id.toUpperCase()}`),
        `${id} saved favorite/current row must also be hidden`)
      assert(executorForModel(id) === 'antigravity', `${id} lost its executor`)
      assert(isAntigravityGeminiModel(id), `${id} lost its cache guards`)
    }
    for (const id of [...expected, 'claude-sonnet-5-5-low', 'gemini-3.1-pro-preview', 'custom-model']) {
      assert(!isHiddenAntigravityPickerModel(id), `${id} must not be hidden`)
    }
  })

  // Antigravity's own level ids and catalog names (agy 1.5.18, 2026-11-26):
  // Neon and Hydrogen add XHigh, which Antigravity's app labels Extra.
  // Helium (2026-12-18) has Hydrogen's four levels, and its ids and catalog
  // names have no "4" (gemini-helium-high, "Gemini Helium (High)").
  const gemini4Levels = {
    neon: ['low', 'medium', 'high', 'xhigh'],
    carbon: ['low', 'medium', 'high'],
    argon: ['low', 'medium', 'high'],
    helium: ['low', 'medium', 'high', 'xhigh'],
    hydrogen: ['low', 'medium', 'high', 'xhigh'],
  } as const
  const gemini4Families = Object.keys(gemini4Levels) as (keyof typeof gemini4Levels)[]
  const levelNames = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' } as const
  const familyId = (family: string) => family === 'helium' ? 'gemini-helium' : `gemini-4-${family}`
  const gemini4Rows = gemini4Families.flatMap(family =>
    gemini4Levels[family].map(level => ({
      family,
      level,
      id: `${familyId(family)}-${level}`,
      name: `Gemini ${family === 'helium' ? '' : '4 '}${family[0]!.toUpperCase()}${family.slice(1)} (${levelNames[level]})`,
      paidPlansOnly: family === 'neon' || family === 'carbon',
    })))
  // The wire thinking config each level sends when the lane asked for none.
  const levelWireConfig = (level: string, includeThoughts: boolean): Record<string, unknown> =>
    level === 'high' ? { thinkingLevel: 'high', includeThoughts }
      : level === 'xhigh' ? { includeThoughts }
        : { includeThoughts, thinkingBudget: -1 }

  await test('Gemini 4 tiers use the upstream thinking format without changing the prompt prefix', () => {
    assert(JSON.stringify(ANTIGRAVITY_MODELS.filter(model => /^gemini-(?:4|helium)-/.test(model.id)).map(model => model.id).sort())
      === JSON.stringify(gemini4Rows.map(row => row.id).sort()), 'Gemini 4 registry rows changed')
    for (const { family, level, id, name, paidPlansOnly } of gemini4Rows) {
      const row = ANTIGRAVITY_PICKER_MODELS.find(model => model.id === id)
      assert(row?.name === name, `${id} display name`)
      assert(getAntigravityModelDisplayName(`models/${id.toUpperCase()}`) === row?.name, `${id} usage label`)
      assert(row?.contextWindow === 1_048_576, `${id} context window`)
      assert(!!row?.tags?.includes('pro-ultra') === paidPlansOnly, `${id} Pro/Ultra tag`)
      assert(executorForModel(id) === 'antigravity', `${id} executor`)
      assert(isAntigravityModelId(id), `${id} lazy tool opt-out`)
      assert(isAntigravityGeminiModel(id), `${id} implicit-cache guards`)
      assert(!isHiddenAntigravityPickerModel(id), `${id} hidden from the picker`)
      assert(resolveAntigravityWireModel(id.toUpperCase()) === id, `${id} wire normalization`)
      const request = {
        sessionId: `${family}-stable-session`,
        systemInstruction: { parts: [{ text: 'Stable system prefix' }] },
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        generationConfig: { thinkingConfig: { thinkingLevel: level, includeThoughts: false } },
      }
      const before = JSON.stringify(request)
      const wrapped = wrapForCodeAssist(id, 'project', request)
      assert(wrapped.model === id, `${id} wire id changed`)
      assert(wrapped.userAgent === 'antigravity', `${id} wrong envelope`)
      const config = (wrapped.request.generationConfig as any).thinkingConfig
      assert(JSON.stringify(config) === JSON.stringify(levelWireConfig(level, false)), `${id} wrong thinking wire format`)
      assert(wrapped.request.sessionId === request.sessionId, `${id} affinity changed`)
      assert(JSON.stringify(wrapped.request.systemInstruction) === JSON.stringify(request.systemInstruction), `${id} system prefix changed`)
      assert(JSON.stringify(wrapped.request.contents) === JSON.stringify(request.contents), `${id} history changed`)
      assert(JSON.stringify(request) === before, `${id} caller input mutated`)
    }
  })

  await test('Gemini 4 wire tier follows explicit reasoning overrides and normalizes mixed configs', () => {
    const cases = [
      ['low', { thinkingLevel: 'high', thinkingBudget: 512 }, 'high'],
      ['high', { thinkingLevel: 'medium' }, 'medium'],
      ['medium', { thinkingLevel: 'low' }, 'low'],
      ['high', { thinkingLevel: 'none' }, 'low'],
      ['high', { thinkingBudget: 0 }, 'low'],
      ['high', { thinkingBudget: 1024 }, 'low'],
      ['low', { thinkingBudget: 8192 }, 'medium'],
      ['medium', { thinkingBudget: 24576 }, 'high'],
      ['medium', { thinkingBudget: -1 }, 'medium'],
    ] as const
    // XHigh, the top level, is Neon's and Hydrogen's only. Elsewhere an xhigh
    // or max request takes the family's top level, High. A budget never
    // selects XHigh, and a dynamic one keeps the selected tier.
    const xhighCases = [
      ['xhigh', { thinkingLevel: 'high' }, 'high', null],
      ['low', { thinkingLevel: 'xhigh' }, 'xhigh', 'high'],
      ['medium', { thinkingLevel: 'max' }, 'xhigh', 'high'],
      ['xhigh', { thinkingLevel: 'XHIGH', thinkingBudget: 512 }, 'xhigh', null],
      ['xhigh', { thinkingLevel: 'none' }, 'low', null],
      ['xhigh', { thinkingBudget: 0 }, 'low', null],
      ['xhigh', { thinkingBudget: 24576 }, 'high', null],
      ['xhigh', { thinkingBudget: -1 }, 'xhigh', null],
    ] as const
    for (const family of gemini4Families) {
      const hasXhigh = (gemini4Levels[family] as readonly string[]).includes('xhigh')
      const familyCases = [
        ...cases,
        ...xhighCases.flatMap(([selected, thinking, withXhigh, withoutXhigh]) => hasXhigh
          ? [[selected, thinking, withXhigh] as const]
          : withoutXhigh ? [[selected, thinking, withoutXhigh] as const] : []),
      ]
      for (const [selected, thinking, expected] of familyCases) {
        const input = { generationConfig: { thinkingConfig: { ...thinking, includeThoughts: true } } }
        const before = JSON.stringify(input)
        const wrapped = wrapForCodeAssist(`${familyId(family)}-${selected}`, 'project', input)
        const config = (wrapped.request.generationConfig as any).thinkingConfig
        assert(wrapped.model === `${familyId(family)}-${expected}`, `${family} ${selected}/${before}: wire tier ${wrapped.model}`)
        assert(config.includeThoughts === true, 'explicit thoughts lost')
        assert(expected === 'high'
          ? config.thinkingLevel === 'high' && !('thinkingBudget' in config)
          : expected === 'xhigh'
            ? !('thinkingLevel' in config) && !('thinkingBudget' in config)
            : config.thinkingBudget === -1 && !('thinkingLevel' in config), `${family} ${selected}/${before}: incompatible thinking fields sent`)
        assert(JSON.stringify(input) === before, 'normalization mutated caller config')
      }
      for (const tier of gemini4Levels[family]) {
        const wrapped = wrapForCodeAssist(`${familyId(family)}-${tier}`, 'project', {})
        const config = (wrapped.request.generationConfig as any)?.thinkingConfig
        assert(wrapped.model === `${familyId(family)}-${tier}`, `${family} ${tier}: wire id changed`)
        if (tier === 'xhigh') {
          // The level is in the id; there is nothing else to send.
          assert(config === undefined, `${family} xhigh: sent a thinking config of its own: ${JSON.stringify(config)}`)
          continue
        }
        assert(tier === 'high' ? config.thinkingLevel === 'high' : config.thinkingBudget === -1,
          `${family} ${tier}: missing default wire thinking config`)
        assert(!('includeThoughts' in config), 'absent thought preference was invented')
      }
    }
    // An xhigh level with nothing else leaves no empty config behind, and the
    // caller's request keeps its own.
    for (const id of ['gemini-4-neon-xhigh', 'gemini-helium-xhigh', 'gemini-4-hydrogen-xhigh']) {
      const input = { generationConfig: { topP: 0.95, thinkingConfig: { thinkingLevel: 'xhigh' } } }
      const before = JSON.stringify(input)
      const wrapped = wrapForCodeAssist(id, 'project', input)
      assert(JSON.stringify(wrapped.request.generationConfig) === '{"topP":0.95}', `${id}: ${JSON.stringify(wrapped.request.generationConfig)}`)
      assert(JSON.stringify(input) === before, `${id}: caller config mutated`)
    }
  })

  await test('Gemini 4 images reach the wire as inline data, and other Gemini 4 ids stay off the per-level path', () => {
    const image = { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } }
    for (const id of ['gemini-4-neon-xhigh', 'gemini-4-neon-low', 'gemini-4-carbon-high', 'gemini-helium-xhigh', 'gemini-helium-low', 'gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-low']) {
      const request = { contents: [{ role: 'user', parts: [{ text: 'What is in this screenshot?' }, image] }] }
      const wrapped = wrapForCodeAssist(id, 'project', request)
      assert(JSON.stringify(wrapped.request.contents) === JSON.stringify(request.contents), `${id} dropped or rewrote the image`)
    }
    // An id outside a family's levels is not a Gemini 4 row and keeps its text.
    // Helium's Minimal level is API only, and its -tiered ids are not picker rows.
    for (const id of ['gemini-4-argon-xhigh', 'gemini-4-carbon-xhigh', 'gemini-4-neon-max', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen-extra',
      'gemini-helium', 'gemini-helium-minimal', 'gemini-helium-tiered-high', 'gemini-4-helium-high']) {
      assert(!isAntigravityModelId(id), `${id} must not be registered`)
      assert(resolveAntigravityWireModel(id) === id, `${id} must pass through untouched`)
      const wrapped = wrapForCodeAssist(id, 'project', { generationConfig: { thinkingConfig: { thinkingLevel: 'low' } } })
      assert(wrapped.model === id, `${id} wire id changed`)
      assert(JSON.stringify((wrapped.request.generationConfig as any).thinkingConfig) === '{"thinkingLevel":"low"}',
        `${id} thinking config was rewritten`)
    }
  })

  await test('wraps Gemini 3.5 Flash variants with the Antigravity wire model', async () => {
    assert(
      resolveAntigravityWireModel('gemini-3.5-flash-medium') === 'gemini-3.5-flash-low',
      'medium variant must resolve to the Antigravity backend Flash model',
    )
    assert(
      resolveAntigravityWireModel('gemini-3.5-flash-high') === 'gemini-3-flash-agent',
      'high variant must resolve to the Antigravity backend Flash model',
    )
    assert(
      resolveAntigravityWireModel('gemini-3.5-flash-low') === 'gemini-3.5-flash-extra-low',
      'low variant must resolve to the Antigravity backend Flash model',
    )
    assert(
      resolveAntigravityWireModel('gemini-3.1-pro-high') === 'gemini-pro-agent',
      '3.1 Pro High must resolve to the Antigravity backend Pro model',
    )

    const wrapped = wrapForCodeAssist('gemini-3.5-flash-medium', 'project-id', {
      generationConfig: {
        thinkingConfig: { thinkingLevel: 'medium', includeThoughts: true },
        maxOutputTokens: 100,
      },
      safetySettings: [],
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    })

    assert(wrapped.model === 'gemini-3.5-flash-low', `wire model=${wrapped.model}`)
    assert(wrapped.userAgent === 'antigravity', 'missing Antigravity userAgent')
    assert(wrapped.requestType === 'agent', 'Flash variants should use agent requestType')
    const request = wrapped.request as {
      generationConfig?: { thinkingConfig?: { thinkingLevel?: string }; maxOutputTokens?: number }
      safetySettings?: unknown
    }
    assert(request.generationConfig?.thinkingConfig?.thinkingLevel === 'medium', 'thinking level was not preserved')
    assert(!('safetySettings' in request), 'safety settings should be stripped')
    assert(request.generationConfig?.maxOutputTokens === undefined, 'maxOutputTokens should be stripped for Gemini')

    const wrappedPro = wrapForCodeAssist('gemini-3.1-pro-high', 'project-id', {
      generationConfig: {
        thinkingConfig: { thinkingLevel: 'high', includeThoughts: true },
      },
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    })

    assert(wrappedPro.model === 'gemini-pro-agent', `pro wire model=${wrappedPro.model}`)
  })

  await test('preserves explicit Antigravity session id for cache stability', async () => {
    const wrapped = wrapForCodeAssist('gemini-3.5-flash-low', 'project-id', {
      sessionId: '-stable-real-history',
      contents: [{ role: 'user', parts: [{ text: 'volatile injected environment context' }] }],
    })

    const request = wrapped.request as { sessionId?: string }
    assert(request.sessionId === '-stable-real-history', `sessionId=${request.sessionId}`)
  })

  await test('forwards the legacy provider session id into Antigravity requests', async () => {
    const wrapped = wrapForCodeAssist(
      'gemini-3.5-flash-low',
      'project-id',
      { contents: [{ role: 'user', parts: [{ text: 'bounded report' }] }] },
      'live-root-session',
    )

    const request = wrapped.request as { sessionId?: string }
    assert(request.sessionId === 'live-root-session', `sessionId=${request.sessionId}`)
  })

  await test('no entitlement claim is made before selecting a credential', async () => {
    // Disk caches may belong to another login. Without a request credential,
    // they cannot establish entitlement for this process. Credential-bound
    // positive and negative cases live in antigravity_project_cache.test.ts.
    for (const model of ANTIGRAVITY_MODELS) {
      assert(describeAntigravityEntitlementGap(model.id) === null,
        `${model.id}: entitlement diagnosed without a selected credential`)
    }

    // Never claims anything about a non-Antigravity id.
    assert(
      describeAntigravityEntitlementGap('gpt-5.4') === null,
      'helper diagnosed a model outside the Antigravity registry',
    )
  })

  await test('quota cooldown cannot route any request away from daily', async () => {
    _resetAntigravityGeminiHostCooldownForTest()
    try {
      const daily = 'https://daily-cloudcode-pa.googleapis.com/v1internal'
      recordAntigravityGeminiHostExhausted(daily, 120000)
      for (const model of ['gemini-3.8-flash-high', 'claude-sonnet-4-6']) {
        for (const querySource of [undefined, 'repl_main_thread', 'agent:default', 'report', 'quota_check', 'compact']) {
          const bases = codeAssistGenerationBasesForModel('antigravity', model, undefined, querySource)
          assert(bases.length === 1 && bases[0] === daily,
            model + '/' + querySource + ': cooldown changed the generation host')
        }
      }
    } finally {
      _resetAntigravityGeminiHostCooldownForTest()
    }
  })

  await test('all Antigravity models have one daily generation host', async () => {
    for (const model of ['gemini-3.8-flash-high', 'claude-sonnet-4-6', undefined]) {
      assert(antigravityGenerationHostCount(model) === 1, 'unexpected host count for ' + model)
    }
  })

  await test('daily-only Antigravity generation preserves Gemini CLI production routing', async () => {
    const antigravityBases = codeAssistGenerationBases('antigravity')
    assert(antigravityBases.length === 1, 'Antigravity retained a fallback')
    assert(antigravityBases[0] === 'https://daily-cloudcode-pa.googleapis.com/v1internal',
      'Antigravity did not use daily')
    const cliBases = codeAssistGenerationBases('cli')
    assert(cliBases.length === 1, 'Gemini CLI host count changed')
    assert(cliBases[0] === 'https://cloudcode-pa.googleapis.com/v1internal', 'Gemini CLI host changed')
  })

  await test('keeps user-managed standard tiers classified for Gemini CLI', async () => {
    const current = codeAssistOnboardingDecision({
      cloudaicompanionProject: {},
      currentTier: { id: 'standard-tier' },
    })
    assert(current.kind === 'require-user-project', `current decision=${current.kind}`)
    assert(current.tierId === 'standard-tier', `current tier=${current.tierId}`)

    const allowed = codeAssistOnboardingDecision({
      cloudaicompanionProject: {},
      allowedTiers: [{
        id: 'standard-tier',
        isDefault: true,
        userDefinedCloudaicompanionProject: true,
      }],
    })
    assert(allowed.kind === 'require-user-project', `allowed decision=${allowed.kind}`)

    const free = codeAssistOnboardingDecision({
      allowedTiers: [{ id: 'free-tier', isDefault: true }],
    })
    assert(free.kind === 'onboard', `free decision=${free.kind}`)
  })

  await test('bootstraps Antigravity standard-tier with the native auth fingerprint', async () => {
    const standardTierResponse = {
      cloudaicompanionProject: {},
      currentTier: { id: 'standard-tier' },
      allowedTiers: [{
        id: 'standard-tier',
        isDefault: true,
        userDefinedCloudaicompanionProject: true,
      }],
    }
    const tierId = codeAssistAntigravityOnboardTierId(standardTierResponse)
    assert(tierId === 'standard-tier', `Antigravity tier=${tierId}`)
    const decision = codeAssistOnboardingDecision(standardTierResponse, 'antigravity')
    assert(decision.kind === 'onboard', `Antigravity decision=${decision.kind}`)

    const loadHeaders = antigravityLoadCodeAssistHeaders('access-token')
    assert(
      loadHeaders['User-Agent'] === ANTIGRAVITY_HUB_USER_AGENT,
      `load UA=${loadHeaders['User-Agent']}`,
    )
    assert(!('X-Goog-Api-Client' in loadHeaders), 'load request has legacy X-Goog header')
    assert(!('Client-Metadata' in loadHeaders), 'load request has legacy Client-Metadata header')

    const onboardHeaders = antigravityOnboardUserHeaders('access-token')
    assert(
      onboardHeaders['User-Agent'] ===
        `${ANTIGRAVITY_HUB_USER_AGENT} google-api-nodejs-client/10.3.0`,
      `onboard UA=${onboardHeaders['User-Agent']}`,
    )
    assert(
      onboardHeaders['X-Goog-Api-Client'] === 'gl-node/22.21.1',
      `onboard X-Goog=${onboardHeaders['X-Goog-Api-Client']}`,
    )

    const body = antigravityOnboardUserBody(tierId)
    assert(body.tier_id === 'standard-tier', `tier_id=${body.tier_id}`)
    assert(body.metadata.ide_type === 'ANTIGRAVITY', `ide_type=${body.metadata.ide_type}`)
    assert(body.metadata.ide_version === ANTIGRAVITY_API_VERSION, `ide_version=${body.metadata.ide_version}`)
  })

  await test('turns shutdown eligibility responses into actionable errors', async () => {
    const unsupported = codeAssistEligibilityErrorMessage('antigravity', [{
      reasonCode: 'UNSUPPORTED_CLIENT',
      reasonMessage: 'This client is no longer supported.',
    }])
    assert(unsupported?.includes('https://antigravity.google/'), `unsupported=${unsupported}`)
    assert(unsupported?.includes('/login antigravity'), `unsupported=${unsupported}`)

    const validation = codeAssistEligibilityErrorMessage('antigravity', [{
      reasonCode: 'VALIDATION_REQUIRED',
      reasonMessage: 'Verify the account',
      validationUrl: 'https://example.test/verify',
    }])
    assert(validation?.includes('Verify the account'), `validation=${validation}`)
    assert(validation?.includes('https://example.test/verify'), `validation=${validation}`)
  })

  await test('does not mistake an unavailable tier for total account ineligibility', async () => {
    assert(codeAssistHasEligibleTier({
      allowedTiers: [{ id: 'free-tier', isDefault: true }],
      ineligibleTiers: [{ reasonCode: 'UNSUPPORTED_CLIENT' }],
    }), 'allowed free tier was ignored')
    assert(!codeAssistHasEligibleTier({
      ineligibleTiers: [{ reasonCode: 'UNSUPPORTED_CLIENT' }],
    }), 'ineligible-only response was treated as usable')
  })

  await test('VALIDATION_REQUIRED counts only for the tier this account uses', () => {
    const verify = 'https://accounts.google.com/v3/signin/continue?plt=abc'
    const load = {
      currentTier: { id: 'free-tier' },
      allowedTiers: [{ id: 'free-tier', isDefault: true }],
      ineligibleTiers: [{
        tierId: 'free-tier',
        reasonCode: 'VALIDATION_REQUIRED',
        reasonMessage: 'Verify your account to continue.',
        validationUrl: verify,
        validationLearnMoreUrl: 'https://support.google.com/gemini',
      }],
    }
    const own = codeAssistOwnTierIds(load)
    assert(own.length === 1 && own[0] === 'free-tier', `own=${own}`)
    const notice = codeAssistValidationNotice(load, own)
    assert(notice?.kind === 'validation-required' && notice.link === verify, `notice=${JSON.stringify(notice)}`)
    assert(notice?.kind === 'validation-required' && notice.learnMoreUrl === 'https://support.google.com/gemini', 'learn more')

    const otherTier = { ...load, ineligibleTiers: [{ ...load.ineligibleTiers[0]!, tierId: 'standard-tier' }] }
    assert(codeAssistValidationNotice(otherTier, codeAssistOwnTierIds(otherTier)) === null, 'another tier blocked this one')
    assert(codeAssistValidationNotice(otherTier, 'any')?.kind === 'validation-required', 'no usable tier: any entry counts')

    const unnamed = { ...load, ineligibleTiers: [{ reasonCode: 'VALIDATION_REQUIRED', validationUrl: 'https://evil.example/verify' }] }
    const unnamedNotice = codeAssistValidationNotice(unnamed, codeAssistOwnTierIds(unnamed))
    assert(unnamedNotice?.kind === 'validation-required', 'an entry naming no tier is this account\'s')
    assert(unnamedNotice?.kind === 'validation-required' && unnamedNotice.link === undefined, 'a non-Google link was kept')

    const malformed = { ineligibleTiers: [null, 7, { reasonCode: 42 }, { tierId: 3, reasonCode: 'UNSUPPORTED_CLIENT' }] } as never
    assert(codeAssistValidationNotice(malformed, 'any') === null, 'malformed entries made a notice')
  })

  await test('the login check reads Google\'s refusal from loadCodeAssist and onboards nothing', async () => {
    const realFetch = globalThis.fetch
    const urls: string[] = []
    let reply: () => Response = () => new Response('{}')
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(String(input instanceof Request ? input.url : input))
      return reply()
    }) as typeof fetch
    const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })
    try {
      reply = json({
        error: {
          code: 403,
          message: 'This service has been disabled in this account for violation of Terms of Service.',
          status: 'PERMISSION_DENIED',
          details: [{
            '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
            reason: 'TOS_VIOLATION',
            metadata: { appeal_url: 'https://forms.gle/abc', appeal_url_link_text: 'Submit Appeal' },
          }],
        },
      }, 403)
      const banned = await checkCodeAssistAccountAccess('fake-token', 'antigravity')
      assert(banned?.kind === 'account-blocked' && banned.appealUrl === 'https://forms.gle/abc', `banned=${JSON.stringify(banned)}`)

      reply = json({
        cloudaicompanionProject: 'project-1',
        currentTier: { id: 'free-tier' },
        ineligibleTiers: [{ tierId: 'free-tier', reasonCode: 'VALIDATION_REQUIRED', validationUrl: 'https://accounts.google.com/verify' }],
      })
      const verify = await checkCodeAssistAccountAccess('fake-token', 'antigravity')
      assert(verify?.kind === 'validation-required' && verify.link === 'https://accounts.google.com/verify', `verify=${JSON.stringify(verify)}`)

      reply = json({ cloudaicompanionProject: 'project-1', currentTier: { id: 'free-tier' } })
      assert(await checkCodeAssistAccountAccess('fake-token', 'antigravity') === null, 'a usable account got a notice')

      reply = json({ error: { code: 404, message: 'Not found' } }, 404)
      assert(await checkCodeAssistAccountAccess('fake-token', 'antigravity') === null, 'an unrelated failure got a notice')

      reply = () => { throw new TypeError('fetch failed') }
      assert(await checkCodeAssistAccountAccess('fake-token', 'antigravity', 2_000) === null, 'a network failure got a notice')

      assert(urls.length > 0 && urls.every(url => url.endsWith(':loadCodeAssist')), `urls=${urls.join(', ')}`)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed > 0) process.exit(1)
}

void main()
