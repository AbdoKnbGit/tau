import type { PluginError } from '../../../types/plugin.js'

// What did not load of the plugins' mods, and what one that runs waits for:
// written by each load of them, read by /plugin, /doctor and the note at the
// prompt. Apart from the plugin loader's own errors, whose list is taken
// before the mods have run.

export type ModNote = { source: string; text: string }

let failures: readonly PluginError[] = []
let notes: readonly ModNote[] = []
const subscribers = new Set<() => void>()

export const getModFailures = (): readonly PluginError[] => failures
export const getModNotes = (): readonly ModNote[] => notes

export function publishModIssues(nextFailures: readonly PluginError[], nextNotes: readonly ModNote[]): void {
  if (!failures.length && !notes.length && !nextFailures.length && !nextNotes.length) return
  failures = nextFailures
  notes = nextNotes
  for (const subscriber of subscribers) subscriber()
}

export function subscribeModIssues(subscriber: () => void): () => void {
  subscribers.add(subscriber)
  return () => { subscribers.delete(subscriber) }
}
