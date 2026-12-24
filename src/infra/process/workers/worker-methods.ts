import { terminateWorker } from "./worker-termination.js"

export type SpawnWorker = (specifier: string | URL, options?: WorkerOptions) => Worker

/** Bun's Worker, whose `ref` and `unref` the DOM lib type that this project compiles against does not declare. */
type BunWorker = Worker & { ref(): void; unref(): void }

/** An object of methods, whose `close` ends it. */
// oxlint-disable-next-line anti-slop/no-unknown-returns -- boundary: a constraint over every method of a hosted object, whose callers get each method's own return type
type Closable<T> = { readonly [K in keyof T]: (...args: never[]) => unknown } & { close(): void }

/** An object whose methods the caller awaits, whatever thread runs them. */
export interface HostedMethods<T extends Closable<T>> {
  /** Runs one method. The calls run one at a time, in the order they were made. */
  call<K extends keyof T & string>(method: K, ...args: Parameters<T[K]>): Promise<ReturnType<T[K]>>
  /** Refuses every later call and closes the object after the calls already made. Never rejects. */
  close(): Promise<void>
}

interface MethodRequest<T extends Closable<T>, Args = Parameters<T[keyof T & string]>> { readonly id: number; readonly method: keyof T & string; readonly args: Args }
type MethodReply = { readonly id: number } & ({ readonly kind: "done"; readonly value: unknown } | { readonly kind: "failed"; readonly message: string })

/** `object` on the thread that calls it. */
export function hostedHere<T extends Closable<T>>(object: T): HostedMethods<T> {
  let closed = false
  return {
    async call(method, ...args) {
      if (closed) throw new Error("a closed object was called")
      return invoke(object, method, args)
    },
    async close() {
      if (closed) return
      closed = true
      try { object.close() } catch { /* The caller is done with the object, as with a Worker that fails to close it. */ }
    },
  }
}

/** The object that `open` opens, on the thread that calls it. The first call
 *  opens it. While `open` throws, each call rejects with its reason, and the
 *  next call opens it again. */
export function openedHere<T extends Closable<T>>(open: () => T): HostedMethods<T> {
  const object = openedOnUse(open)
  return {
    call: async (method, ...args) => invoke(object.use(), method, args),
    async close() {
      try { object.close() } catch { /* The caller is done with the object, as with a Worker that fails to close it. */ }
    },
  }
}

/** The object that the Worker at `specifier` opens from `init` with
 *  `serveMethods`. The first call starts the Worker. A Worker that fails or
 *  ends fails each call it holds, and the next call starts a new one within
 *  the budget of `spawn`. A failed call rejects with the message of its error. */
export function hostedOnWorker<T extends Closable<T>>(input: { readonly name: string; readonly specifier: string; readonly init: unknown; readonly spawn: SpawnWorker }): HostedMethods<T> {
  interface Live { readonly worker: BunWorker; readonly calls: Map<number, (reply: MethodReply) => void> }
  let current: Live | undefined
  let closing: Promise<void> | undefined
  let nextId = 0
  const terminations = new Set<Promise<void>>()

  const end = (worker: Worker): void => {
    const termination = terminateWorker(worker)
    terminations.add(termination)
    void termination.then(() => terminations.delete(termination))
  }

  const start = (): Live => {
    // SAFETY: every Worker that Bun starts has `ref` and `unref`; only the DOM lib type that this project compiles against omits them.
    // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: Bun's Worker has ref and unref, which the DOM lib type does not declare
    const worker = input.spawn(input.specifier, { name: input.name, smol: true, ref: false }) as BunWorker
    const live: Live = { worker, calls: new Map() }
    const fail = (message: string): void => {
      if (current === live) current = undefined
      for (const [id, settle] of live.calls) settle({ id, kind: "failed", message })
      live.calls.clear()
    }
    worker.addEventListener("message", (event: MessageEvent<MethodReply>) => {
      const settle = live.calls.get(event.data.id)
      live.calls.delete(event.data.id)
      // An idle Worker never keeps the process alive; one that holds a call does.
      if (live.calls.size === 0) worker.unref()
      settle?.(event.data)
    })
    worker.addEventListener("error", (event) => {
      if (current !== live) return
      fail(`the ${input.name} Worker failed: ${event.message || "it reported no cause"}`)
      end(worker)
    })
    worker.addEventListener("close", () => fail(`the ${input.name} Worker ended before it answered`), { once: true })
    worker.postMessage(input.init, [])
    return live
  }

  const request = async (method: keyof T & string, args: readonly unknown[]): Promise<MethodReply> => {
    current ??= start()
    const { worker, calls } = current
    const id = nextId++
    const { promise, resolve } = Promise.withResolvers<MethodReply>()
    calls.set(id, resolve)
    worker.ref()
    worker.postMessage({ id, method, args } satisfies MethodRequest<T, readonly unknown[]>, [])
    return await promise
  }

  return {
    async call<K extends keyof T & string>(method: K, ...args: Parameters<T[K]>): Promise<ReturnType<T[K]>> {
      if (closing) throw new Error(`the ${input.name} Worker is closed`)
      const reply = await request(method, args)
      if (reply.kind === "failed") throw new Error(reply.message)
      // SAFETY: the Worker's `serveMethods` answers with the value of the method that the request names on its `T`.
      // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: the Worker answers each call with the value of the method that it names
      return reply.value as ReturnType<T[K]>
    },
    close() {
      closing ??= (async () => {
        if (current) await request("close", [])
        if (current) end(current.worker)
        current = undefined
        await Promise.all(terminations)
      })()
      return closing
    },
  }
}

/** The Worker's half of `hostedOnWorker`. The first message holds what `open`
 *  needs, and each later message names a method of the object that it opens.
 *  The first call opens it. While `open` throws, each call fails with its
 *  reason and the next call opens it again, so a refused open never ends the
 *  Worker and never spends its budget. */
export function serveMethods<Init, T extends Closable<T>>(open: (init: Init) => T): void {
  globalThis.addEventListener("message", (first: MessageEvent<Init>) => {
    const object = openedOnUse(() => open(first.data))
    globalThis.addEventListener("message", (event: MessageEvent<MethodRequest<T>>) => {
      const { id, method, args } = event.data
      try {
        const value = method === "close" ? object.close() : invoke(object.use(), method, args)
        globalThis.postMessage({ id, kind: "done", value } satisfies MethodReply, [])
      } catch (error) {
        globalThis.postMessage({ id, kind: "failed", message: error instanceof Error ? error.message : String(error) } satisfies MethodReply, [])
      }
    })
  }, { once: true })
}

interface OpenedOnUse<T> { use(): T; close(): void }

/** An object that its first use opens. A use after a refused open opens it
 *  again, and no use opens it after `close`. */
function openedOnUse<T extends Closable<T>>(open: () => T): OpenedOnUse<T> {
  let object: T | undefined
  let closed = false
  return {
    use() {
      if (closed) throw new Error("a closed object was called")
      object ??= open()
      return object
    },
    close() {
      closed = true
      object?.close()
    },
  }
}

function invoke<T extends Closable<T>, K extends keyof T & string>(object: T, method: K, args: Parameters<T[K]>): ReturnType<T[K]> {
  // SAFETY: `K` names a method of `T`, and `args` are its arguments.
  // oxlint-disable-next-line typescript/consistent-type-assertions -- boundary: TypeScript cannot relate the return of a method that a type parameter names to its utility type
  return object[method](...args) as ReturnType<T[K]>
}
