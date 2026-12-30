import { createHash } from 'crypto'
import type { APIProvider } from '../../utils/model/providers.js'
import type { AgentId } from '../../types/ids.js'
import type { QuerySource } from '../../constants/querySource.js'

const FORK_AGENT_QUERY_SOURCE = 'agent:builtin:fork'

const STABLE_REQUEST_SESSION_PROVIDERS = new Set<string>([
  'antigravity',
  'openai',
  'copilot',
  'openrouter',
  'agentrouter',
  'opencode',
  'opencodego',
  // LXD relays to a pool of upstream replicas. Without a stable per-session
  // key the request can land on a different replica each turn and the
  // implicit prefix cache never warms.
  'lxd',
  // DeepSeek's automatic prefix cache needs no session header, but the lane
  // keys its session-frozen volatile context block (and the TAU_CACHE_DEBUG
  // prefix diff) off this id. Without it both fall back to hashing the first
  // user message, which a leading context reminder can rewrite.
  'deepseek',
  'moonshot',
  'glm',
  'minimax',
  'mistral',
  'fireworks',
  // Together sends a conversation to the servers holding its prefix by this
  // id (`prompt_cache_key`), which also keys the lane's frozen environment
  // block.
  'together',
  'cloudflare',
  // Cline's own clients tag every request of a task with X-Task-ID; the
  // Cline lane sends this id there so the gateway sees one task per session.
  'cline',
  'clinepass',
  // Command Code's Responses route forwards this id as `prompt_cache_key`,
  // which keeps each turn on the upstream cache that holds its prefix.
  'commandcode',
  // xAI caches per server. This id is both `prompt_cache_key` and the
  // `x-grok-conv-id` header, which pin a conversation to the server holding
  // its cache, and it keys the lane's frozen environment block.
  'xai',
  // Meta routes its cache by a key naming the shared prefix, not the session
  // (per-session keys lower its hit rate); this id keys the lane's frozen
  // environment block and per-conversation tool order.
  'meta',
])

/**
 * Providers whose request shaping depends on a stable conversation/session
 * identifier for prompt-cache affinity, gateway stickiness, or both.
 *
 * Keep this as the single source of truth: claude.ts, the provider bridge, and
 * provider lanes all use it so a provider cannot silently lose its session ID
 * between layers.
 */
export function providerUsesStableRequestSession(provider: string): boolean {
  return STABLE_REQUEST_SESSION_PROVIDERS.has(provider)
}

/**
 * Lanes that key per-conversation client state by the request session, so an
 * ordinary agent needs a session of its own (resolveProviderRequestSessionId).
 * Mistral freezes system/tools by it. DeepSeek, GLM, Moonshot, MiniMax and
 * Together freeze the environment block (working directory, git status, memory)
 * by it.
 * Copilot uses it for cache/gateway affinity and sticky ToolSearch loads.
 * xAI freezes the environment block and its tool order by it, and routes the
 * cache with it. Meta freezes the same two by it.
 */
const PER_AGENT_SESSION_PROVIDERS = new Set<string>([
  'copilot',
  'mistral',
  'deepseek',
  'glm',
  'moonshot',
  'minimax',
  'together',
  'xai',
  'meta',
])

/**
 * Providers where the request session pins a request to the one server (or
 * replica) that holds its prompt cache: Mistral's and Together's
 * prompt_cache_key, xAI's conversation id, the session affinity of Fireworks,
 * Cloudflare and LXD, and OpenRouter's session. Hook requests there get a
 * session per hook kind (resolveProviderRequestSessionId). Not here: Codex
 * (OpenAI routes by the prompt's start as well, and hooks have a connection of
 * their own), Copilot and Cline (the id also groups requests at the gateway),
 * Antigravity (dedup and quota routing), and providers that send no such key.
 */
const HOOK_SESSION_PROVIDERS = new Set<string>([
  'mistral',
  'xai',
  'fireworks',
  'together',
  'cloudflare',
  'lxd',
  'openrouter',
])

