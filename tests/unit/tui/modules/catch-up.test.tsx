/** @jsxImportSource @opentui/solid */

import { afterEach, describe, expect, it, setSystemTime } from "bun:test"
import type { ScrollBoxRenderable } from "@opentui/core"
import { createSignal, Show } from "solid-js"
import { moduleDomainReader } from "../../../../src/protocol/client/modules/module-domain.js"
import type { CatchUpContent, CatchUpView } from "../../../../src/protocol/modules/catch-up/index.js"
import type { FrontendMutation, FrontendOutputBlock, FrontendToolEntry } from "../../../../src/protocol/runtime/app-service-types.js"
import flywheelTheme from "../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../src/tui/context/theme/resolve.js"
import { ThemeProvider } from "../../../../src/tui/context/theme.js"
import { TickPoolProvider } from "../../../../src/tui/context/tick-pool-context.js"
import { createCatchUpInset } from "../../../../src/tui/modules/catch-up/inset.js"
import { BOLD } from "../../../../src/tui/terminal/text-attributes.js"
import { createTranscriptLayoutCache } from "../../../../src/tui/transcript/output-window/output-window-scroll.js"
import { wheelProfileFor } from "../../../../src/tui/transcript/output-window/output-window-wheel.js"
import { OutputWindow } from "../../../../src/tui/transcript/output-window/output-window.js"
import type { OutputTranscriptView, TranscriptSnapshot } from "../../../../src/tui/transcript/transcript-store/output-transcript-cache-types.js"
import { recordedDispatch, runtimeDispatch } from "../../../helpers/runtime-dispatch.js"
import { clickControl, testRender } from "../../../helpers/tui-render.js"
import { makeView, transcriptOf } from "../transcript/output-window/_output-window-transcript.js"

const theme = resolveTheme(flywheelTheme, "dark")
const NOW = new Date(2027, 0, 2, 9, 0).getTime()
const SINCE = new Date(2027, 0, 1, 18, 53).getTime()

const CONTENT: CatchUpContent = {
  headline: "Three of the four changes are live. The last one is built but a check found a fault.",
  needsYou: [{ text: "Choose whether a helper's row shows its model.", source: { kind: "message", entryId: "m3" } }],
  done: [
    { text: "The agents list is live, with a count of working agents.", source: { kind: "session", sessionId: "child" } },
    { text: "A question now takes the place of the message box.", source: { kind: "workflow", workflowId: "flow" } },
  ],
  open: [],
}
const text = (id: string, content = id, timestamp = 1): FrontendOutputBlock => ({ kind: "text", id, content, timestamp })
const read = (id: string, timestamp: number): FrontendToolEntry => ({ kind: "tool", id, name: "read", action: "file_read", presentation: { name: "Read", detail: id }, status: "completed", timestamp })
const messages = (count: number) => Array.from({ length: count }, (_, i) => text(`m${i}`, `MESSAGE-${i}.`, i))
const live = (blocks: readonly FrontendOutputBlock[]): TranscriptSnapshot => {
  const snap = transcriptOf([...blocks]).visibleRange()
  if (!snap) throw new Error("no snapshot")
  return snap
}
const at = (entryId: string, content?: CatchUpContent): CatchUpView => ({ id: "c1", since: SINCE, anchor: { entryId, at: 1_000 }, ...(content ? { content } : {}) })

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); setSystemTime() })

