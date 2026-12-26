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

  it("opens a view from the preview over the previewed chat, and not over a chat that stays in front when the open is refused", async () => {
    for (const ok of [true, false]) await createRoot(async (dispose) => {
      const steps: string[] = []
      const selected = session({ id: "previewed" })
      const { hook, modals } = createModal({ sessions: [selected], activateSession: async ({ id }) => { steps.push(id); return ok ? { ok } : { ok } } })
      try {
        hook.openSessionsModal()
        hook.openFromPreview(selected, () => { steps.push(`view over ${modals.stack.length} modals`) })
        await Bun.sleep(0)
        expect(steps).toEqual(ok ? ["previewed", "view over 0 modals"] : ["previewed"])
      } finally {
        dispose()
      }
    })
  })
})
