import { describe, expect, it, mock } from "bun:test"
import { runtimeDispatch } from "../../../../helpers/runtime-dispatch.js"
import { discardIfTransientForeground } from "../../../../../src/tui/hooks/foreground/background-foreground.js"
import { createDraftCache } from "../../../../../src/tui/components/composer/create-draft-cache.js"
import { createForegroundSwitcher } from "../../../../../src/tui/hooks/foreground/create-foreground-switcher.js"
import type { ForegroundTarget } from "../../../../../src/tui/hooks/state/shell-state.js"

describe("background foreground policy", () => {
  it("ignores a removed pending key and switches existing local pending rows without durable selection", async () => {
    const setForegroundId = mock(() => {})
    const setForegroundTarget = mock((_value: ForegroundTarget | undefined) => {})
    const switchForeground = createForegroundSwitcher({
      signals: { setForegroundId, setForegroundTarget },
      sessions: () => [],
      tabs: () => [{ kind: "pending", id: "local", title: "Opening", isForeground: false, isBusy: false }],
    })
    await switchForeground("removed")
    expect(setForegroundTarget).not.toHaveBeenCalled()
    await switchForeground("local")
    expect(setForegroundTarget).toHaveBeenCalledWith({ kind: "pending", key: "local" })
    expect(setForegroundId).not.toHaveBeenCalled()
  })

  it("keeps the local tab when the foreground is not a transient chat", async () => {
    const closeSessionTab = mock(() => {})

    await discardIfTransientForeground({
      draftCache: createDraftCache(),
      appService: { dispatch: runtimeDispatch({ "session.discard_transient": async () => ({ ok: true, sessionRemoved: true }) }) },
      showToast: mock(() => {}),
      closeSessionTab,
      isTransientSessionTab: () => false,
    }, "chat-with-history")

    expect(closeSessionTab).not.toHaveBeenCalled()
  })

  it("surfaces a toast when the close dispatch fails", async () => {
    const showToast = mock(() => {})

    await discardIfTransientForeground({
      draftCache: createDraftCache(),
      appService: { dispatch: runtimeDispatch({ "session.discard_transient": async () => ({ ok: false, error: "boom" }) }) },
      showToast,
      closeSessionTab: mock(() => {}),
      isTransientSessionTab: () => true,
    }, "startup-chat")

    expect(showToast).toHaveBeenCalledWith({ message: "boom", variant: "error" })
  })
})
