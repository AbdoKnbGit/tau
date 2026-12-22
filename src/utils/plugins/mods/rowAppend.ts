import { NO_CONTENT_MESSAGE } from '../../../constants/messages.js'
import type { AssistantMessage } from '../../../types/message.js'
import { logForDebugging } from '../../debug.js'
import { dispatchModEvent } from './manager.js'

type Row = Record<string, any>
type Block = { type: string; text?: unknown }
type Text = { type: 'text'; text: string }

const isText = (block: unknown): block is Text =>
  (block as Block | null)?.type === 'text' && typeof (block as Block).text === 'string'

/** A row's texts by the gap they stand in, between its other blocks. */
function textGaps(blocks: readonly unknown[]): Text[][] {
  const gaps: Text[][] = [[]]
  for (const block of blocks) {
    if (isText(block)) gaps.at(-1)!.push(block)
    else gaps.push([])
  }
  return gaps
}

/**
 * A row's blocks as a hook rewrote them. Where the model wrote text, the text
 * is the hook's; a call, the thinking before it and any other block stay as
 * the model made them, where it made them, or the provider refuses the
 * conversation. `blocks` itself when no text changed.
 */
export function rewrittenBlocks<T extends Block>(blocks: T[], proposed: readonly unknown[]): T[] {
  const texts = (list: readonly unknown[]) => JSON.stringify(list.filter(isText).map(block => block.text))
  if (texts(blocks) === texts(proposed)) return blocks
  const own = textGaps(blocks)
  let given = textGaps(proposed)
  if (given.length !== own.length) {
    // It left out a block that stays: its texts take the model's places in order.
    const rest = given.flat()
    const last = own.findLastIndex(gap => gap.length)
    given = own.map((gap, index) => (index === last ? rest.splice(0) : rest.splice(0, gap.length)))
  }
  const fixed = blocks.filter(block => !isText(block))
  const rewritten = own.flatMap((gap, index) => [
    ...(gap.length ? given[index]! : [])
      .filter(block => block.text.trim())
      .map((block, at) => ({ ...(gap[at] ?? { type: 'text' }), text: block.text }) as unknown as T),
    ...fixed.slice(index, index + 1),
  ])
  // No provider takes a reply with nothing in it.
  return rewritten.length ? rewritten : [{ ...blocks[0]!, text: NO_CONTENT_MESSAGE }]
}

const PINNED = ['type', 'name', 'role', 'isMeta']

/**
 * A block of the model's reply on its way into the conversation, through the
 * mods' `session.append` hooks (door `response`). Its text may come out
 * rewritten, in place: every later request sends the row as it is kept here,
 * so the provider's cache reads it like any other reply.
 */
export async function keepResponseRow(row: AssistantMessage, agentId: string | undefined, signal: AbortSignal): Promise<void> {
  const blocks = row.message.content
  const message: Row = { type: 'assistant', role: 'assistant', content: blocks }
  let kept: string | undefined
  try {
    await dispatchModEvent('session.append', {
      message, door: 'response', origin: { kind: 'model', model: row.message.model }, uuid: row.uuid,
      ...(agentId ? { agentId } : {}),
    }, async e => {
      row.message.content = rewrittenBlocks(blocks, e.message.content)
      const result = { message: { ...message, content: row.message.content }, uuid: row.uuid }
      kept = JSON.stringify(result)
      return result
    }, signal, {
      validateInput: e => {
        const wanted: Row | undefined = e.message
        if (!Array.isArray(wanted?.content)) throw new Error('session.append takes { message: { content: [blocks] } }')
        const changed = PINNED.find(key => wanted[key] !== undefined && wanted[key] !== message[key])
        if (changed) throw new Error(`session.append cannot rewrite message.${changed}`)
        e.message = { ...message, content: rewrittenBlocks(blocks, wanted.content) }
      },
      validateResult: result => {
        if (JSON.stringify({ message: result.message, uuid: result.uuid }) !== kept)
          throw new Error('session.append must return the row its next() gave')
      },
    })
  } catch (error) {
    // The turn was stopped, or a hook failed: the row stands as last kept.
    if (!signal.aborted) logForDebugging(`session.append: ${String(error)}`, { level: 'warn' })
  }
}
