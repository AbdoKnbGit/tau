/**
 * What a model request is doing while no event of its answer arrives.
 *
 * claude.ts gives a request up after five silent minutes. That clock saw
 * events only, so it also took for silence the time spent sending the request,
 * and bytes that make no event: keep-alive lines, the pieces of a long tool
 * call. Every request carries the whole conversation, several megabytes in a
 * long one with pictures. On a line that a download kept busy, sending it took
 * longer than the five minutes, and one provider after the other was given up
 * on with "no chunks received" while the request was still on its way
 * (2026-12-29: 3.4 MB, during a Docker build).
 *
 * The transports report here, and the clock asks here how long to wait. What is
 * sent stays the same. A transport that reports nothing keeps the plain five
 * minutes.
 */

/** The slowest line a request is given time for, where its progress cannot be seen. */
const SLOWEST_LINE_BYTES_PER_SECOND = 8_000
/** Keep-alive lines alone keep a request waiting for this many times the limit. */
const KEEP_ALIVE_LIMITS = 3
/** The body goes to the system in pieces of this size, so a slow line shows its progress. */
const PIECE_BYTES = 64 * 1024
/**
 * How long Node waits for an answer to begin. Providers whose answer is awaited
 * before the clock runs (Command Code, AgentRouter) keep it, without the sending.
 */
export const ANSWER_LIMIT_MS = 300_000
/** Sending may take this long before the user hears about it. */
export const SLOW_SENDING_MS = 60_000
/** A provider that has the whole request on a WebSocket shows it within this time. */
const RECEIPT_MS = 10_000

export class RequestActivity {
  private bytes = 0
  private bytesOut = 0
  private seesPieces = true
  /** When the last request of this turn step began to go out. */
  private sendingSince: number | undefined
  private answerBegan = false
  /** Time that went into sending, up to the last piece. */
  private sentForMs = 0
  /** The last sign of life, and the last one that was more than a keep-alive. */
  private lastSign = performance.now()
  private lastData = this.lastSign

  // ── The transport reports ──

  /**
   * A request of this size starts to go out, and `handedOver` follows for every
   * piece. A WebSocket hands a short message over in one go, and Windows calls
   * all of it sent at once (1.1 MB after 0.1 s; it needed 11.5 s to get out).
   * There the size stands for the time (`seesPieces` false).
   */
  sending(bytes: number, seesPieces = true): void {
    this.bytes = bytes
    this.bytesOut = 0
    this.seesPieces = seesPieces
    this.answerBegan = false
    this.event()
    this.sendingSince = this.lastSign
  }

  /** The request turned out to be this long on the wire: it is sent compressed. */
  sizeOnTheWire(bytes: number): void {
    if (bytes > 0) this.bytes = bytes
  }

  /** The system took this many more bytes of the request. */
  handedOver(bytes: number): void {
    this.bytesOut += bytes
    this.sentForMs += performance.now() - this.lastSign
    this.event()
  }

  /** The provider's response began, so it has the request. */
  accepted(): void {
    this.bytesOut = this.bytes
    this.event()
  }

  /** Bytes of the answer arrived, whether or not an event follows from them. */
  heard(bytes?: Uint8Array): void {
    this.answerBegan = true
    if (bytes && isKeepAlive(bytes)) this.lastSign = performance.now()
    else this.event()
  }

  // ── The clock asks ──

  /** Something happened that is no silence; an event of the answer, above all. */
  event(): void {
    this.lastSign = this.lastData = performance.now()
  }

  /** How long the request may go on as it is before it counts as silent. */
  msLeft(limitMs: number): number {
    const now = performance.now()
    if (this.sendingSince !== undefined && !this.seesPieces && !this.answerBegan) {
      return this.sendingSince + this.slowestSendingMs() + limitMs - now
    }
    return Math.min(this.lastSign + limitMs, this.lastData + limitMs * KEEP_ALIVE_LIMITS) - now
  }

  /** Time spent on sending so far. A limit that several attempts share is for waiting, and leaves it out. */
  sendingMs(): number {
    return this.sentForMs + (this.stillSending() ? performance.now() - this.lastSign : 0)
  }

  /** Whether the request is still going out: nobody has read it yet, and nothing was paid for. */
  stillSending(): boolean {
    if (this.sendingSince === undefined || this.answerBegan) return false
    return this.seesPieces
      ? this.bytesOut < this.bytes
      : performance.now() - this.sendingSince > RECEIPT_MS
  }

  /** What to tell the user when the request takes long to get out. */
  slowSending(): string | undefined {
    if (!this.stillSending() || performance.now() - this.sendingSince! < SLOW_SENDING_MS) return undefined
    if (this.seesPieces) {
      return `Still sending this chat (${inBytes(this.bytesOut)} of ${inBytes(this.bytes)}): your internet line is slow or busy`
    }
    return this.slowestSendingMs() >= SLOW_SENDING_MS
      ? `No answer yet. This chat is ${inBytes(this.bytes)}, and a slow or busy internet line needs minutes to send it`
      : undefined
  }

  /** Why the clock ends the request, for the user; undefined when the transport reported nothing. */
  explain(provider: string, limitMs: number): string | undefined {
    const now = performance.now()
    const tryAgain = 'Type "continue" to try again, or pick another model with /model.'
    if (this.answerBegan) {
      return now - this.lastSign < limitMs
        ? `${provider} kept the connection open but sent nothing more for ${inTime(now - this.lastData)}. ${tryAgain}`
        : `${provider} stopped in the middle of its answer: nothing more came for ${inTime(now - this.lastData)}. Type "continue" to go on.`
    }
    if (this.sendingSince === undefined) return undefined
    const waited = inTime(now - this.sendingSince)
    if (this.seesPieces) {
      return this.bytesOut < this.bytes
        ? `This chat could not be sent: after ${waited} only ${inBytes(this.bytesOut)} of ${inBytes(this.bytes)} were out, because your internet line is slow or busy. When downloads have ended, type "continue".`
        : `${provider} did not answer: the whole request went out, then nothing came back for ${inTime(now - this.lastData)}. ${tryAgain}`
    }
    return this.slowestSendingMs() >= SLOW_SENDING_MS
      ? `${provider} did not answer in ${waited}. This chat is ${inBytes(this.bytes)}, so a slow or busy internet line may still be sending it. When downloads have ended, type "continue".`
      : `${provider} did not answer in ${waited}. ${tryAgain}`
  }

