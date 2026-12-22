// What mods answered about a conversation's prompt: the sections of its system
// prompt (prompt.compose) and how its tools read (tool.describe). Asked once
// and held, as Claude Code holds them: both sit at the front of every request,
// so an answer that moved from turn to turn would make the provider read the
// whole conversation again each time. They go when the conversation starts
// over or is compacted (its prompt is new anyway) and when the loaded mods
// change. A leaf: the request builders import it, the mod manager fills it.

import type { Tool } from '../../../Tool.js'

export type ToolFacts = {
  tool: string
  description: string
  isDeferred?: true
  provider: { plugin: string; tier: string }
  mcpServer?: { type: string; origin?: string }
}
type ToolWording = { description: string }
type ToolAnswer = ToolWording & { isDeferred?: boolean; breakPromptCache?: boolean }
export type ToolDescriber = {
  /** What the event says of a tool. */
  facts(tool: Tool, description: string): ToolFacts
  ask(facts: ToolFacts): Promise<ToolAnswer>
}

/** Held prompts at once: the session's and its subagents', the oldest unused going first. */
const MOST_PROMPTS = 128
const prompts = new Map<string, Promise<unknown>>()

/** The answer held for a prompt's own text and facts, asked for when there is none. */
export function holdPromptAnswer<T>(key: string, ask: () => Promise<T>): Promise<T> {
  const held = prompts.get(key) as Promise<T> | undefined
  // One that failed did so for its own asker (their request was aborted):
  // whoever shared it asks for themselves.
  const answer = held ? held.catch(ask) : ask()
  prompts.delete(key)
  prompts.set(key, answer)
  answer.catch(() => { if (prompts.get(key) === answer) prompts.delete(key) })
  if (prompts.size > MOST_PROMPTS) prompts.delete(prompts.keys().next().value!)
  return answer
}

let describer: ToolDescriber | undefined
const wordings = new Map<string, { answer: Promise<ToolWording>; isStale: boolean }>()
/** Where mods put tools, by name: true behind ToolSearch, false in the list. */
let placements = new Map<string, boolean>()

/** The manager's `tool.describe` chain, while a loaded mod hooks the event. */
export function setToolDescriber(next: ToolDescriber | undefined): void {
  describer = next
  dropModAnswers()
}
export const hasToolDescriber = (): boolean => describer !== undefined

/** How the mods word a tool: the engine's own text where none hooks it. */
export async function wordTool(tool: Tool, engine: string): Promise<ToolWording> {
  const by = describer
  if (!by) return { description: engine }
  const facts = by.facts(tool, engine)
  const key = JSON.stringify(facts)
  // An answer that comes once everything is asked anew places nothing there.
  const placed = placements
  const settle = ({ description, isDeferred }: ToolAnswer): ToolWording => {
    if (isDeferred === undefined || isDeferred === (facts.isDeferred ?? false)) placed.delete(tool.name)
    else placed.set(tool.name, isDeferred)
    return { description }
  }
  const held = wordings.get(key)
  if (!held) {
    const answer = by.ask(facts).then(settle, () => ({ description: engine }))
    wordings.set(key, { answer, isStale: false })
    return answer
  }
  if (held.isStale) {
    // Asked again after $.ui.invalidate: the model has read the first answer,
    // so another waits, unless its mod would rather pay for the prompt again.
    held.isStale = false
    const given = await by.ask(facts).catch(() => undefined)
    if (given?.breakPromptCache === true) held.answer = Promise.resolve(settle(given))
  }
  return held.answer
}

/** `$.ui.invalidate('tool.describe')`: every tool is asked about once more. */
export function askToolsAgain(): void {
  for (const held of wordings.values()) held.isStale = true
}

/** Whether a mod put the tool behind ToolSearch (true) or in the list (false). */
export const modToolPlacement = (tool: string): boolean | undefined => placements.get(tool)

/** The conversation starts over, or the mods changed: everything is asked anew. */
export function dropModAnswers(): void {
  prompts.clear()
  wordings.clear()
  placements = new Map()
}

/** What the mods made of the engine's description, for a lane that words the
 * tool itself: text they put around it stays around the lane's own, a
 * description they replaced replaces it. */
export type WordingChange = { engine: string; worded: string }
export function applyWordingChange(own: string, change: WordingChange | undefined): string {
  if (!change) return own
  const at = change.engine ? change.worded.indexOf(change.engine) : -1
  return at < 0 ? change.worded : change.worded.slice(0, at) + own + change.worded.slice(at + change.engine.length)
}
