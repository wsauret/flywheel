import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import { createModalStack, type ModalHandle } from "../../../../../../../src/tui/components/modal-stack.js"
import { createSettingsTree } from "../../../../../../../src/tui/hooks/overlays/modals/settings/settings-tree.js"

function createHarness() {
  const modal = createModalStack()
  const tree = createSettingsTree(modal)
  let rootHandle: ModalHandle | undefined
  tree.bindRoot({
    open: () => { rootHandle = modal.replace("settings-root") },
    isOpen: () => rootHandle?.isOpen() ?? false,
  })
  return { modal, tree }
}

describe("settings tree", () => {
  it("keeps the settings root through sibling replacement and child close until clear", () => {
    createRoot((dispose) => {
      try {
        const { modal, tree } = createHarness()
        let siblingClosed = false
        tree.childModal.replace("auth", { onClose: () => { siblingClosed = true } })
        expect(modal.stack.map((entry) => entry.element)).toEqual(["settings-root", "auth"])
        const root = modal.stack[0]

        const child = tree.childModal.replace("profile")
        expect(modal.stack[0]).toBe(root)
        expect(modal.stack.map((entry) => entry.element)).toEqual(["settings-root", "profile"])
        expect(siblingClosed).toBe(true)

        child.close()
        expect(modal.stack.map((entry) => entry.element)).toEqual(["settings-root"])

        tree.childModal.replace("auth")
        tree.childModal.clear()
        expect(modal.stack.length).toBe(0)
      } finally {
        dispose()
      }
    })
  })

  it("replaces a non-tree modal with a fresh root and child", () => {
    createRoot((dispose) => {
      const { modal, tree } = createHarness()
      modal.replace("sessions")

      tree.childModal.replace("auth")

      expect(modal.stack.map((entry) => entry.element)).toEqual(["settings-root", "auth"])
      dispose()
    })
  })
})
