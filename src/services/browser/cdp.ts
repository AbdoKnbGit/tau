import WebSocket from 'ws'

/**
 * Minimal Chrome DevTools Protocol client over a single browser-level
 * WebSocket connection. Page targets are driven through flattened sessions
 * (`Target.attachToTarget` with `flatten: true`), so one socket serves the
 * browser and every tab; commands carry an optional `sessionId`.
 */

interface CdpResponse {
  id?: number
  method?: string
  sessionId?: string
  params?: unknown
  result?: unknown
  error?: { code: number; message: string; data?: string }
}

type EventListener = (params: never, sessionId?: string) => void

export class CdpError extends Error {
  constructor(method: string, message: string, data?: string) {
    super(`CDP ${method}: ${message}${data ? ` (${data})` : ''}`)
    this.name = 'CdpError'
  }
}

/** How long a page may take to answer at all while its own code keeps it busy. */
const SILENCE_MS = 20_000

/** Answered by the browser itself, or needed to get away from a page that is stuck. */
const WITHOUT_PAGE = /^(Page\.(navigate|reload|getNavigationHistory|handleJavaScriptDialog)|Runtime\.terminateExecution|Emulation\.setFocusEmulationEnabled)/

/** A page that answers nothing: since when, how long it may still take, and why. */
interface Silence {
  since: number
  until: number
  /** A press or key of the running action came before. */
  sent?: boolean
  /** Its process died, or the next address has not answered yet. Else its own code keeps it busy. */
  why?: 'crashed' | 'arriving'
}

/** Nothing can be read, pressed or typed in that page now. */
export class PageSilentError extends Error {
  constructor(page: Silence) {
    const time = `${Math.round((Date.now() - page.since) / 1000)} s`
    super(
      page.why === 'crashed'
        ? 'The page crashed. Reload it or open another address.'
        : page.why === 'arriving'
          ? `The address has not answered for ${time}, and the browser goes on waiting for it. Observe again to give it more time, or open another one.`
          : `The page has not answered for ${time}: its own code keeps it busy.${page.sent ? ' Your press or key had been sent.' : ''} ` +
            'Observe again in a moment; if it stays like this, reload it or open another address.',
    )
  }
}

