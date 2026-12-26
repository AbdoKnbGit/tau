/**
 * Which tool call a streamed Chat Completions fragment belongs to.
 *
 * `index` numbers the calls of a turn, and a call's id and name come with its
 * first fragment only. Some servers number every call 0, or leave the index
 * out: the arguments of a second call were then added to the first one's, and
 * neither ran. Under a number in use, a fragment starts another call only when
 * the call so far is finished and the fragment names a tool and brings an id
 * or arguments of its own. Any other stream keeps the server's numbers.
 */

type Fragment = {
  index?: number | null
  id?: string | null
  function?: { name?: string | null; arguments?: unknown }
}

type Call = {
  slot: number
  id?: string
  name: string
  args: string
  /** The arguments end like an object, so they are worth parsing. */
  mayBeWhole: boolean
}

function isObject(json: string): boolean {
  try {
    const value: unknown = JSON.parse(json)
    return typeof value === 'object' && value !== null
  } catch {
    return false
  }
}

export class ToolCallSlots {
  private readonly calls = new Map<number, Call[]>()
  private extra = 0
  /** This server gives one call several ids, so a new id says nothing. */
  private idsVary = false

  /** The number to collect this fragment under: its index, or a free one. */
  slotOf(fragment: Fragment): number {
    const index = fragment.index ?? 0
    const id = fragment.id || undefined
    const args = fragment.function?.arguments
    const calls = this.calls.get(index) ?? []
    let call = calls.find(known => id !== undefined && known.id === id) ?? calls.at(-1)
    if (!call || this.startsAnother(call, fragment)) {
      call = { slot: call ? --this.extra : index, name: '', args: '', mayBeWhole: false }
      this.calls.set(index, [...calls, call])
    } else if (id !== undefined && call.id !== undefined && call.id !== id) {
      this.idsVary = true
    }
    if (id !== undefined) call.id = id
    if (fragment.function?.name) call.name = fragment.function.name
    if (typeof args === 'string' && args.length > 0) {
      call.args += args
      if (/\S/.test(args)) call.mayBeWhole = /[}\]]\s*$/.test(args)
    }
    return call.slot
  }

  private startsAnother(call: Call, { id, function: fn }: Fragment): boolean {
    if (!fn?.name || !call.name || (id && id === call.id)) return false
    const ownId = Boolean(id) && !this.idsVary
    // A call without arguments, then one of another tool.
    if (call.args === '') return ownId && fn.name !== call.name
    const args = typeof fn.arguments === 'string' ? fn.arguments : ''
    // The same call sent again as a whole is no second one.
    if (!id && fn.name === call.name && args === call.args) return false
    return (ownId || /^\s*\{/.test(args)) && call.mayBeWhole && isObject(call.args)
  }
}