function usesRootProviderSession(querySource: QuerySource): boolean {
  return (
    querySource.startsWith('repl_main_thread') ||
    querySource === 'sdk' ||
    querySource === FORK_AGENT_QUERY_SOURCE
  )
}

/**
 * Helpers forked from a conversation (runForkedAgent: prompt suggestions,
 * compaction, memory extraction, /btw, agent summaries) run under a new
 * agentId but resend that conversation's prefix to read its prompt cache.
 * While a fork runs, this maps its agentId to the agentId of the conversation
 * it forked (undefined for the main thread).
 */
const forkedAgentParents = new Map<AgentId, {
  agentId: AgentId | undefined
  querySource?: QuerySource
}>()

/** Records a running fork; call the returned function when it ends. */
export function registerForkedAgent(
  forkAgentId: AgentId | undefined,
  parentAgentId: AgentId | undefined,
  parentQuerySource?: QuerySource,
): () => void {
  if (!forkAgentId || forkAgentId === parentAgentId) return () => {}
  forkedAgentParents.set(forkAgentId, { agentId: parentAgentId, querySource: parentQuerySource })
  return () => {
    forkedAgentParents.delete(forkAgentId)
  }
}

/** True while `agentId` is a helper forked from a conversation and still running. */
export function isForkedAgent(agentId: AgentId | undefined): boolean {
  return agentId !== undefined && forkedAgentParents.has(agentId)
}

/** The agent whose conversation a request resends: a fork resolves to what it forked. */
function forkedConversationAgentId(agentId: AgentId, honorParentRootPolicy = false): AgentId | undefined {
  let current: AgentId | undefined = agentId
  for (let hop = 0; current && forkedAgentParents.has(current) && hop < 16; hop++) {
    const parent = forkedAgentParents.get(current)!
    // Synthetic Agent-tool forks use the root session even though they have
    // an agent id. Their progress summaries must follow that same policy.
    // Only PER_AGENT_SESSION_PROVIDERS opt into this metadata; other provider
    // routing is unchanged.
    if (honorParentRootPolicy && parent.querySource && usesRootProviderSession(parent.querySource)) return undefined
    current = parent.agentId
  }
  return current
}

function derivedProviderSessionId(
  rootSessionId: string,
  kind: 'agent' | 'query',
  value: string,
): string {
  const digest = createHash('sha256')
    .update(rootSessionId)
    .update(`\0${kind}\0`)
    .update(value)
    .digest('hex')
    .slice(0, 32)

  return `tau-${kind}-${digest}`
}

/** Only an independent worker owns a Mistral snapshot that its compaction
 * may reset. Helpers share an owner's prefix; compacting a private helper
 * branch must not reset that owner. Missing identity preserves snapshots. */
export function getMistralCompactionSessionId(
  rootSessionId: string,
  agentId: AgentId | undefined,
  querySource: QuerySource | undefined,
): string | undefined {
  const root = rootSessionId.trim()
  if (!root || !agentId || !querySource?.startsWith('agent:') ||
      usesRootProviderSession(querySource) || forkedAgentParents.has(agentId)) return undefined
  return derivedProviderSessionId(root, 'agent', agentId)
}

