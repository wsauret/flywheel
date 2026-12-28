import { describe, expect, test, mock } from "bun:test"
import { createRoot } from "solid-js"
import { createModalStack, createOverlayLayers, createProjectLayers } from "../../../../src/tui/components/modal-stack.js"

describe("modals stack", () => {
  test("explicit dismissal removes only the top nested entry", () => {
    createRoot((dispose) => {
      const stack = createModalStack()
      const firstClose = mock(() => {})
      const secondClose = mock(() => {})
      const first = stack.push("first", { onClose: firstClose })
      const second = stack.push("second", { onClose: secondClose })
      expect(first.isOpen()).toBe(true)
      expect(first.isTop()).toBe(false)
      expect(second.isTop()).toBe(true)

      expect(stack.dismiss()).toBe(true)
      expect(stack.stack.length).toBe(1)
      expect(secondClose).toHaveBeenCalledTimes(1)
      expect(firstClose).not.toHaveBeenCalled()
      expect(second.isOpen()).toBe(false)
      expect(first.isTop()).toBe(true)
      stack.pop()
      expect(firstClose).toHaveBeenCalledTimes(1)
      expect(first.isOpen()).toBe(false)
      expect(first.isTop()).toBe(false)
      dispose()
    })
  })

  test("replacement closes its predecessor and leaves the stale handle inert", () => {
    createRoot((dispose) => {
      const stack = createModalStack()
      const onClose = mock(() => {})
      const stale = stack.replace("content-a", { onClose })
      stack.replace("content-b")
      expect(onClose).toHaveBeenCalledTimes(1)
      expect(stale.close()).toBe(false)
      expect(stale.isOpen()).toBe(false)
      expect(stack.stack.length).toBe(1)
      expect(stack.stack[0]?.element).toBe("content-b")
      dispose()
    })
  })

  test("a reentrant close callback runs once and repeated close is a no-op", () => {
    createRoot((dispose) => {
      const stack = createModalStack()
      let closes = 0
      const handle = stack.replace("content", {
        onClose: () => {
          closes += 1
          handle.close()
        },
      })

      expect(handle.close()).toBe(true)
      expect(handle.close()).toBe(false)
      expect(closes).toBe(1)
      expect(stack.stack.length).toBe(0)
      dispose()
    })
  })
})

