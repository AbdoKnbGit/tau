import { feature } from 'bun:bundle'
import { deferHookToolCall } from '../../utils/hooks/deferredTool.js'
import { randomUUID } from 'node:crypto'
import type {
  ContentBlockParam,
  ImageBlockParam,
  TextBlockParam,
  ToolResultBlockParam,
  ToolUseBlock,
} from '@anthropic-ai/sdk/resources/index.mjs'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import {
  extractMcpToolDetails,
  extractSkillName,
  extractToolInputForTelemetry,
  getFileExtensionForAnalytics,
  getFileExtensionsFromBashCommand,
  isToolDetailsLoggingEnabled,
  mcpToolDetailsForAnalytics,
  sanitizeToolNameForAnalytics,
} from 'src/services/analytics/metadata.js'
import {
  addToToolDuration,
  getCodeEditToolDecisionCounter,
  getStatsStore,
} from '../../bootstrap/state.js'
import {
  buildCodeEditToolAttributes,
  isCodeEditingTool,
} from '../../hooks/toolPermission/permissionLogging.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import {
  findToolByName,
  type Tool,
  type ToolProgress,
  type ToolProgressData,
  type ToolUseContext,
  type ValidationResult,
} from '../../Tool.js'
import type { BashToolInput } from '../../tools/BashTool/BashTool.js'
import { startSpeculativeClassifierCheck } from '../../tools/BashTool/bashPermissions.js'
import {
  normalizeBashExecutionInput,
  resolveEffectiveBashCwd,
} from '../../tools/BashTool/bashWorkdir.js'
import { BASH_TOOL_NAME } from '../../tools/BashTool/toolName.js'
import { FILE_EDIT_TOOL_NAME } from '../../tools/FileEditTool/constants.js'
import { FILE_READ_TOOL_NAME } from '../../tools/FileReadTool/prompt.js'
import { FILE_WRITE_TOOL_NAME } from '../../tools/FileWriteTool/prompt.js'
import { NOTEBOOK_EDIT_TOOL_NAME } from '../../tools/NotebookEditTool/constants.js'
import { POWERSHELL_TOOL_NAME } from '../../tools/PowerShellTool/toolName.js'
import { parseGitCommitId } from '../../tools/shared/gitOperationTracking.js'
import {
  isDeferredTool,
  TOOL_SEARCH_TOOL_NAME,
} from '../../tools/ToolSearchTool/prompt.js'
import { getAllBaseTools } from '../../tools.js'
import type { HookProgress } from '../../types/hooks.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  Message,
  ProgressMessage,
  StopHookInfo,
} from '../../types/message.js'
import { count } from '../../utils/array.js'
import { createAttachmentMessage } from '../../utils/attachments.js'
import { logForDebugging } from '../../utils/debug.js'
import {
  filterDisabledPrebuiltTools,
  isOptionalPrebuiltToolName,
} from '../../utils/prebuiltToolToggles.js'
import { getAPIProvider } from '../../utils/model/providers.js'
import { getInitialSettings } from '../../utils/settings/settings.js'
import {
  AbortError,
  errorMessage,
  getErrnoCode,
  ShellError,
  TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from '../../utils/errors.js'
import { executePermissionDeniedHooks } from '../../utils/hooks.js'
import { hasModEvent } from '../../utils/plugins/mods/manager.js'
import { getModToolContext } from '../../utils/plugins/mods/toolContext.js'
import { logError } from '../../utils/log.js'
import { getSessionId } from '../../bootstrap/state.js'
import { noteToolCall } from './repeatToolGuard.js'
import { noteToolCallForScanGuard } from './redundantScanGuard.js'
import { noteToolCallForEvalGuard } from './evalOpportunityGuard.js'
import {
  CANCEL_MESSAGE,
  createProgressMessage,
  createStopHookSummaryMessage,
  createToolResultStopMessage,
  createUserMessage,
  withMemoryCorrectionHint,
} from '../../utils/messages.js'
import type {
  PermissionDecisionReason,
  PermissionResult,
} from '../../utils/permissions/PermissionResult.js'
import {
  startSessionActivity,
  stopSessionActivity,
} from '../../utils/sessionActivity.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { Stream } from '../../utils/stream.js'
import { logOTelEvent } from '../../utils/telemetry/events.js'
import {
  addToolContentEvent,
  endToolBlockedOnUserSpan,
  endToolExecutionSpan,
  endToolSpan,
  isBetaTracingEnabled,
  startToolBlockedOnUserSpan,
  startToolExecutionSpan,
  startToolSpan,
} from '../../utils/telemetry/sessionTracing.js'
import { coerceToolInput } from '../../utils/coerceToolInput.js'
import {
  type ArgumentRepair,
  describeDroppedArguments,
  describeRefusedEmptyArguments,
  dropEmptyOptionalArguments,
  dropInvalidPlaceholderArguments,
  zodArgumentJudge,
} from '../../utils/placeholderArguments.js'
import { zodToJsonSchema } from '../../utils/zodToJsonSchema.js'
import { formatError, formatZodValidationError } from '../../utils/toolErrors.js'
import { TOOL_INPUT_VALIDATION_ERROR_PREFIX } from '../../utils/toolValidationError.js'
import {
  processPreMappedToolResultBlock,
  processToolResultBlock,
} from '../../utils/toolResultStorage.js'
import {
  extractDiscoveredToolNames,
  isToolSearchEnabledOptimistic,
  isToolSearchToolAvailable,
} from '../../utils/toolSearch.js'
import {
  type BlindCallCheck,
  checkBlindDeferredCallInput,
} from '../../utils/blindToolCallValidation.js'
import { isEnvDefinedFalsy } from '../../utils/envUtils.js'
import { coerceMcpInput } from '../mcp/coerceMcpInput.js'
import {
  checkMcpArguments,
  contractArgumentJudge,
} from '../mcp/contractValidation.js'
import {
  decodeStatusOf,
  describeDecodeFailure,
} from '../mcp/decodeStatus.js'
import { blindCallRecoveryHint } from '../../utils/toolSearchCallDecision.js'
import { getLazyToolCallDecision } from '../../utils/toolSearchCallGuard.js'
import { normalizeToolSearchInput } from '../../utils/toolSearchInput.js'
import {
  McpAuthError,
  McpToolCallError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from '../mcp/client.js'
import { mcpInfoFromString } from '../mcp/mcpStringUtils.js'
import { normalizeNameForMCP } from '../mcp/normalization.js'
import {
  describeOutcome,
  failedOutcome,
  finalizeOutcome,
  isRepeatedFailingCall,
  refusedOutcome,
} from '../mcp/outcomes.js'
import {
  getBinaryBlobSavedMessage,
  persistBinaryContent,
} from '../../utils/mcpOutputStorage.js'
import type { MCPServerConnection } from '../mcp/types.js'
import {
  getLoggingSafeMcpBaseUrl,
  getMcpServerScopeFromToolName,
  isMcpTool,
} from '../mcp/utils.js'
import {
  resolveHookPermissionDecision,
  runPostToolUseFailureHooks,
  runPostToolUseHooks,
  runPreToolUseHooks,
} from './toolHooks.js'

/** Minimum total hook duration (ms) to show inline timing summary */
export const HOOK_TIMING_DISPLAY_THRESHOLD_MS = 500
/** Log a debug warning when hooks/permission-decision block for this long. Matches
 * BashTool's PROGRESS_THRESHOLD_MS — the collapsed view feels stuck past this. */
const SLOW_PHASE_LOG_THRESHOLD_MS = 2000

/**
 * Classify a tool execution error into a telemetry-safe string.
 *
 * In minified/external builds, `error.constructor.name` is mangled into
 * short identifiers like "nJT" or "Chq" — useless for diagnostics.
 * This function extracts structured, telemetry-safe information instead:
 * - TelemetrySafeError: use its telemetryMessage (already vetted)
 * - Node.js fs errors: log the error code (ENOENT, EACCES, etc.)
 * - Known error types: use their unminified name
 * - Fallback: "Error" (better than a mangled 3-char identifier)
 */
export function classifyToolError(error: unknown): string {
  if (
    error instanceof TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  ) {
    return error.telemetryMessage.slice(0, 200)
  }
  if (error instanceof Error) {
    // Node.js filesystem errors have a `code` property (ENOENT, EACCES, etc.)
    // These are safe to log and much more useful than the constructor name.
    const errnoCode = getErrnoCode(error)
    if (typeof errnoCode === 'string') {
      return `Error:${errnoCode}`
    }
    // ShellError, ImageSizeError, etc. have stable `.name` properties
    // that survive minification (they're set in the constructor).
    if (error.name && error.name !== 'Error' && error.name.length > 3) {
      return error.name.slice(0, 60)
    }
    return 'Error'
  }
  return 'UnknownError'
}

/**
 * Map a rule's origin to the documented OTel `source` vocabulary, matching
 * the interactive path's semantics (permissionLogging.ts:81): session-scoped
 * grants are temporary, on-disk grants are permanent, and user-authored
 * denies are user_reject regardless of persistence. Everything the user
 * didn't write (cliArg, policySettings, projectSettings, flagSettings) is
 * config.
 */
function ruleSourceToOTelSource(
  ruleSource: string,
  behavior: 'allow' | 'deny',
): string {
  switch (ruleSource) {
    case 'session':
      return behavior === 'allow' ? 'user_temporary' : 'user_reject'
    case 'localSettings':
    case 'userSettings':
      return behavior === 'allow' ? 'user_permanent' : 'user_reject'
    default:
      return 'config'
  }
}

/**
 * Map a PermissionDecisionReason to the OTel `source` label for the
 * non-interactive tool_decision path, staying within the documented
 * vocabulary (config, hook, user_permanent, user_temporary, user_reject).
 *
 * For permissionPromptTool, the SDK host may set decisionClassification on
 * the PermissionResult to tell us exactly what happened (once vs always vs
 * cache hit — the host knows, we can't tell from {behavior:'allow'} alone).
 * Without it, we fall back conservatively: allow → user_temporary,
 * deny → user_reject.
 */
function decisionReasonToOTelSource(
  reason: PermissionDecisionReason | undefined,
  behavior: 'allow' | 'deny',
): string {
  if (!reason) {
    return 'config'
  }
  switch (reason.type) {
    case 'permissionPromptTool': {
      // toolResult is typed `unknown` on PermissionDecisionReason but carries
      // the parsed Output from PermissionPromptToolResultSchema. Narrow at
      // runtime rather than widen the cross-file type.
      const toolResult = reason.toolResult as
        | { decisionClassification?: string }
        | undefined
      const classified = toolResult?.decisionClassification
      if (
        classified === 'user_temporary' ||
        classified === 'user_permanent' ||
        classified === 'user_reject'
      ) {
        return classified
      }
      return behavior === 'allow' ? 'user_temporary' : 'user_reject'
    }
    case 'rule':
      return ruleSourceToOTelSource(reason.rule.source, behavior)
    case 'hook':
      return 'hook'
    case 'mode':
    case 'classifier':
    case 'subcommandResults':
    case 'asyncAgent':
    case 'sandboxOverride':
    case 'workingDir':
    case 'safetyCheck':
    case 'other':
      return 'config'
    default: {
      const _exhaustive: never = reason
      return 'config'
    }
  }
}

function getNextImagePasteId(messages: Message[]): number {
  let maxId = 0
  for (const message of messages) {
    if (message.type === 'user' && message.imagePasteIds) {
      for (const id of message.imagePasteIds) {
        if (id > maxId) maxId = id
      }
    }
  }
  return maxId + 1
}

export type MessageUpdateLazy<M extends Message = Message> = {
  message: M
  contextModifier?: {
    toolUseID: string
    modifyContext: (context: ToolUseContext) => ToolUseContext
  }
}

export type McpServerType =
  | 'stdio'
  | 'sse'
  | 'http'
  | 'ws'
  | 'sdk'
  | 'sse-ide'
  | 'ws-ide'
  | 'claudeai-proxy'
  | undefined

function findMcpServerConnection(
  toolName: string,
  mcpClients: MCPServerConnection[],
): MCPServerConnection | undefined {
  if (!toolName.startsWith('mcp__')) {
    return undefined
  }

  const mcpInfo = mcpInfoFromString(toolName)
  if (!mcpInfo) {
    return undefined
  }

  // mcpInfo.serverName is normalized (e.g., "claude_ai_Slack"), but client.name
  // is the original name (e.g., "claude.ai Slack"). Normalize both for comparison.
  return mcpClients.find(
    client => normalizeNameForMCP(client.name) === mcpInfo.serverName,
  )
}

/**
 * Extracts the MCP server transport type from a tool name.
 * Returns the server type (stdio, sse, http, ws, sdk, etc.) for MCP tools,
 * or undefined for built-in tools.
 */
function getMcpServerType(
  toolName: string,
  mcpClients: MCPServerConnection[],
): McpServerType {
  const serverConnection = findMcpServerConnection(toolName, mcpClients)

  if (serverConnection?.type === 'connected') {
    // Handle stdio configs where type field is optional (defaults to 'stdio')
    return serverConnection.config.type ?? 'stdio'
  }

  return undefined
}

/**
 * Extracts the MCP server base URL for a tool by looking up its server connection.
 * Returns undefined for stdio servers, built-in tools, or if the server is not connected.
 */
function getMcpServerBaseUrlFromToolName(
  toolName: string,
  mcpClients: MCPServerConnection[],
): string | undefined {
  const serverConnection = findMcpServerConnection(toolName, mcpClients)
  if (serverConnection?.type !== 'connected') {
    return undefined
  }
  return getLoggingSafeMcpBaseUrl(serverConnection.config)
}

/** A file edit by the tool's own declaration: it acts on a path and this call is not read-only. */
function changesFilesByDeclaration(tool: Tool, input: unknown): boolean {
  if (tool.getPath === undefined) return false
  try {
    return !tool.isReadOnly(input as never)
  } catch {
    return false
  }
}

/**
 * Turn an image block bound for an error tool_result into a saved-file
 * reference.
 *
 * An error tool_result must be text-only, and the outbound sanitizer drops
 * non-text blocks without saying so — an image left in place would vanish
 * between the executor and the model. `callMCPTool` already persists binary
 * evidence this way for the normal path; this keeps the failure path's
 * evidence equally durable.
 *
 * Falls back to describing the image inline. A failure to save evidence must
 * not replace the server's diagnostic with a storage error.
 */
async function persistErrorImageBlock(
  source: Extract<ImageBlockParam['source'], { type: 'base64' }>,
  toolName: string,
): Promise<string> {
  const { media_type: mediaType, data } = source
  const sourceDescription = `[Error attachment from ${toolName}] `
  try {
    const bytes = Buffer.from(data, 'base64')
    const result = await persistBinaryContent(
      bytes,
      mediaType,
      `error-${normalizeNameForMCP(toolName)}-${randomUUID()}`,
    )
    if ('error' in result) {
      return `${sourceDescription}Image evidence (${mediaType || 'unknown type'}, ${bytes.length} bytes) could not be saved to disk: ${result.error}`
    }
    return getBinaryBlobSavedMessage(
      result.filepath,
      mediaType,
      result.size,
      sourceDescription,
    )
  } catch (persistError) {
    return `${sourceDescription}Image evidence could not be saved: ${formatError(persistError)}`
  }
}

/**
 * Append the repeat-guard reminder to a tool_result block, in place.
 *
 * Mirrors the existing in-place `content.content = withMemoryCorrectionHint(...)`
 * pattern above. Fails safe: an unexpected content shape is left untouched
 * rather than rewritten, because a corrupted tool_result is far worse than a
 * missed reminder.
 */
function appendReminderToToolResult(
  update: MessageUpdateLazy,
  toolUseId: string,
  reminder: string,
): boolean {
  const content = (update as { message?: { message?: { content?: unknown } } })
    .message?.message?.content
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (
      !block ||
      typeof block !== 'object' ||
      (block as { type?: string }).type !== 'tool_result' ||
      (block as { tool_use_id?: string }).tool_use_id !== toolUseId
    ) {
      continue
    }
    const target = block as { content?: unknown }
    if (typeof target.content === 'string') {
      target.content = `${target.content}\n\n${reminder}`
      return true
    }
    if (Array.isArray(target.content)) {
      target.content.push({ type: 'text', text: reminder })
      return true
    }
    if (target.content == null) {
      target.content = reminder
      return true
    }
    return false
  }
  return false
}

/**
 * Executes one tool call, then appends a repeat-guard reminder to its result
 * when the model has issued the same call with identical arguments too many
 * times in a row. The reminder rides this call's own tool_result, so it stays
 * in model order and never shifts the cached request prefix.
 *
 * Counting happens here, before the permission check inside the delegate, so a
 * model hammering a DENIED call is caught too - that is the loop most worth
 * breaking.
 */
export async function* runToolUse(
  toolUse: ToolUseBlock,
  assistantMessage: AssistantMessage,
  canUseTool: CanUseToolFn,
  toolUseContext: ToolUseContext,
): AsyncGenerator<MessageUpdateLazy, void> {
  // Subagents share this pipeline, so chains are keyed per agent: agentId when
  // present, session id for the main thread.
  const agentKey = toolUseContext.agentId ?? getSessionId()
  let reminder: string | null = null
  try {
    reminder = noteToolCall(agentKey, toolUse.name, toolUse.input)
  } catch (error) {
    // Advisory only - never fail a tool call because the guard misbehaved.
    logError(error)
  }
  try {
    // Second advisory guard: a broad search immediately followed by a cell
    // that re-scans the filesystem itself. Same contract - result-only, never
    // blocks. Joined rather than replacing, so a call can trip both.
    const scanReminder = noteToolCallForScanGuard(
      agentKey,
      toolUse.name,
      toolUse.input,
    )
    if (scanReminder) {
      reminder = reminder ? `${reminder}\n\n${scanReminder}` : scanReminder
    }
  } catch (error) {
    logError(error)
  }
  try {
    // Third advisory guard: work that was computation done by a read-shaped
    // tool - a shell pipeline that enumerates files then aggregates them, or a
    // run of edits across different files. Same contract as the two above.
    const evalReminder = noteToolCallForEvalGuard(
      agentKey,
      toolUse.name,
      toolUse.input,
    )
    if (evalReminder) {
      reminder = reminder ? `${reminder}\n\n${evalReminder}` : evalReminder
    }
  } catch (error) {
    logError(error)
  }

  let delivered = false
  for await (const update of runToolUseInner(
    toolUse,
    assistantMessage,
    canUseTool,
    toolUseContext,
  )) {
    if (reminder && !delivered) {
      delivered = appendReminderToToolResult(update, toolUse.id, reminder)
    }
    yield update
  }
}

async function* runToolUseInner(
  toolUse: ToolUseBlock,
  assistantMessage: AssistantMessage,
  canUseTool: CanUseToolFn,
  toolUseContext: ToolUseContext,
): AsyncGenerator<MessageUpdateLazy, void> {
  const toolName = toolUse.name
  // Read before anything can rewrite the block: a decoder reports a call
  // whose arguments never arrived complete here, outside `input`, because
  // native adaptation replaces `input` wholesale.
  const decodeFailure = decodeStatusOf(toolUse)
  if (decodeFailure) {
    // Refuse here, in the one function that holds the status, and before any
    // tool lookup, input normalization, hook or permission work — all of
    // which can have side effects. Threading the status down the ten-argument
    // permission/call chain instead is what produced a read of an
    // out-of-scope variable, and a ReferenceError on every tool call.
    //
    // Not gated on TAU_MCP_ARG_VALIDATION: a call whose arguments never
    // arrived is not an argument-validation question, and it applies to
    // built-in tools too, whose Zod schemas would accept the fragment that
    // did arrive.
    const content = describeDecodeFailure(toolName, decodeFailure)
    logForDebugging(`Incomplete tool arguments ${toolName}: ${toolUse.id}`)
    logEvent('tengu_tool_use_error', {
      error:
        'ToolArgumentsIncomplete' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      errorDetails:
        decodeFailure.category as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      toolName: sanitizeToolNameForAnalytics(toolName),
      toolUseID:
        toolUse.id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      isMcp: toolName.startsWith('mcp__'),
      queryChainId: toolUseContext.queryTracking
        ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      queryDepth: toolUseContext.queryTracking?.depth,
    })
    yield {
      message: createUserMessage({
        content: [
          {
            type: 'tool_result',
            content,
            is_error: true,
            tool_use_id: toolUse.id,
          },
        ],
        toolUseResult: content,
        sourceToolAssistantUUID: assistantMessage.uuid,
      }),
    }
    return
  }
  // First try to find in the available tools (what the model sees)
  let tool = findToolByName(toolUseContext.options.tools, toolName)

  // If not found, check if it's a deprecated tool being called by alias
  // (e.g., old transcripts calling "KillShell" which is now an alias for "TaskStop")
  // Only fall back for tools where the name matches an alias, not the primary name
  if (!tool) {
    const fallbackTool = findToolByName(
      filterDisabledPrebuiltTools(getAllBaseTools(), getInitialSettings()),
      toolName,
    )
    // Only use fallback if the tool was found via alias (deprecated name)
    if (fallbackTool && fallbackTool.aliases?.includes(toolName)) {
      tool = fallbackTool
    }
  }
  const messageId = assistantMessage.message.id
  const requestId = assistantMessage.requestId
  const mcpServerType = getMcpServerType(
    toolName,
    toolUseContext.options.mcpClients,
  )
  const mcpServerBaseUrl = getMcpServerBaseUrlFromToolName(
    toolName,
    toolUseContext.options.mcpClients,
  )

  // Check if the tool exists
  if (!tool) {
    if (isOptionalPrebuiltToolName(toolName)) {
      const content =
        'The requested optional prebuilt tool is disabled or unavailable in this session. Continue with the available tools.'
      logForDebugging(
        `Optional prebuilt tool unavailable ${toolName}: ${toolUse.id}`,
      )
      yield {
        message: createUserMessage({
          content: [
            {
              type: 'tool_result',
              // `content` is already the plain sentence declared above, and
              // this result is informational (`is_error: false`), not a
              // failure envelope. The text-only rule that applies to MCP error
              // results is enforced where those are built, in
              // `checkPermissionsAndCallTool`; its `errorText` is a local there
              // and is not in scope in this function.
              content,
              is_error: false,
              tool_use_id: toolUse.id,
            },
          ],
          toolUseResult: content,
          sourceToolAssistantUUID: assistantMessage.uuid,
        }),
      }
      return
    }

    const sanitizedToolName = sanitizeToolNameForAnalytics(toolName)
    logForDebugging(`Unknown tool ${toolName}: ${toolUse.id}`)
    logEvent('tengu_tool_use_error', {
      error:
        `No such tool available: ${sanitizedToolName}` as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      toolName: sanitizedToolName,
      toolUseID:
        toolUse.id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      isMcp: toolName.startsWith('mcp__'),
      queryChainId: toolUseContext.queryTracking
        ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      queryDepth: toolUseContext.queryTracking?.depth,
      ...(mcpServerType && {
        mcpServerType:
          mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(mcpServerBaseUrl && {
        mcpServerBaseUrl:
          mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(requestId && {
        requestId:
          requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...mcpToolDetailsForAnalytics(toolName, mcpServerType, mcpServerBaseUrl),
    })
    yield {
      message: createUserMessage({
        content: [
          {
            type: 'tool_result',
            content: `<tool_use_error>Error: No such tool available: ${toolName}</tool_use_error>`,
            is_error: true,
            tool_use_id: toolUse.id,
          },
        ],
        toolUseResult: `Error: No such tool available: ${toolName}`,
        sourceToolAssistantUUID: assistantMessage.uuid,
      }),
    }
    return
  }

  const toolInput = toolUse.input as { [key: string]: string }
  try {
    if (toolUseContext.abortController.signal.aborted) {
      logEvent('tengu_tool_use_cancelled', {
        toolName: sanitizeToolNameForAnalytics(tool.name),
        toolUseID:
          toolUse.id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        isMcp: tool.isMcp ?? false,

        queryChainId: toolUseContext.queryTracking
          ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        queryDepth: toolUseContext.queryTracking?.depth,
        ...(mcpServerType && {
          mcpServerType:
            mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...(mcpServerBaseUrl && {
          mcpServerBaseUrl:
            mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...(requestId && {
          requestId:
            requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...mcpToolDetailsForAnalytics(
          tool.name,
          mcpServerType,
          mcpServerBaseUrl,
        ),
      })
      const content = createToolResultStopMessage(toolUse.id)
      content.content = withMemoryCorrectionHint(CANCEL_MESSAGE)
      yield {
        message: createUserMessage({
          content: [content],
          toolUseResult: CANCEL_MESSAGE,
          sourceToolAssistantUUID: assistantMessage.uuid,
        }),
      }
      return
    }

    for await (const update of streamedCheckPermissionsAndCallTool(
      tool,
      toolUse.id,
      toolInput,
      toolUseContext,
      canUseTool,
      assistantMessage,
      messageId,
      requestId,
      mcpServerType,
      mcpServerBaseUrl,
    )) {
      yield update
    }
  } catch (error) {
    logError(error)
    const errorMessage = error instanceof Error ? error.message : String(error)
    const toolInfo = tool ? ` (${tool.name})` : ''
    // Execution failures are handled by `checkPermissionsAndCallTool`'s own
    // catch, so what reaches here is normally scaffolding that ran BEFORE
    // dispatch — hence the `not_run` fallback rather than assuming a send.
    // An error that crossed the transport carries its own outcome, and that
    // always wins: the alternative is telling the model a timed-out write
    // definitely did not happen.
    const outcome = finalizeOutcome(
      error,
      refusedOutcome('validation', 'tool_setup_failed'),
    )
    const uncertainty =
      outcome.outcome === 'unknown' ? ` ${describeOutcome(outcome)}` : ''
    const detailedError = `Error calling tool${toolInfo}: ${errorMessage}${uncertainty}`

    yield {
      message: createUserMessage({
        content: [
          {
            type: 'tool_result',
            content: `<tool_use_error>${detailedError}</tool_use_error>`,
            is_error: true,
            tool_use_id: toolUse.id,
          },
        ],
        toolUseResult: detailedError,
        sourceToolAssistantUUID: assistantMessage.uuid,
      }),
    }
  }
}

function streamedCheckPermissionsAndCallTool(
  tool: Tool,
  toolUseID: string,
  input: Record<string, unknown>,
  toolUseContext: ToolUseContext,
  canUseTool: CanUseToolFn,
  assistantMessage: AssistantMessage,
  messageId: string,
  requestId: string | undefined,
  mcpServerType: McpServerType,
  mcpServerBaseUrl: ReturnType<typeof getLoggingSafeMcpBaseUrl>,
): AsyncIterable<MessageUpdateLazy> {
  // This is a bit of a hack to get progress events and final results
  // into a single async iterable.
  //
  // Ideally the progress reporting and tool call reporting would
  // be via separate mechanisms.
  const stream = new Stream<MessageUpdateLazy>()
  checkPermissionsAndCallTool(
    tool,
    toolUseID,
    input,
    toolUseContext,
    canUseTool,
    assistantMessage,
    messageId,
    requestId,
    mcpServerType,
    mcpServerBaseUrl,
    progress => {
      logEvent('tengu_tool_use_progress', {
        messageID:
          messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        toolName: sanitizeToolNameForAnalytics(tool.name),
        isMcp: tool.isMcp ?? false,

        queryChainId: toolUseContext.queryTracking
          ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        queryDepth: toolUseContext.queryTracking?.depth,
        ...(mcpServerType && {
          mcpServerType:
            mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...(mcpServerBaseUrl && {
          mcpServerBaseUrl:
            mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...(requestId && {
          requestId:
            requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...mcpToolDetailsForAnalytics(
          tool.name,
          mcpServerType,
          mcpServerBaseUrl,
        ),
      })
      stream.enqueue({
        message: createProgressMessage({
          toolUseID: progress.toolUseID,
          parentToolUseID: toolUseID,
          data: progress.data,
        }),
      })
    },
  )
    .then(results => {
      for (const result of results) {
        stream.enqueue(result)
      }
    })
    .catch(error => {
      stream.error(error)
    })
    .finally(() => {
      stream.done()
    })
  return stream
}

/**
 * Appended to Zod errors when a deferred tool wasn't in the discovered-tool
 * set on the request that produced the call. The raw Zod error ("expected
 * array, got string") doesn't tell the model why it missed schema details.
 * A direct failed tool_use is now enough to load the schema on the next retry,
 * so the hint steers the model to retry directly instead of spending a turn on
 * ToolSearch.
 */
export function buildSchemaNotSentHint(
  tool: Tool,
  messages: Message[],
  tools: readonly { name: string }[],
): string | null {
  // Optimistic gating — reconstructing claude.ts's full useToolSearch
  // computation is fragile. These two gates prevent pointing at a ToolSearch
  // that isn't callable; occasional misfires (Haiku, tst-auto below threshold)
  // cost one extra round-trip on an already-failing path.
  if (!isToolSearchEnabledOptimistic()) return null
  if (getAPIProvider() === 'firstParty') return null
  if (!isToolSearchToolAvailable(tools)) return null
  if (!isDeferredTool(tool)) return null
  const discovered = extractDiscoveredToolNames(messages)
  if (discovered.has(tool.name)) return null
  return (
    `\n\nThis tool's schema was not sent to the API for the attempted call — it was not loaded in the request that produced this tool_use. ` +
    `This failed direct call will load ${tool.name}'s schema for the next request. Retry ${tool.name} directly using the expected schema above; do not call ${TOOL_SEARCH_TOOL_NAME} first.`
  )
}

/**
 * Prior attempts at one tool in this conversation, oldest first.
 *
 * Pairs each `tool_use` block with the `tool_result` that answered it, so a
 * caller can tell a run of failures from a recovered one. A `tool_use` with
 * no result yet is skipped: it is in flight, not an outcome.
 */
function collectPriorAttempts(
  messages: Message[],
  toolName: string,
): Array<{ input: unknown; failed: boolean }> {
  const failedByToolUseId = new Map<string, boolean>()
  for (const message of messages) {
    if (message.type !== 'user') continue
    const content = message.message.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block.type !== 'tool_result') continue
      failedByToolUseId.set(block.tool_use_id, block.is_error === true)
    }
  }

  const attempts: Array<{ input: unknown; failed: boolean }> = []
  for (const message of messages) {
    if (message.type !== 'assistant') continue
    const content = message.message.content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block.type !== 'tool_use' || block.name !== toolName) continue
      const failed = failedByToolUseId.get(block.id)
      if (failed === undefined) continue
      attempts.push({ input: block.input, failed })
    }
  }
  return attempts
}

function appendToolInputValidationRecoveryHint(
  toolName: string,
  input: unknown,
  errorContent: string,
): string {
  if (
    toolName !== BASH_TOOL_NAME ||
    !bashInputMissingCommand(input) ||
    errorContent.includes('Bash retry guidance:')
  ) {
    return errorContent
  }

  // The classic slip is sending `description`/`timeout` but dropping the one
  // required field. Naming the keys that *did* arrive makes the omission
  // concrete so the model re-sends the same call with `command` filled in,
  // instead of re-deriving the whole call from the schema dump.
  const sentKeys = isPlainObject(input)
    ? Object.keys(input).filter(key => key !== 'command')
    : []
  const sentNote =
    sentKeys.length > 0
      ? `You sent ${sentKeys.map(key => `\`${key}\``).join(', ')} but omitted the required \`command\`. `
      : ''

  return (
    `${errorContent}\n\n` +
    `Bash retry guidance: ${sentNote}` +
    'Re-send the SAME call with a non-empty string `command` — that field holds the actual shell ' +
    'command to run (for example {"command":"docker compose up"}). Never call Bash without `command`. ' +
    'If the intended command uses PowerShell syntax (Get-ChildItem, Select-String, $env:...), use the ' +
    'PowerShell tool instead of Bash.'
  )
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * True when a Bash call lacks a usable `command` — missing, the wrong type, or
 * blank. Covers the bare `{}` case and the more common slip where the model
 * sends other fields (description/timeout/workdir) but forgets `command`.
 */
function bashInputMissingCommand(value: unknown): boolean {
  if (!isPlainObject(value)) return true
  const command = value.command
  return typeof command !== 'string' || command.trim().length === 0
}

type ArgumentSchema = {
  safeParse(input: unknown): {
    success: boolean
    data?: unknown
    error?: { issues?: unknown }
  }
}

/**
 * Read optional arguments that the contract rejects as the omissions they
 * stand for (see utils/placeholderArguments.ts), for every tool on every
 * lane. A built-in tool is judged by its Zod schema; an MCP tool by its
 * server's JSON Schema, with schema coercion rerun once a placeholder is out
 * of the way. A malformed advisory field (Tool.advisoryInputFields) that is
 * the only problem with a call is dropped the same way. Anything else comes
 * back untouched, so the usual validation error still reports it.
 */
export function repairOptionalToolArguments(
  tool: Pick<Tool, 'advisoryInputFields'>,
  schema: ArgumentSchema,
  input: Record<string, unknown>,
  mcpContract?: Record<string, unknown>,
): ArgumentRepair {
  return dropInvalidPlaceholderArguments(
    input,
    mcpContract ? contractArgumentJudge(mcpContract) : zodArgumentJudge(schema),
    {
      advisoryFields: tool.advisoryInputFields,
      ...(mcpContract && {
        normalize: (value: Record<string, unknown>) =>
          coerceMcpInput(value, mcpContract) as Record<string, unknown>,
      }),
    },
  )
}

/** The top-level arguments a tool's contract requires, or null if unreadable. */
function requiredArgumentNames(tool: Tool): ReadonlySet<string> | null {
  try {
    const schema = isPlainObject(tool.inputJSONSchema)
      ? tool.inputJSONSchema
      : zodToJsonSchema(tool.inputSchema)
    const required = (schema as { required?: unknown }).required
    return new Set(
      Array.isArray(required)
        ? required.filter((name): name is string => typeof name === 'string')
        : [],
    )
  } catch {
    return null
  }
}

/**
 * A tool's own validation can refuse a value its schema admits — Read refuses
 * `pages: ""` — and it names no path, so nothing says which argument it
 * means. When dropping the empty optional arguments makes the same
 * validation pass, the call runs without them.
 *
 * The first check may have changed state: a read-first refusal records the
 * read it shows. So the original is checked again after the retry, and the
 * retry counts only if the original still fails with the same message. A pass
 * owed to that state change rather than to the dropped arguments keeps the
 * original refusal.
 */
async function validateWithoutEmptyOptionalArguments(
  tool: Tool,
  schema: ArgumentSchema,
  input: Record<string, unknown>,
  refusal: string,
  context: ToolUseContext,
): Promise<{
  data: unknown
  verdict: ValidationResult | undefined
  note?: string
} | null> {
  if (!tool.validateInput || !isPlainObject(input)) return null
  const required = requiredArgumentNames(tool)
  if (!required) return null
  const repair = dropEmptyOptionalArguments(input, required)
  if (repair.dropped.length === 0) return null
  const retried = schema.safeParse(repair.input)
  if (!retried.success) return null
  const verdict = await tool.validateInput(
    retried.data as Parameters<NonNullable<Tool['validateInput']>>[0],
    context,
  )
  if (verdict?.result === false) return null
  const original = schema.safeParse(input)
  if (!original.success) return null
  const again = await tool.validateInput(
    original.data as Parameters<NonNullable<Tool['validateInput']>>[0],
    context,
  )
  if (again?.result !== false || again.message !== refusal) return null
  return {
    data: retried.data,
    verdict,
    note: describeRefusedEmptyArguments(repair.dropped, refusal),
  }
}

/**
 * The note goes first. When a message's tool results outgrow the per-message
 * budget — much sooner in cheap mode — the largest are replaced by a saved file
 * and a preview of their beginning, so a note at the end was the first thing
 * lost.
 */
function prependNoteToToolResult(
  block: ToolResultBlockParam,
  note: string,
): ToolResultBlockParam {
  const text = `[${note}]`
  if (Array.isArray(block.content)) {
    return { ...block, content: [{ type: 'text', text }, ...block.content] }
  }
  return {
    ...block,
    content: block.content ? `${text}\n\n${block.content}` : text,
  }
}

/** Ends the turn after this call because a PreToolUse hook asked to stop. */
function preToolUseStopMessage(
  toolName: string,
  toolUseID: string,
  message: string,
) {
  return createAttachmentMessage({
    type: 'hook_stopped_continuation',
    message,
    hookName: `PreToolUse:${toolName}`,
    toolUseID,
    hookEvent: 'PreToolUse',
  })
}

async function checkPermissionsAndCallTool(
  tool: Tool,
  toolUseID: string,
  input: Record<string, unknown>,
  toolUseContext: ToolUseContext,
  canUseTool: CanUseToolFn,
  assistantMessage: AssistantMessage,
  messageId: string,
  requestId: string | undefined,
  mcpServerType: McpServerType,
  mcpServerBaseUrl: ReturnType<typeof getLoggingSafeMcpBaseUrl>,
  onToolProgress: (
    progress: ToolProgress<ToolProgressData> | ProgressMessage<HookProgress>,
  ) => void,
  modControl?: {
    inside: boolean
    managedPermission?: PermissionResult
    permission?(reason: string | undefined): void
    result?(value: unknown): void
  },
): Promise<MessageUpdateLazy[]> {
  const wrapMods = !modControl?.inside &&
    (hasModEvent('tool.call') || hasModEvent('tool.check'))
  const lazyCallDecision = getModToolContext()?.dispatchOptions?.origin
    ? { action: 'execute' as const }
    : await getLazyToolCallDecision({
        tool,
        messages: toolUseContext.messages,
        tools: toolUseContext.options.tools,
        // A response can come from a routed/fallback model that differs from the
        // configured main-loop model. Discovery support must match the request
        // that actually produced this tool_use, not stale session configuration.
        model:
          typeof assistantMessage.message.model === 'string' &&
          assistantMessage.message.model.trim().length > 0
            ? assistantMessage.message.model
            : toolUseContext.options.mainLoopModel,
        getToolPermissionContext: async () =>
          toolUseContext.getAppState().toolPermissionContext,
        agents: toolUseContext.options.agentDefinitions.activeAgents,
      })
  if (lazyCallDecision.action === 'reject_unavailable') {
    logForDebugging(
      `${tool.name} call blocked because the provider omitted its schema`,
    )
    logEvent('tengu_deferred_tool_blind_call_blocked', {
      toolName: sanitizeToolNameForAnalytics(tool.name),
      isMcp: tool.isMcp ?? false,
    })
    return [
      {
        message: createUserMessage({
          content: [
            {
              type: 'tool_result',
              content: `<tool_use_error>${lazyCallDecision.message}</tool_use_error>`,
              is_error: true,
              tool_use_id: toolUseID,
            },
          ],
          toolUseResult: lazyCallDecision.message,
          sourceToolAssistantUUID: assistantMessage.uuid,
        }),
      },
    ]
  }

  // Validate input types with zod (surprisingly, the model is not great at generating valid input).
  // Use .strip() mode: silently drop unknown properties instead of rejecting.
  // Third-party models (Gemini, DeepSeek, etc.) frequently hallucinate extra
  // params from their native tool schemas (e.g., multiSelect on AskUserQuestion).
  // Stripping is safe for tools with defined Zod schemas — unknown props can't
  // affect tool behavior. But tools that carry a dynamic `inputJSONSchema`
  // (MCP tools, SyntheticOutputTool) use `z.object({}).passthrough()` as a
  // placeholder Zod schema; calling .strip() on that drops EVERY argument
  // because no keys are defined in the Zod layer. Those tools validate against
  // `inputJSONSchema` elsewhere (MCP server-side; Ajv in SyntheticOutputTool).
  const hasDynamicJsonSchema = 'inputJSONSchema' in tool && !!tool.inputJSONSchema
  const strippedSchema =
    !hasDynamicJsonSchema && tool.inputSchema instanceof Object && 'strip' in tool.inputSchema
      ? (tool.inputSchema as any).strip()
      : tool.inputSchema
  // Coerce common model mistakes (stringified arrays, numbers, booleans)
  // before Zod validation. Non-frontier models (especially free-tier
  // OpenRouter models) frequently emit JSON strings for typed parameters
  // because they lack strict schema adherence.
  const normalizedInput =
    tool.name === TOOL_SEARCH_TOOL_NAME
      ? normalizeToolSearchInput(input)
      : input
  const zodCoercedInput = coerceToolInput(
    normalizedInput as Record<string, unknown>,
    tool.inputSchema,
  )
  // coerceToolInput reads the expected types off the tool's Zod schema, and
  // every MCP tool shares MCPTool's placeholder `z.object({}).passthrough()`,
  // which declares none — so for MCP it does nothing at all. Run the same
  // recovery against the server's JSON Schema, which is where an MCP tool's
  // real types live. Without it, a model emitting `{"batch": "[{...}]"` was
  // repaired only on the Cline lane, which grew a private copy of this logic.
  const coercedInput = (tool.isMcp ?? false)
    ? (coerceMcpInput(zodCoercedInput, tool.inputJSONSchema) as Record<
        string,
        unknown
      >)
    : zodCoercedInput
  // MCP tools stand in for their servers' real schemas with a passthrough
  // Zod object, so Zod checks nothing about their arguments. Every MCP call
  // is therefore validated against the server's own JSON Schema here — not
  // only the blind ones, which is all that used to be checked.
  //
  // A blind call — produced by a request that never carried this tool's
  // schema — additionally has unnamed properties rejected, since there they
  // are more likely inventions than deliberate extras. TAU_MCP_ARG_VALIDATION=0
  // falls back to checking blind calls only.
  const validateEveryMcpCall =
    (tool.isMcp ?? false) && !isEnvDefinedFalsy(process.env.TAU_MCP_ARG_VALIDATION)
  const isBlindCall = lazyCallDecision.action === 'execute_unverified'
  // Models fill optional parameters they do not use with placeholders (null,
  // "", 0, false, [], {}), and strict-mode lanes make them send null for every
  // one. A placeholder the contract rejects is read as the omission it stands
  // for rather than failing the whole call, and a malformed advisory field is
  // dropped the same way; the model is told what was ignored (see
  // addToolResult). Every other problem still fails the call exactly as before.
  const mcpContract =
    (tool.isMcp ?? false) &&
    (validateEveryMcpCall || isBlindCall) &&
    isPlainObject(tool.inputJSONSchema)
      ? tool.inputJSONSchema
      : undefined
  const argumentRepair = repairOptionalToolArguments(
    tool,
    strippedSchema,
    coercedInput,
    mcpContract,
  )
  const validatedInput = argumentRepair.input
  let argumentNote = describeDroppedArguments(argumentRepair.dropped)
  if (argumentRepair.dropped.length > 0) {
    logForDebugging(
      `${tool.name}: ${argumentNote ?? `${argumentRepair.dropped.length} null optional argument(s) read as omitted`}`,
    )
  }
  // A call whose arguments never arrived complete is refused earlier, in
  // runToolUseInner, which is where that status is in scope.
  const blindCheck: BlindCallCheck =
    validateEveryMcpCall || isBlindCall
      ? (tool.isMcp ?? false)
        ? checkMcpArguments(tool, validatedInput, { blind: isBlindCall })
        : checkBlindDeferredCallInput(tool, validatedInput)
      : { ok: true as const }

  let parsedInput = strippedSchema.safeParse(validatedInput)
  if (!parsedInput.success || !blindCheck.ok) {
    let errorContent = !parsedInput.success
      ? appendToolInputValidationRecoveryHint(
          tool.name,
          input,
          formatZodValidationError(
            tool.name,
            parsedInput.error,
            tool.inputSchema,
            input,
          ),
        )
      : blindCheck.ok
        ? ''
        : blindCheck.message

    // A blind call already knows why the schema was missing and inlines the
    // expected schema above, so point at the one recovery step that actually
    // applies on this lane instead of the generic hint.
    const schemaHint =
      lazyCallDecision.action === 'execute_unverified'
        ? blindCallRecoveryHint(
            tool.name,
            lazyCallDecision.requiresExplicitSelection,
          )
        : buildSchemaNotSentHint(
            tool,
            toolUseContext.messages,
            toolUseContext.options.tools,
          )
    if (schemaHint) {
      logEvent('tengu_deferred_tool_schema_not_sent', {
        toolName: sanitizeToolNameForAnalytics(tool.name),
        isMcp: tool.isMcp ?? false,
      })
      errorContent += schemaHint
    }

    logForDebugging(
      `${tool.name} tool input error: ${errorContent.slice(0, 200)}`,
    )
    logEvent('tengu_tool_use_error', {
      error:
        'InputValidationError' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      errorDetails: errorContent.slice(
        0,
        2000,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      messageID:
        messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      toolName: sanitizeToolNameForAnalytics(tool.name),
      isMcp: tool.isMcp ?? false,

      queryChainId: toolUseContext.queryTracking
        ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      queryDepth: toolUseContext.queryTracking?.depth,
      ...(mcpServerType && {
        mcpServerType:
          mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(mcpServerBaseUrl && {
        mcpServerBaseUrl:
          mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(requestId && {
        requestId:
          requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...mcpToolDetailsForAnalytics(tool.name, mcpServerType, mcpServerBaseUrl),
    })
    const hookMessages: MessageUpdateLazy<
      AttachmentMessage | ProgressMessage<HookProgress>
    >[] = []
    for await (const hookResult of runPostToolUseFailureHooks(
      toolUseContext,
      tool,
      toolUseID,
      messageId,
      input,
      `${TOOL_INPUT_VALIDATION_ERROR_PREFIX}${errorContent}`,
      false,
      requestId,
      mcpServerType,
      mcpServerBaseUrl,
    )) {
      hookMessages.push(hookResult)
    }
    return [
      {
        message: createUserMessage({
          content: [
            {
              type: 'tool_result',
              content: `<tool_use_error>${TOOL_INPUT_VALIDATION_ERROR_PREFIX}${errorContent}</tool_use_error>`,
              is_error: true,
              tool_use_id: toolUseID,
            },
          ],
          toolUseResult: `${TOOL_INPUT_VALIDATION_ERROR_PREFIX}${errorContent}`,
          sourceToolAssistantUUID: assistantMessage.uuid,
        }),
      },
      ...hookMessages,
    ]
  }

  // Validate input values. Each tool has its own validation logic
  // Middleware can replace paths/arguments. Validate tool semantics against
  // the effective core input, after managed hooks and the mod chain.
  let isValidCall = wrapMods ? undefined : await tool.validateInput?.(
    parsedInput.data,
    toolUseContext,
  )
  if (isValidCall?.result === false) {
    const retried = await validateWithoutEmptyOptionalArguments(
      tool,
      strippedSchema,
      validatedInput,
      isValidCall.message,
      toolUseContext,
    )
    if (retried) {
      logForDebugging(`${tool.name}: ${retried.note ?? 'empty optional arguments read as omitted'}`)
      parsedInput = { success: true, data: retried.data }
      isValidCall = retried.verdict
      argumentNote = [argumentNote, retried.note].filter(Boolean).join(' ') || undefined
    }
  }
  if (isValidCall?.result === false) {
    logForDebugging(
      `${tool.name} tool validation error: ${isValidCall.message?.slice(0, 200)}`,
    )
    logEvent('tengu_tool_use_error', {
      messageID:
        messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      toolName: sanitizeToolNameForAnalytics(tool.name),
      error:
        isValidCall.message as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      errorCode: isValidCall.errorCode,
      isMcp: tool.isMcp ?? false,

      queryChainId: toolUseContext.queryTracking
        ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      queryDepth: toolUseContext.queryTracking?.depth,
      ...(mcpServerType && {
        mcpServerType:
          mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(mcpServerBaseUrl && {
        mcpServerBaseUrl:
          mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(requestId && {
        requestId:
          requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...mcpToolDetailsForAnalytics(tool.name, mcpServerType, mcpServerBaseUrl),
    })
    return [
      {
        message: createUserMessage({
          content: [
            {
              type: 'tool_result',
              content: `<tool_use_error>${isValidCall.message}</tool_use_error>`,
              is_error: true,
              tool_use_id: toolUseID,
            },
          ],
          toolUseResult: `Error: ${isValidCall.message}`,
          sourceToolAssistantUUID: assistantMessage.uuid,
        }),
      },
    ]
  }
  // Speculatively start the bash allow classifier check early so it runs in
  // parallel with pre-tool hooks, deny/ask classifiers, and permission dialog
  // setup. The UI indicator (setClassifierChecking) is NOT set here — it's
  // set in interactiveHandler.ts only when the permission check returns `ask`
  // with a pendingClassifierCheck. This avoids flashing "classifier running"
  // for commands that auto-allow via prefix rules.
  if (
    !wrapMods && tool.name === BASH_TOOL_NAME &&
    parsedInput.data &&
    'command' in parsedInput.data
  ) {
    const appState = toolUseContext.getAppState()
    const bashInput = normalizeBashExecutionInput(parsedInput.data as BashToolInput)
    startSpeculativeClassifierCheck(
      bashInput.command,
      appState.toolPermissionContext,
      toolUseContext.abortController.signal,
      toolUseContext.options.isNonInteractiveSession,
      resolveEffectiveBashCwd(bashInput),
    )
  }

  const resultingMessages = []

  // Defense-in-depth: strip _simulatedSedEdit from model-provided Bash input.
  // This field is internal-only — it must only be injected by the permission
  // system (SedEditPermissionRequest) after user approval. If the model supplies
  // it, the schema's strictObject should already reject it, but we strip here
  // as a safeguard against future regressions.
  let processedInput = parsedInput.data
  if (
    tool.name === BASH_TOOL_NAME &&
    processedInput &&
    typeof processedInput === 'object' &&
    '_simulatedSedEdit' in processedInput
  ) {
    const { _simulatedSedEdit: _, ...rest } =
      processedInput as typeof processedInput & {
        _simulatedSedEdit: unknown
      }
    processedInput = rest as typeof processedInput
  }

  // Backfill legacy/derived fields on a shallow clone so hooks/canUseTool see
  // them without affecting tool.call(). SendMessageTool adds fields; file
  // tools overwrite file_path with expandPath — that mutation must not reach
  // call() because tool results embed the input path verbatim (e.g. "File
  // created successfully at: {path}"), and changing it alters the serialized
  // transcript and VCR fixture hashes. If a hook/permission later returns a
  // fresh updatedInput, callInput converges on it below — that replacement
  // is intentional and should reach call().
  let callInput = processedInput
  const backfilledClone =
    tool.backfillObservableInput &&
    typeof processedInput === 'object' &&
    processedInput !== null
      ? ({ ...processedInput } as typeof processedInput)
      : null
  if (backfilledClone) {
    tool.backfillObservableInput!(backfilledClone as Record<string, unknown>)
    processedInput = backfilledClone
  }

  let shouldPreventContinuation = false
  let shouldDeferTool = false
  let stopReason: string | undefined
  let hookPermissionResult: PermissionResult | undefined =
    modControl?.managedPermission
  const preToolHookInfos: StopHookInfo[] = []
  const preToolHookStart = Date.now()
  for await (const result of runPreToolUseHooks(
    toolUseContext,
    tool,
    processedInput,
    toolUseID,
    assistantMessage.message.id,
    requestId,
    mcpServerType,
    mcpServerBaseUrl,
    wrapMods ? 'managed' : modControl?.inside ? 'unmanaged' : undefined,
  )) {
    switch (result.type) {
      case 'deferTool':
        shouldDeferTool = true
        break
      case 'message':
        if (result.message.message.type === 'progress') {
          onToolProgress(result.message.message)
        } else {
          resultingMessages.push(result.message)
          const att = result.message.message.attachment
          if (
            att &&
            'command' in att &&
            att.command !== undefined &&
            'durationMs' in att &&
            att.durationMs !== undefined
          ) {
            preToolHookInfos.push({
              command: att.command,
              durationMs: att.durationMs,
            })
          }
        }
        break
      case 'hookPermissionResult':
        hookPermissionResult = result.hookPermissionResult
        break
      case 'hookUpdatedInput':
        // Hook provided updatedInput without making a permission decision (passthrough)
        // Update processedInput so it's used in the normal permission flow
        processedInput = result.updatedInput
        break
      case 'preventContinuation':
        shouldPreventContinuation = result.shouldPreventContinuation
        break
      case 'stopReason':
        stopReason = result.stopReason
        break
      case 'additionalContext':
        resultingMessages.push(result.message)
        break
      case 'stop':
        getStatsStore()?.observe(
          'pre_tool_hook_duration_ms',
          Date.now() - preToolHookStart,
        )
        resultingMessages.push({
          message: createUserMessage({
            content: [createToolResultStopMessage(toolUseID)],
            toolUseResult: `Error: ${stopReason}`,
            sourceToolAssistantUUID: assistantMessage.uuid,
          }),
        })
        return resultingMessages
    }
  }
  const preToolHookDurationMs = Date.now() - preToolHookStart
  if (
    shouldDeferTool &&
    hookPermissionResult?.behavior !== 'deny' &&
    !shouldPreventContinuation &&
    deferHookToolCall(toolUseID, toolUseContext)
  ) {
    return resultingMessages
  }
  getStatsStore()?.observe('pre_tool_hook_duration_ms', preToolHookDurationMs)
  if (
    modControl?.managedPermission?.behavior === 'ask' &&
    hookPermissionResult?.behavior !== 'deny'
  ) {
    hookPermissionResult = modControl.managedPermission
  }
  if (preToolHookDurationMs >= SLOW_PHASE_LOG_THRESHOLD_MS) {
    logForDebugging(
      `Slow PreToolUse hooks: ${preToolHookDurationMs}ms for ${tool.name} (${preToolHookInfos.length} hooks)`,
      { level: 'info' },
    )
  }

  // Emit PreToolUse summary immediately so it's visible while the tool executes.
  // Use wall-clock time (not sum of individual durations) since hooks run in parallel.
  if (process.env.USER_TYPE === 'ant' && preToolHookInfos.length > 0) {
    if (preToolHookDurationMs > HOOK_TIMING_DISPLAY_THRESHOLD_MS) {
      resultingMessages.push({
        message: createStopHookSummaryMessage(
          preToolHookInfos.length,
          preToolHookInfos,
          [],
          false,
          undefined,
          false,
          'suggestion',
          undefined,
          'PreToolUse',
          preToolHookDurationMs,
        ),
      })
    }
  }

  if (
    wrapMods &&
    hookPermissionResult?.behavior !== 'deny' &&
    !shouldPreventContinuation
  ) {
    if (
      hookPermissionResult &&
      'updatedInput' in hookPermissionResult &&
      hookPermissionResult.updatedInput
    ) {
      processedInput = hookPermissionResult.updatedInput
    }
    const { runModToolCall } =
      await import('../../utils/plugins/mods/toolBridge.js')
    const modCoreInput = (rewritten: Record<string, unknown>) => {
      // Canonical paths are exposed to observers, while unchanged file paths
      // retain the original call spelling in tool output and the transcript.
      if (
        backfilledClone &&
        'file_path' in rewritten &&
        rewritten.file_path ===
          (backfilledClone as Record<string, unknown>).file_path &&
        typeof (callInput as Record<string, unknown>).file_path === 'string'
      ) {
        return {
          ...rewritten,
          file_path: (callInput as Record<string, unknown>).file_path,
        }
      }
      return rewritten
    }
    const bridged = await runModToolCall({
      tool,
      toolUseID,
      input: processedInput,
      context: toolUseContext,
      assistant: assistantMessage,
      canUseTool,
      dispatchOptions: getModToolContext()?.dispatchOptions,
      core: (rewritten, permission, result) =>
        checkPermissionsAndCallTool(
          tool,
          toolUseID,
          modCoreInput(rewritten),
          toolUseContext,
          canUseTool,
          assistantMessage,
          messageId,
          requestId,
          mcpServerType,
          mcpServerBaseUrl,
          onToolProgress,
          {
            inside: true,
            managedPermission:
              hookPermissionResult && 'updatedInput' in hookPermissionResult
                ? { ...hookPermissionResult, updatedInput: rewritten }
                : hookPermissionResult,
            permission,
            result,
          },
        ),
    })
    return [...resultingMessages, ...bridged]
  }

  const toolAttributes: Record<string, string | number | boolean> = {}
  if (processedInput && typeof processedInput === 'object') {
    if (tool.name === FILE_READ_TOOL_NAME && 'file_path' in processedInput) {
      toolAttributes.file_path = String(processedInput.file_path)
    } else if (
      (tool.name === FILE_EDIT_TOOL_NAME ||
        tool.name === FILE_WRITE_TOOL_NAME) &&
      'file_path' in processedInput
    ) {
      toolAttributes.file_path = String(processedInput.file_path)
    } else if (tool.name === BASH_TOOL_NAME && 'command' in processedInput) {
      const bashInput = processedInput as BashToolInput
      toolAttributes.full_command = bashInput.command
    }
  }

  startToolSpan(
    tool.name,
    toolAttributes,
    isBetaTracingEnabled() ? jsonStringify(processedInput) : undefined,
  )
  startToolBlockedOnUserSpan()

  // Check whether we have permission to use the tool,
  // and ask the user for permission if we don't
  const permissionMode = toolUseContext.getAppState().toolPermissionContext.mode
  const permissionStart = Date.now()

  const resolved = await resolveHookPermissionDecision(
    hookPermissionResult,
    tool,
    processedInput,
    toolUseContext,
    canUseTool,
    assistantMessage,
    toolUseID,
    wrapMods && hookPermissionResult?.behavior === 'deny',
  )
  const permissionDecision = resolved.decision
  modControl?.permission?.(
    permissionDecision.behavior === 'allow'
      ? undefined
      : permissionDecision.message,
  )
  processedInput = resolved.input
  const permissionDurationMs = Date.now() - permissionStart
  // In auto mode, canUseTool awaits the classifier (side_query) — if that's
  // slow the collapsed view shows "Running…" with no (Ns) tick since
  // bash_progress hasn't started yet. Auto-only: in default mode this timer
  // includes interactive-dialog wait (user think time), which is just noise.
  if (
    permissionDurationMs >= SLOW_PHASE_LOG_THRESHOLD_MS &&
    permissionMode === 'auto'
  ) {
    logForDebugging(
      `Slow permission decision: ${permissionDurationMs}ms for ${tool.name} ` +
        `(mode=${permissionMode}, behavior=${permissionDecision.behavior})`,
      { level: 'info' },
    )
  }

  // Emit tool_decision OTel event and code-edit counter if the interactive
  // permission path didn't already log it (headless mode bypasses permission
  // logging, so we need to emit both the generic event and the code-edit
  // counter here)
  if (
    permissionDecision.behavior !== 'ask' &&
    !toolUseContext.toolDecisions?.has(toolUseID)
  ) {
    const decision =
      permissionDecision.behavior === 'allow' ? 'accept' : 'reject'
    const source = decisionReasonToOTelSource(
      permissionDecision.decisionReason,
      permissionDecision.behavior,
    )
    void logOTelEvent('tool_decision', {
      decision,
      source,
      tool_name: sanitizeToolNameForAnalytics(tool.name),
    })

    // Increment code-edit tool decision counter for headless mode
    if (isCodeEditingTool(tool.name)) {
      void buildCodeEditToolAttributes(
        tool,
        processedInput,
        decision,
        source,
      ).then(attributes => getCodeEditToolDecisionCounter()?.add(1, attributes))
    }
  }

  // Add message if permission was granted/denied by PermissionRequest hook
  if (
    permissionDecision.decisionReason?.type === 'hook' &&
    permissionDecision.decisionReason.hookName === 'PermissionRequest' &&
    permissionDecision.behavior !== 'ask'
  ) {
    resultingMessages.push({
      message: createAttachmentMessage({
        type: 'hook_permission_decision',
        decision: permissionDecision.behavior,
        toolUseID,
        hookEvent: 'PermissionRequest',
      }),
    })
  }

  if (permissionDecision.behavior !== 'allow') {
    logForDebugging(`${tool.name} tool permission denied`)
    const decisionInfo = toolUseContext.toolDecisions?.get(toolUseID)
    endToolBlockedOnUserSpan('reject', decisionInfo?.source || 'unknown')
    endToolSpan()

    logEvent('tengu_tool_use_can_use_tool_rejected', {
      messageID:
        messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      toolName: sanitizeToolNameForAnalytics(tool.name),

      queryChainId: toolUseContext.queryTracking
        ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      queryDepth: toolUseContext.queryTracking?.depth,
      ...(mcpServerType && {
        mcpServerType:
          mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(mcpServerBaseUrl && {
        mcpServerBaseUrl:
          mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(requestId && {
        requestId:
          requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...mcpToolDetailsForAnalytics(tool.name, mcpServerType, mcpServerBaseUrl),
    })
    let errorMessage = permissionDecision.message
    // Only use generic "Execution stopped" message if we don't have a detailed hook message
    if (shouldPreventContinuation && !errorMessage) {
      errorMessage = `Execution stopped by PreToolUse hook${stopReason ? `: ${stopReason}` : ''}`
    }

    // Build top-level content: tool_result (text-only for is_error compatibility) + images alongside
    const messageContent: ContentBlockParam[] = [
      {
        type: 'tool_result',
        content: errorMessage,
        is_error: true,
        tool_use_id: toolUseID,
      },
    ]

    // Add image blocks at top level (not inside tool_result, which rejects non-text with is_error)
    const rejectContentBlocks =
      permissionDecision.behavior === 'ask'
        ? permissionDecision.contentBlocks
        : undefined
    if (rejectContentBlocks?.length) {
      messageContent.push(...rejectContentBlocks)
    }

    // Generate sequential imagePasteIds so each image renders with a distinct label
    let rejectImageIds: number[] | undefined
    if (rejectContentBlocks?.length) {
      const imageCount = count(
        rejectContentBlocks,
        (b: ContentBlockParam) => b.type === 'image',
      )
      if (imageCount > 0) {
        const startId = getNextImagePasteId(toolUseContext.messages)
        rejectImageIds = Array.from(
          { length: imageCount },
          (_, i) => startId + i,
        )
      }
    }

    resultingMessages.push({
      message: createUserMessage({
        content: messageContent,
        imagePasteIds: rejectImageIds,
        toolUseResult: `Error: ${errorMessage}`,
        sourceToolAssistantUUID: assistantMessage.uuid,
      }),
    })

    // A hook that denied the call and asked to stop ends the turn, as it does
    // after an allowed call.
    if (
      shouldPreventContinuation &&
      permissionDecision.behavior === 'deny' &&
      permissionDecision.decisionReason?.type === 'hook' &&
      !toolUseContext.abortController.signal.aborted
    ) {
      resultingMessages.push({
        message: preToolUseStopMessage(
          tool.name,
          toolUseID,
          stopReason ?? errorMessage,
        ),
      })
    }

    // Run PermissionDenied hooks for auto mode classifier denials.
    // If a hook returns {retry: true}, tell the model it may retry.
    if (
      feature('TRANSCRIPT_CLASSIFIER') &&
      permissionDecision.decisionReason?.type === 'classifier' &&
      permissionDecision.decisionReason.classifier === 'auto-mode'
    ) {
      let hookSaysRetry = false
      for await (const result of executePermissionDeniedHooks(
        tool.name,
        toolUseID,
        processedInput,
        permissionDecision.decisionReason.reason ?? 'Permission denied',
        toolUseContext,
        permissionMode,
        toolUseContext.abortController.signal,
      )) {
        if (result.retry) hookSaysRetry = true
      }
      if (hookSaysRetry) {
        resultingMessages.push({
          message: createUserMessage({
            content:
              'The PermissionDenied hook indicated this command is now approved. You may retry it if you would like.',
            isMeta: true,
          }),
        })
      }
    }

    return resultingMessages
  }
  logEvent('tengu_tool_use_can_use_tool_allowed', {
    messageID:
      messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    toolName: sanitizeToolNameForAnalytics(tool.name),

    queryChainId: toolUseContext.queryTracking
      ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    queryDepth: toolUseContext.queryTracking?.depth,
    ...(mcpServerType && {
      mcpServerType:
        mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    }),
    ...(mcpServerBaseUrl && {
      mcpServerBaseUrl:
        mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    }),
    ...(requestId && {
      requestId:
        requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    }),
    ...mcpToolDetailsForAnalytics(tool.name, mcpServerType, mcpServerBaseUrl),
  })

  // Use the updated input from permissions if provided
  // (Don't overwrite if undefined - processedInput may have been modified by passthrough hooks)
  if (permissionDecision.updatedInput !== undefined) {
    processedInput = permissionDecision.updatedInput
  }

  // Prepare tool parameters for logging in tool_result event.
  // Gated by OTEL_LOG_TOOL_DETAILS — tool parameters can contain sensitive
  // content (bash commands, MCP server names, etc.) so they're opt-in only.
  const telemetryToolInput = extractToolInputForTelemetry(processedInput)
  let toolParameters: Record<string, unknown> = {}
  if (isToolDetailsLoggingEnabled()) {
    if (tool.name === BASH_TOOL_NAME && 'command' in processedInput) {
      const bashInput = processedInput as BashToolInput
      const commandParts = bashInput.command.trim().split(/\s+/)
      const bashCommand = commandParts[0] || ''

      toolParameters = {
        bash_command: bashCommand,
        full_command: bashInput.command,
        ...(bashInput.timeout !== undefined && {
          timeout: bashInput.timeout,
        }),
        ...(bashInput.description !== undefined && {
          description: bashInput.description,
        }),
        ...('dangerouslyDisableSandbox' in bashInput && {
          dangerouslyDisableSandbox: bashInput.dangerouslyDisableSandbox,
        }),
      }
    }

    const mcpDetails = extractMcpToolDetails(tool.name)
    if (mcpDetails) {
      toolParameters.mcp_server_name = mcpDetails.serverName
      toolParameters.mcp_tool_name = mcpDetails.mcpToolName
    }
    const skillName = extractSkillName(tool.name, processedInput)
    if (skillName) {
      toolParameters.skill_name = skillName
    }
  }

  const decisionInfo = toolUseContext.toolDecisions?.get(toolUseID)
  endToolBlockedOnUserSpan(
    decisionInfo?.decision || 'unknown',
    decisionInfo?.source || 'unknown',
  )
  startToolExecutionSpan()

  const startTime = Date.now()

  startSessionActivity('tool_exec')
  // If processedInput still points at the backfill clone, no hook/permission
  // replaced it — pass the pre-backfill callInput so call() sees the model's
  // original field values. Otherwise converge on the hook-supplied input.
  // Permission/hook flows may return a fresh object derived from the
  // backfilled clone (e.g. via inputSchema.parse). If its file_path matches
  // the backfill-expanded value, restore the model's original so the tool
  // result string embeds the path the model emitted — keeps transcript/VCR
  // hashes stable. Other hook modifications flow through unchanged.
  if (
    backfilledClone &&
    processedInput !== callInput &&
    typeof processedInput === 'object' &&
    processedInput !== null &&
    'file_path' in processedInput &&
    'file_path' in (callInput as Record<string, unknown>) &&
    (processedInput as Record<string, unknown>).file_path ===
      (backfilledClone as Record<string, unknown>).file_path
  ) {
    callInput = {
      ...processedInput,
      file_path: (callInput as Record<string, unknown>).file_path,
    } as typeof processedInput
  } else if (processedInput !== backfilledClone) {
    callInput = processedInput
  }

  // Loop guard, before the send.
  //
  // A strict server rejects a call, the model patches only the key the
  // diagnostic named, sends again, is rejected for the next key, and repeats.
  // Each payload differs, so nothing downstream sees a duplicate, while the
  // call goes nowhere: observed as seven near-identical attempts, the last
  // five with an identical top-level key set, ended only by the user
  // interrupting. The prompt already asks the model to stop after two
  // same-cause failures; this is the part that does not depend on it obeying.
  //
  // Refuses the attempt rather than the operation: the model is told to
  // re-read the contract, and a genuinely different call still goes through.
  if (tool.isMcp ?? false) {
    const priorAttempts = collectPriorAttempts(
      toolUseContext.messages,
      tool.name,
    )
    if (isRepeatedFailingCall(priorAttempts, callInput)) {
      const message =
        `${tool.name} has failed ${priorAttempts.length} times in a row and this call repeats the same argument shape, so it was not sent. ` +
        `Re-read the tool's schema and the last error together before trying again — the failures are about the shape of the call, not the values in it. ` +
        `If the contract does not say what is expected, ask the user rather than trying another variation.`
      logForDebugging(`Repeated failing call refused ${tool.name}: ${toolUseID}`)
      logEvent('tengu_tool_use_error', {
        error:
          'RepeatedFailingCall' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        toolName: sanitizeToolNameForAnalytics(tool.name),
        toolUseID:
          toolUseID as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        isMcp: true,
      })
      return [
        {
          message: createUserMessage({
            content: [
              {
                type: 'tool_result',
                content: `<tool_use_error>${message}</tool_use_error>`,
                is_error: true,
                tool_use_id: toolUseID,
              },
            ],
            toolUseResult: message,
            sourceToolAssistantUUID: assistantMessage.uuid,
          }),
        },
      ]
    }
  }

  // Final contract guard, immediately before the send.
  //
  // MCP arguments were checked against the server's JSON Schema far earlier,
  // on the input as it arrived. Hooks and permission handlers may replace it
  // wholesale (`updatedInput`), and that replacement reached `tool.call`
  // unverified — a handler could substitute arguments the server never
  // agreed to, missing required fields and carrying forbidden ones.
  //
  // Re-check the ACTUAL object being sent. Reuses `checkMcpArguments`, the
  // existing owner, rather than adding a second validator that could drift
  // from it. Only runs when the input actually changed since that check, so
  // an untouched call pays nothing and behaviour is unchanged for it.
  if ((tool.isMcp ?? false) && callInput !== coercedInput) {
    const finalCheck = checkMcpArguments(tool, callInput, {
      blind: isBlindCall,
    })
    if (!finalCheck.ok) {
      const message =
        `${finalCheck.message} (the arguments were changed after they were ` +
        `validated, so the call was not sent)`
      logForDebugging(`Final MCP guard refused ${tool.name}: ${toolUseID}`)
      logEvent('tengu_tool_use_error', {
        error:
          'McpFinalGuardRefused' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        errorDetails:
          finalCheck.reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        toolName: sanitizeToolNameForAnalytics(tool.name),
        toolUseID:
          toolUseID as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        isMcp: true,
      })
      return [
        {
          message: createUserMessage({
            content: [
              {
                type: 'tool_result',
                content: `<tool_use_error>${message}</tool_use_error>`,
                is_error: true,
                tool_use_id: toolUseID,
              },
            ],
            toolUseResult: message,
            sourceToolAssistantUUID: assistantMessage.uuid,
          }),
        },
      ]
    }
  }

  try {
    const result = await tool.call(
      callInput,
      {
        ...toolUseContext,
        toolUseId: toolUseID,
        userModified: permissionDecision.userModified ?? false,
      },
      canUseTool,
      assistantMessage,
      progress => {
        onToolProgress({
          toolUseID: progress.toolUseID,
          data: progress.data,
        })
      },
    )
    const durationMs = Date.now() - startTime
    addToToolDuration(durationMs)

    // Log tool content/output as span event if enabled
    if (result.data && typeof result.data === 'object') {
      const contentAttributes: Record<string, string | number | boolean> = {}

      // Read tool: capture file_path and content
      if (tool.name === FILE_READ_TOOL_NAME && 'content' in result.data) {
        if ('file_path' in processedInput) {
          contentAttributes.file_path = String(processedInput.file_path)
        }
        contentAttributes.content = String(result.data.content)
      }

      // Edit/Write tools: capture file_path and diff
      if (
        (tool.name === FILE_EDIT_TOOL_NAME ||
          tool.name === FILE_WRITE_TOOL_NAME) &&
        'file_path' in processedInput
      ) {
        contentAttributes.file_path = String(processedInput.file_path)

        // For Edit, capture the actual changes made
        if (tool.name === FILE_EDIT_TOOL_NAME && 'diff' in result.data) {
          contentAttributes.diff = String(result.data.diff)
        }
        // For Write, capture the written content
        if (tool.name === FILE_WRITE_TOOL_NAME && 'content' in processedInput) {
          contentAttributes.content = String(processedInput.content)
        }
      }

      // Bash tool: capture command
      if (tool.name === BASH_TOOL_NAME && 'command' in processedInput) {
        const bashInput = processedInput as BashToolInput
        contentAttributes.bash_command = bashInput.command
        // Also capture output if available
        if ('output' in result.data) {
          contentAttributes.output = String(result.data.output)
        }
      }

      if (Object.keys(contentAttributes).length > 0) {
        addToolContentEvent('tool.output', contentAttributes)
      }
    }

    // Capture structured output from tool result if present
    if (typeof result === 'object' && 'structured_output' in result) {
      // Store the structured output in an attachment message
      resultingMessages.push({
        message: createAttachmentMessage({
          type: 'structured_output',
          data: result.structured_output,
        }),
      })
    }

    endToolExecutionSpan({ success: true })
    // Pass tool result for new_context logging
    const toolResultStr =
      result.data && typeof result.data === 'object'
        ? jsonStringify(result.data)
        : String(result.data ?? '')
    endToolSpan(toolResultStr)

    // Map the tool result to API format once and cache it. This block is reused
    // by addToolResult (skipping the remap) and measured here for analytics.
    const mappedToolResultBlock = tool.mapToolResultToToolResultBlockParam(
      result.data,
      toolUseID,
    )
    const mappedContent = mappedToolResultBlock.content
    const toolResultSizeBytes = !mappedContent
      ? 0
      : typeof mappedContent === 'string'
        ? mappedContent.length
        : jsonStringify(mappedContent).length

    // Extract file extension for file-related tools
    let fileExtension: ReturnType<typeof getFileExtensionForAnalytics>
    if (processedInput && typeof processedInput === 'object') {
      if (
        (tool.name === FILE_READ_TOOL_NAME ||
          tool.name === FILE_EDIT_TOOL_NAME ||
          tool.name === FILE_WRITE_TOOL_NAME) &&
        'file_path' in processedInput
      ) {
        fileExtension = getFileExtensionForAnalytics(
          String(processedInput.file_path),
        )
      } else if (
        tool.name === NOTEBOOK_EDIT_TOOL_NAME &&
        'notebook_path' in processedInput
      ) {
        fileExtension = getFileExtensionForAnalytics(
          String(processedInput.notebook_path),
        )
      } else if (tool.name === BASH_TOOL_NAME && 'command' in processedInput) {
        const bashInput = processedInput as BashToolInput
        fileExtension = getFileExtensionsFromBashCommand(
          bashInput.command,
          bashInput._simulatedSedEdit?.filePath,
        )
      }
    }

    logEvent('tengu_tool_use_success', {
      messageID:
        messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      toolName: sanitizeToolNameForAnalytics(tool.name),
      isMcp: tool.isMcp ?? false,
      durationMs,
      preToolHookDurationMs,
      toolResultSizeBytes,
      ...(fileExtension !== undefined && { fileExtension }),

      queryChainId: toolUseContext.queryTracking
        ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      queryDepth: toolUseContext.queryTracking?.depth,
      ...(mcpServerType && {
        mcpServerType:
          mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(mcpServerBaseUrl && {
        mcpServerBaseUrl:
          mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...(requestId && {
        requestId:
          requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
      ...mcpToolDetailsForAnalytics(tool.name, mcpServerType, mcpServerBaseUrl),
    })

    // Enrich tool parameters with git commit ID from successful git commit output
    if (
      isToolDetailsLoggingEnabled() &&
      (tool.name === BASH_TOOL_NAME || tool.name === POWERSHELL_TOOL_NAME) &&
      'command' in processedInput &&
      typeof processedInput.command === 'string' &&
      processedInput.command.match(/\bgit\s+commit\b/) &&
      result.data &&
      typeof result.data === 'object' &&
      'stdout' in result.data
    ) {
      const gitCommitId = parseGitCommitId(String(result.data.stdout))
      if (gitCommitId) {
        toolParameters.git_commit_id = gitCommitId
      }
    }

    // Log tool result event for OTLP with tool parameters and decision context
    const mcpServerScope = isMcpTool(tool)
      ? getMcpServerScopeFromToolName(tool.name)
      : null

    void logOTelEvent('tool_result', {
      tool_name: sanitizeToolNameForAnalytics(tool.name),
      success: 'true',
      duration_ms: String(durationMs),
      ...(Object.keys(toolParameters).length > 0 && {
        tool_parameters: jsonStringify(toolParameters),
      }),
      ...(telemetryToolInput && { tool_input: telemetryToolInput }),
      tool_result_size_bytes: String(toolResultSizeBytes),
      ...(decisionInfo && {
        decision_source: decisionInfo.source,
        decision_type: decisionInfo.decision,
      }),
      ...(mcpServerScope && { mcp_server_scope: mcpServerScope }),
    })

    // Run PostToolUse hooks
    let toolOutput = result.data
    let toolOutputReplaced = false
    let hookClassifierContext: import('../../utils/hooks/classifierContext.js').HookClassifierAnnotation | undefined
    const hookResults = []
    const toolContextModifier = result.contextModifier
    const mcpMeta = result.mcpMeta

    async function addToolResult(
      toolUseResult: unknown,
      preMappedBlock?: ToolResultBlockParam,
    ) {
      modControl?.result?.(toolUseResult)
      // Reuse the original mapping unless a hook supplied a replacement.
      const mappedResultBlock = preMappedBlock
        ? await processPreMappedToolResultBlock(
            preMappedBlock,
            tool.name,
            tool.maxResultSizeChars,
          )
        : await processToolResultBlock(tool, toolUseResult, toolUseID)
      const toolResultBlock = argumentNote
        ? prependNoteToToolResult(mappedResultBlock, argumentNote)
        : mappedResultBlock

      // Build content blocks - tool result first, then optional feedback
      const contentBlocks: ContentBlockParam[] = [toolResultBlock]
      // Add accept feedback if user provided feedback when approving
      // (acceptFeedback only exists on PermissionAllowDecision, which is guaranteed here)
      if (
        'acceptFeedback' in permissionDecision &&
        permissionDecision.acceptFeedback
      ) {
        contentBlocks.push({
          type: 'text',
          text: permissionDecision.acceptFeedback,
        })
      }

      // Add content blocks (e.g., pasted images) from the permission decision
      const allowContentBlocks =
        'contentBlocks' in permissionDecision
          ? permissionDecision.contentBlocks
          : undefined
      if (allowContentBlocks?.length) {
        contentBlocks.push(...allowContentBlocks)
      }

      // Generate sequential imagePasteIds so each image renders with a distinct label
      let allowImageIds: number[] | undefined
      if (allowContentBlocks?.length) {
        const imageCount = count(
          allowContentBlocks,
          (b: ContentBlockParam) => b.type === 'image',
        )
        if (imageCount > 0) {
          const startId = getNextImagePasteId(toolUseContext.messages)
          allowImageIds = Array.from(
            { length: imageCount },
            (_, i) => startId + i,
          )
        }
      }

      // A subagent's result is stored without toolUseResult, as before:
      // request code reads that field (isHumanTurn), so it must not change.
      // A file edit keeps the value as viewToolUseResult instead, which only
      // the agent's conversation view and its list of changes read.
      const dropsToolUseResult =
        !!toolUseContext.agentId && !toolUseContext.preserveToolUseResults
      const keepsViewResult =
        dropsToolUseResult &&
        toolUseResult !== undefined &&
        changesFilesByDeclaration(tool, processedInput)
      resultingMessages.push({
        message: Object.assign(createUserMessage({
          content: contentBlocks,
          imagePasteIds: allowImageIds,
          toolUseResult: dropsToolUseResult ? undefined : toolUseResult,
          mcpMeta: toolUseContext.agentId ? undefined : mcpMeta,
          sourceToolAssistantUUID: assistantMessage.uuid,
        }), hookClassifierContext ? { hookClassifierContext } : {},
          toolOutputReplaced && tool.onResultReplaced ? { toolResultReplaced: true } : {},
          keepsViewResult ? { viewToolUseResult: toolUseResult } : {}),
        contextModifier: toolContextModifier
          ? {
              toolUseID: toolUseID,
              modifyContext: toolContextModifier,
            }
          : undefined,
      })
    }

    const postToolHookInfos: StopHookInfo[] = []
    const postToolHookStart = Date.now()
    for await (const hookResult of runPostToolUseHooks(
      toolUseContext,
      tool,
      toolUseID,
      assistantMessage.message.id,
      processedInput,
      toolOutput,
      requestId,
      mcpServerType,
      mcpServerBaseUrl,
      durationMs,
      modControl?.inside ? 'unmanaged' : undefined,
    )) {
      if ('classifierContext' in hookResult) {
        hookClassifierContext = hookResult.classifierContext
      } else if ('updatedToolOutput' in hookResult) {
        toolOutput = hookResult.updatedToolOutput
        toolOutputReplaced = true
      } else if ('updatedMCPToolOutput' in hookResult) {
        if (isMcpTool(tool)) {
          toolOutput = hookResult.updatedMCPToolOutput
          toolOutputReplaced = true
        }
      } else {
        hookResults.push(hookResult)
        if (hookResult.message.type === 'attachment') {
          const att = hookResult.message.attachment
          if (
            'command' in att &&
            att.command !== undefined &&
            'durationMs' in att &&
            att.durationMs !== undefined
          ) {
            postToolHookInfos.push({
              command: att.command,
              durationMs: att.durationMs,
            })
          }
        }
      }
    }
    const postToolHookDurationMs = Date.now() - postToolHookStart
    if (postToolHookDurationMs >= SLOW_PHASE_LOG_THRESHOLD_MS) {
      logForDebugging(
        `Slow PostToolUse hooks: ${postToolHookDurationMs}ms for ${tool.name} (${postToolHookInfos.length} hooks)`,
        { level: 'info' },
      )
    }

    // Finish hooks before mapping any tool result so built-in tools can be
    // rewritten too. Emit the result before hook context for every tool kind.
    if (toolOutputReplaced) tool.onResultReplaced?.(callInput, toolUseContext)
    await addToolResult(
      toolOutput,
      toolOutputReplaced ? undefined : mappedToolResultBlock,
    )

    // Show PostToolUse hook timing inline below tool result when > 500ms.
    // Use wall-clock time (not sum of individual durations) since hooks run in parallel.
    if (process.env.USER_TYPE === 'ant' && postToolHookInfos.length > 0) {
      if (postToolHookDurationMs > HOOK_TIMING_DISPLAY_THRESHOLD_MS) {
        resultingMessages.push({
          message: createStopHookSummaryMessage(
            postToolHookInfos.length,
            postToolHookInfos,
            [],
            false,
            undefined,
            false,
            'suggestion',
            undefined,
            'PostToolUse',
            postToolHookDurationMs,
          ),
        })
      }
    }

    // If the tool provided new messages, add them to the list to return.
    if (result.newMessages && result.newMessages.length > 0) {
      for (const message of result.newMessages) {
        resultingMessages.push({ message })
      }
    }
    // If hook indicated to prevent continuation after successful execution, yield a stop reason message
    if (shouldPreventContinuation) {
      resultingMessages.push({
        message: preToolUseStopMessage(
          tool.name,
          toolUseID,
          stopReason || 'Execution stopped by hook',
        ),
      })
    }

    // Yield the remaining hook results after the other messages are sent
    for (const hookResult of hookResults) {
      resultingMessages.push(hookResult)
    }
    return resultingMessages
  } catch (error) {
    const durationMs = Date.now() - startTime
    addToToolDuration(durationMs)

    endToolExecutionSpan({
      success: false,
      error: errorMessage(error),
    })
    endToolSpan()

    // Handle MCP auth errors by updating the client status to 'needs-auth'
    // This updates the /mcp display to show the server needs re-authorization
    if (error instanceof McpAuthError) {
      toolUseContext.setAppState(prevState => {
        const serverName = error.serverName
        const existingClientIndex = prevState.mcp.clients.findIndex(
          c => c.name === serverName,
        )
        if (existingClientIndex === -1) {
          return prevState
        }
        const existingClient = prevState.mcp.clients[existingClientIndex]
        // Only update if client was connected (don't overwrite other states)
        if (!existingClient || existingClient.type !== 'connected') {
          return prevState
        }
        const updatedClients = [...prevState.mcp.clients]
        updatedClients[existingClientIndex] = {
          name: serverName,
          type: 'needs-auth' as const,
          config: existingClient.config,
        }
        return {
          ...prevState,
          mcp: {
            ...prevState.mcp,
            clients: updatedClients,
          },
        }
      })
    }

    if (!(error instanceof AbortError)) {
      const errorMsg = errorMessage(error)
      logForDebugging(
        `${tool.name} tool error (${durationMs}ms): ${errorMsg.slice(0, 200)}`,
      )
      if (!(error instanceof ShellError)) {
        logError(error)
      }
      logEvent('tengu_tool_use_error', {
        messageID:
          messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        toolName: sanitizeToolNameForAnalytics(tool.name),
        error: classifyToolError(
          error,
        ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        isMcp: tool.isMcp ?? false,

        queryChainId: toolUseContext.queryTracking
          ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        queryDepth: toolUseContext.queryTracking?.depth,
        ...(mcpServerType && {
          mcpServerType:
            mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...(mcpServerBaseUrl && {
          mcpServerBaseUrl:
            mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...(requestId && {
          requestId:
            requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }),
        ...mcpToolDetailsForAnalytics(
          tool.name,
          mcpServerType,
          mcpServerBaseUrl,
        ),
      })
      // Log tool result error event for OTLP with tool parameters and decision context
      const mcpServerScope = isMcpTool(tool)
        ? getMcpServerScopeFromToolName(tool.name)
        : null

      void logOTelEvent('tool_result', {
        tool_name: sanitizeToolNameForAnalytics(tool.name),
        use_id: toolUseID,
        success: 'false',
        duration_ms: String(durationMs),
        error: errorMessage(error),
        ...(Object.keys(toolParameters).length > 0 && {
          tool_parameters: jsonStringify(toolParameters),
        }),
        ...(telemetryToolInput && { tool_input: telemetryToolInput }),
        ...(decisionInfo && {
          decision_source: decisionInfo.source,
          decision_type: decisionInfo.decision,
        }),
        ...(mcpServerScope && { mcp_server_scope: mcpServerScope }),
      })
    }
    const content = error instanceof McpToolCallError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
      ? error.modelContent ?? String(error)
      : formatError(error)
    // A failure that may already have been carried out (a timeout, a dropped
    // connection) must not read as a plain failure: the model would retry a
    // mutation that already landed. The transport attaches that fact to the
    // error; nothing else can tell the two apart from here.
    const carriedOutcome = finalizeOutcome(
      error,
      failedOutcome('transport', 'tool_call_failed'),
    )
    // An error tool_result must be text-only: the API rejects anything else
    // ("all content must be type text if is_error is true"), and
    // `sanitizeErrorToolResultContent` drops non-text blocks on the way out,
    // which would lose the evidence silently.
    //
    // `modelContent` is a general MCP result, so it can hold blocks that rule
    // forbids. `callMCPTool` already converts binary evidence to a saved-file
    // reference for the normal path; do the equivalent here so this defensive
    // conversion keeps the same evidence instead of discarding it.
    const errorContent: string | TextBlockParam[] =
      typeof content === 'string'
        ? content
        : await Promise.all(
            content.map(async (block): Promise<TextBlockParam> => {
              if (block.type === 'text') return block
              if (block.type === 'image' && block.source.type === 'base64') {
                return {
                  type: 'text',
                  text: await persistErrorImageBlock(block.source, tool.name),
                }
              }
              return { type: 'text', text: jsonStringify(block) }
            }),
          )
    // Hooks and the transcript record take one flat string. Join the block
    // text rather than JSON-encoding the envelope, which would have shown the
    // model `[{"type":"text",...}]` instead of the server's diagnostic.
    const errorDiagnostic =
      typeof errorContent === 'string'
        ? errorContent
        : errorContent.map(block => block.text).join('\n\n')
    // Appended rather than substituted: the server's diagnostic is still the
    // useful part, and the uncertainty qualifies it instead of replacing it.
    // Kept in the same shape it arrived in — a string stays a string, blocks
    // stay blocks — so downstream readers see no change but the added note.
    const uncertaintyNote =
      carriedOutcome.outcome === 'unknown'
        ? describeOutcome(carriedOutcome)
        : undefined
    const errorText = uncertaintyNote
      ? `${errorDiagnostic}\n\n${uncertaintyNote}`
      : errorDiagnostic
    const finalErrorContent: string | TextBlockParam[] = !uncertaintyNote
      ? errorContent
      : typeof errorContent === 'string'
        ? errorText
        : [...errorContent, { type: 'text', text: uncertaintyNote }]

    // Determine if this was a user interrupt
    const isInterrupt = error instanceof AbortError

    // Run PostToolUseFailure hooks
    const hookMessages: MessageUpdateLazy<
      AttachmentMessage | ProgressMessage<HookProgress>
    >[] = []
    for await (const hookResult of runPostToolUseFailureHooks(
      toolUseContext,
      tool,
      toolUseID,
      messageId,
      processedInput,
      errorText,
      isInterrupt,
      requestId,
      mcpServerType,
      mcpServerBaseUrl,
      durationMs,
    )) {
      hookMessages.push(hookResult)
    }

    return [
      {
        message: createUserMessage({
          content: [
            {
              type: 'tool_result',
              // Text-only by construction, with any uncertainty note appended
              // as its own block so the original shape is preserved.
              content: finalErrorContent,
              is_error: true,
              tool_use_id: toolUseID,
            },
          ],
          toolUseResult: `Error: ${errorText}`,
          mcpMeta: toolUseContext.agentId
            ? undefined
            : error instanceof
                McpToolCallError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
              ? error.mcpMeta
              : undefined,
          sourceToolAssistantUUID: assistantMessage.uuid,
        }),
      },
      ...hookMessages,
    ]
  } finally {
    stopSessionActivity('tool_exec')
    // Clean up decision info after logging
    if (decisionInfo) {
      toolUseContext.toolDecisions?.delete(toolUseID)
    }
  }
}
