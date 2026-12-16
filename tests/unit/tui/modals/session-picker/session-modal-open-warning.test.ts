import { describe, expect, it, mock } from "bun:test"
import { createRoot } from "solid-js"
import type { SessionCatalogError } from "../../../../../src/protocol/runtime/app-service-types.js"
import { createModal, session } from "../../hooks/_session-modal-fixtures.js"

async function openSession(errors: readonly SessionCatalogError[]) {
  return createRoot(async (dispose) => {
    const showToast = mock(() => {})
    const selected = session({ id: "selected" })
    const { hook, modals, activateSession } = createModal({ sessions: [selected], errors, showToast })
    try {
      hook.openSessionsModal()
      modals.input({ name: "return" })
      await Promise.resolve()
      expect(activateSession).toHaveBeenCalledWith(selected)
      expect(modals.stack).toHaveLength(0)
      return showToast
    } finally {
      dispose()
    }
  })
}

describe("useSessionModal open warning", () => {
  it("does not warn about errors for a different chat", async () => {
    const toast = await openSession([{ sessionId: "other", scope: "budget", reason: "bad event" }])
    expect(toast).not.toHaveBeenCalled()
  })

  it("warns once without naming the affected details of the opened chat", async () => {
    const toast = await openSession([
      { sessionId: "selected", scope: "budget", reason: "bad event" },
      { sessionId: "selected", scope: "fork", reason: "bad fork" },
    ])
    expect(toast).toHaveBeenCalledTimes(1)
    expect(toast).toHaveBeenCalledWith({ message: "Some details for this session couldn't be loaded", variant: "warning" })
  })
})
