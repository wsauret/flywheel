/** @jsxImportSource @opentui/solid */

import { beforeEach, describe, expect, it, mock } from "bun:test"
import type { ScrollBoxRenderable } from "@opentui/core"

const copy = mock(async (_text: string) => "clipboard" as const)
// The modals holds no clipboard of its own: the shell injects one, so the test
// injects a fake with the same surface.
const clipboard = { copy, readImage: async () => null }

const { testRender } = await import("../../../../helpers/tui-render.js")
const { createSignal, onCleanup, onMount } = await import("solid-js")
const { createComponent } = await import("solid-js/web")
const { ModalProvider, OverlayHost, OverlayScope, useModal, useOverlay } = await import("../../../../../src/tui/components/modal/modal.js")
const { NavigationProvider, useNavigateUri } = await import("../../../../../src/tui/context/navigation.js")
const { useAttachmentImages } = await import("../../../../../src/tui/context/attachment-images.js")
const { ModalFrame } = await import("../../../../../src/tui/components/modal/modal-frame.js")
const { ReadingView } = await import("../../../../../src/tui/components/modal/reading-view.js")
const { currentHeld } = await import("../../../../helpers/current-held.js")
const { ThemeProvider } = await import("../../../../../src/tui/context/theme.js")
const { ToastProvider } = await import("../../../../../src/tui/context/toast.js")

let modalSize = (): number => 0
let openHarnessModal = (): void => {}
let openHarnessViewer = (): void => {}
let pushHarnessModal = (): void => {}
let popHarnessModal = (): void => {}
let mountedBodies = 0
let disposedBodies = 0
function ViewerBody() {
  mountedBodies++
  onCleanup(() => disposedBodies++)
  return <box height={7}><text>Viewer body</text></box>
}
function DialogBody() {
  return <text>Modal body</text>
}
let reactiveMounts = 0
let reactiveDisposals = 0
let selectReactive = (_index: number): void => {}
// A viewer or dialog body as the shell's openers build one: the builder reads
// the caller's signals while it builds, and the body keeps local UI state.
function ReactiveBody(props: { built: string; label: () => string }) {
  reactiveMounts++
  onCleanup(() => reactiveDisposals++)
  const [selected, setSelected] = createSignal(0)
  selectReactive = setSelected
  return <text>{`built:${props.built} selected:${selected()} label:${props.label()}`}</text>
}
let navigateFromViewer = (_uri: string): void => {}
// A viewer body that follows a link through the navigation context, as a
// transcript link inside a child viewer does.
function LinkBody() {
  const navigate = useNavigateUri()
  navigateFromViewer = (uri) => {
    if (!navigate) throw new Error("no navigation context")
    navigate(uri)
  }
  return <text>Link body</text>
}
let openLinkViewer = (): void => {}
let openReactiveViewer = (_source: () => string): void => {}
let openReactiveDialog = (_source: () => string): void => {}
function Harness(props: { autoOpen: boolean }) {
  const modals = useModal()
  const overlays = useOverlay()
  modalSize = () => modals.stack.length
  const open = () => {
    modals.replace(() => (
      <ModalFrame title="Settings" width={24} onClose={() => modals.clear()}>
        <DialogBody />
      </ModalFrame>
    ))
  }
  openHarnessViewer = () => {
    overlays.viewer.replace(() => (
      <ModalFrame title="Subagent" width={32} onClose={() => overlays.viewer.clear()}>
        <ViewerBody />
      </ModalFrame>
    ))
  }
  openHarnessModal = open
  openLinkViewer = () => { overlays.viewer.push(() => <LinkBody />) }
  openReactiveViewer = (source) => { overlays.viewer.push(() => { const built = source(); return <ReactiveBody built={built} label={source} /> }) }
  openReactiveDialog = (source) => { modals.push(() => { const built = source(); return <ReactiveBody built={built} label={source} /> }) }
  pushHarnessModal = () => { modals.push(() => <ModalFrame title="Models" width={24} onClose={() => modals.pop()}><text>Model picker</text></ModalFrame>) }
  popHarnessModal = () => modals.pop()
  onMount(() => {
    if (props.autoOpen) open()
  })
  return <text>UNDERLYING_MARKER</text>
}

// The shell's layout: the overlay state is above the shell, and the shell
// mounts the overlay host inside its own providers, beside its tree.
function renderModal(options: { autoOpen?: boolean; navigate?: (uri: string) => void } = {}) {
  return testRender(() =>
    createComponent(ToastProvider, {
      get children() {
        return createComponent(ThemeProvider, {
          mode: "dark",
          get children() {
            return createComponent(ModalProvider, {
              get children() {
                return createComponent(NavigationProvider, {
                  value: options.navigate ?? (() => {}),
                  get children() {
                    return [createComponent(Harness, { autoOpen: options.autoOpen ?? true }), createComponent(OverlayHost, { clipboard })]
                  },
                })
              },
            })
          },
        })
      },
    }),
  { width: 40, height: 12 })
}

