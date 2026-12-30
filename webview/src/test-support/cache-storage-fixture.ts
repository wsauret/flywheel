/** Cache Storage in memory, as the page and the service worker of `origin`
 *  share it. A body is read whole before an entry changes, as a browser does,
 *  so one that breaks off leaves the entry as it was. `silent` makes every
 *  request go unanswered. */
export function memoryCaches(origin: string) {
  const stored = new Map<string, Map<string, { readonly body: ArrayBuffer; readonly headers: Headers }>>()
  const state = { silent: false, refused: false }
  const answer = async <Value>(value: () => Value | Promise<Value>): Promise<Value> => {
    if (state.silent) return new Promise<never>(() => {})
    if (state.refused) throw new DOMException("The operation is insecure.", "SecurityError")
    return value()
  }
  const address = (request: string | { readonly url: string }) => new URL(typeof request === "string" ? request : request.url, origin).href
  return {
    state,
    /** The address and headers of every entry, with its text. */
    entries: (name: string) => [...(stored.get(name) ?? [])].map(([url, { body, headers }]) => ({ path: new URL(url).pathname, headers, text: new TextDecoder().decode(body) })),
    names: () => [...stored.keys()],
    caches: {
      delete: (name: string) => answer(() => stored.delete(name)),
      open: (name: string) => answer(() => {
        const entries = stored.get(name) ?? new Map<string, { readonly body: ArrayBuffer; readonly headers: Headers }>()
        stored.set(name, entries)
        return {
          keys: () => answer(() => [...entries.keys()].map((url) => ({ url }))),
          match: (request: string | { readonly url: string }) => answer(() => {
            const entry = entries.get(address(request))
            return entry && new Response(entry.body.slice(0), { headers: entry.headers })
          }),
          put: (request: string, response: Response) => answer(async () => {
            const body = await response.arrayBuffer()
            entries.set(address(request), { body, headers: response.headers })
          }),
          delete: (request: string | { readonly url: string }) => answer(() => entries.delete(address(request))),
        }
      }),
    },
  }
}

/** Puts `values` in the place of globals until it is disposed. */
export function withGlobals(values: { readonly [name: string]: unknown }): Disposable {
  const previous = Object.keys(values).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const [name, value] of Object.entries(values)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  return {
    [Symbol.dispose]() {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
    },
  }
}
