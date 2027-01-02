import { describe, expect, it, mock } from "bun:test"
import { createRoot, createSignal } from "solid-js"

import { isInterruptible } from "../../../../src/protocol/client/work/session-controls.js"
import type { StatusView } from "../../../../src/protocol/session/status-protocol-types.js"
import { createKeyboardHandler } from "../../../../src/tui/shell/create-keyboard-handler.js"
import { createKeymap } from "../../../../src/tui/terminal/keymap/keymap.js"
import { createOverlayLayers } from "../../../../src/tui/components/modal-stack.js"
import { createQuestionInputRegistry } from "../../../../src/tui/shell/question/question-input.js"

type KeyboardDeps = Parameters<typeof createKeyboardHandler>[0]
type ProjectKeys = NonNullable<ReturnType<KeyboardDeps["front"]>>
type KeyboardDepsOverrides = Partial<Omit<KeyboardDeps, "front" | "navigation">> & {
  readonly navigation?: Partial<KeyboardDeps["navigation"]>
  readonly signals?: Partial<ProjectKeys["signals"]>
  readonly sessionControls?: Partial<ProjectKeys["sessionControls"]>
} & Partial<Omit<ProjectKeys, "signals" | "sessionControls">>

/** The keys of one project, each mocked unless the test gives it. */
function projectKeys(overrides: KeyboardDepsOverrides = {}): ProjectKeys {
  return {
    signals: { interruptible: () => false, pendingQuestion: () => undefined, ...overrides.signals },
    chat: overrides.chat ?? { interruptChat: mock(() => {}) },
    openSessionsModal: overrides.openSessionsModal ?? mock(() => {}),
    openCommandPalette: overrides.openCommandPalette ?? mock(() => {}),
    sessionControls: { offered: () => ({ primary: null, stop: false }), resume: mock(() => {}), ...overrides.sessionControls },
    faultAction: overrides.faultAction ?? (() => undefined),
    promptPopup: overrides.promptPopup ?? { input: () => false },
    messageBoxEmpty: overrides.messageBoxEmpty ?? (() => false),
    findBar: overrides.findBar ?? { open: mock(() => {}), input: () => false },
    dispatchOutputCommand: overrides.dispatchOutputCommand ?? mock(() => {}),
    dismissInset: overrides.dismissInset ?? (() => false),
  }
}

function createDeps(overrides: KeyboardDepsOverrides = {}) {
  const project = projectKeys(overrides)
  const showAt = mock((_index: number) => {})
  return {
    project,
    showAt,
    keymap: overrides.keymap ?? createKeymap().keymap,
    exit: overrides.exit ?? mock(() => {}),
    overlay: overrides.overlay ?? createOverlayLayers(),
    questionInput: overrides.questionInput ?? createQuestionInputRegistry(),
    front: () => project,
    navigation: { next: mock(() => {}), previous: mock(() => {}), showAt, closeFront: mock(() => {}), ...overrides.navigation },
    chats: overrides.chats ?? { pin: mock(() => {}), last: mock(() => {}), nextNeedsYou: mock(() => {}) },
    openingArrow: overrides.openingArrow ?? (() => "right" as const),
    newChat: overrides.newChat ?? mock(() => {}),
    openSessions: overrides.openSessions ?? mock(() => {}),
  }
}

