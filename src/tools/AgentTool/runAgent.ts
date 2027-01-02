import { feature } from 'bun:bundle'
import type { UUID } from 'crypto'
import { randomUUID } from 'crypto'
import uniqBy from 'lodash-es/uniqBy.js'
import { logForDebugging } from 'src/utils/debug.js'
import { getProjectRoot, getSessionId } from '../../bootstrap/state.js'
import { getCommand, getSkillToolCommands, hasCommand } from '../../commands.js'
import {
  DEFAULT_AGENT_PROMPT,
  enhanceSystemPromptWithEnvDetails,
} from '../../constants/prompts.js'
import type { QuerySource } from '../../constants/querySource.js'
import { getSystemContext, getUserContext } from '../../context.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import { withoutLearning } from '../../memdir/learned.js'
import { query } from '../../query.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import {
  acquireAntigravityAgentTurn,
  antigravityAgentGateBusy,
  shouldSerializeAntigravityAgents,
} from '../../services/api/antigravityAgentGate.js'
import { getDumpPromptsPath } from '../../services/api/dumpPrompts.js'
import { cleanupAgentTracking } from '../../services/api/promptCacheBreakDetection.js'
import {
  connectToServer,
  fetchToolsForClient,
} from '../../services/mcp/client.js'
import { getMcpConfigByName } from '../../services/mcp/config.js'
import type {
  MCPServerConnection,
  ScopedMcpServerConfig,
} from '../../services/mcp/types.js'
import type { Tool, Tools, ToolUseContext } from '../../Tool.js'
import { killShellTasksForAgent } from '../../tasks/LocalShellTask/killShellTasks.js'
import type { Command } from '../../types/command.js'
import type { AgentId } from '../../types/ids.js'
import type {
  AssistantMessage,
  Message,
  ProgressMessage,
  RequestStartEvent,
  StreamEvent,
  SystemCompactBoundaryMessage,
  TombstoneMessage,
  ToolUseSummaryMessage,
  UserMessage,
} from '../../types/message.js'
import { createAttachmentMessage } from '../../utils/attachments.js'
import {
  filterInjectedMemoryFiles,
  getClaudeMds,
  getMemoryFiles,
} from '../../utils/claudemd.js'
import { currentContext } from '../../utils/conversationOpening.js'
import { AbortError } from '../../utils/errors.js'
import { getDisplayPath } from '../../utils/file.js'
import {
  cloneFileStateCache,
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
} from '../../utils/fileStateCache.js'
import {
  type CacheSafeParams,
  createSubagentContext,
} from '../../utils/forkedAgent.js'
import { registerFrontmatterHooks } from '../../utils/hooks/registerFrontmatterHooks.js'
import { registerSkillHooks } from '../../utils/hooks/registerSkillHooks.js'
import { clearSessionHooks } from '../../utils/hooks/sessionHooks.js'
import { executeSubagentStartHooks } from '../../utils/hooks.js'
import {
  createUserMessage,
  getMessagesAfterCompactBoundary,
} from '../../utils/messages.js'
import {
  getAgentModel,
  getSubagentSettingTarget,
} from '../../utils/model/agent.js'
import type { SubagentModelTarget } from '../../utils/model/subagentModel.js'
import {
  clearAgentTranscriptSubdir,
  recordSidechainTranscript,
  setAgentTranscriptSubdir,
  writeAgentMetadata,
} from '../../utils/sessionStorage.js'
import {
  isRestrictedToPluginOnly,
  isSourceAdminTrusted,
} from '../../utils/settings/pluginOnlyPolicy.js'
import {
  asSystemPrompt,
  type SystemPrompt,
} from '../../utils/systemPromptType.js'
import {
  isPerfettoTracingEnabled,
  registerAgent as registerPerfettoAgent,
  unregisterAgent as unregisterPerfettoAgent,
} from '../../utils/telemetry/perfettoTracing.js'
import type { ContentReplacementState } from '../../utils/toolResultStorage.js'
import { createAgentId } from '../../utils/uuid.js'
import {
  canApplyAgentProvider,
  driveInProviderScope,
  getForcedProviderContext,
  isExplicitProviderOverride,
  runWithForcedProvider,
  type ForcedProviderContext,
} from '../../utils/forcedProvider.js'
import { resolveAgentTools } from './agentToolUtils.js'
import { FORK_SUBAGENT_TYPE } from './forkSubagent.js'
import {
  type AgentDefinition,
  getAgentModelScope,
  isBuiltInAgent,
} from './loadAgentsDir.js'
import {
  refuseToolsOutsideRunPolicy,
  rememberAgentConversation,
} from './resumeParity.js'
import { getGlobalConfig } from '../../utils/config.js'
import {
  getAPIProvider,
  type APIProvider,
} from '../../utils/model/providers.js'
import { parseEffortValue, type EffortValue } from '../../utils/effortValue.js'
import { isSurfEnabled, recordSurfTurnStart } from '../../utils/surf/state.js'

/** Build this agent's instruction context without changing the cached parent context. */
async function resolveAgentUserContext(
  baseUserContext: Record<string, string>,
  agentDefinition: Pick<AgentDefinition, 'omitClaudeMd' | 'source'>,
  hasOverride: boolean,
): Promise<Record<string, string>> {
  if (
    !agentDefinition.omitClaudeMd ||
    hasOverride ||
    !getFeatureValue_CACHED_MAY_BE_STALE('tengu_slim_subagent_claudemd', true)
  ) {
    return baseUserContext
  }

  const { claudeMd, ...remainingContext } = baseUserContext
  // Built-in and managed agents omit every instruction file, managed policy
  // included (as in Claude Code). Other agents keep organization policy while
  // omitting personal/project instructions. Reuse the already-cached
  // discovery result, never parse the formatted text.
  if (
    !claudeMd ||
    agentDefinition.source === 'policySettings' ||
    agentDefinition.source === 'built-in'
  ) {
    return remainingContext
  }
  const managedClaudeMd = getClaudeMds(
    filterInjectedMemoryFiles(await getMemoryFiles()),
    type => type === 'Managed',
  )
  return managedClaudeMd
    ? { ...remainingContext, claudeMd: managedClaudeMd }
    : remainingContext
}

