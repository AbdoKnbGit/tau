import { getIsInteractive } from '../../../bootstrap/state.js'
import { logForDebugging } from '../../debug.js'

// Where the session draws: the terminal, then the clients that joined it (the
// phones on /remote). Kept whether or not a mod is loaded, as one may load
// later and ask. A leaf: the mods' code is loaded only to raise an event.

type Client = { surface: string; clientId: string }
const clients = new Map<string, Client>()

/** Every surface the session draws on, each once, the terminal first. */
export const sessionSurfaces = (): string[] =>
  [...new Set([...(getIsInteractive() ? ['terminal'] : []), ...[...clients.values()].map(client => client.surface)])]

async function raise(event: 'session.attach' | 'session.detach', input: Client & { reason?: 'detach' | 'end' }, signal?: AbortSignal): Promise<void> {
  try {
    const { dispatchModEvent, hasModEvent } = await import('./manager.js')
    if (hasModEvent(event)) await dispatchModEvent(event, input, async e => ({ clientId: e.clientId }), signal)
  } catch (error) {
    logForDebugging(`${event}: ${String(error)}`, { level: 'warn' })
  }
}

export function clientJoined(clientId: string, surface: string): void {
  if (clients.has(clientId)) return
  clients.set(clientId, { surface, clientId })
  void raise('session.attach', { surface, clientId })
}

export function clientLeft(clientId: string): void {
  const client = clients.get(clientId)
  if (!client) return
  clients.delete(clientId)
  void raise('session.detach', { ...client, reason: 'detach' })
}

/** The session is over for the clients still on it. */
export async function endRoster(signal?: AbortSignal): Promise<void> {
  const left = [...clients.values()]
  clients.clear()
  await Promise.all(left.map(client => raise('session.detach', { ...client, reason: 'end' }, signal)))
}