/** The transcript of the chat in front with the real catch-up in it. `other` is a second chat to switch to. */
async function mount(blocks: readonly FrontendOutputBlock[], initial: CatchUpView | null, size: { width?: number; height?: number } = {}, answer: () => Promise<{ ok: true } | { ok: false; error: string }> = async () => ({ ok: true })) {
  setSystemTime(new Date(NOW))
  const [view, setView] = createSignal(initial)
  const [front, setFront] = createSignal("chat")
  const { view: chat, set } = makeView(live(blocks))
  const chats = new Map<string, OutputTranscriptView>([["chat", chat], ["other", transcriptOf([text("o", "OTHER")])]])
  const layouts = createTranscriptLayoutCache()
  const sent: FrontendMutation[] = []
  const opened: unknown[] = []
  const toasts: unknown[] = []
  let scrollbox!: ScrollBoxRenderable
  let dismiss = (): boolean => false
  function Chat() {
    const inset = createCatchUpInset({
      sessionId: front,
      read: moduleDomainReader((domain) => domain.domain === "catch-up" && front() === "chat" ? view() : undefined),
      client: { dispatch: recordedDispatch((command) => sent.push(command), runtimeDispatch({ "catch-up.dismiss": answer })) },
      showToast: (toast) => { toasts.push(toast) },
      openEntry: (entryId) => { opened.push(entryId) },
      openTarget: async (target) => { opened.push(target) },
    })
    dismiss = inset.dismiss
    return <Show when={front()} keyed>{(id) => <OutputWindow inset={inset} layoutSlot={layouts(id)} transcript={chats.get(id)!} running={false} wheel={wheelProfileFor("darwin", {})}
      captureScrollbox={(el) => { scrollbox = el }}
      sessionIntro={{ moduleRows: () => [], runtimeIdentity: () => ({ version: "0.0.0-test", buildId: null }), showBuild: () => false, projectRoot: () => "/scratch/project", accountHome: "/scratch/home", userDataRoot: "/scratch/home/.flywheel",
        branchName: () => undefined, branchUpdating: () => false, sessionKind: () => "workflow-agent", modelLabel: () => undefined, profileName: () => "default", fontTipDismissed: () => false, onOpenProfile: () => {}, availableWidth: () => 60, noProviderReady: () => false }} />}</Show>
  }
  const result = await testRender(() => <ThemeProvider mode="dark"><TickPoolProvider><Chat /></TickPoolProvider></ThemeProvider>, { width: size.width ?? 80, height: size.height ?? 30 })
  cleanups.push(() => { result.renderer.destroy() })
  const settle = async () => { for (let i = 0; i < 4; i++) { await Bun.sleep(1); await result.flush() } }
  await settle()
  const lines = () => result.captureCharFrame().split("\n").map((line) => line.replace(/[█▀▄\u00a0]/g, " ").trimEnd())
  const row = (needle: string) => lines().findIndex((line) => line.includes(needle))
  return {
    result, settle, lines, row, sent, opened, toasts, scrollbox, dismiss: () => dismiss(),
    setView: async (next: CatchUpView | null) => { setView(next); await settle() },
    setBlocks: async (next: readonly FrontendOutputBlock[]) => { set(live(next)); await settle() },
    show: async (id: string) => { setFront(id); await settle() },
    wheel: async (direction: "up" | "down", steps: number) => { for (let i = 0; i < steps; i++) await result.mockMouse.scroll(4, 4, direction); await settle() },
    click: async (needle: string) => { const y = row(needle); expect(y).toBeGreaterThanOrEqual(0); await clickControl(result, (lines()[y] ?? "").indexOf(needle) + 1, y); await settle() },
    atTail: () => scrollbox.scrollTop === scrollbox.scrollHeight - scrollbox.viewport.height,
  }
}
/** Everything outside the box, by its screen row. */
const outside = (lines: readonly string[]) => lines.map((line) => line.includes("MESSAGE") ? line : "")