describe("a failed reread in the frame's border", () => {
  it.each([
    { width: 76, words: " Not updated: The runtime is busy with another read. · ctrl+r retry " },
    { width: 50, words: " Not updated: The runtime i... · ctrl+r retry " },
    { width: 34, words: " The runtim... · ctrl+r retry " },
  ])("keeps the key whole and gives a reason at $width columns", async ({ width, words }) => {
    const reading = { ...currentHeld("rows"), newer: { kind: "failed", cause: new Error("The runtime is\nbusy with another read.") } } as const
    const result = await testRender(() => <ThemeProvider mode="dark"><ModalFrame title="Models" width={width} onClose={() => {}}>
      <ReadingView of={reading} what="the models" retry={{ hotkey: "ctrl+r", run() {} }}>{(value) => <text>{value()}</text>}</ReadingView>
    </ModalFrame></ThemeProvider>, { width, height: 10 })
    try {
      await result.renderOnce()
      const lines = result.captureCharFrame().split("\n")
      expect(lines[0]).toContain(words)
      expect(lines.slice(1).join("\n")).toContain("rows")
    } finally { result.renderer.destroy() }
  })
})

describe("ModalProvider", () => {
  beforeEach(() => copy.mockClear())

  it("clears the dialog on viewer open and keeps the viewer mounted through a dialog push and pop", async () => {
    mountedBodies = 0
    disposedBodies = 0
    const result = await renderModal()
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Modal body")
      openHarnessViewer()
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Viewer body")
      expect(result.captureCharFrame()).not.toContain("Modal body")
      expect(modalSize()).toBe(0)
      pushHarnessModal()
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Model picker")
      expect(result.captureCharFrame()).toContain("Subagent")
      expect(disposedBodies).toBe(0)
      popHarnessModal()
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Viewer body")
      expect(mountedBodies).toBe(1)
    } finally { result.renderer.destroy() }
  })

  it("holds one renderer resize listener however many dialogs and viewers are open, and every backdrop follows a resize", async () => {
    const result = await renderModal({ autoOpen: false })
    try {
      openHarnessViewer()
      pushHarnessModal()
      pushHarnessModal()
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Model picker")
      expect(result.renderer.listenerCount("resize")).toBe(1)
      const title = () => {
        const rows = result.captureCharFrame().split("\n")
        const row = rows.findIndex((line) => line.includes("Models"))
        return { row, column: rows[row]?.indexOf("Models") }
      }
      const before = title()
      result.resize(60, 16)
      await result.renderOnce()
      // The centered dialog moves by half of what the terminal grew.
      expect(title()).toEqual({ row: before.row + 2, column: (before.column ?? 0) + 10 })
    } finally { result.renderer.destroy() }
  })

  it("updates the viewer label without rebuilding the body or losing selection", async () => {
    reactiveMounts = 0
    reactiveDisposals = 0
    const [source, setSource] = createSignal("a")
    const result = await renderModal({ autoOpen: false })
    try {
      openReactiveViewer(source)
      await result.renderOnce()
      selectReactive(2)
      for (const next of ["b", "c", "d"]) {
        setSource(next)
        await result.renderOnce()
      }
      expect(result.captureCharFrame()).toContain("built:a selected:2 label:d")
      expect(reactiveMounts).toBe(1)
      expect(reactiveDisposals).toBe(0)
    } finally { result.renderer.destroy() }
  })

  it("A pushed dialog whose builder reads a signal stays the same mounted node after the signal changes", async () => {
    reactiveMounts = 0
    reactiveDisposals = 0
    const [source, setSource] = createSignal("a")
    const result = await renderModal({ autoOpen: false })
    try {
      openReactiveDialog(source)
      await result.renderOnce()
      selectReactive(1)
      setSource("b")
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("built:a selected:1 label:b")
      expect(reactiveMounts).toBe(1)
      expect(reactiveDisposals).toBe(0)
    } finally { result.renderer.destroy() }
  })

  it("A viewer opened through the overlay host reads the shell's navigation context without a second provider", async () => {
    const navigate = mock((_uri: string) => {})
    const result = await renderModal({ autoOpen: false, navigate })
    try {
      openLinkViewer()
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Link body")
      navigateFromViewer("flywheel://session/child")
      expect(navigate).toHaveBeenCalledWith("flywheel://session/child")
    } finally { result.renderer.destroy() }
  })

  it("keeps a covered dialog mounted and hidden, and gives back its scroll place and its keys", async () => {
    let mountedDialogs = 0
    let disposedDialogs = 0
    let dialogs: ReturnType<typeof useModal> | undefined
    let list: ScrollBoxRenderable | undefined
    let imagesShow = (): boolean => false
    let presses = 0
    // The press opens the child at once, and only then does the renderer focus the list under the press.
    const openChild = () => { presses++; dialogs?.push(() => <ModalFrame title="Models" width={24} onClose={() => dialogs?.pop()}><text>Model picker</text></ModalFrame>) }
    function List() {
      imagesShow = useAttachmentImages().visible
      mountedDialogs++
      onCleanup(() => disposedDialogs++)
      return <scrollbox ref={(box: ScrollBoxRenderable) => { list = box }} height={4}>
        {Array.from({ length: 20 }, (_, index) => <box height={1} flexShrink={0} onMouseDown={openChild}><text>{`Row ${index} end`}</text></box>)}
      </scrollbox>
    }
    function Opener() { dialogs = useModal(); return null }
    const result = await testRender(() => <ToastProvider><ThemeProvider mode="dark"><ModalProvider><Opener /><OverlayHost clipboard={clipboard} /></ModalProvider></ThemeProvider></ToastProvider>, { width: 40, height: 12 })
    try {
      dialogs?.replace(() => <ModalFrame title="Settings" width={30} onClose={() => dialogs?.clear()}><List /></ModalFrame>)
      await result.renderOnce()
      for (let turn = 0; turn < 6; turn++) { await result.mockMouse.scroll(15, 5, "down"); await result.renderOnce() }
      const before = result.captureCharFrame()
      expect(before).toContain("Row 6 end")
      expect(before).not.toContain("Row 0 end")

      await result.mockMouse.click(12, 5)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Model picker")
      expect(result.captureCharFrame()).not.toContain("Row ")
      expect([mountedDialogs, disposedDialogs]).toEqual([1, 0])
      expect(imagesShow()).toBe(false)

      // Neither the wheel, a press, nor a key that the child leaves alone reaches the list under it.
      await result.mockMouse.scroll(12, 5, "down")
      await result.mockMouse.click(12, 5)
      result.mockInput.pressKey("END")
      await result.renderOnce()
      expect(presses).toBe(1)

      dialogs?.pop()
      await result.renderOnce()
      expect(result.captureCharFrame()).toBe(before)
      expect(imagesShow()).toBe(true)
      expect([mountedDialogs, disposedDialogs]).toEqual([1, 0])
      expect(list?.focused).toBe(true)
      dialogs?.clear()
      expect(disposedDialogs).toBe(1)
    } finally { result.renderer.destroy() }
  })

  it("copies and clears text selected inside a modal", async () => {
    const result = await renderModal()

    try {
      await result.renderOnce()
      await result.mockMouse.drag(11, 6, 21, 6)
      await Promise.resolve()

      expect(result.renderer.getSelection()?.getSelectedText() ?? "").toBe("")
      expect(copy).toHaveBeenCalledTimes(1)
      expect(copy.mock.calls[0]?.[0]).toContain("Modal body")
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps the modal open when the press and release both land on the backdrop", async () => {
    const result = await renderModal()

    try {
      await result.renderOnce()
      await result.mockMouse.pressDown(0, 0)
      await result.mockMouse.release(0, 0)
      // Backdrop clicks are inert: dismissal is only escape or the frame's x.
      expect(modalSize()).toBe(1)
    } finally {
      result.renderer.destroy()
    }
  })

  it("clears prior background selection and blocks new selection over still-visible background text", async () => {
    const result = await renderModal({ autoOpen: false })

    try {
      await result.renderOnce()
      await result.mockMouse.drag(1, 0, 15, 0)
      await Promise.resolve()
      expect(result.renderer.getSelection()?.getSelectedText() ?? "").not.toBe("")

      openHarnessModal()
      await result.renderOnce()
      expect(result.renderer.getSelection()?.getSelectedText() ?? "").toBe("")
      expect(result.captureCharFrame()).toContain("Modal body")
      expect(result.captureCharFrame()).toContain("UNDERLYING_MARKER")
      await result.mockMouse.drag(1, 0, 15, 0)
      await Promise.resolve()
      expect(result.renderer.getSelection()?.getSelectedText() ?? "").toBe("")
      expect(copy).not.toHaveBeenCalled()
    } finally {
      result.renderer.destroy()
    }
  })

  it("hides the images under a dialog and under what covers the chat, and keeps them beside an entry that its opener draws", async () => {
    let shown = (): boolean => false
    let modal: ReturnType<typeof useModal> | undefined
    const [covered, setCovered] = createSignal(false)
    function Probe() {
      const images = useAttachmentImages()
      shown = () => images.visible()
      modal = useModal()
      return null
    }
    function Project() {
      return <OverlayScope layers={useOverlay()} covered={covered}><Probe /></OverlayScope>
    }
    const result = await testRender(() => <ModalProvider><Project /></ModalProvider>, { width: 20, height: 5 })
    try {
      expect(shown()).toBe(true)
      const list = modal?.push("list", { drawnByOpener: true })
      expect(shown()).toBe(true)
      setCovered(true)
      expect(shown()).toBe(false)
      setCovered(false)
      modal?.push("dialog")
      expect(shown()).toBe(false)
      modal?.pop()
      list?.close()
      expect(shown()).toBe(true)
    } finally {
      result.renderer.destroy()
    }
  })
})
