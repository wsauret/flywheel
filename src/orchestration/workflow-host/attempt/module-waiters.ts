import type { ModuleRuntimes } from "../../../infra/definitions/modules/module-runtime.js"

/** The callers that wait for the module runtimes of an agent that has not assembled them yet, by its conversation. */
export function createModuleWaiters() {
  const waiting = new Map<string, Set<(modules: ModuleRuntimes | undefined) => void>>()
  return {
    /** Answers every waiting caller. Undefined says that the agent ended without its runtimes. */
    settle(conversationId: string, modules: ModuleRuntimes | undefined): void {
      for (const resolve of waiting.get(conversationId) ?? []) resolve(modules)
    },
    /** Waits for `settle`, and answers undefined when `signal` aborts. */
    async wait(conversationId: string, signal: AbortSignal): Promise<ModuleRuntimes | undefined> {
      const ready = Promise.withResolvers<ModuleRuntimes | undefined>()
      const waiters = waiting.get(conversationId) ?? new Set()
      waiting.set(conversationId, waiters)
      waiters.add(ready.resolve)
      const cancel = (): void => { ready.resolve(undefined) }
      signal.addEventListener("abort", cancel, { once: true })
      try { return await ready.promise } finally {
        signal.removeEventListener("abort", cancel)
        waiters.delete(ready.resolve)
        if (waiters.size === 0) waiting.delete(conversationId)
      }
    },
  }
}