import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { createReadRetry } from "../../../../../src/protocol/client/runtime/background-reads.js"

/** Reads workspace metadata without replacing retained state after disposal or a failed read. `failed` hears why a read
 * did not answer, for a value that a surface draws.
 * A lost lane is silent because the next lane reads the workspace again. */
export function createWorkspaceReader(options: {
  readonly connection: Pick<RuntimeConnection, "query">
  readonly isDisposed: () => boolean
  readonly changed: () => void
}) {
  const retries = new Map<string, ReturnType<typeof createReadRetry>>()
  async function refresh<T>(label: string, read: () => Promise<T>, apply: (value: T) => void, failed?: (cause: unknown) => void): Promise<void> {
    if (options.isDisposed()) return
    let retry = retries.get(label)
    if (retry === undefined) {
      retry = createReadRetry(options.connection, label, () => { void refresh(label, read, apply, failed) })
      retries.set(label, retry)
    }
    try {
      const value = await read()
      if (options.isDisposed()) return
      apply(value)
      retry.succeeded()
      options.changed()
    } catch (cause) {
      if (options.isDisposed()) return
      retry.failed(cause)
      if (failed === undefined) return
      failed(cause)
      options.changed()
    }
  }
  return Object.assign(refresh, { dispose() { for (const retry of retries.values()) retry.dispose(); retries.clear() } })
}
