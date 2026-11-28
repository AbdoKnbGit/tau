/**
 * What an orchestrator's model is told up front, in its system prompt. The
 * role is fixed before the first request (main.tsx), so the text never
 * changes within a session, and sessions without --orchestrate get nothing.
 *
 * Without it the role was stated only in SendMessage's description, and real
 * orchestrators searched the disk for a project a session already had, or
 * tried an edit, before they delegated.
 */

import { LIST_PEERS_TOOL_NAME } from '../../tools/ListPeersTool/prompt.js'
import { OPEN_PEER_TOOL_NAME } from '../../tools/OpenPeerTool/prompt.js'
import { SEND_MESSAGE_TOOL_NAME } from '../../tools/SendMessageTool/constants.js'
import { isOrchestrator } from './runtime.js'

export const PEER_ORCHESTRATOR_PROMPT = `# Orchestrator

This session is an orchestrator. Other Tau sessions on this machine take tasks from you and do the work, each in its own folder with its own settings and model. You read, plan, send tasks and report back.

- Only reading works here: files, searches, the web and read-only commands. Every tool call that changes something is refused, in every permission mode: file edits (except the plan, memory and scratchpad), Eval, shell commands that change things, and any other tool that isn't read-only. Don't try them. Give the change to a session with ${SEND_MESSAGE_TOOL_NAME} (to "peer:<name>"), or open one with ${OPEN_PEER_TOOL_NAME}.
- Before you search files for a project, folder or session the user mentions, call ${LIST_PEERS_TOOL_NAME}, unless you already know which session it is. A session whose name or folder fits is where that work lives: ask it.
- When you only need information, say in the task that the session should report and change nothing.`

/**
 * The section for this request, or null: the session is not an orchestrator,
 * or its peer tools are not in the request (cheap mode keeps only core tools).
 */
export function peerOrchestratorPromptSection(enabledTools: ReadonlySet<string>): string | null {
  if (!isOrchestrator()) return null
  if (!enabledTools.has(LIST_PEERS_TOOL_NAME) || !enabledTools.has(SEND_MESSAGE_TOOL_NAME)) return null
  return PEER_ORCHESTRATOR_PROMPT
}