describe("createKeyboardHandler", () => {
  it("moves between the terminal's tabs with Tab, Shift+Tab, and the digits", () => {
    const deps = createDeps()
    const { handleKey } = createKeyboardHandler(deps)
    const preventDefault = mock(() => {})

    handleKey({ name: "tab" })
    handleKey({ name: "tab", shift: true })
    handleKey({ name: "2", ctrl: true, preventDefault })

    expect(deps.navigation.next).toHaveBeenCalledTimes(1)
    expect(deps.navigation.previous).toHaveBeenCalledTimes(1)
    expect(deps.showAt.mock.calls).toEqual([[1]])
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })

  it("goes to the last chat and to the next that needs the person, also while the view in front failed", () => {
    const deps = { ...createDeps(), front: () => undefined }
    const { handleKey } = createKeyboardHandler(deps)
    const preventDefault = mock(() => {})

    handleKey({ name: "o", ctrl: true, preventDefault })
    handleKey({ name: "l", ctrl: true, preventDefault })

    expect(deps.chats.last).toHaveBeenCalledTimes(1)
    expect(deps.chats.nextNeedsYou).toHaveBeenCalledTimes(1)
    expect(preventDefault).toHaveBeenCalledTimes(2)
  })

  it.each([
    { where: "in an empty message box", opens: true, overrides: {} },
    { where: "toward the other side", opens: false, overrides: { openingArrow: () => "left" } },
    { where: "in a message box with text", opens: false, overrides: { messageBoxEmpty: () => false } },
    { where: "while a question waits", opens: false, overrides: { signals: { pendingQuestion: () => ({ kind: "question", toolUseId: "t", questions: [], timestamp: 1 }) } } },
    { where: "while a popup or the shell mode of the prompt claims Escape", opens: false, overrides: { promptPopup: { input: (event) => event.name === "escape" } } },
    { where: "while the find bar takes the keys", opens: false, overrides: { findBar: { open: () => {}, input: () => true } } },
  ] satisfies readonly { readonly where: string; readonly opens: boolean; readonly overrides: KeyboardDepsOverrides }[])("opens the Sessions list with the right arrow $where: $opens", ({ opens, overrides }) => {
    const deps = createDeps({ messageBoxEmpty: () => true, ...overrides })
    createKeyboardHandler(deps).handleKey({ name: "right" })
    expect(deps.project.openSessionsModal).toHaveBeenCalledTimes(opens ? 1 : 0)
  })

  it.each([true, false])("dismisses the box in the transcript with Ctrl+X, and takes the key only when one shows: %p", (shows) => {
    const dismissInset = mock(() => shows)
    const preventDefault = mock(() => {})
    createKeyboardHandler(createDeps({ dismissInset })).handleKey({ name: "x", ctrl: true, preventDefault })
    expect(dismissInset).toHaveBeenCalledTimes(1)
    expect(preventDefault).toHaveBeenCalledTimes(shows ? 1 : 0)
  })

  it("gives a key to the project in front only, and follows the front", () => {
    const left = projectKeys({ signals: { interruptible: () => true } })
    const right = projectKeys({ signals: { interruptible: () => true } })
    let front: ProjectKeys | undefined = left
    const deps = { ...createDeps(), front: () => front }
    const { handleKey } = createKeyboardHandler(deps)

    handleKey({ name: "pageup" })
    front = right
    handleKey({ name: "escape" })
    handleKey({ name: "pagedown" })

    expect(left.dispatchOutputCommand).toHaveBeenCalledTimes(1)
    expect(left.chat.interruptChat).not.toHaveBeenCalled()
    expect(right.chat.interruptChat).toHaveBeenCalledTimes(1)
    expect(right.dispatchOutputCommand).toHaveBeenCalledWith("page-down")
  })

  it("keeps the tabs, a new chat, the Sessions list, and the exit when the view in front failed", () => {
    const deps = { ...createDeps(), front: () => undefined }
    const { handleKey, activeEscapeMode } = createKeyboardHandler(deps)

    for (const event of [{ name: "tab" }, { name: "n", ctrl: true }, { name: "w", ctrl: true }, { name: "escape" }, { name: "s", ctrl: true }, { name: "c", ctrl: true }]) handleKey(event)

    expect(activeEscapeMode()).toBeNull()
    expect(deps.navigation.next).toHaveBeenCalledTimes(1)
    expect(deps.newChat).toHaveBeenCalledTimes(1)
    expect(deps.openSessions).toHaveBeenCalledTimes(1)
    expect(deps.navigation.closeFront).toHaveBeenCalledTimes(1)
    expect(deps.exit).toHaveBeenCalledTimes(1)
  })

  it("repeated Escape interrupts only while waiting on background work and never closes a tab or exits", () => {
    const [status, setStatus] = createSignal<Pick<StatusView, "activity" | "waitingOnBackgroundWork">>({ activity: "idle", waitingOnBackgroundWork: true })
    const deps = createDeps({
      signals: {
        interruptible: () => isInterruptible(status()),
      },
    })
    const { handleKey, activeEscapeMode } = createKeyboardHandler(deps)

    expect(activeEscapeMode()).toBe("interrupt")
    handleKey({ name: "escape" })
    expect(deps.project.chat.interruptChat).toHaveBeenCalledTimes(1)
    handleKey({ name: "escape" })
    expect(deps.project.chat.interruptChat).toHaveBeenCalledTimes(2)

    // The interrupted park waits for the person; the subagent still runs,
    // but there is nothing left to interrupt.
    setStatus({ activity: "idle", waitingOnBackgroundWork: false })
    expect(activeEscapeMode()).toBeNull()
    handleKey({ name: "escape" })
    handleKey({ name: "escape" })
    expect(deps.project.chat.interruptChat).toHaveBeenCalledTimes(2)
    expect(deps.navigation.next).not.toHaveBeenCalled()
    expect(deps.navigation.closeFront).not.toHaveBeenCalled()
    expect(deps.exit).not.toHaveBeenCalled()
  })

  it("opens the Sessions list with Ctrl+S", () => {
    const openSessionsModal = mock(() => {})
    const preventDefault = mock(() => {})
    const deps = createDeps({
      openSessionsModal,
    })

    createKeyboardHandler(deps).handleKey({ name: "s", ctrl: true, preventDefault })

    expect(openSessionsModal).toHaveBeenCalledTimes(1)
    expect(deps.openSessions).not.toHaveBeenCalled()
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })

  it("consumes Ctrl+F and lets the open find bar take Escape before the chat", () => {
    const open = mock(() => {})
    const preventDefault = mock(() => {})
    const deps = createDeps({
      findBar: { open, input: (event) => event.name === "escape" },
      signals: { interruptible: () => true },
    })
    const { handleKey } = createKeyboardHandler(deps)

    handleKey({ name: "f", ctrl: true, preventDefault })
    expect(open).toHaveBeenCalledTimes(1)
    expect(preventDefault).toHaveBeenCalledTimes(1)
    handleKey({ name: "escape" })
    expect(deps.project.chat.interruptChat).not.toHaveBeenCalled()
  })

  it("starts a fresh chat with Ctrl+N", () => {
    const newChat = mock(() => {})
    const preventDefault = mock(() => {})
    const deps = createDeps({ newChat })

    createKeyboardHandler(deps).handleKey({ name: "n", ctrl: true, preventDefault })

    expect(newChat).toHaveBeenCalledTimes(1)
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })

  it("closes the foreground tab with Ctrl+W, preventing the textarea's delete-word default", () => {
    const preventDefault = mock(() => {})
    const deps = createDeps()

    createKeyboardHandler(deps).handleKey({ name: "w", ctrl: true, preventDefault })

    expect(deps.navigation.closeFront).toHaveBeenCalledTimes(1)
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })

  it("scrolls full pages by default, half pages with Ctrl, and leaves Meta to the editor", () => {
    const dispatchOutputCommand = mock<ProjectKeys["dispatchOutputCommand"]>(() => {})
    const preventDefault = mock(() => {})
    const deps = createDeps({ dispatchOutputCommand })
    const { handleKey } = createKeyboardHandler(deps)

    handleKey({ name: "pageup", preventDefault })
    handleKey({ name: "pagedown", preventDefault })
    handleKey({ name: "pageup", ctrl: true, preventDefault })
    handleKey({ name: "pagedown", ctrl: true, preventDefault })
    handleKey({ name: "pageup", meta: true, preventDefault })
    handleKey({ name: "pagedown", meta: true, preventDefault })

    expect(dispatchOutputCommand.mock.calls).toEqual([["page-up"], ["page-down"], ["half-page-up"], ["half-page-down"]])
    expect(preventDefault).toHaveBeenCalledTimes(4)
  })

  it("keeps pin separate from a custom palette key", () => {
    const openCommandPalette = mock(() => {})
    const preventDefault = mock(() => {})
    const deps = createDeps({
      keymap: createKeymap({ help: "ctrl+g" }).keymap,
      openCommandPalette,
    })

    const { handleKey } = createKeyboardHandler(deps)
    handleKey({ name: "g", ctrl: true, preventDefault })
    expect(openCommandPalette).toHaveBeenCalledTimes(1)
    expect(preventDefault).toHaveBeenCalledTimes(1)
    handleKey({ name: "p", ctrl: true, preventDefault })

    expect(openCommandPalette).toHaveBeenCalledTimes(1)
    expect(deps.chats.pin).toHaveBeenCalledTimes(1)
    expect(preventDefault).toHaveBeenCalledTimes(2)
  })

  it("keeps a chord bound to tab cycling from the prompt, but leaves Tab to it", () => {
    const preventDefault = mock(() => {})
    const next = mock(() => {})
    createKeyboardHandler(createDeps({ navigation: { next } })).handleKey({ name: "tab", preventDefault })
    expect(preventDefault).not.toHaveBeenCalled()
    createKeyboardHandler(createDeps({ navigation: { next }, keymap: createKeymap({ "tab.next": "ctrl+j" }).keymap })).handleKey({ name: "j", ctrl: true, preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(next).toHaveBeenCalledTimes(2)
  })

  it("resumes the foreground session with Ctrl+R while its resume hint shows", () => {
    const resume = mock(() => {})
    const preventDefault = mock(() => {})
    const deps = createDeps({ sessionControls: { offered: () => ({ primary: "resume", stop: false }), resume } })

    createKeyboardHandler(deps).handleKey({ name: "r", ctrl: true, preventDefault })

    expect(resume).toHaveBeenCalledTimes(1)
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })

  it("runs the act of a fault notice with Ctrl+R, in place of a Resume", () => {
    const resume = mock(() => {})
    const run = mock(() => {})
    const preventDefault = mock(() => {})
    const deps = createDeps({ sessionControls: { offered: () => ({ primary: "resume", stop: false }), resume }, faultAction: () => ({ label: "Act", risk: "Risk", busy: () => false, run }) })

    createKeyboardHandler(deps).handleKey({ name: "r", ctrl: true, preventDefault })

    expect(run).toHaveBeenCalledTimes(1)
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(resume).not.toHaveBeenCalled()
  })

  it("leaves Ctrl+R to the textarea while the session offers no Resume or a question is pending", () => {
    for (const overrides of [
      { sessionControls: { offered: () => ({ primary: "interrupt" as const, stop: false }) } },
      { sessionControls: { offered: () => ({ primary: null, stop: false }) } },
      { sessionControls: { offered: () => ({ primary: "resume" as const, stop: false }) }, signals: { pendingQuestion: () => ({ kind: "question" as const, toolUseId: "q-1", questions: [], timestamp: 1 }) } },
    ]) {
      const resume = mock(() => {})
      const preventDefault = mock(() => {})
      const deps = createDeps({ ...overrides, sessionControls: { ...overrides.sessionControls, resume } })

      createKeyboardHandler(deps).handleKey({ name: "r", ctrl: true, preventDefault })

      expect(resume).not.toHaveBeenCalled()
      expect(preventDefault).not.toHaveBeenCalled()
    }
  })

  it("gives Ctrl+R to an open modal before the resume binding, so the model modal keeps its reset", () => {
    createRoot((dispose) => {
      const overlay = createOverlayLayers()
      const handleModalKey = mock(() => {})
      overlay.dialog.replace("model-modal", { onKey: handleModalKey })
      const resume = mock(() => {})
      const deps = createDeps({ overlay, sessionControls: { offered: () => ({ primary: "resume", stop: false }), resume } })

      createKeyboardHandler(deps).handleKey({ name: "r", ctrl: true })

      expect(handleModalKey).toHaveBeenCalledTimes(1)
      expect(resume).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("leaves keyboard ownership with the question dock while a question is pending", () => {
    const handleQuestionKey = mock(() => true)
    const questionInput = createQuestionInputRegistry()
    questionInput.register({ onKey: handleQuestionKey, onPaste: () => {} })
    const deps = createDeps({
      signals: { interruptible: () => true },
      questionInput,
    })
    const { handleKey } = createKeyboardHandler(deps)

    handleKey({ name: "escape" })
    handleKey({ name: "tab" })
    handleKey({ name: "n", ctrl: true })
    handleKey({ name: "s", ctrl: true })

    expect(handleQuestionKey).toHaveBeenCalledTimes(4)
    expect(deps.project.chat.interruptChat).not.toHaveBeenCalled()
    expect(deps.navigation.next).not.toHaveBeenCalled()
    expect(deps.newChat).not.toHaveBeenCalled()
    expect(deps.project.openSessionsModal).not.toHaveBeenCalled()
  })

  it("gives a real modal precedence over a pending question underneath it", () => {
    createRoot((dispose) => {
      const overlay = createOverlayLayers()
      const handleModalKey = mock(() => {})
      overlay.dialog.replace("modal-content", { onKey: handleModalKey })
      const handleQuestionKey = mock(() => true)
      const questionInput = createQuestionInputRegistry()
      questionInput.register({ onKey: handleQuestionKey, onPaste: () => {} })
      const deps = createDeps({ overlay, questionInput })

      const { handleKey } = createKeyboardHandler(deps)

      handleKey({ name: "1" })

      expect(handleModalKey).toHaveBeenCalledTimes(1)
      expect(handleQuestionKey).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("routes dialog, viewer, then shell Ctrl+C ownership", () => {
    createRoot((dispose) => {
      const overlay = createOverlayLayers()
      const viewerKey = mock(() => {})
      const dialogKey = mock(() => {})
      const exit = mock(() => {})
      overlay.viewer.push("viewer", { onKey: viewerKey })
      overlay.dialog.push("dialog", { onKey: dialogKey })
      const { handleKey } = createKeyboardHandler(createDeps({ overlay, exit }))

      handleKey({ name: "c", ctrl: true })
      expect(dialogKey).toHaveBeenCalledTimes(1)
      expect(viewerKey).not.toHaveBeenCalled()
      expect(exit).not.toHaveBeenCalled()

      overlay.dialog.pop()
      handleKey({ name: "c", ctrl: true })
      expect(viewerKey).toHaveBeenCalledTimes(1)
      expect(exit).not.toHaveBeenCalled()

      overlay.viewer.pop()
      const preventDefault = mock(() => {})
      handleKey({ name: "c", ctrl: true, preventDefault })
      expect(preventDefault).toHaveBeenCalledTimes(1)
      expect(exit).toHaveBeenCalledTimes(1)
      dispose()
    })
  })
})
