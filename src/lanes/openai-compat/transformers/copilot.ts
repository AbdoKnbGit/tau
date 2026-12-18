/**
 * GitHub Copilot transformer.
 *
 * Copilot exposes an OpenAI-compatible chat completions endpoint at
 * https://api.githubcopilot.com/chat/completions. The wire format is
 * canonical OpenAI Chat Completions; the quirks are auth (the bearer is
 * the Copilot internal token, NOT the GitHub OAuth access token — see
 * oauth_services.ts::completeCopilotOAuth) and a handful of editor-shaped
 * headers the gateway uses to gate requests.
 *
 * Reference: reference/9router-master/open-sse/executors/github.js.
 */

import type { ProviderContentBlock, ProviderMessage } from '../../../services/api/providers/base_provider.js'
import type { HeaderContext, Transformer, TransformContext } from './base.js'
import type { OpenAIChatMessage, OpenAIChatRequest } from './shared_types.js'
import {
  isCopilotModelAllowedForCurrentPlan,
  rememberCopilotPickerModels,
} from '../../../utils/model/copilotAccount.js'

// Headers below mirror the reference executor exactly. The chat gateway
// gates non-VSCode UAs hard, so don't tweak these unless GitHub bumps
// the editor-version expected on api.githubcopilot.com.
const COPILOT_INTEGRATION_ID = 'vscode-chat'
const COPILOT_VSCODE_VERSION = '1.110.0'
const COPILOT_CHAT_VERSION = '0.38.0'
const COPILOT_USER_AGENT = `GitHubCopilotChat/${COPILOT_CHAT_VERSION}`
const COPILOT_API_VERSION = '2025-04-01'
const COPILOT_INTERNAL_ROUTER_PREFIX = 'accounts/msft/routers/'
// The models Copilot served on /chat/completions on 2026-12-18, with the
// prompt ceiling it enforces for each (capabilities.limits.max_prompt_tokens).
// The picker reads Copilot's live /models and goes by what each row states;
// this list is what it shows when that listing cannot be read, and the names
// of these ids.
const COPILOT_CHAT_MODELS: ReadonlyArray<{ id: string; name: string; contextWindow: number }> = [
  { id: 'gpt-4.1', name: 'GPT-4.1', contextWindow: 128_000 },
  { id: 'claude-haiku-4.5', name: 'Claude Haiku 4.5', contextWindow: 128_000 },
  { id: 'claude-haiku-5.5', name: 'Claude Haiku 5.5', contextWindow: 100_000 },
  { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', contextWindow: 200_000 },
  { id: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5', contextWindow: 200_000 },
  { id: 'claude-opus-5', name: 'Claude Opus 5', contextWindow: 200_000 },
  { id: 'claude-opus-5.5', name: 'Claude Opus 5.5', contextWindow: 200_000 },
  { id: 'claude-fable-5.1', name: 'Claude Fable 5.1', contextWindow: 200_000 },
  { id: 'claude-fable-5.2', name: 'Claude Fable 5.2', contextWindow: 1_000_000 },
  { id: 'kimi-k3', name: 'Kimi K3', contextWindow: 917_504 },
  { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro', contextWindow: 917_504 },
]
const COPILOT_SUPPORTED_MODELS = new Set<string>(COPILOT_CHAT_MODELS.map(model => model.id))

const COPILOT_RETIRED_MODEL_PATTERNS = [
  // Legacy rows the listing still carries without a picker category.
  /^gpt-3\.5/i,
  /^gpt-4(?:-|$)/i,
  /^gpt-4o/i,
  // Answers model_deprecated since 2026-12.
  /^gpt-5-mini$/i,
  /^claude-opus-4\.1$/i,
  /^claude-opus-4$/i,
  /^claude-sonnet-3\.5$/i,
  /^claude-sonnet-3\.7(?:-thinking)?$/i,
  /^gpt-5$/i,
  /^gpt-5-codex$/i,
  /^gpt-5\.1(?:-codex(?:-mini|-max)?)?$/i,
  /^o1-mini$/i,
  /^o3(?:-mini)?$/i,
  /^o4-mini$/i,
]

const COPILOT_NAME_OVERRIDES: Record<string, string> = Object.fromEntries(
  COPILOT_CHAT_MODELS.map(model => [model.id, model.name]),
)

/** What a row of Copilot's own /models states, where it states it. */
type CopilotListedRow = {
  type?: string
  toolCalls?: boolean
  endpoints?: readonly string[]
  policy?: string
  vendor?: string
  category?: string
  name?: string
}

/** The last listing's rows, by lowercased id. */
const listedRows = new Map<string, CopilotListedRow>()
/** Whether the last listing put any row in a picker category. */
let listingNamesCategories = false

function _recordCopilotModelList(rows: unknown): void {
  listedRows.clear()
  listingNamesCategories = false
  if (!Array.isArray(rows)) return
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const fields = row as Record<string, unknown>
    if (typeof fields.id !== 'string' || fields.id.length === 0) continue
    const record = (value: unknown): Record<string, unknown> =>
      value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
    const capabilities = record(fields.capabilities)
    const supports = record(capabilities.supports)
    const policy = record(fields.policy)
    const category = typeof fields.model_picker_category === 'string' && fields.model_picker_category.length > 0
      ? fields.model_picker_category
      : undefined
    if (category) listingNamesCategories = true
    listedRows.set(fields.id.toLowerCase(), {
      ...(typeof capabilities.type === 'string' && { type: capabilities.type }),
      ...(typeof supports.tool_calls === 'boolean' && { toolCalls: supports.tool_calls }),
      ...(Array.isArray(fields.supported_endpoints) && {
        endpoints: fields.supported_endpoints.filter((endpoint): endpoint is string => typeof endpoint === 'string'),
      }),
      ...(typeof policy.state === 'string' && { policy: policy.state }),
      ...(typeof fields.vendor === 'string' && { vendor: fields.vendor }),
      ...(category && { category }),
      ...(typeof fields.name === 'string' && fields.name.length > 0 && { name: fields.name }),
    })
  }
}

/**
 * Whether Copilot's own row says the model can take Tau's turns: a chat model
 * that calls tools, served on /chat/completions (the only route this lane
 * speaks; many GPT and MAI rows are /responses only), not disabled for the
 * account, and a picker model rather than an experimental or legacy row.
 * What a row does not state is not held against it.
 */
function _listedRowServesChat(row: CopilotListedRow): boolean {
  if (row.type !== undefined && row.type !== 'chat') return false
  if (row.toolCalls === false) return false
  if (row.endpoints && !row.endpoints.includes('/chat/completions')) return false
  if (row.policy === 'disabled') return false
  if (row.vendor?.toLowerCase() === 'experimental') return false
  // Legacy and internal rows carry no picker category where the others do.
  if (listingNamesCategories && row.category === undefined) return false
  return true
}

function _requestId(): string {
  // crypto.randomUUID exists on Node 16+; fall back for older runtimes.
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  return c?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/** Whether a Chat Completions message list carries an `image_url` part. */
function _carriesImage(messages: readonly unknown[] | undefined): boolean {
  return messages?.some(message => {
    const content = (message as { content?: unknown } | null)?.content
    return Array.isArray(content) && content.some(part =>
      (part as { type?: unknown } | null)?.type === 'image_url')
  }) === true
}

function _requiresMaxCompletionTokens(model: string): boolean {
  // gpt-5*, o1*, o3*, o4* reject `max_tokens`; they want max_completion_tokens.
  return /gpt-5|o[134]-/i.test(model)
}

function _supportsTemperature(model: string): boolean {
  // gpt-5.4 (and any future variant matching the pattern) rejects temperature.
  return !/gpt-5\.4/i.test(model)
}

function _isCopilotSnapshotModel(model: string): boolean {
  return /-\d{4}-\d{2}-\d{2}$/i.test(model) || /-\d{4}$/i.test(model)
}

function _isRetiredCopilotModel(model: string): boolean {
  return COPILOT_RETIRED_MODEL_PATTERNS.some(pattern => pattern.test(model))
}

function _isChatCapableCopilotModel(model: string): boolean {
  const m = model.toLowerCase()
  if (m.startsWith(COPILOT_INTERNAL_ROUTER_PREFIX)) return false
  if (m.startsWith('text-embedding-')) return false
  if (m.startsWith('whisper-') || m.startsWith('tts-') || m.startsWith('omni-moderation-')) return false
  if (_isCopilotSnapshotModel(m)) return false
  if (_isRetiredCopilotModel(m)) return false
  const row = listedRows.get(m)
  return row ? _listedRowServesChat(row) : COPILOT_SUPPORTED_MODELS.has(m)
}

function _isCurrentPlanEligibleCopilotModel(model: string): boolean {
  return isCopilotModelAllowedForCurrentPlan(model)
}

type PendingToolCalls = {
  assistantIndex: number
  pendingIds: Set<string>
  answeredIds: Set<string>
}

function _finalizePendingToolCalls(messages: OpenAIChatMessage[], pending: PendingToolCalls): void {
  const assistant = messages[pending.assistantIndex]
  if (!assistant?.tool_calls?.length) return

  const seen = new Set<string>()
  const keptToolCalls = assistant.tool_calls.filter(call => {
    if (!pending.answeredIds.has(call.id) || seen.has(call.id)) return false
    seen.add(call.id)
    return true
  })

  if (keptToolCalls.length > 0) {
    assistant.tool_calls = keptToolCalls
  } else {
    delete assistant.tool_calls
    if (assistant.content == null) assistant.content = ''
  }
}

function _dedupeToolCalls(message: OpenAIChatMessage): OpenAIChatMessage {
  if (!message.tool_calls?.length) return message

  const seen = new Set<string>()
  const toolCalls = message.tool_calls.filter(call => {
    if (!call.id || seen.has(call.id)) return false
    seen.add(call.id)
    return true
  })

  if (toolCalls.length > 0) {
    return { ...message, tool_calls: toolCalls }
  }

  const next = { ...message }
  delete next.tool_calls
  if (next.content == null) next.content = ''
  return next
}

// Copilot uses OpenAI's strict adjacency rule: assistant tool_calls must be
// immediately followed by tool messages for every id. Interrupted or compacted
// histories can replay unresolved tool calls, so trim only the invalid tail.
function _sanitizeToolCallAdjacency(messages: OpenAIChatMessage[]): OpenAIChatMessage[] {
  const out: OpenAIChatMessage[] = []
  let pending: PendingToolCalls | null = null

  for (const message of messages) {
    if (message.role === 'tool') {
      const toolCallId = message.tool_call_id
      if (pending && toolCallId && pending.pendingIds.has(toolCallId)) {
        out.push(message.content == null ? { ...message, content: '' } : message)
        pending.pendingIds.delete(toolCallId)
        pending.answeredIds.add(toolCallId)
        if (pending.pendingIds.size === 0) pending = null
      }
      continue
    }

    if (pending) {
      _finalizePendingToolCalls(out, pending)
      pending = null
    }

    if (message.role === 'assistant' && message.tool_calls?.length) {
      const assistant = _dedupeToolCalls(message)
      out.push(assistant)

      if (assistant.tool_calls?.length) {
        pending = {
          assistantIndex: out.length - 1,
          pendingIds: new Set(assistant.tool_calls.map(call => call.id)),
          answeredIds: new Set<string>(),
        }
      }
      continue
    }

    out.push(message)
  }

  if (pending) _finalizePendingToolCalls(out, pending)
  return out
}

// What Tau writes into a request when the user had a say during the turn: a
// prompt typed while tools ran (wrapCommandText in utils/messages.ts), a tool
// declined with a reason (both REJECT_MESSAGE_WITH_REASON_PREFIX forms), a
// tool declined or cancelled without one, and an interrupt. Compared in lower
// case; test/copilot-initiator.test.mjs checks them against messages.ts.
const USER_WORDS = [
  'the user sent a new message while you were working:',
  'the user said:\n',
  "the user doesn't want to proceed with this tool use.",
  "the user doesn't want to take this action right now.",
  '[request interrupted by user',
]

/**
 * Whether a request only answers the model's own tool calls. Copilot counts a
 * premium request for each request marked `X-Initiator: user` and none for one
 * marked `agent`, the mark its own editor gives the follow-ups of an agent
 * loop. The newest user turn must hold tool results and nothing but Tau's own
 * reminders; anything the user wrote keeps the request `user`, and so does
 * anything this cannot tell apart from that (plain text, an image, a document).
 */
export function isCopilotToolFollowUp(history: readonly ProviderMessage[] | undefined): boolean {
  if (!history?.length) return false
  let start = history.length
  while (start > 0 && history[start - 1]!.role === 'user') start--
  if (start === 0 || start === history.length) return false
  let answersToolCall = false
  for (let i = start; i < history.length; i++) {
    const content = history[i]!.content
    if (typeof content === 'string') {
      if (!_isAutomaticNote(content)) return false
      continue
    }
    for (const block of content) {
      if (block.type === 'tool_result') {
        if (_toolResultCarriesUserWords(block.content)) return false
        answersToolCall = true
      } else if (block.type !== 'text' || !_isAutomaticNote(block.text ?? '')) {
        return false
      }
    }
  }
  return answersToolCall
}

/** A note Tau adds on its own: a system reminder holding nothing the user wrote. */
function _isAutomaticNote(text: string): boolean {
  return text.startsWith('<system-reminder>') && !_hasUserWords(text)
}

function _toolResultCarriesUserWords(content: ProviderContentBlock['content']): boolean {
  if (typeof content === 'string') return _hasUserWords(content)
  return (content ?? []).some(block => block.type === 'text' && _hasUserWords(block.text ?? ''))
}

function _hasUserWords(text: string): boolean {
  const lowered = text.toLowerCase()
  return USER_WORDS.some(words => lowered.includes(words))
}

function _copilotDisplayName(id: string): string {
  const lowered = id.toLowerCase()
  return listedRows.get(lowered)?.name ?? COPILOT_NAME_OVERRIDES[lowered] ?? id
}

export const copilotTransformer: Transformer = {
  id: 'copilot',
  displayName: 'GitHub Copilot',
  defaultBaseUrl: 'https://api.githubcopilot.com',

  supportsStrictMode: () => false,

  clampMaxTokens(requested: number): number {
    return requested
  },

  buildHeaders(_apiKey: string, ctx?: HeaderContext): Record<string, string> {
    const headers: Record<string, string> = {
      'copilot-integration-id': COPILOT_INTEGRATION_ID,
      'editor-version': `vscode/${COPILOT_VSCODE_VERSION}`,
      'editor-plugin-version': `copilot-chat/${COPILOT_CHAT_VERSION}`,
      'user-agent': COPILOT_USER_AGENT,
      'openai-intent': 'conversation-panel',
      'x-github-api-version': COPILOT_API_VERSION,
      'x-vscode-user-agent-library-version': 'electron-fetch',
      'X-Initiator': isCopilotToolFollowUp(ctx?.history) ? 'agent' : 'user',
      'x-request-id': _requestId(),
    }
    if (ctx?.sessionId) {
      headers.session_id = ctx.sessionId
      headers['x-client-request-id'] = ctx.sessionId
      headers['x-session-affinity'] = ctx.sessionId
    }
    // Copilot requires a request that carries an image to be flagged as a
    // vision request; OpenCode and pi both send this header for it.
    // Once an image is in the history every later request carries it, so
    // the header stays put for the rest of the conversation.
    if (_carriesImage(ctx?.body?.messages)) {
      headers['Copilot-Vision-Request'] = 'true'
    }
    return headers
  },

  transformRequest(body: OpenAIChatRequest, ctx: TransformContext): OpenAIChatRequest {
    if (ctx.sessionId) {
      body.prompt_cache_key = ctx.sessionId
    }
    if (_requiresMaxCompletionTokens(ctx.model) && body.max_tokens !== undefined) {
      const v = body.max_tokens
      delete body.max_tokens
      ;(body as unknown as Record<string, unknown>).max_completion_tokens = v
    }
    if (!_supportsTemperature(ctx.model) && body.temperature !== undefined) {
      delete body.temperature
    }
    // Chat-completions endpoint rejects thinking/reasoning_effort. The
    // /responses route handles those, but we don't ship a /responses path
    // in v0.4.1 — the few Codex-class models that need it can be added later.
    delete body.thinking
    delete body.reasoning_effort
    delete body.reasoning
    body.messages = _sanitizeToolCallAdjacency(body.messages)
    return body
  },

  schemaDropList(): Set<string> {
    return new Set(['$schema', '$id', '$ref', '$comment'])
  },

  contextExceededMarkers(): string[] {
    return ['context length', 'context_length_exceeded', 'prompt is too long', 'too long']
  },

  preferredEditFormat(model: string): 'apply_patch' | 'edit_block' | 'str_replace' {
    const m = model.toLowerCase()
    if (m.includes('claude-')) return 'apply_patch'
    if (m.startsWith('gpt-5') || m.startsWith('o1') || m.startsWith('o3')) return 'apply_patch'
    if (m.includes('gemini-3') || m.includes('gemini-2.5')) return 'apply_patch'
    return 'edit_block'
  },

  smallFastModel(_model: string): string | null {
    // The base model: on every plan, Free included (gpt-5-mini is retired).
    return 'gpt-4.1'
  },

  cacheControlMode(model: string): 'none' | 'passthrough' | 'last-only' {
    const m = model.toLowerCase()
    if (m.includes('claude-')) return 'last-only'
    return 'none'
  },

  // Copilot's supported model set changes often. Prefer the live `/models`
  // response when possible, then fall back to a docs-aligned catalog.
  preferLiveModelCatalog(): boolean {
    return true
  },

  filterModelCatalog(models: Array<{ id: string; name?: string }>): Array<{ id: string; name?: string }> {
    const deduped = new Map<string, { id: string; name?: string; contextWindow?: number }>()
    for (const model of models) {
      if (!_isChatCapableCopilotModel(model.id)) continue
      if (!_isCurrentPlanEligibleCopilotModel(model.id)) continue
      // Carry the context window through: it is the only place Copilot's own
      // limit for a model arrives, and rebuilding the row from its id alone
      // dropped it, so every Copilot model fell through to tables describing
      // other hosts. Nothing else is carried - an owner or tags here would
      // regroup and re-badge the picker, which sorts by owner first.
      const { contextWindow } = model as { contextWindow?: number }
      deduped.set(model.id, {
        id: model.id,
        name: _copilotDisplayName(model.id),
        ...(typeof contextWindow === 'number' && contextWindow > 0 && { contextWindow }),
      })
    }
    // What the account can pick, for the suggestions after a refusal.
    rememberCopilotPickerModels([...deduped.keys()])
    return Array.from(deduped.values())
  },

  // Each row's own statements: chat, tools, endpoints, policy, vendor and
  // picker category decide what the picker keeps (_listedRowServesChat).
  recordModelList(rows: unknown): void {
    _recordCopilotModelList(rows)
  },

  // Shown when Copilot's /models cannot be read. IDs stay on the
  // Copilot/openai-compat path; OpenAI's native Codex lane remains separate.
  staticCatalog() {
    return COPILOT_CHAT_MODELS
      .filter(model => _isCurrentPlanEligibleCopilotModel(model.id))
      .map(model => ({ ...model }))
  },
}