describe("the catch-up in the terminal transcript", () => {
  it("shows the whole text in the approved frame and colors when it was ready first", async () => {
    const t = await mount(messages(3), at("m2", CONTENT))
    const top = t.row("Since yesterday, 18:53")
    expect(t.lines().slice(top, top + 11).map((line) => line.trim())).toEqual([
      `╭─ Since yesterday, 18:53 ${"─".repeat(47)} x ─╮`,
      ...["Three of the four changes are live. The last one is built but a check", "found a fault.", "", "Needs you", "Choose whether a helper's row shows its model. ›", "", "Done",
        "The agents list is live, with a count of working agents. ›", "A question now takes the place of the message box. ›"].map((line) => `│ ${line.padEnd(74)} │`),
      `╰${"─".repeat(76)}╯`,
    ])
    const spans = t.result.captureSpans().lines.flatMap((line) => line.spans)
    const style = (needle: string) => { const span = spans.find((each) => each.text.includes(needle)); return span && [span.fg.toString(), span.attributes & BOLD] }
    expect(style("Three of the four")).toEqual([theme.text.toString(), BOLD])
    expect(style("Since yesterday")).toEqual([theme.textMuted.toString(), 0])
    expect(style("Needs you")).toEqual([theme.textMuted.toString(), 0])
    expect(style("The agents list")).toEqual([theme.text.toString(), 0])
    expect(style("╰")).toEqual([theme.borderSubtle.toString(), 0])
  })

  it("stands below its row, splits the group there, and keeps later output below it", async () => {
    const before = [text("m0", "MESSAGE-0."), read("first-file", 2)]
    const t = await mount(before, at("first-file", CONTENT))
    await t.setBlocks([...before, read("second-file", 2_000), text("m1", "MESSAGE-1.", 2_001)])
    const order = ["MESSAGE-0.", "first-file", "Since yesterday", "╰", "second-file", "MESSAGE-1."].map(t.row)
    expect(order).not.toContain(-1)
    expect(order).toEqual([...order].sort((a, b) => a - b))
  })

  it.each([34, 60, 80, 160])("moves no row when the text arrives, %i columns wide", async (width) => {
    const t = await mount(messages(6), at("m3"), { width })
    expect(t.row("Writing a summary…")).toBeGreaterThan(t.row("MESSAGE-3"))
    const before = t.lines()
    const height = t.scrollbox.scrollHeight
    await t.setView(at("m3", { ...CONTENT, headline: "word ".repeat(30).trim() }))
    expect(t.row("Show 3 details")).toBeGreaterThanOrEqual(0)
    expect(t.row("Needs you")).toBe(-1)
    expect(outside(t.lines())).toEqual(outside(before))
    expect(t.lines().filter((line) => /[╭╰]/.test(line))).toEqual(before.filter((line) => /[╭╰]/.test(line)))
    expect(t.scrollbox.scrollHeight).toBe(height)
    await t.click("Show 3 details")
    expect(t.row("Needs you")).toBeGreaterThanOrEqual(0)
  })

  it("leaves no spare row below the longest headline in a narrow pane", async () => {
    const t = await mount(messages(1), at("m0"), { width: 34 })
    await t.setView(at("m0", CONTENT))
    expect(t.lines().slice(t.row("╭") + 1, t.row("╰")).map((line) => line.replaceAll("│", "").trim())).toEqual([
      "Three of the four changes", "are live. The last one is", "built but a check found a", "fault.", "", "Show 3 details",
    ])
  })

  it("keeps a reader at the tail there while the box appears, fills, opens, and goes", async () => {
    const t = await mount(messages(30), null, { height: 20 })
    const steps = [() => t.setView(at("m29")), () => t.setView(at("m29", CONTENT)), () => t.click("Show 3 details"), () => t.setView(null)]
    for (const step of steps) {
      await step()
      expect(t.atTail()).toBe(true)
    }
    await t.setBlocks([...messages(30), text("m30", "MESSAGE-30.", 2_000)])
    expect(t.atTail()).toBe(true)
    expect(t.row("MESSAGE-30.")).toBeGreaterThanOrEqual(0)
  })

  it.each([
    { where: "below the reader", anchor: "m29", top: 20 },
    { where: "above the reader", anchor: "m2", top: 20 },
    { where: "inside a group above the reader", anchor: "first-file", top: 20 },
  ])("keeps the row of a reader who scrolled up, with the box $where", async ({ anchor, top }) => {
    const t = await mount([...messages(3), read("first-file", 3), read("second-file", 4), ...messages(30).slice(3)], null, { height: 12 })
    await t.wheel("up", top)
    const before = t.lines()
    expect(t.atTail()).toBe(false)
    for (const view of [at(anchor), at(anchor, CONTENT), null, { ...at(anchor, CONTENT), id: "c2" }]) {
      await t.setView(view)
      expect(t.lines()).toEqual(before)
    }
    t.dismiss()
    await t.settle()
    expect(t.lines()).toEqual(before)
  })

  it("leaves with the x at once and sends the dismissal, and moves only the rows below it", async () => {
    const before = [text("m0", "MESSAGE-0."), read("first-file", 2)]
    const t = await mount([...before, read("second-file", 2_000)], at("first-file", CONTENT))
    await t.click(" x ")
    expect(t.sent).toEqual([{ type: "catch-up.dismiss", sessionId: "chat", id: "c1" }])
    expect(t.row("Since yesterday")).toBe(-1)
    expect([t.row("first-file"), t.row("second-file")]).not.toContain(-1)
    expect(t.row("second-file") - t.row("first-file")).toBe(2)
    expect(t.dismiss()).toBe(false)
  })

  it.each([
    { how: "refuses", answer: async () => ({ ok: false as const, error: "The store is closed" }) },
    { how: "fails", answer: async (): Promise<never> => { throw new Error("The store is closed") } },
  ])("brings the box back and says why when the runtime $how", async ({ answer }) => {
    const t = await mount(messages(2), at("m1", CONTENT), {}, answer)
    expect(t.dismiss()).toBe(true)
    await t.settle()
    expect(t.row("Since yesterday")).toBeGreaterThanOrEqual(0)
    expect(t.toasts).toEqual([{ message: "The store is closed", variant: "error" }])
  })

  it("opens the message, the agent, and the workflow that a line came from", async () => {
    const t = await mount(messages(2), at("m1", CONTENT))
    for (const line of ["Choose whether", "The agents list", "A question now"]) {
      await t.result.mockMouse.click(4, t.row(line))
      await t.settle()
    }
    expect(t.opened).toEqual(["m3", { kind: "session", sessionId: "child" }, { kind: "workflow", workflowId: "flow" }])
  })

  it("keeps the opened details and the headline stage through scrolling away and a tab switch", async () => {
    const t = await mount(messages(400), at("m399"), { height: 30 })
    await t.setView(at("m399", CONTENT))
    await t.wheel("up", 300)
    expect(t.row("Since yesterday")).toBe(-1)
    await t.wheel("down", 400)
    expect(t.row("Show 3 details")).toBeGreaterThanOrEqual(0)
    await t.show("other")
    expect([t.row("OTHER") >= 0, t.row("Since yesterday")]).toEqual([true, -1])
    await t.show("chat")
    await t.click("Show 3 details")
    await t.show("other")
    await t.show("chat")
    expect(t.row("Needs you")).toBeGreaterThanOrEqual(0)
  })
})
