/** @jsxImportSource @opentui/solid */

import { afterEach, describe, expect, it } from "bun:test"
import { ScrollBoxRenderable, TextRenderable, type Renderable } from "@opentui/core"
import { createRoot, For, Show } from "solid-js"
import { previewPromptSections } from "../../../../../src/orchestration/agent-runtime/loop/turn/preparation/section-preview.js"
import { promptSectionOffHeading, promptSectionReaderHeading, PROMPT_SECTIONS_APPLY, PROMPT_SECTIONS_NO_CHAT } from "../../../../../src/protocol/settings/prompt-section-copy.js"
import { PROMPT_SECTION_SWITCHES, type PromptSectionPreview } from "../../../../../src/protocol/settings/prompt-sections.js"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import type { RuntimeConfigMutationResult } from "../../../../../src/protocol/settings/runtime-config-protocol-types.js"
import { ThemeProvider } from "../../../../../src/tui/context/theme.js"
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import { testRender } from "../../../../helpers/tui-render.js"
import { chatSource } from "../../../orchestration/agent-runtime/request/prompt/_prompt-section-fixtures.js"
import { activate, configValues, createModal, flush, rowOf, valueOf } from "./_settings-modal-fixtures.js"

const theme = resolveTheme(flywheelTheme, "dark")
/** What the runtime answers for a chat on a model with guidance that starts agents on another model. */
const previews = previewPromptSections(chatSource())

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)]

/** Settings with the view of the built-in instructions open over it, drawn on its own. */
async function openView(options: { readonly width?: number; readonly height?: number; readonly disabled?: readonly string[]; readonly chat?: string | null; readonly answer?: readonly PromptSectionPreview[]; readonly search?: string } = {}) {
  const promptSections = options.answer ?? await previews
  const { settings, dispose } = createRoot((disposeRoot) => ({
    settings: createModal({ foregroundSessionId: options.chat === null ? undefined : options.chat ?? "chat", promptSections }), dispose: disposeRoot,
  }))
  const publish = (disabled: readonly string[]) => settings.publishConfig({ revision: 2, values: configValues({ disabledPromptSections: disabled }), status: { kind: "valid" }, warnings: [], diagnostics: [] })
  publish(options.disabled ?? [])
  settings.modal.openSettingsModal()
  if (options.search === undefined) activate(settings.modal, "disabled-prompt-sections")
  else {
    for (const name of options.search) settings.modals.input({ name })
    settings.modals.input({ name: "return" })
  }
  const result = await testRender(() => <ThemeProvider mode="dark"><For each={settings.modals.stack}>{(entry, index) => (
    <Show when={index() > 0}>{typeof entry.element === "function" ? entry.element() : entry.element}</Show>
  )}</For></ThemeProvider>, { width: options.width ?? 140, height: options.height ?? 45 })
  cleanups.push(() => { result.renderer.destroy(); dispose() })
  const settle = async () => { await flush(); await result.flush() }
  await settle()
  const scrollers = () => descendants(result.renderer.root).filter((node) => node instanceof ScrollBoxRenderable)
  const pane = (): ScrollBoxRenderable => {
    const found = scrollers()[1]
    if (!found) throw new Error("the view has no preview")
    return found
  }
  const lines = () => result.captureCharFrame().split("\n")
  const spot = (text: string) => {
    const y = lines().findIndex((line) => line.includes(text))
    if (y < 0) throw new Error(`not on screen: ${text}`)
    return { x: lines()[y]?.indexOf(text) ?? 0, y }
  }
  /** Whether the list of switches shows a scrollbar. */
  const listBar = () => scrollers()[0]?.verticalScrollBar.visible
  return {
    settings, publish, settle, pane, lines, spot, listBar,
    key: async (...names: readonly string[]) => { for (const name of names) { settings.modals.input({ name }); await settle() } },
    press: async (text: string) => { const { x, y } = spot(text); await result.mockMouse.pressDown(x, y); await result.mockMouse.release(x, y); await settle() },
    wheel: async (x: number, y: number) => { await result.mockMouse.scroll(x, y, "down"); await settle() },
    row: (name: string) => lines().find((line) => line.includes(`] ${name}`)) ?? "",
    /** Every text in the preview below its head, in order. */
    texts: () => descendants(pane()).filter((node) => node instanceof TextRenderable).map((node) => node.plainText),
    textNodes: () => descendants(pane()).filter((node) => node instanceof TextRenderable),
    colorOf: (text: string) => result.captureSpans().lines.flatMap(({ spans }) => spans).find((span) => span.text.includes(text))?.fg,
  }
}