/**
 * Resolve the model a subagent should run under when /surf is on and the
 * user has configured a dedicated `subagent` phase target. Returns null
 * when surf is off, no subagent target is set, or the caller passed an
 * explicit model or provider — explicit caller intent always wins.
 *
 * The agent's own provider scope moves to the target provider; the session
 * stays on its own, so the parent's next request still pairs its provider
 * with its model. Effort is returned for this agent's request-scoped state,
 * so it cannot change the parent's or another agent's reasoning preference.
 * Side-effect: bumps the subagent turn counter for /surf status accounting.
 */
function resolveSurfSubagentModel(args: {
  hasToolSpecifiedModel: boolean
  agentPinsModel: boolean
}): { provider: APIProvider; model: string; effort: EffortValue | undefined } | null {
  if (!isSurfEnabled() || isExplicitProviderOverride()) return null
  if (args.hasToolSpecifiedModel || args.agentPinsModel) return null

  const target = getGlobalConfig().surfPhaseTargets?.subagent
  if (!target || !target.provider || !target.model) return null

  recordSurfTurnStart('subagent')
  return { provider: target.provider as APIProvider, model: target.model, effort: parseEffortValue(target.effort) }
}

/** Whether resolveSurfSubagentModel() routes this spawn, without its side effects. */
function surfRoutesSubagent(
  model: string | undefined,
  agentDefinition: AgentDefinition,
): boolean {
  if (!isSurfEnabled() || isExplicitProviderOverride() || model !== undefined) return false
  if (
    agentDefinition.model !== undefined &&
    (agentDefinition.model !== 'inherit' || getAPIProvider() === 'mistral')
  ) {
    return false
  }
  const target = getGlobalConfig().surfPhaseTargets?.subagent
  return Boolean(target?.provider && target.model)
}

type MistralAgentRouting = {
  model: string
  surf: ReturnType<typeof resolveSurfSubagentModel>
}

/**
 * Initialize agent-specific MCP servers
 * Agents can define their own MCP servers in their frontmatter that are additive
 * to the parent's MCP clients. These servers are connected when the agent starts
 * and cleaned up when the agent finishes.
 *
 * @param agentDefinition The agent definition with optional mcpServers
 * @param parentClients MCP clients inherited from parent context
 * @returns Merged clients (parent + agent-specific), agent MCP tools, and cleanup function
 */
async function initializeAgentMcpServers(
  agentDefinition: AgentDefinition,
  parentClients: MCPServerConnection[],
): Promise<{
  clients: MCPServerConnection[]
  tools: Tools
  cleanup: () => Promise<void>
}> {
  // If no agent-specific servers defined, return parent clients as-is
  if (!agentDefinition.mcpServers?.length) {
    return {
      clients: parentClients,
      tools: [],
      cleanup: async () => {},
    }
  }

  // When MCP is locked to plugin-only, skip frontmatter MCP servers for
  // USER-CONTROLLED agents only. Plugin, built-in, and policySettings agents
  // are admin-trusted — their frontmatter MCP is part of the admin-approved
  // surface. Blocking them (as the first cut did) breaks plugin agents that
  // legitimately need MCP, contradicting "plugin-provided always loads."
  const agentIsAdminTrusted = isSourceAdminTrusted(agentDefinition.source)
  if (isRestrictedToPluginOnly('mcp') && !agentIsAdminTrusted) {
    logForDebugging(
      `[Agent: ${agentDefinition.agentType}] Skipping MCP servers: strictPluginOnlyCustomization locks MCP to plugin-only (agent source: ${agentDefinition.source})`,
    )
    return {
      clients: parentClients,
      tools: [],
      cleanup: async () => {},
    }
  }

  const agentClients: MCPServerConnection[] = []
  // Track which clients were newly created (inline definitions) vs. shared from parent
  // Only newly created clients should be cleaned up when the agent finishes
  const newlyCreatedClients: MCPServerConnection[] = []
  const agentTools: Tool[] = []

  for (const spec of agentDefinition.mcpServers) {
    let config: ScopedMcpServerConfig | null = null
    let name: string
    let isNewlyCreated = false

    if (typeof spec === 'string') {
      // Reference by name - look up in existing MCP configs
      // This uses the memoized connectToServer, so we may get a shared client
      name = spec
      config = getMcpConfigByName(spec)
      if (!config) {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] MCP server not found: ${spec}`,
          { level: 'warn' },
        )
        continue
      }
    } else {
      // Inline definition as { [name]: config }
      // These are agent-specific servers that should be cleaned up
      const entries = Object.entries(spec)
      if (entries.length !== 1) {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] Invalid MCP server spec: expected exactly one key`,
          { level: 'warn' },
        )
        continue
      }
      const [serverName, serverConfig] = entries[0]!
      name = serverName
      config = {
        ...serverConfig,
        scope: 'dynamic' as const,
      } as ScopedMcpServerConfig
      isNewlyCreated = true
    }

    // Connect to the server
    const client = await connectToServer(name, config)
    agentClients.push(client)
    if (isNewlyCreated) {
      newlyCreatedClients.push(client)
    }

    // Fetch tools if connected
    if (client.type === 'connected') {
      const tools = await fetchToolsForClient(client)
      agentTools.push(...tools)
      logForDebugging(
        `[Agent: ${agentDefinition.agentType}] Connected to MCP server '${name}' with ${tools.length} tools`,
      )
    } else {
      logForDebugging(
        `[Agent: ${agentDefinition.agentType}] Failed to connect to MCP server '${name}': ${client.type}`,
        { level: 'warn' },
      )
    }
  }

  // Create cleanup function for agent-specific servers
  // Only clean up newly created clients (inline definitions), not shared/referenced ones
  // Shared clients (referenced by string name) are memoized and used by the parent context
  const cleanup = async () => {
    for (const client of newlyCreatedClients) {
      if (client.type === 'connected') {
        try {
          await client.cleanup()
        } catch (error) {
          logForDebugging(
            `[Agent: ${agentDefinition.agentType}] Error cleaning up MCP server '${client.name}': ${error}`,
            { level: 'warn' },
          )
        }
      }
    }
  }

  // Return merged clients (parent + agent-specific) and agent tools
  return {
    clients: [...parentClients, ...agentClients],
    tools: agentTools,
    cleanup,
  }
}

type QueryMessage =
  | StreamEvent
  | RequestStartEvent
  | Message
  | ToolUseSummaryMessage
  | TombstoneMessage

/**
 * Type guard to check if a message from query() is a recordable Message type.
 * Matches the types we want to record: assistant, user, progress, or system compact_boundary.
 */
