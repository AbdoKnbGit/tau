import { afterEach, describe, expect, test } from 'bun:test'
import { LIST_PEERS_TOOL_NAME } from '../../tools/ListPeersTool/prompt.js'
import { OPEN_PEER_TOOL_NAME } from '../../tools/OpenPeerTool/prompt.js'
import { SEND_MESSAGE_TOOL_NAME } from '../../tools/SendMessageTool/constants.js'
import type { Message } from '../../types/message.js'
import { createUserMessage } from '../../utils/messages.js'
import { ORCHESTRATOR_WORK_REFUSAL } from '../../utils/permissions/permissions.js'
import {
  getPeerRoleAttachment,
  lastPeerRole,
  notOrchestratorText,
  orchestratorAgainText,
} from './role.js'
import { peerRoleStamp, resetPeersForTesting, setOrchestrator } from './runtime.js'

type Row = Record<string, unknown>
const history = (...rows: Row[]) => rows as unknown as Message[]
const rows = (messages: Message[]) => messages as unknown as Row[]

const prompt = (text: string, peerRole?: string): Row => ({
  type: 'user',
  message: { role: 'user', content: text },
  ...(peerRole ? { peerRole } : {}),
})
const answer = (text: string): Row => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })
const call = (id: string, name: string, input: Row): Row => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
})
const result = (id: string, content: unknown, isError = false): Row => ({
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] },
})
const note = (orchestrator: boolean): Row => ({
  type: 'attachment',
  attachment: { type: 'peer_role', orchestrator, text: orchestrator ? orchestratorAgainText() : notOrchestratorText() },
})
const compaction: Row = { type: 'system', subtype: 'compact_boundary' }

/** The turn's attachment added to the conversation, as the REPL would. */
const told = (messages: Message[], orchestrator: boolean) => {
  const attachment = getPeerRoleAttachment(messages, orchestrator)
  return attachment ? history(...rows(messages), { type: 'attachment', attachment }) : messages
}

const ranAsOrchestrator = history(prompt('plan it', 'orchestrator'), answer('I will ask a session.'))
const legacyOrchestratorWork = history(
  prompt('have the api session fix the login test'),
  call('t1', LIST_PEERS_TOOL_NAME, {}),
  result('t1', 'api · idle · C:\\work\\api'),
  call('t2', SEND_MESSAGE_TOOL_NAME, { to: 'peer:api', message: 'fix the login test' }),
  result('t2', 'Sent to "api".'),
  answer('Sent it to api.'),
)

afterEach(() => resetPeersForTesting())

describe('a conversation that never ran in an orchestrator', () => {
  test('gets nothing, in any role', () => {
    const work = history(
      prompt('fix it'),
      call('e1', 'Edit', { file_path: 'a.ts' }),
      result('e1', 'ok'),
      call('s1', SEND_MESSAGE_TOOL_NAME, { to: 'worker-1', message: 'go on' }),
      result('s1', 'sent'),
      answer('done'),
    )
    for (const orchestrator of [false, true]) {
      expect(getPeerRoleAttachment(history(), orchestrator)).toBeNull()
      expect(getPeerRoleAttachment(work, orchestrator)).toBeNull()
    }
  })
})

describe('an orchestrator conversation', () => {
  test('continued in a session that is not one is told so once', () => {
    const attachment = getPeerRoleAttachment(ranAsOrchestrator, false)
    expect(attachment).toEqual({ type: 'peer_role', orchestrator: false, text: notOrchestratorText() })
    for (const name of [LIST_PEERS_TOOL_NAME, OPEN_PEER_TOOL_NAME, SEND_MESSAGE_TOOL_NAME]) {
      expect(attachment?.text).toContain(name)
    }
    expect(getPeerRoleAttachment(told(ranAsOrchestrator, false), false)).toBeNull()
  })

  test('continued in an orchestrator gets nothing: its system prompt says what it is', () => {
    expect(getPeerRoleAttachment(ranAsOrchestrator, true)).toBeNull()
  })

  test('back in an orchestrator after that hears so once, and the next switch is told again', () => {
    const away = history(...rows(told(ranAsOrchestrator, false)), prompt('now edit it'), answer('edited'))
    const back = getPeerRoleAttachment(away, true)
    expect(back).toEqual({ type: 'peer_role', orchestrator: true, text: orchestratorAgainText() })
    const returned = told(away, true)
    expect(getPeerRoleAttachment(returned, true)).toBeNull()
    expect(getPeerRoleAttachment(returned, false)?.text).toBe(notOrchestratorText())
  })
})