const shownTexts = (preview: PromptSectionPreview): readonly string[] => preview.texts.flatMap(({ reader, passages }) => [
  promptSectionReaderHeading(reader) ?? "",
  ...passages.flatMap((passage) => [passage.on, ...passage.off === "" ? [] : [promptSectionOffHeading(passage), passage.off]]),
]).filter(Boolean)

describe("the built-in instructions in Settings", () => {
  // section-preview.test.ts proves that these passages are the difference between the prompts that the chat and an
  // agent of it send with the switch on and off.
  it("shows exactly the text of the highlighted switch, from its top, with one read and no write", async () => {
    const view = await openView()
    for (const preview of await previews) {
      const section = PROMPT_SECTION_SWITCHES.find(({ id }) => id === preview.id)
      expect(view.row(section?.name ?? "")).toContain("›")
      expect(view.texts()).toEqual([...shownTexts(preview)])
      expect(view.pane().scrollTop).toBe(0)
      const size = preview.texts.flatMap(({ passages }) => passages).reduce((sum, { on }) => sum + on.length, 0)
      expect(view.lines().join("\n")).toContain(`On · ${size.toLocaleString("en-US")} characters`)
      await view.key("pagedown", "down")
    }
    expect(view.settings.promptSections).toHaveBeenCalledTimes(1)
    expect(view.settings.promptSections).toHaveBeenCalledWith({ type: "promptSections", sessionId: "chat" })
    expect(view.settings.configDispatch).not.toHaveBeenCalled()
    expect(view.lines().join("\n")).toContain(PROMPT_SECTIONS_APPLY)
  })

  it("keeps the text, its count and its place while the text of the next chat is read", async () => {
    const view = await openView()
    await view.key("down", "down", "pagedown")
    const place = view.pane().scrollTop
    const nodes = view.textNodes()
    const before = view.lines()
    expect(place).toBeGreaterThan(5)
    const answer = Promise.withResolvers<readonly PromptSectionPreview[]>()
    view.settings.promptSections.mockImplementationOnce(() => answer.promise)
    view.settings.setForegroundSessionId("other")
    await view.settle()
    expect(view.settings.promptSections).toHaveBeenLastCalledWith({ type: "promptSections", sessionId: "other" })
    expect(view.pane().scrollTop).toBe(place)
    expect(view.lines().slice(view.lines().findIndex((line) => line.includes("╭")) + 1)).toEqual(before.slice(before.findIndex((line) => line.includes("╭")) + 1))
    expect(view.lines().find((line) => line.includes("╭"))).toContain("Updating...")
    // A real answer holds new objects.
    answer.resolve(structuredClone(await previews))
    await view.settle()
    expect(view.lines()).toEqual(before)
    expect(view.textNodes()).toEqual(nodes)
  })

  it("scrolls the text by its keys and by the wheel, and leaves the list in place", async () => {
    const view = await openView()
    await view.key("down", "down", "down")
    const list = view.lines().map((line) => line.slice(0, 60))
    await view.key("pagedown")
    const paged = view.pane().scrollTop
    expect(paged).toBeGreaterThan(5)
    await view.wheel(100, 20)
    expect(view.pane().scrollTop).toBeGreaterThan(paged)
    expect(view.lines().map((line) => line.slice(0, 60))).toEqual(list)
    await view.key("pageup", "pageup")
    expect(view.pane().scrollTop).toBe(0)
  })

  it("highlights on a press on the name and switches only on the checkbox", async () => {
    const view = await openView()
    await view.press("Logging")
    expect(view.row("Logging")).toContain("› [x] Logging")
    expect(view.settings.configDispatch).not.toHaveBeenCalled()
    await view.press("[x] Reply style")
    expect(view.row("Reply style")).toContain("› [ ] Reply style")
    expect(view.settings.settings.disabledPromptSections()).toEqual(["reply-style"])
  })

  it("keeps the text of a switch that is off, says that it is not sent, and says why Worktrees is off", async () => {
    const view = await openView({ disabled: ["publishing"] })
    const texts = await previews
    expect(view.lines().join("\n")).toContain("Off, not sent · ")
    expect(view.colorOf("Off, not sent")).toEqual(theme.warning)
    expect(view.texts()).toEqual([...texts[0] ? shownTexts(texts[0]) : []])
    expect(view.row("Worktrees")).toMatch(/\[ \] Worktrees +Off while Commit and push is off/)
    await view.key("down")
    expect(view.colorOf("Off while Commit and push is off, not sent")).toEqual(theme.warning)
    expect(view.texts()).toEqual([...texts[1] ? shownTexts(texts[1]) : []])
    await view.key("space")
    expect(view.settings.configDispatch).not.toHaveBeenCalled()
  })

  it("shows the intended state and stays in place while a switch saves, and turns a quick second press back", async () => {
    const view = await openView()
    await view.key("down", "down", "down", "pagedown")
    const pane = view.pane()
    const top = pane.scrollTop
    const committed = Promise.withResolvers<RuntimeConfigMutationResult>()
    view.settings.configDispatch.mockImplementationOnce(() => committed.promise)
    await view.key("space")
    expect(view.row("Working method")).toMatch(/› \[ \] Working method +│?/)
    expect(view.lines().find((line) => line.includes("╭"))).toContain("Saving...")
    expect(pane.scrollTop).toBe(top)
    await view.key("space")
    expect(view.lines().join("\n")).toContain("Saving...")
    view.publish(["method"])
    committed.resolve({ kind: "committed", revision: 2 })
    await view.settle()
    expect(view.settings.configDispatch.mock.calls.map(([command]) => command)).toEqual([
      { type: "config.mutate", setting: { id: "disabledPromptSections", expected: { kind: "value", value: [] }, desired: ["method"] } },
      { type: "config.mutate", setting: { id: "disabledPromptSections", expected: { kind: "value", value: ["method"] }, desired: [] } },
    ])
    expect(view.pane()).toBe(pane)
    expect(pane.scrollTop).toBe(top)
  })

  it("keeps both switches on through the publication of a superseded choice", async () => {
    const view = await openView()
    const first = Promise.withResolvers<RuntimeConfigMutationResult>()
    const second = Promise.withResolvers<RuntimeConfigMutationResult>()
    view.settings.configDispatch.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise)
    await view.key("space", "space")
    view.publish(["publishing"])
    first.resolve({ kind: "committed", revision: 2 })
    await view.settle()
    expect(view.row("Commit and push")).toContain("[x]")
    expect(view.row("Worktrees")).toContain("[x]")
    view.publish([])
    second.resolve({ kind: "committed", revision: 2 })
    await view.settle()
    expect(view.row("Commit and push")).toContain("[x]")
    expect(view.row("Worktrees")).not.toContain("Off while")
  })

  it("returns a refused change to the saved value with a notice", async () => {
    const view = await openView()
    view.settings.configDispatch.mockResolvedValueOnce({ kind: "write-not-applied", message: "The configuration could not be saved." })
    await view.key("space")
    expect(view.row("Commit and push")).toContain("[x]")
    expect(view.settings.showToast).toHaveBeenCalledWith({ message: "Built-in instructions update failed: The configuration could not be saved.", variant: "error" })
  })

  it("turns every section on with one control, which keeps an id that this build does not know", async () => {
    const view = await openView({ disabled: ["publishing", "logging", "later-section"] })
    expect(valueOf(view.settings.modal, "disabled-prompt-sections")).toBe("3 off")
    await view.press("Turn every section on")
    expect(view.settings.settings.disabledPromptSections()).toEqual(["later-section"])
    expect(valueOf(view.settings.modal, "disabled-prompt-sections")).toBe("All on")
    expect(view.colorOf("Turn every section on")).toEqual(theme.textMuted)
    await view.key("a")
    expect(view.settings.configDispatch).toHaveBeenCalledTimes(1)
  })

  it("reads the text again after a switch changed and on a new lane, and keeps it on screen when a read fails", async () => {
    const view = await openView()
    const texts = view.texts()
    await view.key("space")
    expect(view.settings.promptSections).toHaveBeenCalledTimes(2)
    view.settings.promptSections.mockRejectedValueOnce(new Error("The connection closed."))
    view.settings.lanes.open()
    await view.settle()
    expect(view.settings.promptSections).toHaveBeenCalledTimes(3)
    expect(view.texts()).toEqual(texts)
    const failed = new Error("The text service is busy.")
    view.settings.promptSections.mockRejectedValueOnce(failed)
    view.settings.lanes.open()
    await view.settle()
    expect(view.texts()).toEqual(texts)
    expect(view.lines().find((line) => line.includes("╭"))).toContain("Not updated: The text service is busy. · r retry")
    await view.key("r")
    expect(view.settings.promptSections).toHaveBeenCalledTimes(5)
    expect(view.lines().join("\n")).not.toContain("Not updated")
    view.settings.setForegroundSessionId("other")
    await view.settle()
    expect(view.settings.promptSections).toHaveBeenLastCalledWith({ type: "promptSections", sessionId: "other" })
    await view.key("left")
    expect(view.settings.lanes.listeners).toBe(0)
  })

  it("says why there is no text", async () => {
    const reason = "Flywheel has no extra guidance for plain-model."
    const plain = await openView({ answer: PROMPT_SECTION_SWITCHES.map(({ id }) => ({ id, texts: [], reason })) })
    expect(plain.texts()).toEqual([reason])
    const empty = await openView({ chat: null })
    expect(empty.texts()).toEqual([PROMPT_SECTIONS_NO_CHAT])
    expect(empty.settings.promptSections).not.toHaveBeenCalled()
  })

  it.each(PROMPT_SECTION_SWITCHES.map(({ name }) => name))("finds %s in a settings search and opens the view on it", async (name) => {
    const view = await openView({ search: name })
    expect(view.row(name)).toContain(`› [x] ${name}`)
  })

  it("opens on one switch over another view, and Back returns to that view", async () => {
    const view = await openView()
    await view.key("escape")
    const other = view.settings.modals.replace("another view")
    view.settings.modal.openPromptSection("logging")
    await view.settle()
    expect(view.row("Logging")).toContain("› [x] Logging")
    await view.key("left")
    expect(other.isTop()).toBe(true)
  })

  it("marks its row when the file names a section that this build does not know", async () => {
    const view = await openView({ disabled: ["later-section"] })
    expect(rowOf(view.settings.modal, "disabled-prompt-sections").warning).toBeUndefined()
    view.settings.publishConfig({
      revision: 3, values: configValues({ disabledPromptSections: ["later-section"] }), status: { kind: "valid" }, warnings: [],
      diagnostics: [{ kind: "setting", settingId: "disabledPromptSections", reason: "unknown-entry" }],
    })
    expect(rowOf(view.settings.modal, "disabled-prompt-sections")).toMatchObject({
      label: "Built-in instructions", warning: "Flywheel does not know every entry here. It skips the unknown ones and keeps them in the file.",
    })
    expect(valueOf(view.settings.modal, "disabled-prompt-sections")).toBe("All on")
  })

  it("shows a scrollbar beside the list only while some switches stand outside it", async () => {
    const short = await openView({ width: 120, height: 30 })
    expect(short.row("Model tuning")).toBe("")
    expect(short.listBar()).toBe(true)
    const tall = await openView()
    expect(tall.row("Model tuning")).toContain("[x] Model tuning")
    expect(tall.listBar()).toBe(false)
  })

  it("puts the text under the list in a narrow terminal, and shows that more switches follow", async () => {
    const view = await openView({ width: 80, height: 24 })
    const { y } = view.spot("On · ")
    expect(view.row("Model tuning")).toBe("")
    expect(view.listBar()).toBe(true)
    for (const name of ["[x] Commit and push", "[x] Elegant design"]) expect(view.spot(name).y).toBeLessThan(y)
    expect(view.pane().viewport.height).toBeGreaterThanOrEqual(4)
    expect(view.lines().join("\n")).toMatch(/Turn every section on[^]*esc close/)
    await view.key("up")
    expect(view.row("Model tuning")).toContain("›")
    await view.key("pagedown")
    expect(view.pane().scrollTop).toBeGreaterThan(0)
  })

  it("goes back to Settings with the left arrow and closes both with escape", async () => {
    const view = await openView()
    await view.key("left")
    expect(view.settings.modals.stack).toHaveLength(1)
    activate(view.settings.modal, "disabled-prompt-sections")
    await view.settle()
    await view.key("escape")
    expect(view.settings.modals.stack).toHaveLength(0)
  })
})