  private slowestSendingMs(): number {
    return (this.bytes / SLOWEST_LINE_BYTES_PER_SECOND) * 1000
  }
}

/**
 * Whether Escape ends a request. It does, but for a prompt hook's the provider
 * already has: the hook's time limit comes in the same signal, and the verdict
 * of a slow model may be late.
 */
export function endsOnEscape(querySource: string | undefined, activity: RequestActivity | undefined): boolean {
  return querySource !== 'hook_prompt' || activity?.stillSending() === true
}

/** Nothing but blank and comment lines, which a provider sends to say it is still there. */
function isKeepAlive(bytes: Uint8Array): boolean {
  const first = bytes.find(byte => byte !== 0x0a && byte !== 0x0d && byte !== 0x20)
  if (first !== undefined && first !== 0x3a /* ':' */) return false
  return new TextDecoder().decode(bytes).split('\n').every(line => {
    const text = line.trim()
    return !text || text.startsWith(':')
  })
}

function inBytes(bytes: number): string {
  return bytes < 1_000_000 ? `${Math.round(bytes / 1000)} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`
}

function inTime(ms: number): string {
  const seconds = Math.round(ms / 1000)
  return seconds < 100 ? `${seconds} seconds` : `${Math.round(seconds / 60)} minutes`
}

/** Calls `giveUp` after `limitMs`, or once `msLeft` has nothing left then; returns what ends the watch. */
export function whenDue(limitMs: number, msLeft: () => number, giveUp: () => void): () => void {
  const look = (): void => {
    const ms = msLeft()
    if (ms > 0) timer = setTimeout(look, ms)
    else giveUp()
  }
  let timer = setTimeout(look, limitMs)
  return () => clearTimeout(timer)
}

type FetchDispatcher = {
  dispatch(options: { body?: unknown; [key: string]: unknown }, handler: object): boolean
}

/** The body as it is, in pieces: the next one is asked for once the system took the last. */
async function* inPieces(body: AsyncIterable<Uint8Array>, activity: RequestActivity): AsyncGenerator<Uint8Array> {
  for await (const chunk of body) {
    for (let at = 0; at < chunk.byteLength; at += PIECE_BYTES) {
      const piece = chunk.subarray(at, at + PIECE_BYTES)
      yield piece
      activity.handedOver(piece.byteLength)
    }
  }
}

/**
 * The dispatcher that fetch uses by itself. The library behind it (undici) has
 * another kind of handler since version 8 (Node 26), and a second name for the
 * dispatcher that takes it. Tau may have put version 7 of the npm package in
 * the place of Node's own fetch (utils/mtls.ts), so the handler tells which one
 * is meant, not the version of Node.
 */
function installedDispatcher(handler?: object): FetchDispatcher | undefined {
  const named = (name: number): FetchDispatcher | undefined =>
    (globalThis as unknown as Record<symbol, FetchDispatcher | undefined>)[Symbol.for(`undici.globalDispatcher.${name}`)]
  return handler && 'onRequestStart' in handler ? named(2) ?? named(1) : named(1) ?? named(2)
}

/** What a caller of fetch hands over, with a dispatcher of its own if it has one. */
type ModelRequestInit = RequestInit & { body?: unknown; dispatcher?: FetchDispatcher }

/**
 * `init` with the sending reported and Node's limits lifted: its five minutes
 * for the first answer include the sending, and would end the request behind
 * the clock's back. The dispatcher underneath stays the one it would be, and
 * with it connections, proxies and client certificates (utils/proxy.ts).
 * Undefined outside Node, where the sending cannot be seen.
 */
export function reporting<T extends ModelRequestInit>(
  init: T,
  activity: RequestActivity,
  liftedLimits: { headersTimeout: 0; bodyTimeout?: 0 } = { headersTimeout: 0, bodyTimeout: 0 },
): T | undefined {
  // Node loads its fetch, and with it the dispatcher, on the first use of one of its classes.
  if (process.versions.bun || typeof globalThis.Headers !== 'function') return undefined
  const own = init.dispatcher
  if (typeof (own ?? installedDispatcher())?.dispatch !== 'function' || typeof init.body !== 'string') return undefined
  activity.sending(Buffer.byteLength(init.body))
  return {
    ...init,
    dispatcher: {
      dispatch: (options, handler) => {
        const { body } = options
        const inChunks = !!body && typeof body === 'object' && Symbol.asyncIterator in body
        return (own ?? installedDispatcher(handler)!).dispatch({
          ...options,
          ...(inChunks && { body: inPieces(body as AsyncIterable<Uint8Array>, activity) }),
          ...liftedLimits,
        }, handler)
      },
    } satisfies FetchDispatcher,
  }
}

/** `fetch` for a model request that reports to `activity`; without one, `fetch` as it is. */
export async function trackedFetch(
  url: string,
  init: ModelRequestInit,
  activity: RequestActivity | undefined,
): Promise<Response> {
  const reported = activity && reporting(init, activity)
  if (!reported) return fetch(url, init)
  const response = await fetch(url, reported)
  activity.accepted()
  return response
}
