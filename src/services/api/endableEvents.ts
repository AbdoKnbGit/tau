/**
 * The events of an answer, which `end` can cut short from outside.
 *
 * Ending the request ends them too, but only once the code that makes them
 * looks: a provider's code that is waiting before it asks again, or renewing a
 * login, does not look at once. The reader must not wait for that, so `end`
 * fails the read that is under way, and the rest closes behind it.
 */
export class EndableEvents<T> implements AsyncIterable<T> {
  private ended: { reason: unknown } | undefined
  private failRead: ((reason: unknown) => void) | undefined

  constructor(private readonly events: AsyncIterable<T>) {}

  end(reason: unknown): void {
    this.ended ??= { reason }
    this.failRead?.(this.ended.reason)
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void> {
    const iterator = this.events[Symbol.asyncIterator]()
    let open = true
    try {
      for (;;) {
        const step = await new Promise<IteratorResult<T>>((resolve, reject) => {
          if (this.ended) return reject(this.ended.reason)
          this.failRead = reject
          iterator.next().then(resolve, error => {
            open = false
            reject(error)
          })
        })
        if (step.done) {
          open = false
          return
        }
        yield step.value
      }
    } finally {
      this.failRead = undefined
      if (open) {
        const closed = Promise.resolve(iterator.return?.())
        if (this.ended) void closed.catch(() => {})
        else await closed
      }
    }
  }
}
