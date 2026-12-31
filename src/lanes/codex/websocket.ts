/**
 * Responses over WebSocket, the transport native Codex uses for every
 * request to the ChatGPT backend (codex-rs codex-api/src/endpoint/
 * responses_websocket.rs; the OpenAI provider sets supports_websockets).
 *
 * Why: one HTTP POST per request lets the backend place each follow-up on a
 * different server. Measured live on GPT-6 Luna (2026-10-11, interleaved
 * runs): over HTTP 13 of 33 follow-ups read an older cache entry or none,
 * re-sending thousands of tokens each; over one kept connection 0 of 33
 * did. Same request body, same prefix: only the transport differs.
 *
 * Protocol, as codex-rs speaks it: connect to `wss://<base>/responses` with
 * the usual headers plus `OpenAI-Beta: responses_websockets=2026-02-06` and a
 * permessage-deflate offer, send `{"type":"response.create", ...request}` as
 * one text frame, read one JSON event per frame (the same events the SSE
 * stream carries) until a terminal one. A connection serves one request at a
 * time and is reused while the conversation lasts; the server ends it after
 * 60 minutes. It also remembers the last response there, so the next request
 * carries only what is new (continuation.ts).
 */

import WebSocket from 'ws'
import type { RequestActivity } from '../../services/api/requestActivity.js'
import { followAnswer, newPartOf, type HeldResponse } from './continuation.js'

const OPENAI_BETA = 'responses_websockets=2026-02-06'
const CONNECT_TIMEOUT_MS = 15_000
/** codex-rs's default stream idle timeout. */
const EVENT_TIMEOUT_MS = 300_000
/** The server closes a connection at 60 minutes; retire it before that. */
const MAX_CONNECTION_AGE_MS = 55 * 60_000
/** Idle connections stay open on the server (9 minutes measured); ours close after 30. */
const IDLE_CLOSE_MS = 30 * 60_000
/**
 * The backend pings an open connection about every 20 seconds (measured
 * 2026-10-11), so it takes no pings of our own to notice a dead one. One that
 * has been silent for three of those has most likely died without a close
 * (sleep, network change): open a fresh one instead.
 */
const SILENCE_LIMIT_MS = 60_000
const MAX_CONNECTIONS = 8
/**
 * A request up to this size is one frame. Of a longer one, sent in pieces, at
 * least this much may be under way at a time (`sendInPieces`).
 */
const UNDER_WAY_BYTES = 256 * 1024
/** On a fast line more may be: as much as it carries in this time. */
const UNDER_WAY_MS = 2_000
const PIECE_BYTES = 64 * 1024
/** A server that answers no ping within this time gets the rest at once. */
const NO_PONG_MS = 10_000
/** How long the rest of an answer that Escape cut short is read, to keep the connection. */
const READ_OUT_MS = 120_000
/** Requests with only the new part that may fail in a row before this process sends whole conversations. */
const MAX_FAILED_CONTINUATIONS = 3
const TERMINAL_EVENTS = new Set(['response.completed', 'response.incomplete', 'response.failed', 'error'])

export type CodexSocketEvent = Record<string, unknown> & { type: string }

/** The events after the first; `return()` releases the connection even before the first read. */
export type CodexSocketEvents = AsyncIterableIterator<CodexSocketEvent> & {
  return(): Promise<IteratorResult<CodexSocketEvent>>
}

/** For the cache log: `connection` numbers the connections this process opened, `continued` says only the new part went out. */
export type CodexSocketResponse = { first: CodexSocketEvent; rest: CodexSocketEvents; connection: number; continued?: boolean }

let connectionsOpened = 0

function isCleanEnd(event: CodexSocketEvent): boolean {
  return event.type === 'response.completed' || event.type === 'response.incomplete'
}

/** One frame as an event; undefined for anything else. */
function eventIn(frame: string): CodexSocketEvent | undefined {
  try {
    const event = JSON.parse(frame) as CodexSocketEvent
    return typeof event?.type === 'string' ? event : undefined
  } catch {
    return undefined
  }
}