function isRecordableMessage(
  msg: QueryMessage,
): msg is
  | AssistantMessage
  | UserMessage
  | ProgressMessage
  | SystemCompactBoundaryMessage {
  return (
    msg.type === 'assistant' ||
    msg.type === 'user' ||
    msg.type === 'progress' ||
    (msg.type === 'system' &&
      'subtype' in msg &&
      msg.subtype === 'compact_boundary')
  )
}

async function* runAgentWithoutProviderOverride({
  agentDefinition,
  forkedSkill,
  promptMessages,
  toolUseContext,
  canUseTool,
  isAsync,
  spawnedAsync,
  backgrounded,
  canShowPermissionPrompts,
  forkContextMessages,
  querySource,
  override,
  model,
  maxTurns,
  preserveToolUseResults,
  availableTools,
  allowedTools,
  onCacheSafeParams,
  contentReplacementState,
  useExactTools,
  worktreePath,
  description,
  transcriptSubdir,
  onQueryProgress,
  resumeEffort,
}: {
  agentDefinition: AgentDefinition
  forkedSkill?: Command & { type: 'prompt' }
  promptMessages: Message[]
  toolUseContext: ToolUseContext
  canUseTool: CanUseToolFn
  isAsync: boolean
  /** Whether the agent was spawned to run in the background. Defaults to
   * isAsync. A resume always runs in the background but passes the spawn's
   * value: the tool pool and CLI identity line are part of the prompt prefix,
   * so building them for the background run would change the request from
   * byte 0 and miss every provider's prompt cache. */
  spawnedAsync?: boolean
  /** For a foreground run: whether it has been moved to the background
   * (Ctrl+B). The run keeps its conversation and prompt; from then on it
   * follows the background run policy: no permission prompts, and the tools a
   * background spawn would not get refuse. */
  backgrounded?: () => boolean
  /** Whether this agent can show permission prompts. Defaults to !isAsync.
   * Set to true for in-process teammates that run async but share the terminal. */
  canShowPermissionPrompts?: boolean
  forkContextMessages?: Message[]
  querySource: QuerySource
  override?: {
    userContext?: { [k: string]: string }
    systemContext?: { [k: string]: string }
    systemPrompt?: SystemPrompt
    abortController?: AbortController
    agentId?: AgentId
  }
  model?: string
  maxTurns?: number
  /** Preserve toolUseResult on messages for subagents with viewable transcripts */
  preserveToolUseResults?: boolean
  /** Precomputed tool pool for the worker agent. Computed by the caller
   * (AgentTool.tsx) to avoid a circular dependency between runAgent and tools.ts.
   * Always contains the full tool pool assembled with the worker's own permission
   * mode, independent of the parent's tool restrictions. */
  availableTools: Tools
  /** Tool permission rules to add to the agent's session allow rules.
   * When provided, replaces ALL allow rules so the agent only has what's
   * explicitly listed (parent approvals don't leak through). */
  allowedTools?: string[]
  /** Optional callback invoked with CacheSafeParams after constructing the agent's
   * system prompt, context, and tools. Used by background summarization to fork
   * the agent's conversation for periodic progress summaries. */
  onCacheSafeParams?: (params: CacheSafeParams) => void
  /** Replacement state reconstructed from a resumed sidechain transcript so
   * the same tool results are re-replaced (prompt cache stability). When
   * omitted, createSubagentContext clones the parent's state. */
  contentReplacementState?: ContentReplacementState
  /** When true, use availableTools directly without filtering through
   * resolveAgentTools(). Also inherits the parent's thinkingConfig and
   * isNonInteractiveSession instead of overriding them. Used by the fork
   * subagent path to produce byte-identical API request prefixes for
   * prompt cache hits. */
  useExactTools?: boolean
  /** Worktree path if the agent was spawned with isolation: "worktree".
   * Persisted to metadata so resume can restore the correct cwd. */
  worktreePath?: string
  /** Original task description from AgentTool input. Persisted to metadata
   * so a resumed agent's notification can show the original description. */
  description?: string
  /** Optional subdirectory under subagents/ to group this agent's transcript
   * with related ones (e.g. workflows/<runId> for workflow subagents). */
  transcriptSubdir?: string
  /** Optional callback fired on every message yielded by query() — including
   * stream_event deltas that runAgent otherwise drops. Use to detect liveness
   * during long single-block streams (e.g. thinking) where no assistant
   * message is yielded for >60s. */
  onQueryProgress?: () => void
  /** The agent-scoped effort a resumed agent ran with (its saved route). */
  resumeEffort?: EffortValue
}, mistralRouting?: MistralAgentRouting, settingTarget?: SubagentModelTarget, agentScope?: ForcedProviderContext): AsyncGenerator<Message, void> {
  // Track subagent usage for feature discovery

  const appState = toolUseContext.getAppState()
  const permissionMode = appState.toolPermissionContext.mode
  // Always-shared channel to the root AppState store. toolUseContext.setAppState
  // is a no-op when the *parent* is itself an async agent (nested async→async),
  // so session-scoped writes (hooks, bash tasks) must go through this instead.
  const rootSetAppState =
    toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState

  // /surf subagent routing. When surf is on and the user has configured a
  // dedicated subagent target (provider+model), route this spawn to that
  // model instead of inheriting the parent's main-loop model. Explicit
  // caller intent still wins: if either the AgentTool caller passed
  // `model` or the agent definition pins its own model, those are honored
  // — we only override the implicit "inherit from parent" path. This
  // preserves /surf off ⇒ no change in behavior.
  const surfSubagentModel = mistralRouting ? mistralRouting.surf : resolveSurfSubagentModel({
    hasToolSpecifiedModel: model !== undefined,
    agentPinsModel:
      agentDefinition.model !== undefined &&
      (agentDefinition.model !== 'inherit' || getAPIProvider() === 'mistral'),
  })
  // Surf runs this agent on its sub-agent provider: the agent's own scope
  // moves there, while the session and any enclosing scope stay put.
  if (agentScope && surfSubagentModel) {
    agentScope.provider = surfSubagentModel.provider
  }

  const resolvedAgentModel = mistralRouting?.model ?? (surfSubagentModel
    ? surfSubagentModel.model
    : getAgentModel(
        agentDefinition.model,
        toolUseContext.options.mainLoopModel,
        model,
        permissionMode,
        // Pinned agents keep their own model when the caller passes a bare
        // tier alias — the alias has no meaning on the pinned lane.
        agentDefinition.provider,
        getAgentModelScope(agentDefinition),
      ))
  // Small-model side queries and token counts made in this agent's scope
  // pair with this model, not the session's.
  if (agentScope) agentScope.model = resolvedAgentModel

  const agentId = override?.agentId ? override.agentId : createAgentId()

  // Route this agent's transcript into a grouping subdirectory if requested
  // (e.g. workflow subagents write to subagents/workflows/<runId>/).
  if (transcriptSubdir) {
    setAgentTranscriptSubdir(agentId, transcriptSubdir)
  }

  // Register agent in Perfetto trace for hierarchy visualization
  if (isPerfettoTracingEnabled()) {
    const parentId = toolUseContext.agentId ?? getSessionId()
    registerPerfettoAgent(agentId, agentDefinition.agentType, parentId)
  }

  // Log API calls path for subagents (ant-only)
  if (process.env.USER_TYPE === 'ant') {
    logForDebugging(
      `[Subagent ${agentDefinition.agentType}] API calls: ${getDisplayPath(getDumpPromptsPath(agentId))}`,
    )
  }

  // Handle message forking for context sharing
  // Filter out incomplete tool calls from parent messages to avoid API errors
  const contextMessages: Message[] = forkContextMessages
    ? filterIncompleteToolCalls(forkContextMessages)
    : []
  const initialMessages: Message[] = [...contextMessages, ...promptMessages]

  const agentReadFileState =
    forkContextMessages !== undefined
      ? cloneFileStateCache(toolUseContext.readFileState)
      : createFileStateCacheWithSizeLimit(READ_FILE_STATE_CACHE_SIZE)

  // An agent starts with what is current, also when the conversation around it
  // was opened again and keeps its earlier opening.
  const [baseUserContext, baseSystemContext] = await Promise.all([
    override?.userContext ??
      getUserContext().then(currentContext).then(withoutLearning),
    override?.systemContext ?? getSystemContext().then(currentContext),
  ])

  // Omission applies to this agent only; explicit caller context is preserved.
  const resolvedUserContext = await resolveAgentUserContext(
    baseUserContext,
    agentDefinition,
    Boolean(override?.userContext),
  )

  // Explore/Plan are read-only search agents — the parent-session-start
  // gitStatus (up to 40KB, explicitly labeled stale) is dead weight. If they
  // need git info they run `git status` themselves and get fresh data.
  // Saves ~1-3 Gtok/week fleet-wide.
  const { gitStatus: _omittedGitStatus, ...systemContextNoGit } =
    baseSystemContext
  const resolvedSystemContext =
    agentDefinition.agentType === 'Explore' ||
    agentDefinition.agentType === 'Plan'
      ? systemContextNoGit
      : baseSystemContext

  // Override permission mode if agent defines one
  // However, don't override if parent is in bypassPermissions or acceptEdits mode - those should always take precedence
  // For async agents, also set shouldAvoidPermissionPrompts since they can't show UI
  const agentPermissionMode = agentDefinition.permissionMode
  const agentGetAppState = () => {
    const state = toolUseContext.getAppState()
    let toolPermissionContext = state.toolPermissionContext

    // Override permission mode if agent defines one (unless parent is bypassPermissions, acceptEdits, or auto)
    if (
      agentPermissionMode &&
      state.toolPermissionContext.mode !== 'bypassPermissions' &&
      state.toolPermissionContext.mode !== 'acceptEdits' &&
      !(
        feature('TRANSCRIPT_CLASSIFIER') &&
        state.toolPermissionContext.mode === 'auto'
      )
    ) {
      toolPermissionContext = {
        ...toolPermissionContext,
        mode: agentPermissionMode,
      }
    }

    // Set flag to auto-deny prompts for agents that can't show UI
    // Use explicit canShowPermissionPrompts if provided, otherwise:
    //   - bubble mode: always show prompts (bubbles to parent terminal)
    //   - default: only while running in the foreground (sync agents show
    //     prompts until moved to the background, async agents never do)
    const runsInBackground = isAsync || (backgrounded?.() ?? false)
    const shouldAvoidPrompts =
      canShowPermissionPrompts !== undefined
        ? !canShowPermissionPrompts
        : agentPermissionMode === 'bubble'
          ? false
          : runsInBackground
    if (shouldAvoidPrompts) {
      toolPermissionContext = {
        ...toolPermissionContext,
        shouldAvoidPermissionPrompts: true,
      }
    }

    // For background agents that can show prompts, await automated checks
    // (classifier, permission hooks) before showing the permission dialog.
    // Since these are background agents, waiting is fine — the user should
    // only be interrupted when automated checks can't resolve the permission.
    // This applies to bubble mode (always) and explicit canShowPermissionPrompts.
    if (runsInBackground && !shouldAvoidPrompts) {
      toolPermissionContext = {
        ...toolPermissionContext,
        awaitAutomatedChecksBeforeDialog: true,
      }
    }

    // Scope tool permissions: when allowedTools is provided, use them as session rules.
    // IMPORTANT: Preserve cliArg rules (from SDK's --allowedTools) since those are
    // explicit permissions from the SDK consumer that should apply to all agents.
    // Only clear session-level rules from the parent to prevent unintended leakage.
    if (allowedTools !== undefined) {
      toolPermissionContext = {
        ...toolPermissionContext,
        alwaysAllowRules: {
          // Preserve SDK-level permissions from --allowedTools
          cliArg: state.toolPermissionContext.alwaysAllowRules.cliArg,
          // Use the provided allowedTools as session-level permissions
          session: [...allowedTools],
        },
      }
    }

    // Override effort level if agent defines one. A Sub-agent model pick's
    // effort, and the one a resumed agent ran with, apply to this agent alone.
    const effortValue =
      agentDefinition.effort !== undefined
        ? agentDefinition.effort
        : surfSubagentModel?.effort ?? settingTarget?.effort ?? resumeEffort ?? state.effortValue

    if (
      toolPermissionContext === state.toolPermissionContext &&
      effortValue === state.effortValue
    ) {
      return state
    }
    return {
      ...state,
      toolPermissionContext,
      effortValue,
    }
  }

  // Declare the tools the agent was spawned with. A foreground agent resumed
  // or moved to the background keeps its foreground declarations (same prompt
  // prefix); the tools the background policy excludes stay declared but refuse
  // to run there, as they could not run in a background spawn either.
  const spawnShapeAsync = spawnedAsync ?? isAsync
  const declaredTools = useExactTools
    ? availableTools
    : resolveAgentTools(agentDefinition, availableTools, spawnShapeAsync)
        .resolvedTools
  const resolvedTools =
    !useExactTools && !spawnShapeAsync && (isAsync || backgrounded)
      ? refuseToolsOutsideRunPolicy(
          declaredTools,
          resolveAgentTools(agentDefinition, availableTools, true).resolvedTools,
          'is not available while this agent runs in the background.',
          isAsync ? undefined : backgrounded,
        )
      : declaredTools

  const additionalWorkingDirectories = Array.from(
    appState.toolPermissionContext.additionalWorkingDirectories.keys(),
  )

  const agentSystemPrompt = override?.systemPrompt
    ? override.systemPrompt
    : asSystemPrompt(
        await getAgentSystemPrompt(
          agentDefinition,
          toolUseContext,
          resolvedAgentModel,
          additionalWorkingDirectories,
          resolvedTools,
        ),
      )

  // Determine abortController:
  // - Override takes precedence
  // - Async agents get a new unlinked controller (runs independently)
  // - Sync agents share parent's controller
  const agentAbortController = override?.abortController
    ? override.abortController
    : isAsync
      ? new AbortController()
      : toolUseContext.abortController

  // Execute SubagentStart hooks and collect additional context
  const additionalContexts: string[] = []
  for await (const hookResult of executeSubagentStartHooks(
    agentId,
    agentDefinition.agentType,
    agentAbortController.signal,
  )) {
    if (
      hookResult.additionalContexts &&
      hookResult.additionalContexts.length > 0
    ) {
      additionalContexts.push(...hookResult.additionalContexts)
    }
  }

  // Add SubagentStart hook context as a user message (consistent with SessionStart/UserPromptSubmit)
  if (additionalContexts.length > 0) {
    const contextMessage = createAttachmentMessage({
      type: 'hook_additional_context',
      content: additionalContexts,
      hookName: 'SubagentStart',
      toolUseID: randomUUID(),
      hookEvent: 'SubagentStart',
    })
    initialMessages.push(contextMessage)
  }

  // Register agent's frontmatter hooks (scoped to agent lifecycle)
  // Pass isAgent=true to convert Stop hooks to SubagentStop (since subagents trigger SubagentStop)
  // Same admin-trusted gate for frontmatter hooks: under ["hooks"] alone
  // (skills/agents not locked), user agents still load — block their
  // frontmatter-hook REGISTRATION here where source is known, rather than
  // blanket-blocking all session hooks at execution time (which would
  // also kill plugin agents' hooks).
  const hooksAllowedForThisAgent =
    !isRestrictedToPluginOnly('hooks') ||
    isSourceAdminTrusted(agentDefinition.source)
  if (agentDefinition.hooks && hooksAllowedForThisAgent) {
    registerFrontmatterHooks(
      rootSetAppState,
      agentId,
      agentDefinition.hooks,
      `agent '${agentDefinition.agentType}'`,
      true, // isAgent - converts Stop to SubagentStop
    )
  }
  if (forkedSkill?.hooks && (
    !isRestrictedToPluginOnly('hooks') || isSourceAdminTrusted(forkedSkill.source)
  )) {
    registerSkillHooks(
      rootSetAppState,
      agentId,
      forkedSkill.hooks,
      forkedSkill.name,
      forkedSkill.skillRoot,
      forkedSkill.pluginInfo?.root
        ? { root: forkedSkill.pluginInfo.root, id: forkedSkill.pluginInfo.repository }
        : undefined,
      true,
    )
  }

  // Initialize agent-specific MCP servers (additive to parent's servers)
  const {
    clients: mergedMcpClients,
    tools: agentMcpTools,
    cleanup: mcpCleanup,
  } = await initializeAgentMcpServers(
    agentDefinition,
    toolUseContext.options.mcpClients,
  )

  // Merge agent MCP tools with resolved agent tools, deduplicating by name.
  // resolvedTools is already deduplicated (see resolveAgentTools), so skip
  // the spread + uniqBy overhead when there are no agent-specific MCP tools.
  const allTools =
    agentMcpTools.length > 0
      ? uniqBy([...resolvedTools, ...agentMcpTools], 'name')
      : resolvedTools

  // An agent's own compaction ceiling applies to this subagent only (nested
  // agents start without it); the fork keeps the window it inherits.
  const autoCompactWindow =
    agentDefinition.agentType === FORK_SUBAGENT_TYPE &&
    isBuiltInAgent(agentDefinition)
      ? toolUseContext.options.autoCompactWindow
      : agentDefinition.autoCompactWindow

  // Build agent-specific options
  const agentOptions: ToolUseContext['options'] = {
    // Picks the CLI identity line at byte 0 of the system prompt, so it follows
    // the spawn's shape. Permission prompts still follow isAsync.
    isNonInteractiveSession: useExactTools
      ? toolUseContext.options.isNonInteractiveSession
      : spawnShapeAsync
        ? true
        : (toolUseContext.options.isNonInteractiveSession ?? false),
    appendSystemPrompt: toolUseContext.options.appendSystemPrompt,
    tools: allTools,
    commands: [],
    debug: toolUseContext.options.debug,
    verbose: toolUseContext.options.verbose,
    mainLoopModel: resolvedAgentModel,
    // For fork children (useExactTools), inherit thinking config to match the
    // parent's API request prefix for prompt cache hits. For regular
    // sub-agents, disable thinking to control output token costs.
    thinkingConfig: useExactTools
      ? toolUseContext.options.thinkingConfig
      : { type: 'disabled' as const },
    mcpClients: mergedMcpClients,
    mcpResources: toolUseContext.options.mcpResources,
    agentDefinitions: toolUseContext.options.agentDefinitions,
    // Fork children (useExactTools path) need querySource on context.options
    // for the recursive-fork guard at AgentTool.tsx call() — it checks
    // options.querySource === 'agent:builtin:fork'. This survives autocompact
    // (which rewrites messages, not context.options). Without this, the guard
    // reads undefined and only the message-scan fallback fires — which
    // autocompact defeats by replacing the fork-boilerplate message.
    ...(useExactTools && { querySource }),
    ...(autoCompactWindow !== undefined && { autoCompactWindow }),
    // The agent's prompt-cache lifetime rides on this context, so the
    // agent's requests and the forks that share its prefix (compaction,
    // summaries) use it; helpers and hooks build their own options.
    ...(agentDefinition.cacheTtl !== undefined && {
      promptCacheTtl: agentDefinition.cacheTtl,
    }),
  }

  // Create subagent context using shared helper
  // - Sync agents share setAppState, setResponseLength, abortController with parent
  // - Async agents are fully isolated (but with explicit unlinked abortController)
  const agentToolUseContext = createSubagentContext(toolUseContext, {
    options: agentOptions,
    agentId,
    agentType: agentDefinition.agentType,
    messages: initialMessages,
    readFileState: agentReadFileState,
    abortController: agentAbortController,
    getAppState: agentGetAppState,
    // Sync agents share these callbacks with parent
    shareSetAppState: !isAsync,
    shareSetResponseLength: true, // Both sync and async contribute to response metrics
    criticalSystemReminder_EXPERIMENTAL:
      agentDefinition.criticalSystemReminder_EXPERIMENTAL,
    contentReplacementState,
  })

  const liveConversation: Message[] = []
  let releaseAntigravityAgentTurn: (() => void) | undefined
  try {
    // Preload skills from agent frontmatter
    const skillsToPreload = agentDefinition.skills ?? []
    if (skillsToPreload.length > 0) {
      const allSkills = await getSkillToolCommands(getProjectRoot())

      // Filter valid skills and warn about missing ones
      const validSkills: Array<{
        skillName: string
        skill: (typeof allSkills)[0] & { type: 'prompt' }
      }> = []

      for (const skillName of skillsToPreload) {
        // Resolve the skill name, trying multiple strategies:
        // 1. Exact match (hasCommand checks name, userFacingName, aliases)
        // 2. Fully-qualified with agent's plugin prefix (e.g., "my-skill" → "plugin:my-skill")
        // 3. Suffix match on ":skillName" for plugin-namespaced skills
        const resolvedName = resolveSkillName(
          skillName,
          allSkills,
          agentDefinition,
        )
        if (!resolvedName) {
          logForDebugging(
            `[Agent: ${agentDefinition.agentType}] Warning: Skill '${skillName}' specified in frontmatter was not found`,
            { level: 'warn' },
          )
          continue
        }

        const skill = getCommand(resolvedName, allSkills)
        if (skill.type !== 'prompt') {
          logForDebugging(
            `[Agent: ${agentDefinition.agentType}] Warning: Skill '${skillName}' is not a prompt-based skill`,
            { level: 'warn' },
          )
          continue
        }
        validSkills.push({ skillName, skill })
      }

      // Expand using the child's tools and permissions, after its context exists.
      const { expandSkillPrompt } = await import('../../utils/plugins/mods/skillPrompt.js')
      const { formatSkillLoadingMetadata } = await import(
        '../../utils/processUserInput/processSlashCommand.js'
      )
      // Finish every expansion before disposing the child context on failure.
      const expansions = await Promise.allSettled(
        validSkills.map(async ({ skillName, skill }) => ({
          skillName,
          skill,
          content: await expandSkillPrompt(skill, '', agentToolUseContext, canUseTool),
        })),
      )
      const failure = expansions.find(result => result.status === 'rejected')
      if (failure) throw failure.reason
      const loaded = expansions.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
      for (const { skillName, skill, content } of loaded) {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] Preloaded skill '${skillName}'`,
        )

        // Add command-message metadata so the UI shows which skill is loading
        const metadata = formatSkillLoadingMetadata(
          skillName,
          skill.progressMessage,
        )

        initialMessages.push(
          createUserMessage({
            content: [{ type: 'text', text: metadata }, ...content],
            isMeta: true,
          }),
        )
      }
    }

    // Preserve tool use results for subagents with viewable transcripts (in-process teammates)
    if (preserveToolUseResults) {
      agentToolUseContext.preserveToolUseResults = true
    }

    // Expose cache-safe params for background summarization (prompt cache sharing)
    if (onCacheSafeParams) {
      onCacheSafeParams({
        systemPrompt: agentSystemPrompt,
        userContext: resolvedUserContext,
        systemContext: resolvedSystemContext,
        toolUseContext: agentToolUseContext,
        forkContextMessages: initialMessages,
      })
    }

    // Record initial messages before the query loop starts, plus the agentType
    // so resume can route correctly when subagent_type is omitted. Persistence
    // failures are logged without failing the agent.
    void recordSidechainTranscript(initialMessages, agentId).catch(_err =>
      logForDebugging(`Failed to record sidechain transcript: ${_err}`),
    )
    // A resume continues on the provider and model the agent ran on, so a
    // later /provider, /model or Sub-agent model change cannot move it to
    // another model (and a cold prompt cache) mid-task. Agents pinned by their
    // file or by an explicit caller provider resolve as before.
    const routeEffort = agentDefinition.effort === undefined
      ? settingTarget?.effort ?? resumeEffort
      : undefined
    const savedRoute = getAPIProvider() !== 'mistral' &&
      agentDefinition.provider === undefined &&
      !isExplicitProviderOverride()
      ? {
          provider: getAPIProvider(),
          model: resolvedAgentModel,
          ...(routeEffort !== undefined && { effort: routeEffort }),
        }
      : undefined
    const metadataWrite = writeAgentMetadata(agentId, {
      agentType: agentDefinition.agentType,
      ...(worktreePath && { worktreePath }),
      ...(description && { description }),
      spawnedAsync: spawnShapeAsync,
      ...(model && { model }),
      ...(getAPIProvider() === 'mistral' && {
        mistralRoute: {
          provider: 'mistral' as const,
          model: resolvedAgentModel,
          ...(routeEffort !== undefined && { effort: routeEffort }),
        },
      }),
      ...(savedRoute && { route: savedRoute }),
    }).catch(_err => logForDebugging(`Failed to write agent metadata: ${_err}`))
    // A completed worker must be resumable on its saved route immediately, and
    // worktree cleanup must not race this write and erase that route.
    if (getAPIProvider() === 'mistral' || savedRoute) await metadataWrite

    // Track the last recorded message UUID for parent chain continuity
    let lastRecordedUuid: UUID | null = initialMessages.at(-1)?.uuid ?? null

    // The conversation exactly as the query loop runs it, attachments included
    // (the sidechain transcript drops those), so a resume in this process sends
    // the same prefix. See resumeParity.ts.
    liveConversation.push(...initialMessages)

    // Serialize Antigravity Gemini agents: the backend keeps ~one implicit
    // cache slot per account, so concurrent agent streams evict each other
    // on every request (measured 0% agent cache hits + repeated parent
    // full-context re-ingests in parallel batches). Top-level spawns only —
    // a nested spawn's parent agent already holds the gate and is blocked
    // on this child, so re-acquiring here would deadlock.
    if (
      !toolUseContext.agentId &&
      shouldSerializeAntigravityAgents(getAPIProvider(), resolvedAgentModel)
    ) {
      if (antigravityAgentGateBusy()) {
        logForDebugging(
          `[Agent: ${agentDefinition.agentType}] Antigravity agent gate busy — may wait for a slot (cache protection)`,
        )
      }
      releaseAntigravityAgentTurn = await acquireAntigravityAgentTurn(
        agentAbortController.signal,
      )
    }

    for await (const message of query({
      messages: initialMessages,
      systemPrompt: agentSystemPrompt,
      userContext: resolvedUserContext,
      systemContext: resolvedSystemContext,
      canUseTool,
      toolUseContext: agentToolUseContext,
      querySource,
      maxTurns: maxTurns ?? agentDefinition.maxTurns,
    })) {
      onQueryProgress?.()
      // Forward subagent API request starts to parent's metrics display
      // so TTFT/OTPS update during subagent execution.
      if (
        message.type === 'stream_event' &&
        message.event.type === 'message_start' &&
        message.ttftMs != null
      ) {
        toolUseContext.pushApiMetricsEntry?.(message.ttftMs)
        continue
      }

      // A streaming fallback discards the partial assistant message it had
      // already yielded. Drop it from the live conversation too (as the REPL
      // does), or a resume would replay a message the agent stopped sending.
      if (message.type === 'tombstone') {
        const orphan = liveConversation.findIndex(
          m => m.uuid === message.message.uuid,
        )
        if (orphan !== -1) liveConversation.splice(orphan, 1)
        continue
      }

      // Yield attachment messages (e.g., structured_output) without recording them
      if (message.type === 'attachment') {
        // Handle max turns reached signal from query.ts
        if (message.attachment.type === 'max_turns_reached') {
          logForDebugging(
            `[Agent
: $
{
  agentDefinition.agentType
}
] Reached max turns limit ($
{
  message.attachment.maxTurns
}
)`,
          )
          break
        }
        liveConversation.push(message)
        yield message
        continue
      }

      if (isRecordableMessage(message)) {
        // Record only the new message with correct parent (O(1) per message)
        await recordSidechainTranscript(
          [message],
          agentId,
          lastRecordedUuid,
        ).catch(err =>
          logForDebugging(`Failed to record sidechain transcript: ${err}`),
        )
        if (message.type !== 'progress') {
          lastRecordedUuid = message.uuid
          liveConversation.push(message)
        }
        yield message
      }
    }

    if (agentAbortController.signal.aborted) {
      throw new AbortError()
    }

    // Run callback if provided (only built-in agents have callbacks)
    if (isBuiltInAgent(agentDefinition) && agentDefinition.callback) {
      agentDefinition.callback()
    }
  } finally {
    // Free the Antigravity agent gate first so the next queued agent can
    // start while this one's cleanup proceeds.
    releaseAntigravityAgentTurn?.()
    // Clean up agent-specific MCP servers (runs on normal completion, abort, or error)
    await mcpCleanup()
    // Clean up agent's session hooks
    if (agentDefinition.hooks || forkedSkill?.hooks) {
      clearSessionHooks(rootSetAppState, agentId)
    }
    // Clean up prompt cache tracking state for this agent
    if (feature('PROMPT_CACHE_BREAK_DETECTION')) {
      cleanupAgentTracking(agentId)
    }
    // Release cloned file state cache memory
    agentToolUseContext.readFileState.clear()
    // Kept for a SendMessage resume, cut at the last compaction the way the
    // transcript chain is.
    rememberAgentConversation(
      agentId,
      getMessagesAfterCompactBoundary(liveConversation),
    )
    // Release the cloned fork context messages
    initialMessages.length = 0
    // Release perfetto agent registry entry
    unregisterPerfettoAgent(agentId)
    // Release transcript subdir mapping
    clearAgentTranscriptSubdir(agentId)
    // Release this agent's todos entry. Without this, every subagent that
    // called TodoWrite leaves a key in AppState.todos forever (even after all
    // items complete, the value is [] but the key stays). Whale sessions
    // spawn hundreds of agents; each orphaned key is a small leak that adds up.
    rootSetAppState(prev => {
      if (!(agentId in prev.todos)) return prev
      const { [agentId]: _removed, ...todos } = prev.todos
      return { ...prev, todos }
    })
    // Kill any background bash tasks this agent spawned. Without this, a
    // `run_in_background` shell loop (e.g. test fixture fake-logs.sh) outlives
    // the agent as a PPID=1 zombie once the main session eventually exits.
    killShellTasksForAgent(agentId, toolUseContext.getAppState, rootSetAppState)
    /* eslint-disable @typescript-eslint/no-require-imports */
    if (feature('MONITOR_TOOL')) {
      const mcpMod =
        require('../../tasks/MonitorMcpTask/MonitorMcpTask.js') as typeof import('../../tasks/MonitorMcpTask/MonitorMcpTask.js')
      mcpMod.killMonitorMcpTasksForAgent(
        agentId,
        toolUseContext.getAppState,
        rootSetAppState,
      )
    }
    /* eslint-enable @typescript-eslint/no-require-imports */
  }
}

type RunAgentOptions = Parameters<typeof runAgentWithoutProviderOverride>[0]

/**
 * Run a custom agent on its configured provider without changing the session's
 * global provider. Explicit caller overrides (for example /team-mode) win;
 * nested agent definitions may replace an inherited agent-scoped provider.
 */
export async function* runAgent(options: RunAgentOptions) {
  // A provider we could not resolve is fatal, not something to shrug off. The
  // agent's `model:` was chosen for that provider, so falling through to the
  // session provider sends a foreign model id down the wrong lane and the user
  // sees an unrelated error from whatever provider happens to be active.
  const configError = options.agentDefinition.providerConfigError
  if (configError !== undefined) {
    throw new Error(
      `${configError}\nFix the agent's frontmatter, then spawn it again.`,
    )
  }
  if (options.agentDefinition.source === 'plugin') {
    const { recordPluginUse } = await import('../../utils/plugins/usage.js')
    recordPluginUse(options.agentDefinition.plugin)
  }

  const provider = options.agentDefinition.provider
  let context: ForcedProviderContext | undefined = canApplyAgentProvider(provider)
    ? { provider, source: 'agent' }
    : undefined
  // The Sub-agent model setting's Custom or Global pick for this spawn: its
  // model, the provider it runs on and an effort for this agent alone. /surf,
  // when it routes the spawn, decides instead. A Global pick on another
  // provider pins the agent there, the way an agent file's provider does.
  const settingTarget = context || surfRoutesSubagent(options.model, options.agentDefinition)
    ? undefined
    : getSubagentSettingTarget(
        options.agentDefinition.model,
        options.model,
        provider,
        getAgentModelScope(options.agentDefinition),
      )
  if (settingTarget && settingTarget.provider !== getAPIProvider()) {
    context = { provider: settingTarget.provider, source: 'agent' }
  }
  const effectiveProvider = context?.provider ?? getAPIProvider()
  let mistralRouting: MistralAgentRouting | undefined
  if (effectiveProvider === 'mistral') {
    const parentProviderContext = getForcedProviderContext()
    // Resolve before adding our automatic scope so an unpinned worker still
    // sees its explicit environment default. Pin the resulting route across
    // awaits/yields: changing the parent's provider cannot reroute a worker.
    const prepare = (): MistralAgentRouting => {
      const surf = resolveSurfSubagentModel({
        hasToolSpecifiedModel: options.model !== undefined,
        agentPinsModel: options.agentDefinition.model !== undefined,
      })
      return {
        surf,
        model: surf?.model ?? getAgentModel(
          options.agentDefinition.model,
          options.toolUseContext.options.mainLoopModel,
          options.model,
          options.toolUseContext.getAppState().toolPermissionContext.mode,
          options.agentDefinition.provider,
          getAgentModelScope(options.agentDefinition),
        ),
      }
    }
    mistralRouting = context ? runWithForcedProvider(context, prepare) : prepare()
    context = isExplicitProviderOverride(parentProviderContext)
      ? { ...parentProviderContext! }
      : { provider: mistralRouting.surf?.provider ?? 'mistral', source: 'agent' }
  }
  if (!context) {
    const enclosing = getForcedProviderContext()
    // An enclosing scope (a pinned or explicit parent, or the parent's own
    // spawn scope) already holds this agent on its provider. The agent runs in
    // a copy: it carries the agent's own model, and /surf can move it alone.
    // Otherwise hold the agent on the provider it starts on. A /provider or
    // /model switch in the parent, or a /surf phase change, would send its
    // next request, with this provider's model id, to another provider.
    context = enclosing !== undefined
      ? { ...enclosing }
      : { provider: getAPIProvider(), source: 'spawn' }
  }

  yield* driveInProviderScope(
    context,
    runAgentWithoutProviderOverride(options, mistralRouting, settingTarget, context),
  )
}