export class CdpClient {
  private nextId = 1
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; method: string; sessionId?: string }
  >()
  private listeners = new Map<string, Set<EventListener>>()
  private closeCallbacks = new Set<() => void>()
  private closed = false

  private constructor(private ws: WebSocket) {
    ws.on('message', (data: unknown) => this.handleMessage(String(data)))
    ws.on('close', () => this.handleClose())
    ws.on('error', () => this.handleClose())
  }

  static connect(wsUrl: string, timeoutMs = 10_000): Promise<CdpClient> {
    return new Promise((resolve, reject) => {
      // CDP messages (full-page observations, screenshots) can be large;
      // raise the frame cap well beyond ws's needs to avoid hard failures.
      const ws = new WebSocket(wsUrl, {
        maxPayload: 256 * 1024 * 1024,
        perMessageDeflate: false,
      })
      const timer = setTimeout(() => {
        ws.terminate()
        reject(new Error(`Timed out connecting to browser at ${wsUrl}`))
      }, timeoutMs)
      ws.once('open', () => {
        clearTimeout(timer)
        resolve(new CdpClient(ws))
      })
      ws.once('error', (error: unknown) => {
        clearTimeout(timer)
        reject(
          new Error(
            `Could not connect to browser DevTools socket: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
      })
    })
  }

  get isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN
  }

  /** When the last key, press or wheel turn was sent. */
  lastInputAt = 0

  /** Pages that stopped answering. Each gets its time once per action, not once per question. */
  private silent = new Map<string, Silence>()

  private begunAt = 0

  /** Before the next action: a page that was silent gets a short new chance. */
  askAgain(ms: number): void {
    this.begunAt = Date.now()
    for (const page of this.silent.values()) {
      if (page.why !== 'crashed') page.until = Date.now() + (page.why ? SILENCE_MS : ms)
    }
  }

  /** Why that page answers nothing, if it does not. */
  silence(sessionId: string): 'busy' | 'crashed' | 'arriving' | undefined {
    const page = this.silent.get(sessionId)
    return page && (page.why ?? 'busy')
  }

  /** The browser says itself when a page's process died, so nothing goes on waiting for it. */
  private pageCrashed(sessionId: string): void {
    const page: Silence = { since: Date.now(), until: 0, why: 'crashed' }
    this.endQuestions(sessionId, new PageSilentError(page), method => !WITHOUT_PAGE.test(method))
    this.silent.set(sessionId, page)
  }

  /**
   * A key or press can close the very frame that has to confirm it, like the last
   * digit of a code. Then sometimes nobody does. It has arrived, so after a moment
   * for a confirmation that is under way, the work goes on.
   */
  private confirmInput(): void {
    const waiting = [...this.pending].filter(([, entry]) => entry.method.startsWith('Input.'))
    if (waiting.length === 0) return
    setTimeout(() => {
      for (const [id, entry] of waiting) if (this.pending.delete(id)) entry.resolve({})
    }, 300)
  }

  private endQuestions(sessionId: string, error: Error, which: (method: string) => boolean = () => true): void {
    for (const [id, entry] of this.pending) {
      if (entry.sessionId !== sessionId || !which(entry.method)) continue
      this.pending.delete(id)
      entry.reject(error)
    }
  }

  /** Another page has opened in that tab. */
  forgetSilence(sessionId: string): void {
    this.silent.delete(sessionId)
  }

  send<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
    timeoutMs = 30_000,
  ): Promise<T> {
    if (!this.isOpen) {
      return Promise.reject(
        new Error('Browser connection is closed. Reopen the browser with the open action.'),
      )
    }
    // Only the page itself can answer these, so they tell whether it is alive.
    const page = /^(Runtime\.evaluate$|Input\.)/.test(method) ? sessionId : undefined
    const asked = Date.now()
    const input = method.startsWith('Input.')
    if (input) timeoutMs = Math.min(timeoutMs, SILENCE_MS)
    const held = sessionId && !WITHOUT_PAGE.test(method) ? this.silent.get(sessionId) : undefined
    if (held) {
      if (asked >= held.until) return Promise.reject(new PageSilentError(held))
      timeoutMs = Math.min(timeoutMs, held.until - asked)
    }
    if (input) this.lastInputAt = asked
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        // Until the address answers, the browser holds back every question to that tab.
        if (sessionId && method === 'Page.navigate') {
          const next: Silence = { since: asked, until: 0, why: 'arriving' }
          this.silent.set(sessionId, next)
          return reject(new PageSilentError(next))
        }
        // A promise that is never kept says nothing about the page.
        if (page && !held && !params?.awaitPromise) {
          this.silent.set(page, { since: asked, until: asked + SILENCE_MS, sent: this.lastInputAt >= this.begunAt })
        }
        const silent = held ?? (page && this.silent.get(page))
        if (silent && Date.now() >= silent.until - 20) return reject(new PageSilentError(silent))
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, {
        method,
        sessionId,
        resolve: value => {
          clearTimeout(timer)
          if (page) this.silent.delete(page)
          resolve(value as T)
        },
        reject: error => {
          clearTimeout(timer)
          if (page) this.silent.delete(page)
          reject(error)
        },
      })
      this.ws.send(
        JSON.stringify({ id, method, params: params ?? {}, sessionId }),
        (error?: Error) => {
          if (error) {
            const entry = this.pending.get(id)
            this.pending.delete(id)
            entry?.reject(new Error(`CDP send failed: ${error.message}`))
          }
        },
      )
    })
  }

  on(method: string, listener: EventListener): void {
    let set = this.listeners.get(method)
    if (!set) {
      set = new Set()
      this.listeners.set(method, set)
    }
    set.add(listener)
  }

  off(method: string, listener: EventListener): void {
    this.listeners.get(method)?.delete(listener)
  }

  onClose(callback: () => void): void {
    this.closeCallbacks.add(callback)
  }

  /**
   * Waits for one occurrence of an event on the given session. Resolves with
   * the event params, or null on timeout (timeouts are an expected outcome
   * for navigation waits, not an error).
   */
  waitForEvent<T>(
    method: string,
    sessionId: string | undefined,
    timeoutMs: number,
    predicate?: (params: T) => boolean,
  ): Promise<T | null> {
    return new Promise(resolve => {
      const listener = ((params: T, eventSessionId?: string) => {
        if (sessionId !== undefined && eventSessionId !== sessionId) return
        if (predicate && !predicate(params)) return
        cleanup()
        resolve(params)
      }) as EventListener
      const timer = setTimeout(() => {
        cleanup()
        resolve(null)
      }, timeoutMs)
      const onConnectionClose = () => {
        cleanup()
        resolve(null)
      }
      const cleanup = () => {
        clearTimeout(timer)
        this.off(method, listener)
        this.closeCallbacks.delete(onConnectionClose)
      }
      this.on(method, listener)
      this.closeCallbacks.add(onConnectionClose)
    })
  }

  close(): void {
    this.closed = true
    try {
      this.ws.close()
    } catch {
      // Socket may already be gone.
    }
    this.handleClose()
  }

  private handleMessage(raw: string): void {
    let message: CdpResponse
    try {
      message = JSON.parse(raw) as CdpResponse
    } catch {
      return
    }
    if (message.id !== undefined) {
      const entry = this.pending.get(message.id)
      if (!entry) {
        // Too late for its question, but the page is alive.
        if (message.sessionId) this.silent.delete(message.sessionId)
        return
      }
      this.pending.delete(message.id)
      if (message.error) {
        entry.reject(
          new CdpError(entry.method, message.error.message, message.error.data),
        )
      } else {
        entry.resolve(message.result)
      }
      return
    }
    if (message.method) {
      if (message.sessionId && message.method === 'Inspector.targetCrashed') this.pageCrashed(message.sessionId)
      // A tab or frame that has gone never answers what it was asked.
      const gone = message.method === 'Target.detachedFromTarget' && (message.params as { sessionId?: string } | undefined)?.sessionId
      if (gone) {
        this.endQuestions(gone, new Error('That tab or frame was closed.'))
        this.confirmInput()
      }
      if (message.sessionId && message.method === 'Inspector.targetReloadedAfterCrash') this.silent.delete(message.sessionId)
      const set = this.listeners.get(message.method)
      if (set) {
        for (const listener of set) {
          try {
            listener(message.params as never, message.sessionId)
          } catch {
            // Listener errors must not break message dispatch.
          }
        }
      }
    }
  }

  private handleClose(): void {
    if (this.closed && this.pending.size === 0 && this.closeCallbacks.size === 0) {
      return
    }
    this.closed = true
    for (const [, entry] of this.pending) {
      entry.reject(new Error('Browser connection closed'))
    }
    this.pending.clear()
    const callbacks = [...this.closeCallbacks]
    this.closeCallbacks.clear()
    for (const callback of callbacks) {
      try {
        callback()
      } catch {
        // Close callbacks are best-effort.
      }
    }
  }
}