export function resolveProviderRequestSessionId({
  provider,
  rootSessionId,
  agentId,
  querySource,
}: {
  provider: APIProvider
  rootSessionId: string
  agentId?: AgentId
  querySource: QuerySource
}): string | undefined {
  if (!providerUsesStableRequestSession(provider)) return undefined

  const root = rootSessionId.trim()
  if (!root) return undefined

  // Root-policy calls are continuations or read-only views of the live
  // conversation. Apply this before provider-specific branching so no
  // special provider can accidentally derive a cold side-session for one.
  if (usesRootProviderSession(querySource)) return root

  // Antigravity uses the upstream session id for request deduplication and
  // quota routing. A derived report session can be treated as a cold lane and
  // receive 429s even while the live conversation remains healthy. Its prompt
  // cache is content-addressed rather than session-keyed, so keeping a bounded
  // report on the root session does not merge or overwrite prompt contents.
  // Other providers keep a stable side-session because their affinity/cache
  // behavior is independent and report isolation remains the safer default.
  if (querySource === 'report') {
    if (provider === 'antigravity') return root
    return derivedProviderSessionId(root, 'query', querySource)
  }

  // Hooks (a prompt hook's check, an agent hook) send prompts of their own.
  // Where the session pins requests to the server holding their cache, hooks
  // on the conversation's session landed on its server, and different
  // prompts sent at once missed each other's cache (Mistral, live: a Stop
  // check beside an agent hook). The main thread's hooks get a session per
  // hook kind, which a later check of that kind reads the cache of. A
  // subagent's checks carry its conversation and tools: they keep that
  // subagent's session, so they never share a server, or a frozen tool list,
  // with the main thread's checks. An agent hook's own agent sends the same
  // prompt shape every run, so all runs share its kind's session.
  if (HOOK_SESSION_PROVIDERS.has(provider) && querySource.startsWith('hook_')) {
    const owner = querySource === 'hook_agent' || agentId === undefined
      ? undefined
      : forkedConversationAgentId(agentId)
    return owner === undefined
      ? derivedProviderSessionId(root, 'query', querySource)
      : derivedProviderSessionId(root, 'agent', owner)
  }

  // OpenRouter sends this id as session_id / prompt_cache_key and pins the
  // upstream provider per session. Agents and side queries get sessions of
  // their own; a forked helper takes the session of the conversation it
  // forked, or it lands on a cold upstream with a cold cache key every run.
  if (provider === 'openrouter') {
    if (agentId) {
      const owner = forkedConversationAgentId(agentId)
      return owner === undefined
        ? root
        : derivedProviderSessionId(root, 'agent', owner)
    }
    return derivedProviderSessionId(root, 'query', querySource)
  }

  // On the root session an agent is served the parent's frozen state: Mistral
  // agents of the same type shared the first one's system prompt, and on
  // DeepSeek, GLM, Moonshot and MiniMax a worktree agent was told the parent's
  // working directory (and, while GLM and MiniMax deferred tools, an agent's
  // ToolSearch loads grew the parent's tool block). Give ordinary agents
  // stable conversation identities, kept by a SendMessage resume; a
  // registered helper must still read the conversation it actually forked.
  // Unregistered side queries retain their existing root-session policy.
  if (PER_AGENT_SESSION_PROVIDERS.has(provider) && agentId) {
    const owner = forkedConversationAgentId(agentId, true)
    if (owner === undefined) return root
    if (owner !== agentId || querySource.startsWith('agent:')) {
      return derivedProviderSessionId(root, 'agent', owner)
    }
  }

  // The Codex lane (openai) keys its prompt_cache_key, its session headers and
  // the env/git block it freezes at the start of the input by this id. An
  // agent (Agent tool, a skill or command run as an agent, a teammate) on the
  // parent's id was served the parent's frozen block (the parent's working
  // directory, for a worktree agent too) or left its own for the next agent
  // on the same model. Its own id, stable for the agent's life and kept by a
  // SendMessage resume, gives it its own block and cache routing.
  // A forked helper takes the id of the conversation it forked instead of
  // its own: an id per run would start every run cold and re-bill the whole
  // context. Anything else with an agentId (hook agents) keeps the root.
  if (provider === 'openai' && agentId) {
    const owner = forkedConversationAgentId(agentId)
    if (owner === undefined) return root
    if (owner !== agentId || querySource.startsWith('agent:')) {
      return derivedProviderSessionId(root, 'agent', owner)
    }
  }

  // Other cache-aware providers use the root Tau session as their stable
  // affinity/cache key. Antigravity, like openai above, is the exception:
  // fresh subagents need distinct derived sessions. Root-policy calls
  // returned above already reuse the live conversation even if their context
  // carries an agentId.
  if (provider !== 'antigravity') return root

  if (!agentId) {
    return root
  }

  return derivedProviderSessionId(root, 'agent', agentId)
}
