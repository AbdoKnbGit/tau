import { getInlinePlugins } from '../../../bootstrap/state.js'
import { hasCommand } from '../../../commands.js'
import type { Command } from '../../../types/command.js'
import { getSettings_DEPRECATED } from '../../settings/settings.js'
import { getModCommands } from './manager.js'

// A person can type before the mods are up, and the command typed may be one
// they bring. It waits for them rather than run something else, or nothing.

let pending: Promise<void> | undefined

/** Work that may bring mods up: the session's start hooks, a reload. */
export function trackModLoad(work: Promise<unknown>): void {
  if (!getInlinePlugins().length && !Object.values(getSettings_DEPRECATED().enabledPlugins ?? {}).some(Boolean)) return
  const settled: Promise<void> = work.then(() => {}, () => {}).then(() => {
    if (pending === settled) pending = undefined
  })
  pending = settled
}

export const areModsLoading = (): boolean => pending !== undefined

const nameIn = (input: string) => /^\s*\/(\S+)/.exec(input)?.[1]

/** What to wait for before saying what the `/name` typed is, or undefined when
 * it is known now. */
export function pendingCommand(input: string, commands: Command[]): Promise<void> | undefined {
  const name = nameIn(input)
  if (!name || hasCommand(name, commands)) return undefined
  return hasCommand(name, getModCommands()) ? Promise.resolve() : pending
}

/** Shown while a typed command waits for the mods; taken down once they are up. */
export const MODS_LOADING = {
  key: 'mods-loading',
  text: 'Loading mods…',
  priority: 'immediate',
  timeoutMs: 60_000,
} as const

/** Whether `input` runs a command of a mod's. */
export const isModCommand = (input: string): boolean => hasCommand(nameIn(input) ?? '', getModCommands())

/** The commands as they are once the one typed is known: those the mods
 * brought since `commands` was drawn among them. */
export async function withModCommands(input: string, commands: Command[]): Promise<Command[]> {
  await pendingCommand(input, commands)
  const brought = getModCommands().filter(command => !hasCommand(command.name, commands))
  return nameIn(input) && brought.length ? [...commands, ...brought] : commands
}