/**
 * Filters out assistant messages with incomplete tool calls (tool uses without results).
 * This prevents API errors when sending messages with orphaned tool calls.
 */
export function filterIncompleteToolCalls(messages: Message[]): Message[] {
  // Build a set of tool use IDs that have results
  const toolUseIdsWithResults = new Set<string>()

  for (const message of messages) {
    if (message?.type === 'user') {
      const userMessage = message as UserMessage
      const content = userMessage.message.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'tool_result' && block.tool_use_id) {
            toolUseIdsWithResults.add(block.tool_use_id)
          }
        }
      }
    }
  }

  // Filter out assistant messages that contain tool calls without results
  return messages.filter(message => {
    if (message?.type === 'assistant') {
      const assistantMessage = message as AssistantMessage
      const content = assistantMessage.message.content
      if (Array.isArray(content)) {
        // Check if this assistant message has any tool uses without results
        const hasIncompleteToolCall = content.some(
          block =>
            block.type === 'tool_use' &&
            block.id &&
            !toolUseIdsWithResults.has(block.id),
        )
        // Exclude messages with incomplete tool calls
        return !hasIncompleteToolCall
      }
    }
    // Keep all non-assistant messages and assistant messages without tool calls
    return true
  })
}

async function getAgentSystemPrompt(
  agentDefinition: AgentDefinition,
  toolUseContext: Pick<ToolUseContext, 'options'>,
  resolvedAgentModel: string,
  additionalWorkingDirectories: string[],
  resolvedTools: readonly Tool[],
): Promise<string[]> {
  const enabledToolNames = new Set(resolvedTools.map(t => t.name))
  try {
    const agentPrompt = agentDefinition.getSystemPrompt({ toolUseContext })
    const prompts = [agentPrompt]

    return await enhanceSystemPromptWithEnvDetails(
      prompts,
      resolvedAgentModel,
      additionalWorkingDirectories,
      enabledToolNames,
    )
  } catch (_error) {
    return enhanceSystemPromptWithEnvDetails(
      [DEFAULT_AGENT_PROMPT],
      resolvedAgentModel,
      additionalWorkingDirectories,
      enabledToolNames,
    )
  }
}

