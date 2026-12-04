/**
 * Keeps what a conversation says about this session's peer role in step with
 * the role the session runs in now.
 *
 * The role is fixed when a session starts (--orchestrate), but a conversation
 * can be continued by a session in another role: --continue, --resume,
 * /resume, /import, or a closed session OpenPeer reopens as a worker. An
 * orchestrator's history says that changes are refused here and that work
 * goes to other sessions. Continued in a session that is not one, nothing
 * told the model that this no longer held.
 *
 * As with the diagrams setting (utils/mermaidDiagramsReminder.ts), the role
 * the conversation was last told about is read back from its own messages,
 * and a saved attachment brings it up to date on the next turn. That holds
 * however the conversation was loaded and after a rewind, and no system prompt
 * or tool changes, so cached prefixes stay as they were. An orchestrator's
 * prompts and compaction summaries carry `peerRole` (runtime.peerRoleStamp),
 * which is saved with them and never sent.
 */

import { LIST_PEERS_TOOL_NAME } from '../../tools/ListPeersTool/prompt.js'
import { OPEN_PEER_TOOL_NAME } from '../../tools/OpenPeerTool/prompt.js'
import { SEND_MESSAGE_TOOL_NAME } from '../../tools/SendMessageTool/constants.js'
import type { Message } from '../../types/message.js'
import { ORCHESTRATOR_WORK_REFUSAL } from '../../utils/permissions/permissions.js'
import { PEER_ADDRESS_PREFIX } from './store.js'

/** The role a conversation continues in, and what the model is told about it (saved with the turn). */
export type PeerRoleAttachment = {
  type: 'peer_role'
  orchestrator: boolean
  text: string
}

type PeerRoleBlock = {
  type?: string
  id?: string
  name?: string
  input?: unknown
  tool_use_id?: string
  is_error?: boolean
  content?: unknown
}

/** A ListPeers, OpenPeer or SendMessage to "peer:" call: only an orchestrator has these. */
function isOrchestratorCall(block: PeerRoleBlock): boolean {
  if (block.type !== 'tool_use') return false
  if (block.name === LIST_PEERS_TOOL_NAME || block.name === OPEN_PEER_TOOL_NAME) return true
  if (block.name !== SEND_MESSAGE_TOOL_NAME) return false
  const to = (block.input as { to?: unknown } | null | undefined)?.to
  return typeof to === 'string' && to.startsWith(PEER_ADDRESS_PREFIX)
}

/** The whole result an orchestrator gets when it tries a change itself. */
function isOrchestratorRefusal(content: unknown): boolean {
  if (typeof content === 'string') return content === ORCHESTRATOR_WORK_REFUSAL
  if (!Array.isArray(content) || content.length !== 1) return false
  const block = content[0] as { type?: string; text?: unknown } | null
  return block?.type === 'text' && block.text === ORCHESTRATOR_WORK_REFUSAL
}

/**
 * Whether this conversation was last told it runs in an orchestrator, from
 * its newest statement: a peer_role attachment, an orchestrator's prompt or
 * summary, or in conversations saved before those, an orchestrator's own work
 * (a peer tool call that went through, or the refusal it gets for a change).
 * Null when it never said.
 */
export function lastPeerRole(messages: readonly Message[]): boolean | null {
  // A call's result comes after it, so walking back meets failed calls first.
  const failed = new Set<string>()
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.type === 'attachment') {
      if (message.attachment.type === 'peer_role') return message.attachment.orchestrator === true
      continue
    }
    if (message.type !== 'user' && message.type !== 'assistant') continue
    if (message.type === 'user' && message.peerRole === 'orchestrator') return true
    const content = message.message.content
    if (!Array.isArray(content)) continue
    for (const block of content as PeerRoleBlock[]) {
      if (block.type === 'tool_result') {
        if (isOrchestratorRefusal(block.content)) return true
        if (block.is_error === true && block.tool_use_id) failed.add(block.tool_use_id)
      } else if (isOrchestratorCall(block) && !(block.id && failed.has(block.id))) {
        return true
      }
    }
  }
  return null
}

/** What the model is told when an orchestrator's conversation continues in a session that is not one. */
export function notOrchestratorText(): string {
  return `This session is not an orchestrator. Earlier turns of this conversation ran in one, so what they say about this session refusing changes or handing work to other sessions no longer applies: make changes and run commands here yourself, with the usual permission checks. ${LIST_PEERS_TOOL_NAME} and ${OPEN_PEER_TOOL_NAME} are not available here, ${SEND_MESSAGE_TOOL_NAME} cannot reach "${PEER_ADDRESS_PREFIX}" addresses, and answers to tasks sent earlier will not arrive.`
}

/** What the model is told when the conversation continues in an orchestrator again after that. */
export function orchestratorAgainText(): string {
  return 'This session is an orchestrator again, as the system prompt says. The earlier note that it was not one no longer applies: changes are refused here, so hand them to another session.'
}

/**
 * The attachment for this turn, or null when the conversation already fits
 * the session's role. Only what the conversation itself said is corrected:
 * one that never ran in an orchestrator gets nothing, and an orchestrator is
 * only told about an earlier note that it was not one. Its system prompt says
 * what it is.
 */
export function getPeerRoleAttachment(
  messages: readonly Message[],
  orchestrator: boolean,
): PeerRoleAttachment | null {
  const last = lastPeerRole(messages)
  if (orchestrator) {
    return last === false
      ? { type: 'peer_role', orchestrator: true, text: orchestratorAgainText() }
      : null
  }
  return last === true
    ? { type: 'peer_role', orchestrator: false, text: notOrchestratorText() }
    : null
}