/**
 * A generator's `return()` before its first `next()` skips its `finally`, so
 * a reader that stops before reading `rest` would leave the socket busy.
 */
function eventsOf(events: AsyncGenerator<CodexSocketEvent>, abandon: () => void): CodexSocketEvents {
  let begun = false
  return {
    [Symbol.asyncIterator]() {
      return this
    },
    next() {
      begun = true
      return events.next()
    },
    return() {
      if (!begun) abandon()
      return events.return(undefined)
    },
  }
}

/** The connection could not be used: send this request over HTTP instead. */
export class CodexWebSocketUnavailable extends Error {
  constructor(
    message: string,
    /** Handshake HTTP status, when the server answered one. */
    readonly status?: number,
  ) {
    super(message)
    this.name = 'CodexWebSocketUnavailable'
  }
}

/** A failure the HTTP path would report as this status (wrapped error event). */
export class CodexWebSocketHttpError extends Error {
  constructor(
    readonly status: number,
    /** What the HTTP response body would have been: the error object. */
    readonly body: string,
    readonly retryAfter?: string,
  ) {
    super(`websocket error event ${status}`)
    this.name = 'CodexWebSocketHttpError'
  }
}

/** An `error` event that carries an HTTP status, as the error HTTP would have thrown. */
function wrappedHttpError(event: CodexSocketEvent): CodexWebSocketHttpError | null {
  if (event.type !== 'error') return null
  const status = Number(event.status ?? event.status_code)
  if (!Number.isFinite(status) || status < 400) return null
  const headers = event.headers as Record<string, unknown> | undefined
  const retryAfter = headers?.['retry-after'] ?? headers?.['Retry-After']
  const body = JSON.stringify(event.error !== undefined ? { error: event.error } : event)
  return new CodexWebSocketHttpError(status, body, retryAfter == null ? undefined : String(retryAfter))
}

/**
 * The server may refuse a request with only the new part for the response it
 * continues, which the whole conversation does without. ChatGPT answers a
 * response it no longer has with a plain 400 "Invalid `previous_response_id`"
 * (2026-12-31), not with the documented code, so any such status counts,
 * except for a conversation that is too long either way.
 */
function mayPassWhole(error: unknown): boolean {
  return error instanceof CodexWebSocketHttpError
    && [400, 404, 409, 422].includes(error.status)
    && !error.body.includes('context_length_exceeded')
}

function connectionReset(message: string): Error {
  // Classified like a dropped HTTP stream by the existing retry checks.
  return Object.assign(new Error(message), { code: 'ECONNRESET' })
}

function abortError(): Error {
  return new DOMException('Aborted', 'AbortError')
}

class ResponsesSocket {
  readonly ready: Promise<void>
  readonly openedAt = Date.now()
  readonly id = ++connectionsOpened
  busy = false
  /** Busy with an answer nobody waits for any more; see `readOut`. */
  readingOut = false
  /** What the server remembers here, for one request to continue. */
  held: HeldResponse | undefined
  /** Bytes that went out in pieces, so a late pong is not taken for one of the next request. */
  private sentInPieces = 0
  private readonly socket: WebSocket
  private closed = false
  private lastHeard = Date.now()
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private onFrame: ((text: string) => void) | null = null
  private onEnd: ((error: Error) => void) | null = null

