import { beginAgentFileScope } from '../../utils/agentFileClaims.js'
import { promises as fsp } from 'fs'
import { getSdkAgentProgressSummariesEnabled } from '../../bootstrap/state.js'
import { getSystemPrompt } from '../../constants/prompts.js'
import { isCoordinatorMode } from '../../coordinator/coordinatorMode.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import type { ToolUseContext } from '../../Tool.js'
import {
  appendMessageIfViewed,
  registerAsyncAgent,
} from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import { assembleToolPool } from '../../tools.js'
import { asAgentId } from '../../types/ids.js'
import { runWithAgentContext } from '../../utils/agentContext.js'
import { runWithCwdOverride } from '../../utils/cwd.js'
import { logForDebugging } from '../../utils/debug.js'
import {
  createUserMessage,
  filterOrphanedThinkingOnlyMessages,
  filterUnresolvedToolUses,
  filterWhitespaceOnlyAssistantMessages,
} from '../../utils/messages.js'
import { getAgentModel } from '../../utils/model/agent.js'
import { getAPIProvider } from '../../utils/model/providers.js'
import { getQuerySourceForAgent } from '../../utils/promptCategory.js'
import {
  getAgentResumeRoute,
  getAgentTranscript,
  getMistralAgentResumeRoute,
  readAgentMetadata,
} from '../../utils/sessionStorage.js'
import { buildEffectiveSystemPrompt } from '../../utils/systemPrompt.js'
import type { SystemPrompt } from '../../utils/systemPromptType.js'
import { getTaskOutputPath } from '../../utils/task/diskOutput.js'
import { getParentSessionId } from '../../utils/teammate.js'
import { reconstructForSubagentResume } from '../../utils/toolResultStorage.js'
import { runAsyncAgentLifecycle } from './agentToolUtils.js'
import { GENERAL_PURPOSE_AGENT } from './built-in/generalPurposeAgent.js'
import { FORK_AGENT, isForkSubagentEnabled } from './forkSubagent.js'
import type { AgentDefinition } from './loadAgentsDir.js'
import { getAgentModelScope, isBuiltInAgent } from './loadAgentsDir.js'
import {
  driveInProviderScope,
  isExplicitProviderOverride,
  runWithAgentProvider,
  runWithForcedProvider,
  type ForcedProviderContext,
} from '../../utils/forcedProvider.js'
import { setAgentResolvedModel } from './agentModelManager.js'
import { getAgentConversation } from './resumeParity.js'
import { runAgent } from './runAgent.js'
import { noteModAgentTurnText } from '../../utils/plugins/mods/turnText.js'

