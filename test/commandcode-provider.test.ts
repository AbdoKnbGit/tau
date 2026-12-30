import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CommandCodeProvider,
  _resetCommandCodeWiresForTest,
  commandCodeWireForModel,
} from '../src/services/api/providers/commandcode_provider.js'
import {
  commandCodeEffortLevelsForModel,
  supportsCommandCodeEffortSelection,
  getCommandCodeEffortLabel,
  getCommandCodeModelDisplayName,
  setCommandCodeEffort,
} from '../src/utils/model/commandCodeThinking.js'
import { getProviderCatalogContextWindow } from '../src/utils/model/contextWindows.js'
import {
  commandCodeRegistryEndpoints,
  commandCodeRegistryImageInput,
  recordCommandCodeCatalog,
} from '../src/utils/model/commandCodeRegistry.js'
import { resetCatalogForTests } from '../src/utils/modelPricingCatalog.js'
import { RequestActivity } from '../src/services/api/requestActivity.js'
import { getSessionId } from '../src/bootstrap/state.js'
import {
  _resetMediaExtractionForTest,
  _seedMediaExtractionForTest,
} from '../src/lanes/shared/media_extract.js'

type Sent = { url: string; headers: Record<string, string>; body: any }

const sse = (events: object[], done = false): string =>
  events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : '')

const streamResponse = (text: string): Response =>
  new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } })

