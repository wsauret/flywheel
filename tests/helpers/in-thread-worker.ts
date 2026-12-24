import type { WorkerSelf } from "../../src/infra/process/workers/bun-worker-rpc.js"

/** A Worker whose other end runs on this thread, over `self`. Each message
 *  crosses as a structured clone on a later macrotask, as it does between
 *  threads. Assign it, or a subclass that serves `self`, to `globalThis.Worker`. */
export class InThreadWorker extends EventTarget {
  readonly #inside = new EventTarget()
  readonly #listeners = new Map<(event: MessageEvent) => void, (event: Event) => void>()
  /** The global scope that the code of this Worker is given. */
  readonly self: WorkerSelf = {
    addEventListener: (type, listener) => {
      const adapted = (event: Event) => { if (event instanceof MessageEvent) listener(event) }
      this.#listeners.set(listener, adapted)
      this.#inside.addEventListener(type, adapted)
    },
    removeEventListener: (type, listener) => {
      const adapted = this.#listeners.get(listener)
      if (adapted) this.#inside.removeEventListener(type, adapted)
    },
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: a structured-clone message that a Worker posts
    postMessage: (message: unknown) => { deliver(this, message) },
  }

  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: a structured-clone message that a Worker posts
  postMessage(message: unknown): void {
    deliver(this.#inside, message)
  }

  terminate(): void {
    this.dispatchEvent(new Event("close"))
  }
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: a structured-clone message that a Worker posts
function deliver(target: EventTarget, message: unknown): void {
  const data: unknown = structuredClone(message)
  setTimeout(() => { target.dispatchEvent(new MessageEvent("message", { data })) }, 0)
}