export type ResumeAgentResult = {
  agentId: string
  description: string
  outputFile: string
}
export async function resumeAgentBackground({
  agentId,
  prompt,
  toolUseContext,
  canUseTool,
  invokingRequestId,
}: {
  agentId: string
  prompt: string
  toolUseContext: ToolUseContext
  canUseTool: CanUseToolFn
  invokingRequestId?: string
}): Promise<ResumeAgentResult> {
  const startTime = Date.now()
  const appState = toolUseContext.getAppState()
  // In-process teammates get a no-op setAppState; setAppStateForTasks
  // reaches the root store so task registration/progress/kill stay visible.
  const rootSetAppState =
    toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState
  const permissionMode = appState.toolPermissionContext.mode

  const [transcript, meta] = await Promise.all([
    getAgentTranscript(asAgentId(agentId)),
    readAgentMetadata(asAgentId(agentId)),
  ])
  if (!transcript) {
    throw new Error(`No transcript found for agent ID: ${agentId}`)
  }
  // Prefer the conversation this process ran the agent with: it keeps the
  // attachments the transcript drops, so the resumed request repeats the
  // prefix the agent last sent (see resumeParity.ts).
  const liveConversation = getAgentConversation(agentId)
  const withoutOrphans = filterOrphanedThinkingOnlyMessages(
    filterUnresolvedToolUses(liveConversation ?? transcript.messages),
  )
  // The whitespace filter judges each streamed block alone, so it would drop
  // a whitespace text block (some models emit "\n\n\n" before every tool
  // call) that the agent's requests sent merged into the tool_use turn:
  // normalizeMessagesForAPI filters only after that merge. The live
  // conversation already went through it on every request of the run.
  const resumedMessages = liveConversation
    ? withoutOrphans
    : filterWhitespaceOnlyAssistantMessages(withoutOrphans)
  // A Mistral worker resumes on its exact original route, including explicit
  // inherit/fork spawns. Re-resolving an alias against today's parent/provider
  // could silently change the model, the context limit, and its prompt cache.
  // Old metadata and other providers keep their existing resolution behavior.
  const mistralRoute = getMistralAgentResumeRoute(meta)
  const resumedReplacementState = reconstructForSubagentResume(
    toolUseContext.contentReplacementState,
    resumedMessages,
    transcript.contentReplacements,
  )
  // Best-effort: if the original worktree was removed externally, fall back
  // to parent cwd rather than crashing on chdir later.
  const resumedWorktreePath = meta?.worktreePath
    ? await fsp.stat(meta.worktreePath).then(
        s => (s.isDirectory() ? meta.worktreePath : undefined),
        () => {
          logForDebugging(
            `Resumed worktree ${meta.worktreePath} no longer exists; falling back to parent cwd`,
          )
          return undefined
        },
      )
    : undefined
  if (resumedWorktreePath) {
    // Bump mtime so stale-worktree cleanup doesn't delete a just-resumed worktree (#22355)
    const now = new Date()
    await fsp.utimes(resumedWorktreePath, now, now)
  }

  // Skip filterDeniedAgents re-gating — original spawn already passed permission checks
  let selectedAgent: AgentDefinition
  let isResumedFork = false
  if (meta?.agentType === FORK_AGENT.agentType) {
    selectedAgent = FORK_AGENT
    isResumedFork = true
  } else if (meta?.agentType) {
    const found = toolUseContext.options.agentDefinitions.activeAgents.find(
      a => a.agentType === meta.agentType,
    )
    selectedAgent = found ?? GENERAL_PURPOSE_AGENT
  } else {
    selectedAgent = GENERAL_PURPOSE_AGENT
  }

  // Any other agent resumes on the provider and model it ran on, held there
  // like a running agent. Not when its file now pins a provider or an
  // explicit caller provider is in force: those decide, as before.
  const savedRoute =
    !mistralRoute &&
    selectedAgent.provider === undefined &&
    !isExplicitProviderOverride()
      ? getAgentResumeRoute(meta)
      : undefined
  const spawnModel = mistralRoute?.model ?? savedRoute?.model ?? meta?.model
  const resumeScope: ForcedProviderContext | undefined = mistralRoute
    ?? (savedRoute ? { provider: savedRoute.provider, source: 'spawn' } : undefined)
  const withResumeProvider = <T>(fn: () => T): T =>
    resumeScope ? runWithForcedProvider(resumeScope, fn) : fn()

  const uiDescription = meta?.description ?? '(resumed)'

  let forkParentSystemPrompt: SystemPrompt | undefined
  if (isResumedFork) {
    if (toolUseContext.renderedSystemPrompt) {
      forkParentSystemPrompt = toolUseContext.renderedSystemPrompt
    } else {
      const mainThreadAgentDefinition = appState.agent
        ? appState.agentDefinitions.activeAgents.find(
            a => a.agentType === appState.agent,
          )
        : undefined
      const additionalWorkingDirectories = Array.from(
        appState.toolPermissionContext.additionalWorkingDirectories.keys(),
      )
      const defaultSystemPrompt = await withResumeProvider(() =>
        getSystemPrompt(
          toolUseContext.options.tools,
          mistralRoute?.model ?? toolUseContext.options.mainLoopModel,
          additionalWorkingDirectories,
          toolUseContext.options.mcpClients,
        ),
      )
      forkParentSystemPrompt = withResumeProvider(() =>
        buildEffectiveSystemPrompt({
          mainThreadAgentDefinition,
          toolUseContext,
          customSystemPrompt: toolUseContext.options.customSystemPrompt,
          defaultSystemPrompt,
          appendSystemPrompt: toolUseContext.options.appendSystemPrompt,
        }),
      )
    }
    if (!forkParentSystemPrompt) {
      throw new Error(
        'Cannot resume fork agent: unable to reconstruct parent system prompt',
      )
    }
  }

  // Resolve model for analytics metadata (runAgent resolves its own
  // internally). Scoped to the agent's provider so a pinned agent is not
  // reported under the session provider's alias policy.
  const resolvedAgentModel = withResumeProvider(() =>
    runWithAgentProvider(selectedAgent.provider, () =>
      getAgentModel(
        selectedAgent.model,
        toolUseContext.options.mainLoopModel,
        spawnModel,
        permissionMode,
        selectedAgent.provider,
        getAgentModelScope(selectedAgent),
      ),
    ),
  )

  // Resuming re-renders the agent's tool use, so the tag needs the resolved
  // model here too. Without this a resumed pinned agent shows no model at all,
  // or a stale one left by whichever agent last spawned under this type. A
  // saved route on another provider than the session's names that provider.
  const tagProvider = mistralRoute?.provider ?? selectedAgent.provider ??
    (savedRoute && savedRoute.provider !== getAPIProvider()
      ? savedRoute.provider
      : undefined)
  setAgentResolvedModel(selectedAgent.agentType, {
    model: resolvedAgentModel,
    ...(tagProvider ? { provider: tagProvider } : {}),
  })

  const workerPermissionContext = {
    ...appState.toolPermissionContext,
    mode: selectedAgent.permissionMode ?? 'acceptEdits',
  }
  const workerTools = isResumedFork
    ? toolUseContext.options.tools
    : withResumeProvider(() =>
        assembleToolPool(workerPermissionContext, appState.mcp.tools),
      )

  // The mods' turn.start for the resumed run carries the message that woke it.
  noteModAgentTurnText(agentId, prompt)
  const resumePromptMessage = createUserMessage({ content: prompt })
  const runAgentParams: Parameters<typeof runAgent>[0] = {
    agentDefinition: selectedAgent,
    promptMessages: [...resumedMessages, resumePromptMessage],
    toolUseContext,
    canUseTool,
    isAsync: true,
    // Rebuild the tools and CLI identity the way the spawn did (they are part
    // of the prompt prefix). Older metadata lacks it: background shape, as before.
    spawnedAsync: meta?.spawnedAsync,
    querySource: getQuerySourceForAgent(
      selectedAgent.agentType,
      isBuiltInAgent(selectedAgent),
    ),
    model: spawnModel,
    // Fork resume: pass parent's system prompt (cache-identical prefix).
    // Non-fork: undefined → runAgent recomputes under wrapWithCwd so
    // getCwd() sees resumedWorktreePath.
    override: isResumedFork
      ? { systemPrompt: forkParentSystemPrompt }
      : undefined,
    availableTools: workerTools,
    // Transcript already contains the parent context slice from the
    // original fork. Re-supplying it would cause duplicate tool_use IDs.
    forkContextMessages: undefined,
    ...(isResumedFork && { useExactTools: true }),
    // Re-persist so metadata survives runAgent's writeAgentMetadata overwrite
    worktreePath: resumedWorktreePath,
    description: meta?.description,
    contentReplacementState: resumedReplacementState,
    ...((mistralRoute ?? savedRoute)?.effort !== undefined && {
      resumeEffort: (mistralRoute ?? savedRoute)!.effort,
    }),
  }

  // Skip name-registry write — original entry persists from the initial spawn
  const agentBackgroundTask = registerAsyncAgent({
    agentId,
    description: uiDescription,
    prompt,
    selectedAgent,
    setAppState: rootSetAppState,
    toolUseId: toolUseContext.toolUseId,
  })
  // An open view of this agent shows the message that woke it, whoever sent
  // it. Same object (and uuid) the run records, so a later disk bootstrap
  // does not show it twice.
  appendMessageIfViewed(agentId, resumePromptMessage, rootSetAppState)

  const metadata = {
    prompt,
    resolvedAgentModel,
    isBuiltInAgent: isBuiltInAgent(selectedAgent),
    startTime,
    agentType: selectedAgent.agentType,
    isAsync: true,
  }

  const asyncAgentContext = {
    agentId,
    parentSessionId: getParentSessionId(),
    agentType: 'subagent' as const,
    subagentName: selectedAgent.agentType,
    isBuiltIn: isBuiltInAgent(selectedAgent),
    invokingRequestId,
    invocationKind: 'resume' as const,
    invocationEmitted: false,
  }

  const wrapWithCwd = <T>(fn: () => T): T =>
    resumedWorktreePath ? runWithCwdOverride(resumedWorktreePath, fn) : fn()

  // Register for file-write ownership, exactly as a fresh spawn does. A resumed
  // agent runs concurrently with whatever else is in flight and writes through
  // the same tools, so leaving it unregistered would let it clobber a running
  // agent's claimed file and leave its own writes unprotected.
  // runAsyncAgentLifecycle's finally already releases the scope.
  beginAgentFileScope(agentBackgroundTask.agentId, uiDescription)

  // Only the agent runs on its route, one step at a time, as runAgent holds a
  // spawned agent. The lifecycle around it stays on the session's provider,
  // as for a spawn: its progress updates re-render the main screen, and a
  // re-render inside the route would show the agent's provider beside the
  // session's model and measure the session against that provider's window.
  void runWithAgentContext(asyncAgentContext, () =>
    wrapWithCwd(() =>
      runAsyncAgentLifecycle({
        taskId: agentBackgroundTask.agentId,
        abortController: agentBackgroundTask.abortController!,
        makeStream: onCacheSafeParams => {
          const stream = runAgent({
            ...runAgentParams,
            override: {
              ...runAgentParams.override,
              agentId: asAgentId(agentBackgroundTask.agentId),
              abortController: agentBackgroundTask.abortController!,
            },
            onCacheSafeParams,
          })
          return resumeScope ? driveInProviderScope(resumeScope, stream) : stream
        },
        metadata,
        description: uiDescription,
        toolUseContext,
        rootSetAppState,
        agentIdForCleanup: agentId,
        enableSummarization:
          isCoordinatorMode() ||
          isForkSubagentEnabled() ||
          getSdkAgentProgressSummariesEnabled(),
        getWorktreeResult: async () =>
          resumedWorktreePath ? { worktreePath: resumedWorktreePath } : {},
      }),
    ),
  )

  return {
    agentId,
    description: uiDescription,
    outputFile: getTaskOutputPath(agentId),
  }
}