/** A short successful answer in the wire format of the route asked. */
function answerFor(url: string, text = 'hello'): Response {
  if (url.endsWith('/responses')) {
    return streamResponse(sse([
      { type: 'response.created', response: { id: 'resp_1', model: 'm' } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'item_1', role: 'assistant' } },
      { type: 'response.output_text.delta', output_index: 0, delta: text },
      { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'item_1', content: [{ type: 'output_text', text }] } },
      { type: 'response.completed', response: { id: 'resp_1', usage: { input_tokens: 10_000, output_tokens: 20, input_tokens_details: { cached_tokens: 9_000 } } } },
    ]))
  }
  if (url.endsWith('/chat/completions')) {
    return streamResponse(sse([
      { id: 'c1', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
      { id: 'c1', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { id: 'c1', object: 'chat.completion.chunk', model: 'm', choices: [], usage: { prompt_tokens: 10_000, completion_tokens: 20, total_tokens: 10_020, prompt_tokens_details: { cached_tokens: 9_000 } } },
    ], true))
  }
  return streamResponse(sse([
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude', stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]))
}

function capture(sent: Sent[], reply: (url: string) => Response = answerFor): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({
      url: String(url),
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: init?.body ? JSON.parse(String(init.body)) : null,
    })
    return reply(String(url))
  }) as typeof fetch
}

async function drain(stream: AsyncIterable<any>): Promise<{ text: string; usage: any }> {
  let text = ''
  let usage: any
  for await (const event of stream) {
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') text += event.delta.text
    if (event.type === 'message_delta') usage = event.usage
  }
  return { text, usage }
}

/** Usage as Tau counts it; a zero cache field is the same as none. */
const counted = (usage: any) => Object.fromEntries(Object.entries(usage ?? {})
  .filter(([key, value]) => !(key.startsWith('cache_') && value === 0)))

async function runTests() {
  console.log('Testing CommandCodeProvider...')

  // Command Code's live catalog and the effort store are saved per user:
  // keep this run off the real ones, in both directions.
  const configDir = mkdtempSync(join(tmpdir(), 'tau-commandcode-'))
  process.env.CLAUDE_CONFIG_DIR = configDir
  process.env.TAU_COMMANDCODE_THINKING_STORE = join(configDir, 'commandcode-thinking.json')
  delete process.env.CMD_ZDR
  delete process.env.COMMANDCODE_ZDR
  // An empty models.dev table, and no refresh: nothing reads this machine's
  // copy (~/.config/claude-code) or downloads one.
  process.env.CLAUDEX_DISABLE_MODEL_PRICING = '1'
  resetCatalogForTests({ version: 2, fetchedAt: Date.now(), providers: {}, limits: {}, ceilings: {}, images: {}, efforts: {} })

  const provider = new CommandCodeProvider({
    apiKey: 'test-key-0123456789',
    baseUrl: 'https://api.commandcode.ai/provider/v1',
  })
  const origFetch = globalThis.fetch

  // 1. Fallback model list test
  globalThis.fetch = (async () => { throw new Error('network down') }) as typeof fetch
  try {
    const models = await provider.listModels()
    const ids = models.map(m => m.id)
    assert(ids.includes('moonshotai/Kimi-K3'), 'fallback must include Kimi-K3')
    assert(ids.includes('gpt-5.6-luna'), 'fallback must include gpt-5.6-luna')
    assert(ids.includes('gpt-6-luna'), 'fallback must include gpt-6-luna')
    assert(ids.includes('moonshotai/Kimi-K2.6'), 'fallback must include Kimi-K2.6')
    assert(ids.includes('MiniMaxAI/MiniMax-M3'), 'fallback must include MiniMax-M3')

    const kimi3 = models.find(m => m.id === 'moonshotai/Kimi-K3')
    assert.equal(kimi3?.name, 'Kimi K3')
    assert.equal(kimi3?.contextWindow, 1_000_000)
    assert(kimi3?.tags?.includes('reasoning'), 'Kimi K3 must have reasoning tag')

    const luna5 = models.find(m => m.id === 'gpt-5.6-luna')
    assert.equal(luna5?.name, 'GPT-5.6 Luna')
    assert.equal(luna5?.contextWindow, 1_050_000)
    assert(luna5?.tags?.includes('fast'), 'luna must have fast tag')
    assert(luna5?.tags?.includes('recommended'), 'luna must have recommended tag')

    assert.equal(models.find(m => m.id === 'Qwen/Qwen3.7-Max')?.contextWindow, 1_000_000)
    assert.equal(models.find(m => m.id === 'deepseek/deepseek-v4-pro')?.contextWindow, 1_000_000)
    assert.equal(models.find(m => m.id === 'moonshotai/Kimi-K2.6')?.contextWindow, 256_000)
    console.log('✓ Fallback model list test passed')
  } finally {
    globalThis.fetch = origFetch
  }

  // 2. Every model goes to the documented route Command Code lists for it,
  // with the key and nothing else: no CLI identity, no project envelope.
  const sent: Sent[] = []
  globalThis.fetch = capture(sent)
  try {
    const routes: Array<[string, RegExp]> = [
      ['gpt-5.6-luna', /^https:\/\/api\.commandcode\.ai\/provider\/v1\/responses$/],
      ['gpt-5.3-codex', /\/provider\/v1\/responses$/],
      ['moonshotai/Kimi-K3', /\/provider\/v1\/responses$/],
      // Listed for Chat Completions only.
      ['deepseek/deepseek-v4-flash-fast', /\/provider\/v1\/chat\/completions$/],
      // Not listed yet: Chat Completions serves every model but Claude, and
      // every OpenAI model also answers on Responses.
      ['acme/unlisted-model', /\/provider\/v1\/chat\/completions$/],
      ['gpt-9-unlisted', /\/provider\/v1\/responses$/],
      ['claude-sonnet-4-6', /\/provider\/v1\/messages$/],
    ]
    for (const [model, route] of routes) {
      const result = await drain(await provider.stream({
        model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 100, effortValue: null,
      }))
      assert.match(sent.at(-1)!.url, route, `${model} went to ${sent.at(-1)!.url}`)
      assert.equal(result.text, 'hello', `${model}: the answer streams through`)
    }
    for (const request of sent) {
      assert.equal(request.headers.Authorization, 'Bearer test-key-0123456789')
      const extra = Object.keys(request.headers)
        .filter(name => !['Content-Type', 'Authorization', 'anthropic-version'].includes(name))
      assert.deepEqual(extra, [], `${request.url} sent ${extra.join(', ')}`)
      assert(!request.url.includes('/alpha/'), `${request.url} is Command Code's internal route`)
      for (const field of ['mode', 'config', 'memory', 'threadId', 'params']) {
        assert.equal(field in request.body, false, `${request.url} carried the ${field} envelope field`)
      }
    }
    console.log('✓ Each model goes to its documented route with documented headers only')

    // The opt-in zero-data-retention header rides on every route.
    process.env.CMD_ZDR = '1'
    sent.length = 0
    for (const model of ['gpt-6-luna', 'deepseek/deepseek-v4-flash-fast', 'claude-opus-5-5']) {
      await drain(await provider.stream({ model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 100, effortValue: null }))
    }
    assert.deepEqual(sent.map(request => request.headers['x-cmd-zdr']), ['1', '1', '1'])
    delete process.env.CMD_ZDR
    console.log('✓ CMD_ZDR=1 sends x-cmd-zdr: 1 on every route')
  } finally {
    globalThis.fetch = origFetch
  }

  // 3. The Responses body, and what keeps every turn on the same cache.
  const system = [{ type: 'text' as const, text: 'You are Tau.', cache_control: { type: 'ephemeral' } }] as any
  const tools = [
    { name: 'Bash', description: 'Run a command', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
    { name: 'mcp__docs__search', description: 'Search docs', input_schema: { type: 'object', properties: { q: { type: 'string' } } } },
  ]
  const turnOne: any[] = [
    { role: 'user', content: 'list files' },
    { role: 'assistant', content: [
      { type: 'thinking', thinking: 'I should run ls.', signature: '' },
      { type: 'text', text: 'Listing.' },
      { type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'ls' } },
    ] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'a.txt' }, { type: 'text', text: 'b.txt' }] }] },
  ]
  const turnTwo = [
    ...turnOne,
    { role: 'assistant', content: [{ type: 'text', text: 'Two files.' }] },
    { role: 'user', content: 'thanks' },
  ]
  sent.length = 0
  globalThis.fetch = capture(sent)
  try {
    const send = async (model: string, messages: any[], extra: Record<string, unknown> = {}) => {
      await drain(await provider.stream({
        model, system, tools, messages, max_tokens: 32_000, temperature: 1,
        sessionId: 'session-cc-1', effortValue: null, ...extra,
      }))
      return sent.at(-1)!.body
    }

    const first = await send('gpt-6-luna', turnOne)
    assert.deepEqual(first.input, [
      { role: 'system', content: 'You are Tau.' },
      { role: 'user', content: [{ type: 'input_text', text: 'list files' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Listing.', annotations: [] }], status: 'completed', id: 'msg_1_1' },
      { type: 'function_call', call_id: 'call_1', name: 'Bash', arguments: '{"command":"ls"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'a.txt\nb.txt' },
    ])
    assert.equal(first.store, false)
    assert.equal(first.stream, true)
    assert.equal(first.prompt_cache_key, 'session-cc-1')
    assert.equal(first.max_output_tokens, 32_000)
    assert.equal('temperature' in first, false, 'an OpenAI reasoning model takes no temperature')
    assert.equal('reasoning' in first, false, 'no effort picked, no reasoning setting')
    assert.equal('instructions' in first, false)
    assert.deepEqual(first.tools.map((tool: any) => [tool.type, tool.name, tool.strict]),
      [['function', 'Bash', false], ['function', 'mcp__docs__search', false]])

    // A later turn sends every earlier item byte for byte, on the same key.
    const second = await send('gpt-6-luna', turnTwo)
    assert.equal(JSON.stringify(second.input.slice(0, first.input.length)), JSON.stringify(first.input))
    assert.equal(second.prompt_cache_key, first.prompt_cache_key)
    assert.equal(JSON.stringify(second.tools), JSON.stringify(first.tools))
    assert.deepEqual(second.input.slice(first.input.length), [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Two files.', annotations: [] }], status: 'completed', id: 'msg_3_0' },
      { role: 'user', content: [{ type: 'input_text', text: 'thanks' }] },
    ])

    // An open model keeps its temperature; with no session given the key is
    // the conversation's own session, the same on every turn.
    const kimi = await send('moonshotai/Kimi-K3', turnOne, { sessionId: undefined })
    assert.equal(kimi.temperature, 1)
    assert.equal(kimi.prompt_cache_key, getSessionId())
    assert.equal((await send('moonshotai/Kimi-K3', turnTwo, { sessionId: undefined })).prompt_cache_key, getSessionId())

    // Picked effort: reasoning with summaries; Off is `none`, except where a
    // model refuses it, and GLM-5.3 gets every input item typed.
    setCommandCodeEffort('gpt-6-luna', 'high')
    assert.deepEqual((await send('gpt-6-luna', turnOne)).reasoning, { effort: 'high', summary: 'auto' })
    setCommandCodeEffort('gpt-6-luna', 'none')
    assert.deepEqual((await send('gpt-6-luna', turnOne)).reasoning, { effort: 'none' })
    setCommandCodeEffort('gpt-6-luna', 'default')
    setCommandCodeEffort('zai-org/GLM-5.3', 'none')
    const glm = await send('zai-org/GLM-5.3', turnOne)
    assert.equal('reasoning' in glm, false)
    assert(glm.input.every((item: any) => typeof item.type === 'string'), 'GLM-5.3 needs a type on every input item')
    assert.deepEqual(glm.input[0], { type: 'message', role: 'system', content: 'You are Tau.' })
    setCommandCodeEffort('zai-org/GLM-5.3', 'default')
    console.log('✓ The Responses body is stable from turn to turn and keyed to the session')

    // The chat route gets the whole prompt: the system text as one string, every
    // tool (not the trimmed core set) and the full output budget.
    const chat = await send('deepseek/deepseek-v4-flash-fast', turnOne)
    assert.equal(sent.at(-1)!.url.endsWith('/chat/completions'), true)
    assert.deepEqual(chat.messages[0], { role: 'system', content: 'You are Tau.' })
    assert.deepEqual(chat.tools.map((tool: any) => tool.function.name), ['Bash', 'mcp__docs__search'])
    assert.equal(chat.max_tokens, 32_000)
    assert(!JSON.stringify(chat.messages).includes('I should run ls.'), 'thinking is not replayed')
    const chatTwo = await send('deepseek/deepseek-v4-flash-fast', turnTwo)
    assert.equal(JSON.stringify(chatTwo.messages.slice(0, chat.messages.length)), JSON.stringify(chat.messages))
    console.log('✓ The chat route sends the whole prompt and replays it byte for byte')

    // A route, once taken, holds for the process: a catalog that arrives
    // mid-conversation does not move the conversation.
    assert.equal(commandCodeWireForModel('acme/late-model'), 'chat')
    recordCommandCodeCatalog([{ id: 'acme/late-model', context_length: 128_000, inputModalities: ['text'], supported_endpoints: ['/chat/completions', '/responses'] }])
    assert.deepEqual(commandCodeRegistryEndpoints('acme/late-model'), ['/chat/completions', '/responses'])
    assert.equal(commandCodeWireForModel('acme/late-model'), 'chat')
    _resetCommandCodeWiresForTest()
    assert.equal(commandCodeWireForModel('acme/late-model'), 'responses', 'the next process takes the listed route')
    console.log('✓ A model keeps its first route for the whole process')
  } finally {
    globalThis.fetch = origFetch
  }

  // 4. Claude on /messages: a picked effort is adaptive thinking where the
  // model has it, never a budget it would refuse.
  sent.length = 0
  globalThis.fetch = capture(sent)
  try {
    const claude = async (model: string, effort: Parameters<typeof setCommandCodeEffort>[1]) => {
      setCommandCodeEffort(model, effort)
      await drain(await provider.stream({
        model, system, messages: [{ role: 'user', content: 'hi' }], max_tokens: 32_000, temperature: 1, effortValue: null,
      }))
      setCommandCodeEffort(model, 'default')
      const { thinking, output_config, temperature, max_tokens } = sent.at(-1)!.body
      return { thinking, output_config, temperature, max_tokens }
    }
    assert.deepEqual(await claude('claude-opus-5-5', 'high'),
      { thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, temperature: undefined, max_tokens: 32_000 })
    // Opus 5.5 cannot turn thinking off: Off runs it as lightly as it goes.
    assert.deepEqual(await claude('claude-opus-5-5', 'none'),
      { thinking: undefined, output_config: { effort: 'low' }, temperature: undefined, max_tokens: 32_000 })
    assert.deepEqual(await claude('claude-opus-4-8', 'none'),
      { thinking: { type: 'disabled' }, output_config: undefined, temperature: undefined, max_tokens: 32_000 })
    assert.deepEqual(await claude('claude-sonnet-4-6', 'none'),
      { thinking: { type: 'disabled' }, output_config: undefined, temperature: 1, max_tokens: 32_000 })
    // Opus 4.6 has no xhigh. Fable thinks at every effort and takes no temperature.
    assert.deepEqual((await claude('claude-opus-4-6', 'xhigh')).output_config, { effort: 'high' })
    assert.deepEqual(await claude('claude-fable-5-2', 'max'),
      { thinking: { type: 'adaptive' }, output_config: { effort: 'max' }, temperature: undefined, max_tokens: 32_000 })
    assert.deepEqual(await claude('claude-fable-5-2', 'none'),
      { thinking: undefined, output_config: { effort: 'low' }, temperature: undefined, max_tokens: 32_000 })
    // Haiku 4.5 keeps the thinking budget.
    assert.deepEqual(await claude('claude-haiku-4-5', 'medium'),
      { thinking: { type: 'enabled', budget_tokens: 8_000 }, output_config: undefined, temperature: undefined, max_tokens: 32_000 })
    // No effort picked: the model's own default; temperature only where taken.
    assert.deepEqual(await claude('claude-sonnet-5-5', 'default'),
      { thinking: undefined, output_config: undefined, temperature: undefined, max_tokens: 32_000 })
    assert.equal((await claude('claude-sonnet-4-6', 'default')).temperature, 1)
    // The system blocks keep their cache markers on this route.
    assert.deepEqual(sent.at(-1)!.body.system, system)
    console.log('✓ Claude takes adaptive thinking, the right effort and no refused settings')
  } finally {
    globalThis.fetch = origFetch
  }

  // 5. Attachments. A model that can see gets every image as an image part,
  // a tool's images after its result; documents, and images for a model that
  // cannot see, go as OCR text or a marker. Never as base64 text: a
  // stringified screenshot was billed as 100k+ tokens.
  const media = (type: 'image' | 'document', tag: string) => ({
    type,
    source: {
      type: 'base64',
      media_type: type === 'image' ? 'image/png' : 'application/pdf',
      data: tag.padEnd(4_000, 'A'),
    },
  })
  const shot = media('image', 'SHOTPNG')
  const crop = media('image', 'CROPPNG')
  const nestedPdf = media('document', 'NESTPDF')
  const topPdf = media('document', 'TOPPDF')
  const pasted = media('image', 'PASTEDPNG')
  // Seeded, so the prefetch never reaches OCR or a describer.
  _resetMediaExtractionForTest()
  _seedMediaExtractionForTest(shot, 'Build failed: 3 errors')
  _seedMediaExtractionForTest(crop, '', { reason: 'no text extractor is configured' })
  _seedMediaExtractionForTest(nestedPdf, 'Spec section 1')
  _seedMediaExtractionForTest(topPdf, 'Spec appendix')
  _seedMediaExtractionForTest(pasted, 'Pasted text')
  recordCommandCodeCatalog([
    { id: 'acme/vision-chat', context_length: 128_000, inputModalities: ['text', 'image'], supported_endpoints: ['/chat/completions'] },
  ])

  const history: any[] = [
    { role: 'user', content: [{ type: 'text', text: 'what is on screen?' }, pasted] },
    { role: 'assistant', content: [
      { type: 'tool_use', id: 'call_read', name: 'Read', input: { file_path: 'shot.png' } },
      { type: 'tool_use', id: 'call_eval', name: 'Eval', input: { code: 'img.crop(box)' } },
      { type: 'tool_use', id: 'call_pdf', name: 'Read', input: { file_path: 'spec.pdf' } },
    ] },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'call_read', content: [shot] },
      { type: 'tool_result', tool_use_id: 'call_eval', content: [{ type: 'text', text: '<PIL.Image size=1200x440>' }, crop] },
      { type: 'tool_result', tool_use_id: 'call_pdf', content: [{ type: 'text', text: 'PDF read' }, nestedPdf] },
    ] },
    { role: 'user', content: [topPdf] },
  ]
  const noBase64 = (body: unknown, label: string) => {
    const text = JSON.stringify(body, (key, value) => (key === 'image_url' || key === 'url') ? undefined : value)
    for (const block of [shot, crop, nestedPdf, topPdf, pasted]) {
      assert.equal(text.includes(block.source.data), false, `${label}: ${block.source.data.slice(0, 7)} reached the prompt as base64 text`)
    }
  }
  const dataUrl = (block: typeof shot) => `data:image/png;base64,${block.source.data}`

  sent.length = 0
  globalThis.fetch = capture(sent)
  try {
    // A vision model on Responses sees a Read or Eval image as it sees an attached one.
    await drain(await provider.stream({ model: 'moonshotai/Kimi-K3', messages: history, max_tokens: 100, effortValue: null }))
    const vision = sent.at(-1)!.body.input as any[]
    noBase64(vision, 'Responses, vision')
    const outputs = new Map(vision.filter(item => item.type === 'function_call_output').map(item => [item.call_id, item.output]))
    assert.equal(outputs.get('call_read'), '[image attached below]')
    assert.equal(outputs.get('call_eval'), '<PIL.Image size=1200x440>\n[image attached below]')
    assert.match(outputs.get('call_pdf'), /^PDF read\n\[document content, extracted with OCR[^\n]*\]\nSpec section 1$/)
    const images = vision.flatMap(item => Array.isArray(item.content) ? item.content.filter((part: any) => part.type === 'input_image').map((part: any) => part.image_url) : [])
    assert.deepEqual(images, [dataUrl(pasted), dataUrl(shot), dataUrl(crop)])
    const lastOutput = vision.findLastIndex(item => item.type === 'function_call_output')
    assert.equal(vision[lastOutput + 1].content[0].text, 'Images from the tool result above:')
    assert.match(vision.at(-1).content[0].text, /Spec appendix$/)

    // A text-only model on Responses gets no image part at all.
    await drain(await provider.stream({ model: 'zai-org/GLM-5.1', messages: history, max_tokens: 100, effortValue: null }))
    const textOnly = sent.at(-1)!.body.input as any[]
    noBase64(textOnly, 'Responses, text-only')
    assert(!JSON.stringify(textOnly).includes('input_image'))
    assert.match(textOnly[0].content[1].text, /^\[image content, extracted with OCR[^\n]*\]\nPasted text$/)
    const textOutputs = new Map(textOnly.filter(item => item.type === 'function_call_output').map(item => [item.call_id, item.output]))
    assert.match(textOutputs.get('call_read'), /^\[image content, extracted with OCR[^\n]*\]\nBuild failed: 3 errors$/)
    assert.equal(textOutputs.get('call_eval'), '<PIL.Image size=1200x440>\n[image not sent (image/png): no text extractor is configured]')

    // The chat route: a text-only model gets text; a vision model gets image parts.
    await drain(await provider.stream({ model: 'deepseek/deepseek-v4-flash-fast', messages: history, max_tokens: 100, effortValue: null }))
    const chatText = sent.at(-1)!.body.messages as any[]
    noBase64(chatText, 'chat, text-only')
    assert(!JSON.stringify(chatText).includes('image_url'))
    const toolText = new Map(chatText.filter(message => message.role === 'tool').map(message => [message.tool_call_id, message.content]))
    assert.match(toolText.get('call_read'), /^\[image content, extracted with OCR[^\n]*\]\nBuild failed: 3 errors$/)
    assert.match(toolText.get('call_pdf'), /^PDF read\n\[document content, extracted with OCR[^\n]*\]\nSpec section 1$/)
    assert.match(chatText.at(-1).content, /\[document content, extracted with OCR[^\n]*\]\nSpec appendix$/)

    await drain(await provider.stream({ model: 'acme/vision-chat', messages: history, max_tokens: 100, effortValue: null }))
    const chatVision = sent.at(-1)!.body.messages as any[]
    noBase64(chatVision, 'chat, vision')
    const chatImages = chatVision.flatMap(message => Array.isArray(message.content) ? message.content.filter((part: any) => part.type === 'image_url').map((part: any) => part.image_url.url) : [])
    assert.deepEqual(chatImages, [dataUrl(pasted), dataUrl(shot), dataUrl(crop)])
    console.log('✓ Images and documents reach every route as image parts or text, never base64 text')
  } finally {
    globalThis.fetch = origFetch
    _resetMediaExtractionForTest()
  }

  // 6. Failures. Overflow reads as "Prompt is too long", so /compact can
  // recover; a stream cut short is an error, not a finished answer.
  const failWith = (reply: () => Response) => {
    globalThis.fetch = (async () => reply()) as unknown as typeof fetch
  }
  const run = async (model: string) => drain(await provider.stream({ model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 100, effortValue: null }))
  try {
    failWith(() => streamResponse(sse([
      { type: 'response.created', response: { id: 'r', model: 'm' } },
      { type: 'error', code: 'context_length_exceeded', message: 'Your input exceeds the context window of this model.' },
    ])))
    await assert.rejects(run('gpt-6-luna'), {
      message: 'Prompt is too long (commandcode): Command Code API stream error: Your input exceeds the context window of this model. (context_length_exceeded)',
    })

    failWith(() => streamResponse(sse([
      { type: 'response.created', response: { id: 'r', model: 'm' } },
      { type: 'response.failed', response: { error: { code: 'server_error', message: 'upstream unavailable' } } },
    ])))
    await assert.rejects(run('gpt-6-luna'), { message: 'Command Code API stream error: upstream unavailable (server_error)' })

    failWith(() => streamResponse(sse([
      { type: 'response.created', response: { id: 'r', model: 'm' } },
      { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_cut', name: 'Write' } },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"file_path":"C:/x.py"' },
    ])))
    await assert.rejects(run('gpt-6-luna'), { message: 'Command Code API stream error: the response ended before Command Code completed it' })

    failWith(() => streamResponse(sse([
      { type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 1100000 tokens > 1000000 maximum' } },
    ])))
    await assert.rejects(run('claude-sonnet-4-6'), {
      message: 'Prompt is too long (commandcode): Command Code API stream error: prompt is too long: 1100000 tokens > 1000000 maximum',
    })

    failWith(() => new Response(JSON.stringify({ error: { message: "This model's maximum context length is 1048576 tokens.", code: 'context_length_exceeded' } }), { status: 400 }))
    await assert.rejects(run('deepseek/deepseek-v4-flash-fast'), { message: /^Prompt is too long \(commandcode 400\): This model's maximum context length/ })
    console.log('✓ Overflow, failed and cut-off streams are errors, overflow as Prompt is too long')

    // Plan refusals: one request, Tau's own explanation, the status kept.
    const refusals: Array<[number, unknown, RegExp]> = [
      [403, { error: { code: 'upgrade_required', message: "You're on the Go plan, which works only in Command Code." } }, /403 \(upgrade_required\).*no Provider API access[\s\S]*Go plan works only in Command Code's own apps/],
      [403, { code: 'upgrade_required' }, /403 \(upgrade_required\)/],
      [403, { error: { message: 'MODEL_NOT_IN_PLAN: claude-opus-5-5', type: 'permission_error', code: 'FORBIDDEN' } }, /403 \(MODEL_NOT_IN_PLAN\): your plan does not include this model/],
      // The body Command Code sends an account with no plan and no credits.
      [400, { error: { message: 'You have insufficient credits to make this request. Please purchase more credits to continue using the service.', type: 'invalid_request_error', code: 'BAD_REQUEST' } }, /^Command Code API error 400: the account has no credits for this request/],
    ]
    for (const [status, body, message] of refusals) {
      for (const model of ['gpt-6-luna', 'deepseek/deepseek-v4-flash-fast', 'claude-opus-5-5']) {
        const calls: string[] = []
        globalThis.fetch = (async (url: string | URL | Request) => {
          calls.push(String(url))
          return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
        }) as typeof fetch
        await assert.rejects(run(model), (error: any) => {
          assert.match(error.message, message, `${model}: ${error.message}`)
          assert.equal(error.status, status)
          return true
        })
        assert.equal(calls.length, 1, `${model}: a refusal must not be retried on another route`)
      }
    }
    console.log('✓ Plan and credit refusals read as such, once, with their status')

    // While its answer has not begun, a request ends when its caller gives it
    // up. Neither that signal nor what reports on the request is sent.
    for (const model of ['gpt-6-luna', 'deepseek/deepseek-v4-flash-fast', 'claude-opus-5-5']) {
      for (const how of ['stream', 'create'] as const) {
        const params = { model, messages: [{ role: 'user' as const, content: 'hi' }], max_tokens: 100, effortValue: null }
        sent.length = 0
        globalThis.fetch = capture(sent, () => new Response('', { status: 500 }))
        await assert.rejects(provider[how](params))
        let body = ''
        globalThis.fetch = ((_url: unknown, init?: RequestInit) => new Promise((_, reject) => {
          body = String(init?.body)
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true })
        })) as typeof fetch
        const givenUp = new AbortController()
        const asked = assert.rejects(provider[how]({ ...params, signal: givenUp.signal, activity: new RequestActivity() }), { name: 'AbortError' })
        for (let i = 0; i < 100 && !body; i++) await new Promise(done => setTimeout(done, 10))
        assert.deepEqual(JSON.parse(body), sent[0]!.body, `${model}: ${how}`)
        givenUp.abort()
        await asked
      }
    }
    console.log('✓ A request that is given up ends on every route, and sends nothing else than before')
  } finally {
    globalThis.fetch = origFetch
  }

  // 7. Reasoning effort levels test
  assert.deepEqual(
    commandCodeEffortLevelsForModel('moonshotai/Kimi-K3'),
    ['default', 'low', 'high', 'max'],
    'Kimi K3 must support default, low, high, max effort',
  )
  assert.equal(supportsCommandCodeEffortSelection('moonshotai/Kimi-K3'), true)
  assert.equal(getCommandCodeEffortLabel('max'), 'Max')

  assert.deepEqual(
    commandCodeEffortLevelsForModel('moonshotai/Kimi-K2.6'),
    ['default', 'none', 'low', 'medium', 'high'],
  )
  assert.equal(supportsCommandCodeEffortSelection('moonshotai/Kimi-K2.6'), true)

  assert.deepEqual(
    commandCodeEffortLevelsForModel('deepseek/deepseek-v4-pro'),
    ['default', 'low', 'medium', 'high'],
  )
  assert.equal(supportsCommandCodeEffortSelection('deepseek/deepseek-v4-pro'), true)

  assert.deepEqual(
    commandCodeEffortLevelsForModel('Qwen/Qwen3.7-Max'),
    ['default', 'none', 'low', 'medium', 'high', 'max'],
  )
  assert.equal(supportsCommandCodeEffortSelection('Qwen/Qwen3.7-Max'), true)

  assert.deepEqual(
    commandCodeEffortLevelsForModel('gpt-6-luna'),
    ['default', 'none', 'minimal', 'low', 'medium', 'high'],
  )
  assert.equal(supportsCommandCodeEffortSelection('gpt-6-luna'), true)
  assert.equal(getCommandCodeEffortLabel('none'), 'Off')
  assert.equal(getCommandCodeEffortLabel('minimal'), 'Minimal')
  console.log('✓ Reasoning effort levels and labels test passed')

  // 8. Provider-scoped context windows test
  assert.equal(getProviderCatalogContextWindow('moonshotai/Kimi-K3', 'commandcode'), 1_000_000)
  assert.equal(getProviderCatalogContextWindow('Qwen/Qwen3.7-Max', 'commandcode'), 1_000_000)
  assert.equal(getProviderCatalogContextWindow('deepseek/deepseek-v4-pro', 'commandcode'), 1_000_000)
  assert.equal(getProviderCatalogContextWindow('MiniMaxAI/MiniMax-M3', 'commandcode'), 1_000_000)
  assert.equal(getProviderCatalogContextWindow('gpt-6-luna', 'commandcode'), 1_050_000)
  assert.equal(getProviderCatalogContextWindow('moonshotai/Kimi-K3.1-Pro', 'commandcode'), 1_048_576)
  assert.equal(getProviderCatalogContextWindow('moonshotai/Kimi-K2.6', 'commandcode'), 256_000)
  assert.equal(getProviderCatalogContextWindow('grok-4.7', 'commandcode'), 500_000)
  assert.equal(getProviderCatalogContextWindow('gemini-3.8-flash', 'commandcode'), 1_000_000)
  assert.equal(getProviderCatalogContextWindow('step-5-preview', 'commandcode'), 1_000_000)
  assert.equal(getProviderCatalogContextWindow('mimo-v2.6-pro', 'commandcode'), 1_000_000)
  assert.equal(getProviderCatalogContextWindow('ling-3.1-flash', 'commandcode'), 262_000)
  assert.equal(getProviderCatalogContextWindow('jev', 'commandcode'), 32_000)
  console.log('✓ Provider-scoped context windows test passed')

  // 9. Full 85-model catalog tests
  const {
    COMMAND_CODE_85_MODELS,
    getCommandCodeCatalogCosts,
    getCommandCodeCatalogContextWindow,
    getCommandCodeCatalogEfforts,
  } = await import('../src/utils/model/commandCodeCatalog.js')

  assert.equal(COMMAND_CODE_85_MODELS.length, 85, 'Catalog must contain all 85 models from context.txt')

  const grokCosts = getCommandCodeCatalogCosts('grok-4.7')
  assert.equal(grokCosts?.inputTokens, 2.0)
  assert.equal(grokCosts?.outputTokens, 6.0)

  const stepCosts = getCommandCodeCatalogCosts('step-5-preview')
  assert.equal(stepCosts?.inputTokens, 1.0)
  assert.equal(stepCosts?.outputTokens, 2.7)

  const mimoCosts = getCommandCodeCatalogCosts('mimo-v2.6-pro')
  assert.equal(mimoCosts?.inputTokens, 0.435)
  assert.equal(mimoCosts?.outputTokens, 0.87)

  const lingCosts = getCommandCodeCatalogCosts('ling-3.1-flash')
  assert.equal(lingCosts?.inputTokens, 0.3)
  assert.equal(lingCosts?.outputTokens, 0.9)

  // Prices and windows come from an exact row only: Kimi K3.1 Pro is not
  // Kimi K3, and MiniMax M3.1 Flash is not MiniMax M3.
  assert.equal(getCommandCodeCatalogCosts('moonshotai/Kimi-K3.1-Pro'), null)
  assert.equal(getCommandCodeCatalogContextWindow('minimax/minimax-m3.1-flash'), undefined)

  assert.deepEqual(getCommandCodeCatalogEfforts('grok-4.7'), ['default', 'none', 'low', 'high'])
  assert.deepEqual(getCommandCodeCatalogEfforts('gemini-3.8-flash'), ['default', 'none', 'low', 'medium', 'high'])
  assert.deepEqual(getCommandCodeCatalogEfforts('step-3.7-flash'), ['default', 'low', 'medium', 'high'])
  assert.deepEqual(getCommandCodeCatalogEfforts('ling-3.1-flash'), ['default'])
  console.log('✓ Full 85-model catalog pricing and reasoning test passed')

  // 10. Command Code's own catalog prices, sizes, names and routes each model
  // by its exact id or alias: the live copy listModels fetched, else the
  // bundled one.
  const {
    commandCodeRegistryContextWindow,
    commandCodeRegistryPrice,
    _resetCommandCodeRegistryForTest,
  } = await import('../src/utils/model/commandCodeRegistry.js')
  const rates = (model: string, contextTokens = 0) => {
    const price = commandCodeRegistryPrice(model, contextTokens)
    return price && [
      price.inputTokens,
      price.outputTokens,
      price.promptCacheReadTokens,
      price.promptCacheWriteTokens,
    ]
  }

  assert.deepEqual(rates('moonshotai/Kimi-K3.1-Pro'), [2, 10, 0.2, 0])
  assert.deepEqual(rates('minimax/minimax-m3.1-flash'), [0.15, 0.6, 0.015, 0])
  assert.deepEqual(rates('claude-sonnet-5-5'), [2, 10, 0.1, 2.5])
  assert.deepEqual(rates('inclusionai/ling-3.1-flash'), [0.3, 0.9, 0.06, 0])
  assert.equal(commandCodeRegistryContextWindow('moonshotai/Kimi-K3.1-Pro'), 1_048_576)
  assert.deepEqual(rates('gpt-6.1-sol', 272_000), [2, 10, 0.1, 2.5])
  assert.deepEqual(rates('gpt-6.1-sol', 272_001), [4, 15, 0.2, 5])
  assert.deepEqual(rates('claude-haiku-5-5', 100_001), [0.5, 2.5, 0.05, 0.625])
  assert.deepEqual(rates('claude-opus-4-6'), rates('claude-opus-4-7'))
  assert.deepEqual(rates('deepseek/deepseek-v4-pro-20270101'), rates('deepseek/deepseek-v4-pro'))
  assert.deepEqual(rates('inclusionai/ling-3.1-flash:free'), [0, 0, 0, 0])
  assert.equal(rates('moonshotai/Kimi-K3.2'), null)
  assert.equal(getCommandCodeModelDisplayName('moonshotai/Kimi-K3.1-Pro'), 'Kimi K3.1 Pro')
  assert.equal(getCommandCodeModelDisplayName('minimax/minimax-m3.1-flash'), 'MiniMax M3.1 Flash')
  assert.equal(getCommandCodeModelDisplayName('Qwen/Qwen3.8-Max-Prime'), 'Qwen 3.8 Max Prime')
  assert.equal(getCommandCodeModelDisplayName('moonshotai/Kimi-K3'), 'Kimi K3')

  // The bundled copy names each model's routes; a dated snapshot is its base.
  assert.deepEqual(commandCodeRegistryEndpoints('claude-opus-5-5'), ['/messages'])
  assert.deepEqual(commandCodeRegistryEndpoints('deepseek/deepseek-v4-flash-fast'), ['/chat/completions'])
  assert.deepEqual(commandCodeRegistryEndpoints('gpt-6-luna'), ['/chat/completions', '/responses'])
  assert.equal(commandCodeRegistryEndpoints('some-lab/brand-new-model'), undefined)

  assert.equal(commandCodeRegistryImageInput('ZAI-ORG/glm-5.1'), false)
  assert.equal(commandCodeRegistryImageInput('deepseek/deepseek-v4-flash'), false)
  assert.equal(commandCodeRegistryImageInput('deepseek/deepseek-v4-pro-20270101'), false)
  assert.equal(commandCodeRegistryImageInput('inclusionai/ling-3.1-flash:free'), false)
  assert.equal(commandCodeRegistryImageInput('deepseek/deepseek-v4-flash-vision-exp'), true)
  assert.equal(commandCodeRegistryImageInput('moonshotai/Kimi-K3'), true)
  assert.equal(commandCodeRegistryImageInput('gpt-6-luna'), true)
  assert.equal(commandCodeRegistryImageInput('some-lab/brand-new-model'), undefined)

  // listModels reads the client view and the plain list: it keeps every
  // client row's data with the routes the plain list names, shows only the
  // rows /models lists, and saves the catalog for the next session.
  const requested: string[] = []
  const clientRows = [
    { id: 'moonshotai/Kimi-K3.1-Pro', name: 'Kimi K3.1 Pro', context_length: 1_048_576, inputModalities: ['text', 'image'], pricing: { inputCost: 1.5, outputCost: 7.5, cacheReadCost: 0.15 } },
    { id: 'lab/new-model', name: 'New Model', context_length: 400_000, inputModalities: ['text'], pricing: { inputCost: 1, outputCost: 2, cacheReadCost: 0.1 } },
    { id: 'lab/new-model:free', name: 'New Model (Free)', hidden: true, context_length: 400_000, inputModalities: ['text'], display: { badge: 'free' } },
  ]
  const plainRows = [
    { id: 'moonshotai/Kimi-K3.1-Pro', name: 'Kimi K3.1 Pro', context_length: 1_048_576, supported_endpoints: ['/chat/completions'] },
    { id: 'lab/new-model', name: 'New Model', context_length: 400_000, supported_endpoints: ['/chat/completions', '/responses'] },
  ]
  globalThis.fetch = (async (url: string | URL) => {
    requested.push(String(url))
    return Response.json({ object: 'list', data: String(url).endsWith('?view=client') ? clientRows : plainRows })
  }) as typeof fetch
  try {
    const listed = (await provider.listModels()).map(model => model.id)
    assert.deepEqual(requested.sort(), [
      'https://api.commandcode.ai/provider/v1/models',
      'https://api.commandcode.ai/provider/v1/models?view=client',
    ])
    assert(listed.includes('lab/new-model'), 'a listed model is shown')
    assert(!listed.includes('lab/new-model:free'), 'a hidden model is not shown')
    assert.deepEqual(rates('moonshotai/Kimi-K3.1-Pro'), [1.5, 7.5, 0.15, 0])
    assert.deepEqual(rates('lab/new-model:free'), [0, 0, 0, 0])
    assert.equal(commandCodeRegistryImageInput('lab/new-model'), false)
    assert.equal(commandCodeRegistryContextWindow('lab/new-model'), 400_000)
    assert.deepEqual(commandCodeRegistryEndpoints('lab/new-model'), ['/chat/completions', '/responses'])
    assert.deepEqual(commandCodeRegistryEndpoints('moonshotai/Kimi-K3.1-Pro'), ['/chat/completions'])
    // A model the live copy leaves out keeps its bundled data.
    assert.deepEqual(rates('claude-sonnet-5-5'), [2, 10, 0.1, 2.5])

    const saved = join(configDir, 'cache', 'commandcode-models.json')
    const holdsNewModel = () => existsSync(saved) && readFileSync(saved, 'utf8').includes('lab/new-model')
    for (let tries = 0; tries < 200 && !holdsNewModel(); tries++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    _resetCommandCodeRegistryForTest()
    assert.deepEqual(rates('lab/new-model'), [1, 2, 0.1, 0], 'the next session starts from the saved catalog')
    assert.deepEqual(commandCodeRegistryEndpoints('lab/new-model'), ['/chat/completions', '/responses'], 'with its routes')

    // A gateway that serves only the plain list still lists models, and the
    // saved catalog stays as it was.
    requested.length = 0
    globalThis.fetch = (async (url: string | URL) => {
      requested.push(String(url))
      return String(url).endsWith('?view=client')
        ? new Response('unknown view', { status: 400 })
        : Response.json({ data: [{ id: 'lab/plain-only', context_length: 128_000 }] })
    }) as typeof fetch
    const plain = (await provider.listModels()).map(model => model.id)
    assert.deepEqual(requested.map(url => url.slice(url.lastIndexOf('/'))).sort(), ['/models', '/models?view=client'])
    assert(plain.includes('lab/plain-only'))
    assert.deepEqual(rates('lab/new-model'), [1, 2, 0.1, 0])
  } finally {
    globalThis.fetch = origFetch
  }
  console.log("✓ Command Code's own catalog prices, sizes, names and routes models by exact id")

  console.log('\nAll CommandCodeProvider tests passed!')
}

runTests().catch(error => {
  console.error(error)
  process.exit(1)
})