describe("overlay layers", () => {
  test("routes input to the highest layer and falls back after it closes", () => {
    createRoot((dispose) => {
      const overlays = createOverlayLayers()
      const viewerKey = mock(() => {})
      const viewerPaste = mock(() => {})
      const dialogKey = mock(() => {})
      const dialogPaste = mock(() => {})
      overlays.viewer.replace("viewer", { onKey: viewerKey, onPaste: viewerPaste })
      overlays.dialog.replace("dialog", { onKey: dialogKey, onPaste: dialogPaste })

      expect(overlays.input({ name: "a" })).toBe(true)
      expect(overlays.paste("dialog text")).toBe(true)
      expect(dialogKey).toHaveBeenCalledTimes(1)
      expect(dialogPaste).toHaveBeenCalledTimes(1)
      expect(viewerKey).not.toHaveBeenCalled()
      expect(viewerPaste).not.toHaveBeenCalled()

      overlays.dialog.pop()
      expect(overlays.input({ name: "b" })).toBe(true)
      expect(overlays.paste("viewer text")).toBe(true)
      expect(viewerKey).toHaveBeenCalledTimes(1)
      expect(viewerPaste).toHaveBeenCalledTimes(1)
      dispose()
    })
  })

  test("a handlerless highest layer consumes input without falling through", () => {
    createRoot((dispose) => {
      const overlays = createOverlayLayers()
      const viewerKey = mock(() => {})
      const viewerPaste = mock(() => {})
      overlays.viewer.replace("viewer", { onKey: viewerKey, onPaste: viewerPaste })
      overlays.dialog.replace("model-like dialog")

      expect(overlays.input({ name: "escape" })).toBe(true)
      expect(overlays.paste("ignored")).toBe(true)
      expect(viewerKey).not.toHaveBeenCalled()
      expect(viewerPaste).not.toHaveBeenCalled()

      overlays.clear()
      overlays.viewer.replace("handlerless viewer")
      expect(overlays.input({ name: "escape" })).toBe(true)
      expect(overlays.paste("ignored by viewer")).toBe(true)

      overlays.clear()
      expect(overlays.input({ name: "escape" })).toBe(false)
      expect(overlays.paste("unhandled")).toBe(false)
      dispose()
    })
  })

  test("viewer push and replace clear dialogs while preserving viewer history semantics", () => {
    createRoot((dispose) => {
      const overlays = createOverlayLayers()
      const firstDialogClose = mock(() => {})
      const secondDialogClose = mock(() => {})
      overlays.dialog.replace("first dialog", { onClose: firstDialogClose })
      overlays.viewer.push("first viewer")

      expect(firstDialogClose).toHaveBeenCalledTimes(1)
      expect(overlays.dialog.stack).toHaveLength(0)
      expect(overlays.viewer.stack.map((entry) => entry.element)).toEqual(["first viewer"])

      overlays.dialog.replace("second dialog", { onClose: secondDialogClose })
      overlays.viewer.push("second viewer")
      expect(secondDialogClose).toHaveBeenCalledTimes(1)
      expect(overlays.viewer.stack.map((entry) => entry.element)).toEqual(["first viewer", "second viewer"])

      overlays.dialog.replace("third dialog")
      overlays.viewer.replace("replacement viewer")
      expect(overlays.dialog.stack).toHaveLength(0)
      expect(overlays.viewer.stack.map((entry) => entry.element)).toEqual(["replacement viewer"])
      dispose()
    })
  })

  test("distinguishes the active viewer from the focused viewer", () => {
    createRoot((dispose) => {
      const overlays = createOverlayLayers()
      const viewer = () => "first viewer"
      const first = overlays.viewer.push(viewer)
      const second = overlays.viewer.push("second viewer")

      expect(first.isActive()).toBe(false)
      expect(first.isFocused()).toBe(false)
      expect(second.isActive()).toBe(true)
      expect(second.isFocused()).toBe(true)

      overlays.dialog.push("model dialog")
      expect(second.isActive()).toBe(true)
      expect(second.isFocused()).toBe(false)
      overlays.dialog.pop()

      expect(second.isFocused()).toBe(true)
      second.close()
      expect(first.isActive()).toBe(true)
      expect(first.isFocused()).toBe(true)
      expect(overlays.viewer.stack.at(-1)?.element).toBe(viewer)
      dispose()
    })
  })

  test("clear closes dialogs before viewers exactly once and leaves stale handles inert", () => {
    createRoot((dispose) => {
      const overlays = createOverlayLayers()
      const order: string[] = []
      expect(overlays.isOpen()).toBe(false)
      const staleDialog = overlays.dialog.replace("dialog", { onClose: () => order.push("dialog") })
      const currentDialog = overlays.dialog.replace("replacement dialog", { onClose: () => order.push("replacement dialog") })

      expect(overlays.isOpen()).toBe(true)
      expect(staleDialog.close()).toBe(false)
      expect(currentDialog.isOpen()).toBe(true)
      const staleViewer = overlays.viewer.replace("viewer", { onClose: () => order.push("viewer") })
      expect(overlays.isOpen()).toBe(true)
      const currentViewer = overlays.viewer.replace("replacement viewer", { onClose: () => order.push("replacement viewer") })
      overlays.dialog.replace("top dialog", { onClose: () => order.push("top dialog") })

      expect(staleViewer.close()).toBe(false)
      expect(currentViewer.isOpen()).toBe(true)
      overlays.clear()
      expect(overlays.isOpen()).toBe(false)
      overlays.clear()

      expect(order).toEqual(["dialog", "replacement dialog", "viewer", "top dialog", "replacement viewer"])
      expect(currentDialog.close()).toBe(false)
      expect(currentViewer.close()).toBe(false)
      dispose()
    })
  })

  test("names the route of the topmost modal that has one, a dialog before a viewer", () => {
    createRoot((dispose) => {
      const overlays = createOverlayLayers()
      expect(overlays.route()).toEqual({ kind: "none" })
      overlays.viewer.push("child", { route: { kind: "child", sessionId: "child-1" } })
      expect(overlays.route()).toEqual({ kind: "child", sessionId: "child-1" })
      overlays.dialog.push("sessions", { route: { kind: "sessions" } })
      // oxlint-disable-next-line unicorn/prefer-single-call -- the overlay layer takes one dialog per call, not Array#push arguments
      overlays.dialog.push("confirm")
      expect(overlays.route()).toEqual({ kind: "sessions" })
      overlays.dialog.clear()
      expect(overlays.route()).toEqual({ kind: "child", sessionId: "child-1" })
      dispose()
    })
  })
})

describe("one project's access to the terminal's dialogs", () => {
  test("a project behind sees no dialog, changes none, and closes a late one at once", () => {
    createRoot((dispose) => {
      const terminal = createOverlayLayers()
      let front = "left"
      const left = createProjectLayers(terminal, () => front === "left")
      const right = createProjectLayers(terminal, () => front === "right")
      const onKey = mock(() => {})
      const handle = left.dialog.replace("settings", { onKey, route: { kind: "theme" } })
      expect([left.isOpen(), right.isOpen()]).toEqual([true, false])
      expect(right.route()).toEqual({ kind: "none" })

      const lateClose = mock(() => {})
      const late = right.dialog.push("late", { onClose: lateClose })
      expect(lateClose).toHaveBeenCalledTimes(1)
      expect(late.isOpen()).toBe(false)
      right.clear()
      expect(right.dialog.dismiss()).toBe(false)
      expect(right.input({ name: "x" })).toBe(false)
      expect(handle.isOpen()).toBe(true)
      expect(onKey).not.toHaveBeenCalled()

      front = "right"
      expect(left.isOpen()).toBe(false)
      dispose()
    })
  })
})