describe('conversations saved before prompts recorded their role', () => {
  test("are read from the orchestrator's own work", () => {
    expect(lastPeerRole(legacyOrchestratorWork)).toBe(true)
    expect(getPeerRoleAttachment(legacyOrchestratorWork, false)?.orchestrator).toBe(false)
    expect(getPeerRoleAttachment(legacyOrchestratorWork, true)).toBeNull()
    const opened = history(call('o1', OPEN_PEER_TOOL_NAME, { folder: 'C:\\work\\api', message: 'go' }), result('o1', 'Opening "api".'))
    expect(lastPeerRole(opened)).toBe(true)
  })

  test('the refusal for a change counts, as a string or a single text block', () => {
    expect(lastPeerRole(history(call('w1', 'Write', {}), result('w1', ORCHESTRATOR_WORK_REFUSAL, true)))).toBe(true)
    expect(lastPeerRole(history(call('w1', 'Write', {}), result('w1', [{ type: 'text', text: ORCHESTRATOR_WORK_REFUSAL }], true)))).toBe(true)
  })

  test('failed calls and quoted text do not count', () => {
    const failed = history(
      call('l1', LIST_PEERS_TOOL_NAME, {}),
      result('l1', 'No such tool available: ListPeers', true),
      call('s1', SEND_MESSAGE_TOOL_NAME, { to: 'peer:api', message: 'x' }),
      result('s1', 'peer: addresses work only in a session started with tau --orchestrate', true),
    )
    expect(lastPeerRole(failed)).toBeNull()
    // A file that holds the refusal text, read or written, is not a refusal.
    const quoted = history(
      call('r1', 'Read', { file_path: 'permissions.ts' }),
      result('r1', `219\texport const ORCHESTRATOR_WORK_REFUSAL =\n220\t  '${ORCHESTRATOR_WORK_REFUSAL}'`),
      call('w1', 'Write', { file_path: 'notes.md', content: ORCHESTRATOR_WORK_REFUSAL }),
      result('w1', 'File written'),
    )
    expect(lastPeerRole(quoted)).toBeNull()
  })
})

describe('the newest statement wins', () => {
  test('a note is followed until newer orchestrator work', () => {
    expect(lastPeerRole(history(...rows(legacyOrchestratorWork), note(false)))).toBe(false)
    expect(lastPeerRole(history(note(false), prompt('delegate it', 'orchestrator')))).toBe(true)
    expect(lastPeerRole(history(note(false), ...rows(legacyOrchestratorWork)))).toBe(true)
  })

  test('statements before a compaction still count: the summary was written from them', () => {
    expect(getPeerRoleAttachment(history(...rows(ranAsOrchestrator), compaction, prompt('go on')), false)?.orchestrator).toBe(false)
    expect(getPeerRoleAttachment(history(note(false), compaction, prompt('go on')), true)?.orchestrator).toBe(true)
  })
})

describe('what a message records about its role', () => {
  test('nothing outside an orchestrator', () => {
    expect(peerRoleStamp()).toBeUndefined()
    expect('peerRole' in createUserMessage({ content: 'a summary', isCompactSummary: true })).toBe(false)
  })

  test('in an orchestrator, a compaction summary records it, other messages only when asked', () => {
    setOrchestrator()
    expect(peerRoleStamp()).toBe('orchestrator')
    const summary = createUserMessage({ content: 'a summary', isCompactSummary: true })
    expect(summary.peerRole).toBe('orchestrator')
    expect(lastPeerRole([summary])).toBe(true)
    expect('peerRole' in createUserMessage({ content: 'Continue from where you left off.' })).toBe(false)
    expect(createUserMessage({ content: 'a prompt', peerRole: peerRoleStamp() }).peerRole).toBe('orchestrator')
  })
})