/**
 * Resolve a skill name from agent frontmatter to a registered command name.
 *
 * Plugin skills are registered with namespaced names (e.g., "my-plugin:my-skill")
 * but agents reference them with bare names (e.g., "my-skill"). This function
 * tries multiple resolution strategies:
 *
 * 1. Exact match via hasCommand (name, userFacingName, aliases)
 * 2. Prefix with agent's plugin name (e.g., "my-skill" → "my-plugin:my-skill")
 * 3. Suffix match — find any command whose name ends with ":skillName"
 */
function resolveSkillName(
  skillName: string,
  allSkills: Command[],
  agentDefinition: AgentDefinition,
): string | null {
  // 1. Direct match
  if (hasCommand(skillName, allSkills)) {
    return skillName
  }

  // 2. Try prefixing with the agent's plugin name
  // Plugin agents have agentType like "pluginName:agentName"
  const pluginPrefix = agentDefinition.agentType.split(':')[0]
  if (pluginPrefix) {
    const qualifiedName = `${pluginPrefix}:${skillName}`
    if (hasCommand(qualifiedName, allSkills)) {
      return qualifiedName
    }
  }

  // 3. Suffix match — find a skill whose name ends with ":skillName"
  const suffix = `:${skillName}`
  const match = allSkills.find(cmd => cmd.name.endsWith(suffix))
  if (match) {
    return match.name
  }

  return null
}