  constructor(
    url: string,
    headers: Record<string, string>,
    /** The endpoint and login the handshake authenticated. */
    readonly identity: string,
    private readonly silenceLimitMs: number,
    onHandshakeHeaders?: (headers: Record<string, unknown>) => void,
  ) {
    this.socket = new WebSocket(url, {
      headers,
      // Compressed frames (permessage-deflate). Each request carries the
      // whole conversation: on a GPT-6 Luna turn the socket sent 65% fewer
      // bytes, with the same cache reads (2026-12-17). A server that declines
      // leaves the frames as they were.
      perMessageDeflate: true,
      handshakeTimeout: CONNECT_TIMEOUT_MS,
    })
    // Only a newly opened socket's upgrade belongs to this turn. Reusing a
    // socket on a later turn must not replay the old handshake's state.
    if (onHandshakeHeaders) this.socket.once('upgrade', response => onHandshakeHeaders(response.headers))
    this.ready = new Promise<void>((resolve, reject) => {
      this.socket.once('open', () => resolve())
      this.socket.once('unexpected-response', (req, res) => {
        res?.resume?.()
        req?.destroy?.()
        reject(new CodexWebSocketUnavailable(`websocket handshake answered HTTP ${res?.statusCode}`, res?.statusCode))
      })
      this.socket.once('error', error => reject(new CodexWebSocketUnavailable(`websocket handshake failed: ${error.message}`)))
    })
    // A rejected handshake is reported by `start`; never as an unhandled rejection.
    this.ready.catch(() => {})
    const heard = (): void => {
      this.lastHeard = Date.now()
    }
    this.socket.on('ping', heard)
    this.socket.on('pong', heard)
    this.socket.on('message', data => {
      heard()
      this.onFrame?.(data.toString())
    })
    this.socket.on('close', (code, reason) => {
      this.closed = true
      const closeReason = reason.toString('utf8').replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 200)
      this.onEnd?.(Object.assign(
        connectionReset(`websocket closed before the response completed (code ${code}${closeReason ? `: ${closeReason}` : '; no close reason received'})`),
        { closeCode: code, closeReason },
      ))
    })
    this.socket.on('error', error => this.onEnd?.(connectionReset(`websocket error: ${error.message}`)))
  }

  get usable(): boolean {
    return !this.closed
      && this.socket.readyState !== WebSocket.CLOSING
      && this.socket.readyState !== WebSocket.CLOSED
      && Date.now() - this.openedAt < MAX_CONNECTION_AGE_MS
      && Date.now() - this.lastHeard < this.silenceLimitMs
  }

  close(): void {
    this.closed = true
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.socket.terminate()
  }

  /**
   * Has the system drop what it still holds of a request before the close. A
   * normal close sends all of it first: after Escape the rest of a long
   * conversation went on next to the request that followed. Node offers this
   * for a socket without TLS only, so it is asked of the handle below; where
   * there is none, the close is the normal one.
   */
  private dropUnsent(): void {
    type Handle = { _parent?: Handle; reset?: (closed: () => void) => number }
    const handle = (this.socket as unknown as { _socket?: { _handle?: Handle } })._socket?._handle
    try {
      (handle?._parent ?? handle)?.reset?.(() => {})
    } catch {
      // The normal close follows.
    }
  }

  /**
   * A long request goes out in pieces, the next one when the server has the
   * ones before. OpenAI pings every 20 seconds and closes a connection whose
   * reply takes more than 90 (1011 "keepalive ping timeout", 2026-12-31). The
   * reply waits for all that was handed over before it: behind one frame with a
   * whole conversation it came too late on a slow line, on every new try too.
   * How much is out only the server can say, by its reply to a ping after each
   * piece: Windows calls everything sent at once. Returns what ends the sending.
   */
  private sendInPieces(message: Buffer, activity: RequestActivity | undefined, onError: (error?: Error) => void): () => void {
    const before = this.sentInPieces, startedAt = performance.now()
    let sent = 0, arrived = 0, allowed = UNDER_WAY_BYTES
    const goOn = (): void => {
      while (sent < message.length && sent - arrived < allowed && this.socket.readyState === WebSocket.OPEN) {
        const piece = message.subarray(sent, sent + PIECE_BYTES)
        sent += piece.length
        this.sentInPieces += piece.length
        this.socket.send(piece, { binary: false, fin: sent === message.length }, onError)
        this.socket.ping(String(this.sentInPieces))
      }
    }
    const onPong = (reply: Buffer): void => {
      clearTimeout(noPong)
      const upTo = Number(reply.toString()) - before
      if (!(upTo > arrived && upTo <= sent)) return
      activity?.handedOver(upTo - arrived)
      arrived = upTo
      allowed = Math.max(UNDER_WAY_BYTES, UNDER_WAY_MS * arrived / (performance.now() - startedAt))
      goOn()
    }
    const noPong = setTimeout(() => {
      allowed = Infinity
      activity?.sending(message.length, false)
      goOn()
    }, NO_PONG_MS)
    noPong.unref?.()
    activity?.sending(message.length)
    this.socket.on('pong', onPong)
    this.socket.ping(String(before))
    goOn()
    return () => {
      clearTimeout(noPong)
      this.socket.off('pong', onPong)
    }
  }

  /** A connection serving a request keeps the process alive; an idle one must not. */
  private hold(active: boolean): void {
    const raw = (this.socket as unknown as { _socket?: { ref?: () => void; unref?: () => void } })._socket
    if (active) raw?.ref?.()
    else raw?.unref?.()
  }

  /**
   * After Escape, read the rest of the answer and drop it. The connection then
   * serves the next message, and with it the prompt cache: a new one may lead
   * to a server that does not hold this conversation (see above). A message
   * that comes sooner does not wait for this; `CodexResponsesSockets.start`
   * closes the connection and opens another.
   */
  private readOut(unread: string[]): void {
    this.readingOut = true
    this.hold(false)
    const end = (clean: boolean): void => {
      clearTimeout(limit)
      this.readingOut = false
      this.release(clean)
    }
    const limit = setTimeout(() => end(false), READ_OUT_MS)
    limit.unref?.()
    this.onEnd = () => end(false)
    this.onFrame = frame => {
      const event = eventIn(frame)
      if (event && TERMINAL_EVENTS.has(event.type)) end(isCleanEnd(event))
    }
    for (const frame of unread) this.onFrame?.(frame)
  }

  /**
   * The connection is free. Frames of an unfinished response could still
   * arrive and would be read as the next request's: only a clean end keeps it.
   */
  private release(clean: boolean): void {
    this.onFrame = null
    this.onEnd = null
    this.busy = false
    this.hold(false)
    if (!clean) {
      this.close()
    } else if (!this.closed) {
      this.idleTimer = setTimeout(() => this.close(), IDLE_CLOSE_MS)
      this.idleTimer.unref?.()
    }
  }

  /**
   * Send one request and wait for its first event. A wrapped HTTP error as
   * the first event throws, so callers can retry it exactly like the HTTP
   * path's initial request. The rest of the events come from `rest`. With an
   * `activity` the clock that reads it (claude.ts) ends a silent request: the
   * limit here starts before the request is out, and a long conversation can
   * take longer than that to send. `request` is the whole conversation, also
   * when `payload` carries only its new part.
   */
  async start(payload: string, request: Record<string, unknown>, signal?: AbortSignal, activity?: RequestActivity): Promise<CodexSocketResponse> {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.hold(true)
    const following = followAnswer(request)
    const follow = (event: CodexSocketEvent): void => {
      this.held = following(event)
    }
    const frames: string[] = []
    let answered = false
    let failure: Error | null = null
    let wake: (() => void) | null = null
    const notify = (): void => {
      const resume = wake
      wake = null
      resume?.()
    }
    this.onFrame = text => {
      activity?.heard()
      frames.push(text)
      notify()
    }
    this.onEnd = error => {
      failure ??= error
      notify()
    }
    const onAbort = (): void => {
      failure = abortError()
      notify()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    let finished = false
    let stopSending: (() => void) | undefined
    const finish = (clean: boolean): void => {
      if (finished) return
      finished = true
      stopSending?.()
      signal?.removeEventListener('abort', onAbort)
      if (!clean && answered && signal?.aborted && !this.closed) return this.readOut(frames)
      if (!clean && !answered && activity) this.dropUnsent()
      this.release(clean)
    }

    /** Events that were looked at and are still to be handed on. */
    const seen: CodexSocketEvent[] = []
    const next = async (): Promise<CodexSocketEvent | null> => {
      for (;;) {
        if (seen.length) return seen.shift()!
        const text = frames.shift()
        if (text !== undefined) {
          const event = eventIn(text)
          if (event) return event
          continue
        }
        if (failure) throw failure
        await new Promise<void>(resolve => {
          const timer = activity ? undefined : setTimeout(() => {
            failure ??= connectionReset('websocket idle timeout waiting for the next event')
            resolve()
          }, EVENT_TIMEOUT_MS)
          timer?.unref?.()
          wake = () => {
            clearTimeout(timer)
            resolve()
          }
        })
      }
    }

    try {
      // Aborted while the connection was opening: send nothing.
      if (signal?.aborted) throw abortError()
      if (this.closed || this.socket.readyState !== WebSocket.OPEN) throw connectionReset('websocket closed before the request was sent')
      try {
        const message = Buffer.from(payload)
        const onError = (error?: Error): void => {
          if (error) this.onEnd?.(connectionReset(`websocket send failed: ${error.message}`))
        }
        // Bun's own WebSocket would send each piece as a message of its own.
        if (message.length > UNDER_WAY_BYTES && typeof Bun === 'undefined') {
          stopSending = this.sendInPieces(message, activity, onError)
        } else {
          activity?.sending(message.length, false)
          const wire = (this.socket as unknown as { _socket?: { bytesWritten?: number } })._socket
          const before = wire?.bytesWritten ?? 0
          this.socket.send(payload, error => {
            onError(error)
            if (!error) activity?.sizeOnTheWire((wire?.bytesWritten ?? 0) - before)
          })
        }
      } catch (error) {
        throw connectionReset(`websocket send failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      // The plan's limits and headers (`codex.*`) come ahead of the answer.
      // Whether the server took the request shows in the event after them.
      const opening: CodexSocketEvent[] = []
      do {
        const event = await next()
        if (!event) throw connectionReset('websocket ended before any event')
        opening.push(event)
      } while (opening.at(-1)!.type.startsWith('codex.'))
      answered = true
      const reply = opening.at(-1)!
      if (reply.type === 'error') {
        const code = (reply as { error?: { code?: string } }).error?.code
        // The connection reached its 60-minute limit (or lost the previous
        // response): a fresh connection serves the same request.
        if (code === 'websocket_connection_limit_reached' || code === 'previous_response_not_found') {
          throw connectionReset(`websocket ${code}`)
        }
        const httpError = wrappedHttpError(reply)
        if (httpError) throw httpError
      }
      seen.push(...opening)
      const first = seen.shift()!
      follow(first)
      if (TERMINAL_EVENTS.has(first.type)) {
        // A one-event response (an error the loop reports itself). The
        // server is done with it, but the socket saw a failure: retire it.
        finish(isCleanEnd(first))
        return { first, rest: eventsOf((async function* () {})(), () => {}), connection: this.id }
      }
      const events = (async function* (): AsyncGenerator<CodexSocketEvent> {
        let clean = false
        try {
          for (;;) {
            const event = await next()
            if (!event) return
            const httpError = wrappedHttpError(event)
            if (httpError) throw httpError
            // Decided before the yield: the reader usually stops at the
            // terminal event, and that must not retire a finished socket.
            const terminal = TERMINAL_EVENTS.has(event.type)
            clean = terminal && isCleanEnd(event)
            follow(event)
            yield event
            if (terminal) return
          }
        } finally {
          finish(clean)
        }
      })()
      return { first, rest: eventsOf(events, () => finish(false)), connection: this.id }
    } catch (error) {
      finish(false)
      throw error
    }
  }
}

/** One kept connection per conversation (cache key), as codex-rs keeps one per session. */
export class CodexResponsesSockets {
  private readonly sockets = new Map<string, ResponsesSocket>()
  private disabledUntil = 0
  private failedContinuations = 0

  constructor(private readonly silenceLimitMs = SILENCE_LIMIT_MS) {}

  /** Whether requests may carry only the new part; TAU_CODEX_CONTINUE=0 always sends the whole conversation. */
  private get continues(): boolean {
    return process.env.TAU_CODEX_CONTINUE !== '0' && this.failedContinuations < MAX_FAILED_CONTINUATIONS
  }

  /** False while a refused handshake keeps this transport switched off. */
  get available(): boolean {
    return Date.now() >= this.disabledUntil
  }

  /**
   * Start a request on the conversation's connection, opening it when
   * needed. Throws CodexWebSocketUnavailable when the request should go over
   * HTTP instead: the handshake failed, or the connection is busy with
   * another request of the same conversation. An answer that Escape cut short
   * is no such request: its connection gives way.
   */
  async start(
    url: string,
    headers: Record<string, string>,
    body: Record<string, unknown>,
    key: string,
    signal?: AbortSignal,
    onHandshakeHeaders?: (headers: Record<string, unknown>) => void,
    activity?: RequestActivity,
  ): Promise<CodexSocketResponse> {
    if (signal?.aborted) throw abortError()
    let socket = this.sockets.get(key)
    if (socket?.readingOut) {
      socket.close()
      this.sockets.delete(key)
      socket = undefined
    }
    if (socket?.busy) throw new CodexWebSocketUnavailable('websocket busy with another request of this conversation')
    // A connection stays authenticated as its handshake was: after a token
    // refresh or a new login, the request needs a new connection.
    const identity = JSON.stringify([url, headers.Authorization ?? '', headers['ChatGPT-Account-ID'] ?? ''])
    const reused = !!socket?.usable && socket.identity === identity
    if (!socket || !reused) {
      socket?.close()
      const handshake: Record<string, string> = { ...headers, 'OpenAI-Beta': OPENAI_BETA }
      delete handshake['Content-Type']
      delete handshake['Accept']
      socket = new ResponsesSocket(url.replace(/^http/i, 'ws'), handshake, identity, this.silenceLimitMs, onHandshakeHeaders)
      this.sockets.delete(key)
      this.sockets.set(key, socket)
      this.evictOldest(key)
    } else {
      // Most recently used last.
      this.sockets.delete(key)
      this.sockets.set(key, socket)
    }
    socket.busy = true
    try {
      await socket.ready
    } catch (error) {
      socket.busy = false
      socket.close()
      this.sockets.delete(key)
      if (error instanceof CodexWebSocketUnavailable) {
        // A server that refuses the upgrade will keep refusing it; anything
        // else (network, auth, overload) gets another try in a minute.
        const refused = error.status === 400 || error.status === 404 || error.status === 426
        this.disabledUntil = Date.now() + (refused ? 24 * 60 * 60_000 : 60_000)
      }
      throw error
    }
    const request = { type: 'response.create', ...body, include: Array.isArray(body.include) ? body.include : [] }
    const newPart = this.continues ? newPartOf(request, socket.held) : undefined
    socket.held = undefined
    try {
      const response = await socket.start(JSON.stringify(newPart ?? request), request, signal, activity)
      if (newPart) this.failedContinuations = 0
      return { ...response, continued: !!newPart }
    } catch (error) {
      if (!socket.usable) this.sockets.delete(key)
      // A kept connection the server dropped while idle fails before any
      // event: open a fresh one now instead of waiting out a retry backoff.
      // A new connection holds no response, so the whole conversation goes.
      const lost = (error as { code?: string })?.code === 'ECONNRESET'
      const refused = !!newPart && mayPassWhole(error)
      if (reused && (lost || refused) && !signal?.aborted) {
        if (newPart) this.failedContinuations++
        return this.start(url, headers, body, key, signal, onHandshakeHeaders, activity)
      }
      throw error
    }
  }

  closeAll(): void {
    for (const socket of this.sockets.values()) socket.close()
    this.sockets.clear()
  }

  private evictOldest(keep: string): void {
    for (const [key, socket] of this.sockets) {
      if (this.sockets.size <= MAX_CONNECTIONS) break
      if (key === keep || socket.busy) continue
      socket.close()
      this.sockets.delete(key)
    }
  }
}
