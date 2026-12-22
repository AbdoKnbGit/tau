/**
 * How often a local server that stopped by itself is started again.
 *
 * One crash should cost nothing: the server comes back with the same tools,
 * so the model's tool list, and the prompt cache behind it, stay as they are.
 * A server that keeps crashing is left alone after a few tries.
 */
export const STDIO_RESTART_LIMIT = 5
export const STDIO_RESTART_WINDOW_MS = 10 * 60_000

export function createRestartBudget(
  limit = STDIO_RESTART_LIMIT,
  windowMs = STDIO_RESTART_WINDOW_MS,
) {
  const restarts = new Map<string, number[]>()
  return {
    /** Takes one restart of `key`, or answers false when none is left. */
    take(key: string, now = Date.now()): boolean {
      const recent = (restarts.get(key) ?? []).filter(at => now - at < windowMs)
      const isAllowed = recent.length < limit
      if (isAllowed) recent.push(now)
      restarts.set(key, recent)
      return isAllowed
    },
    /** A person asked for the server again: the count starts over. */
    reset(key: string): void {
      restarts.delete(key)
    },
  }
}

export const STDIO_GAVE_UP = `it stopped ${STDIO_RESTART_LIMIT + 1} times within ${STDIO_RESTART_WINDOW_MS / 60_000} minutes, so it is not being restarted. Reconnect it from /mcp once it is fixed.`
