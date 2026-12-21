import { useEffect, useSyncExternalStore } from 'react'

// A view with its own scrolling (a diff, a navigator list) claims the wheel
// and the page keys while it shows. The screen's scroll handler stands down
// while any claim is held, so those keys move the view instead of the
// conversation behind it. Claims are counted: nested views release in any
// order, and an unmount always gives its claim back.
let claims = 0
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function isClaimed(): boolean {
  return claims > 0
}

/** Hold the scroll keys for as long as `active` is true and the caller is mounted. */
export function useScrollClaim(active: boolean): void {
  useEffect(() => {
    if (!active) return
    claims++
    emit()
    return () => {
      claims = Math.max(0, claims - 1)
      emit()
    }
  }, [active])
}

/** True while some view holds the scroll keys. */
export function useScrollClaimed(): boolean {
  return useSyncExternalStore(subscribe, isClaimed, isClaimed)
}
