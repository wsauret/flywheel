/** @jsxImportSource @opentui/solid */

import { describe, expect, it } from "bun:test"
import { createSignal } from "solid-js"
import type { BackgroundLinks, BackgroundWorkRow } from "../../../../src/protocol/session/background-index-protocol-types.js"
import type { BackgroundTab } from "../../../../src/protocol/client/work/background-index.js"
import { useBackgroundModal, type BackgroundModalHook } from "../../../../src/tui/hooks/overlays/modals/use-background-modal.js"
import { contrastRatio } from "../../../../src/protocol/settings/color-contrast.js"
import { createModalStack } from "../../../../src/tui/components/modal-stack.js"
import { runtimeDispatch } from "../../../helpers/runtime-dispatch.js"

const [{ testRender }, { ThemeProvider, useTheme }, { BackgroundModal }, { BOLD }] = await Promise.all([
  import("../../../helpers/tui-render.js"),
  import("../../../../src/tui/context/theme.js"),
  import("../../../../src/tui/modals/background-modal.js"),
  import("../../../../src/tui/terminal/text-attributes.js"),
])

const agent = (id: string, title: string, status: BackgroundWorkRow["status"], startedAtMs: number, fields: Partial<BackgroundWorkRow> = {}): BackgroundWorkRow => ({
  id, kind: "subagent", title, status, startedAtMs, cardToolUseId: `toolu_${id}`, target: { kind: "session", sessionId: id },
  ...(status === "running" || status === "waiting_on_parent" ? { stop: { sessionId: "chat", toolUseId: `toolu_${id}` } } : {}), ...fields,
})
const command = (id: string, title: string, status: BackgroundWorkRow["status"], startedAtMs: number, fields: Partial<BackgroundWorkRow> = {}): BackgroundWorkRow => ({
  id, kind: "command", title, status, startedAtMs, cardToolUseId: id, ...(status === "running" ? { stop: { sessionId: "chat", toolUseId: id } } : {}), ...fields,
})

/** The work of the chosen pictures. */
const WORK: readonly BackgroundWorkRow[] = [
  agent("build", "Build the new list", "running", 10, { kind: "workflow", progress: { done: 3, total: 7, failed: 0, running: 2, active: ["Rows", "Header"] } }),
  agent("check", "Check keyboard and VoiceOver", "running", 20, { persona: "Ui Tester", model: "gpt-6.3-astra", effort: "medium" }),
  agent("find", "Find the VoiceOver label rules", "waiting_on_parent", 30, { parentRowId: "check", model: "claude-sonnet-5.6", effort: "medium" }),
  agent("verify", "Verify on Windows", "failed", 5, { kind: "workflow", progress: { done: 1, total: 3, failed: 1, running: 0, active: [] } }),
  agent("measure", "Measure scrolling on iPhone", "completed", 4, { durationMs: 451_000, model: "claude-opus-5.6", effort: "low" }),
  agent("audit", "Audit the current phone layout", "completed", 3, { durationMs: 248_000, model: "claude-opus-5.6", effort: "low" }),
  command("serve", "Serve the preview page", "running", 1, { watch: true }),
  command("tests", "Run the web client tests", "completed", 2, { exitCode: 0, durationMs: 48_200 }),
]

/** Mounts the list over its real controller. */
async function mount(initial: readonly BackgroundWorkRow[], options: { width?: number; height?: number; tab?: BackgroundTab; mode?: "dark" | "light"; output?: { [id: string]: { content: string } } } = {}) {
  const [rows, setRows] = createSignal(initial)
  const [links, setLinks] = createSignal<BackgroundLinks>({})
  const urls: string[] = []
  const [output, setOutput] = createSignal(options.output ?? {})
  const modals = createModalStack()
  const opened: unknown[] = []
  const landed: string[] = []
  const stopped: string[] = []
  let hook!: BackgroundModalHook
  let theme!: ReturnType<typeof useTheme>["theme"]
  function Harness() {
    theme = useTheme().theme
    hook = useBackgroundModal({
      modal: modals, renderModal: () => null, showToast: () => {}, navigateToProcess: (id) => { landed.push(id) }, openTarget: (target) => { opened.push(target) },
      openLink: (url) => { urls.push(url) }, revealQuestion: () => {},
      createSessionSurface: () => { throw new Error("no subagent runs a command here") },
      signals: {
        foregroundId: () => "chat", streamingToolText: output, roleView: () => undefined, ensureRoleViews: () => {},
        pendingQuestion: () => undefined,
        backgroundIndex: { follow: () => () => {}, start: () => {}, refresh: () => {}, state: () => ({ status: "ready", rows: rows(), ...links() }) },
      },
      appService: { dispatch: runtimeDispatch({ "background.terminate": async ({ toolUseId }) => { stopped.push(toolUseId); return { ok: true } } }) },
    })
    hook.openBackgroundModal({ tab: options.tab ?? "agents" })
    return <box width="100%" height="100%" alignItems="center" justifyContent="center">
      <BackgroundModal tab={hook.backgroundModalTab()} view={hook.backgroundModalView} tail={hook.backgroundModalTail} togglesOutput={hook.backgroundModalTogglesOutput}
        onClose={() => {}} onRowClick={hook.pressBackgroundRow} onStopClick={hook.stopBackgroundRow} onTab={hook.setBackgroundTab}
        cancelQuestion={hook.backgroundModalCancelQuestion()} onCancelAnswer={hook.answerBackgroundCancel} />
    </box>
  }
  const rendered = await testRender(() => <ThemeProvider mode={options.mode ?? "dark"}><Harness /></ThemeProvider>, { width: options.width ?? 120, height: options.height ?? 40 })
  await rendered.flush()
  const lines = () => rendered.captureCharFrame().split("\n")
  const at = (text: string) => { const y = lines().findIndex((line) => line.includes(text)); return { y, x: lines()[y]?.indexOf(text) ?? -1 } }
  return {
    rendered, setRows, setLinks, urls, setOutput, opened, landed, stopped, lines, at, theme: () => theme,
    screen: () => rendered.captureCharFrame(),
    /** What the frame holds, without its border and margins. */
    body: () => lines().filter((line) => line.includes("│")).map((line) => line.slice(line.indexOf("│") + 1, line.lastIndexOf("│")).trimEnd()).filter((line) => line.trim() !== "").map((line) => line.slice(2)),
    span: (text: string) => rendered.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes(text)),
    async press(name: string) { modals.stack[0]?.onKey?.({ name }); await rendered.flush() },
    async click(text: string) { const { x, y } = at(text); if (y < 0) throw new Error(`not on screen: ${text}`); await rendered.mockMouse.click(x + 1, y); await rendered.flush() },
    [Symbol.dispose]() { rendered.renderer.destroy() },
  }
}

describe("BackgroundModal", () => {
  it("keeps the selected agent when links arrive, previews three, and opens an older link", async () => {
    using list = await mount([WORK[0]!, WORK[3]!, WORK[4]!], { width: 48, height: 40 })
    const pullRequests = [4, 3, 2, 1].map(n => ({
      label: `acme/mobile#${n}`, url: `https://github.com/acme/mobile/pull/${n}`,
    }))
    list.setLinks({ pullRequests })
    await list.rendered.flush()
    const order = () => list.body().filter((line) => /^(?:Working|Pull requests|Failed|Finished)|acme/.test(line.trim())).map((line) => line.trim())
    expect(order()).toEqual(["Working 1", "Pull requests", "acme/mobile#4  ↗", "acme/mobile#3  ↗", "acme/mobile#2  ↗", "Failed 1", "Finished 1"])
    expect(list.screen()).toContain("> ● Build the new list")
    expect(list.screen()).toContain("acme/mobile#2")
    expect(list.screen()).not.toContain("acme/mobile#1")
    await list.click("Show all 4")
    await list.press("up")
    expect(list.screen()).toContain("> acme/mobile#1")
    await list.press("return")
    await list.click("acme/mobile#4")
    expect(list.urls).toEqual(["https://github.com/acme/mobile/pull/1", "https://github.com/acme/mobile/pull/4"])
    await list.click("Show fewer")
    await list.press("up")
    expect(list.screen()).toContain("> acme/mobile#2")
    list.setLinks({ pullRequests: [{ label: "acme/mobile#5", url: "https://github.com/acme/mobile/pull/5" }, ...pullRequests] })
    await list.rendered.flush()
    expect(list.screen()).toContain("> acme/mobile#2")
    expect(list.screen()).toContain("Show fewer")
    await list.press("return")
    expect(list.urls.at(-1)).toBe("https://github.com/acme/mobile/pull/2")
    await list.click("Show fewer")
    expect(list.screen()).not.toContain("acme/mobile#2")
    list.setRows([WORK[3]!, WORK[4]!])
    await list.rendered.flush()
    expect(order()).toEqual(["Pull requests", "acme/mobile#5  ↗", "acme/mobile#4  ↗", "acme/mobile#3  ↗", "Failed 1", "Finished 1"])
    list.setRows([WORK[0]!])
    await list.rendered.flush()
    await list.click("Build the new list")
    expect(list.opened).toEqual([{ kind: "session", sessionId: "build" }])
  })

  it("draws the tabs, the groups and the joined nested agent as chosen, wide and narrow", async () => {
    using wide = await mount(WORK)
    expect(wide.body()).toEqual([
      "Agents 6    Commands 2                                                                   x",
      "Working 3",
      "> ● Build the new list                             3 of 7 done",
      "    Workflow · Rows, Header running",
      "  ● Check keyboard and VoiceOver                   Running",
      "  │ Subagent · Ui Tester · gpt-6.3-astra medium",
      "  └─ ○ Find the VoiceOver label rules              Waiting on parent",
      "       Subagent · claude-sonnet-5.6 medium",
      "Failed 1",
      "  ✗ Verify on Windows                              1 of 3 done",
      "    Workflow · 1 failed",
      "Finished 2",
      "  ✓ Measure scrolling on iPhone                    7m 31s",
      "    Subagent · claude-opus-5.6 low",
      "  ✓ Audit the current phone layout                 4m 8s",
      "    Subagent · claude-opus-5.6 low",
      "    enter open · x cancel · c show in conversation · tab commands · ↑↓ move · esc close",
    ])
    using narrow = await mount(WORK, { width: 48, height: 60 })
    expect(narrow.body().slice(1, 11)).toEqual([
      "Working 3",
      "> ● Build the new list",
      "    Workflow · 3 of 7 done",
      "    Rows, Header running",
      "  ● Check keyboard and VoiceOver",
      "  │ Subagent · Ui Tester · Running",
      "  │ gpt-6.3-astra medium",
      "  └─ ○ Find the VoiceOver label rules",
      "       Subagent · Waiting on parent",
      "       claude-sonnet-5.6 medium",
    ])
    expect(narrow.screen()).toContain("Workflow · 1 of 3 done · 1 failed")
  })

  it("marks the state by color, leaves the titles of failed and finished agents undimmed, and shows the highlight with a mark and a bold title", async () => {
    for (const mode of ["dark", "light"] as const) {
      using list = await mount(WORK, { mode })
      const theme = list.theme()
      expect(list.span("✗")?.fg.equals(theme.error)).toBe(true)
      expect(list.span("✓")?.fg.equals(theme.success)).toBe(true)
      expect(list.span("●")?.fg.equals(theme.primary)).toBe(true)
      // An agent that waits on its parent never looks like one that needs the person.
      expect(list.span("○")?.fg.equals(theme.textMuted)).toBe(true)
      for (const title of ["Build the new list", "Verify on Windows", "Audit the current phone layout"]) expect(list.span(title)?.fg.equals(theme.text)).toBe(true)
      expect(list.span("Build the new list")!.attributes & BOLD).toBe(BOLD)
      expect(list.span("Verify on Windows")!.attributes & BOLD).toBe(0)
      expect(list.span("Build the new list")!.bg.equals(list.span("Verify on Windows")!.bg)).toBe(false)
      expect(list.span(">")?.fg.equals(theme.primary)).toBe(true)
    }
  })

  it("a finished agent's row shows its result under its name in at most two lines, with its model on the line of its type and time", async () => {
    const rows = [
      agent("parent", "Ship the list", "completed", 3, { persona: "Ship", model: "opus", effort: "low", durationMs: 194_000, result: "Published one commit to the main branch. No newer remote work was present, and every one of the checks passed again." }),
      agent("nested", "Check", "completed", 2, { parentRowId: "parent", model: "opus", effort: "low", durationMs: 5_000, result: "All passed." }),
      agent("none", "No result", "completed", 1, { persona: "General", model: "opus", effort: "low", durationMs: 5_000 }),
    ]
    using narrow = await mount(rows, { width: 48, height: 40 })
    expect(narrow.body().slice(1, 12)).toEqual([
      "Finished 3",
      "> ✓ Ship the list",
      "  │ Published one commit to the main",
      "  │ branch. No newer remote work was pre…",
      "  │ Subagent · Ship · 3m 14s · opus low",
      "  └─ ✓ Check",
      "       All passed.",
      "       Subagent · 5s · opus low",
      "  ✓ No result",
      "    Subagent · General · 5s",
      "    opus low",
    ])
    using wide = await mount(rows)
    expect(wide.body().slice(2, 6)).toEqual([
      "> ✓ Ship the list                                  3m 14s",
      "  │ Published one commit to the main branch. No",
      "  │ newer remote work was present, and every one o…",
      "  │ Subagent · Ship · opus low",
    ])
    for (const mode of ["dark", "light"] as const) {
      using list = await mount(rows, { mode })
      const on = (text: string) => { const span = list.span(text)!; return contrastRatio(span.fg, span.bg) }
      const steps = [on("Ship the list"), on("Published one"), on("Subagent · Ship")]
      expect(steps).toEqual(steps.toSorted((a, b) => b - a))
      expect(steps.at(-1)).toBeGreaterThanOrEqual(4.5)
      expect(list.span("Ship the list")?.fg.equals(list.theme().textBright)).toBe(true)
      expect(list.span("No result")?.fg.equals(list.theme().text)).toBe(true)
    }
  })

  it("a click opens an agent, chooses a tab and folds Finished out, and starts no text selection", async () => {
    const finished = Array.from({ length: 7 }, (_, index) => agent(`done-${index}`, `Finished ${index}`, "completed", index, { durationMs: 1_500 }))
    using list = await mount([...finished, WORK[6]!], { height: 60 })
    expect(list.screen()).not.toContain("Finished 1 ")
    await list.click("Show all 7")
    await list.press("up")
    expect(list.screen()).toContain("Finished 0")
    await list.click("Commands 1")
    expect(list.screen()).toContain("Serve the preview page")
    expect(list.screen()).not.toContain("Finished 0")
    await list.click("Agents 7")
    await list.click("Finished 0")
    expect(list.opened).toEqual([{ kind: "session", sessionId: "done-0" }])
    expect(list.rendered.renderer.getSelection()).toBeNull()
  })

  it("draws a command with its outcome, its output and a Stop of its own", async () => {
    using list = await mount(WORK, { tab: "commands", output: { serve: { content: "GET / 200\nOUTPUT-END" } } })
    expect(list.body().slice(1, 7)).toEqual([
      "Working 1", expect.stringMatching(/^> ▸ ● Serve the preview page +Stop$/), "      Running · watch",
      "Finished 1", "    ✓ Run the web client tests", "      Completed · exit 0 · 48.2s",
    ])
    expect(list.screen()).toContain("enter show in conversation · space output · x stop · tab agents")
    await list.press("space")
    expect(list.at("OUTPUT-END").y).toBeLessThan(list.at("Run the web client tests").y)
    expect(list.screen()).toContain("Recent output")
    // The Stop is no press on the row, which would show the command's card.
    await list.click("Stop")
    expect([list.stopped, list.landed]).toEqual([["serve"], []])
    // A command that ends moves under Finished with its highlight and its open output.
    list.setRows([...WORK, command("lint", "Lint", "running", 3)].map((row) => row.id === "serve" ? command("serve", row.title, "stopped", 1, { durationMs: 1_000 }) : row))
    await list.rendered.flush()
    expect(list.body().slice(1)).toEqual([
      "Working 1", expect.stringMatching(/^  ▸ ● Lint +Stop$/), "      Running",
      "Finished 2", "    ✓ Run the web client tests", "      Completed · exit 0 · 48.2s",
      "> ▾ – Serve the preview page", "      Stopped · 1.0s", "      Recent output", "      GET / 200", "      OUTPUT-END",
      expect.stringContaining("enter show in conversation · space output · tab agents"),
    ])
    await list.click("Run the web client tests")
    expect(list.landed).toEqual(["tests"])
  })

  it("stands each group of commands right under its heading, with one blank line between rows", async () => {
    using list = await mount([
      command("a", "Serve", "running", 1), command("b", "Watch", "running", 2),
      command("c", "Build", "completed", 3, { exitCode: 0, durationMs: 2_000 }), command("d", "Test", "failed", 4, { exitCode: 1, durationMs: 29_700 }), command("e", "Measure", "cancelled", 5, { durationMs: 124_000 }),
    ], { tab: "commands", height: 30 })
    const text = list.lines().filter((line) => line.includes("│")).map((line) => line.slice(line.indexOf("│") + 3, line.lastIndexOf("│")).replace(/ +Stop *$/, " Stop").trimEnd())
    expect(text.slice(text.indexOf("Working 2"), text.indexOf("Working 2") + 17)).toEqual([
      "Working 2", "> ▸ ● Serve Stop", "      Running", "", "  ▸ ● Watch Stop", "      Running", "",
      "Finished 3", "    – Measure", "      Canceled · 2m 4s", "", "    ✗ Test", "      Failed · exit 1 · 29.7s", "", "    ✓ Build", "      Completed · exit 0 · 2.0s", "",
    ])
  })

  it("a click on the control of a long tab shows the older commands above it, and the footer names what Enter does there", async () => {
    using list = await mount(Array.from({ length: 202 }, (_, index) => command(`tool-${index}`, `Process ${index}.`, "completed", index)), { tab: "commands" })
    expect(list.body().slice(1, 3)).toEqual(["Finished 202", ">   ✓ Process 201."])
    await list.press("up")
    expect(list.screen()).toContain("enter show 2 older commands · tab agents")
    await list.click("Show 2 older commands")
    await list.press("up")
    expect(list.screen()).toMatch(/> +✓ Process 0\./)
    await list.press("down")
    expect(list.screen()).toContain("enter show fewer · tab agents")
  })

  it("keeps the reader's place through a refresh, a question and growing output, and a tab shows its highlight again", async () => {
    const rows = Array.from({ length: 20 }, (_, index) => command(`tool-${index}`, `Process ${index}`, "running", index))
    const agents = Array.from({ length: 12 }, (_, index) => agent(`agent-${index}`, `Agent ${index}`, "running", index))
    using list = await mount([...rows, ...agents], { tab: "commands", width: 70, height: 24, output: { "tool-0": { content: "first" } } })
    const top = () => list.lines().find((line) => /Process \d/.test(line))?.trim()
    await list.press("space")
    for (let index = 0; index < 10; index++) { await list.rendered.mockMouse.scroll(10, 10, "down"); await list.rendered.flush() }
    const anchor = top()
    expect(anchor).not.toContain("Process 0")
    list.setRows([...rows.map((row, index) => index === 0 ? { ...row, status: "completed" as const } : { ...row }), ...agents])
    list.setOutput({ "tool-0": { content: Array.from({ length: 12 }, (_, index) => `line ${index}`).join("\n") } })
    await list.rendered.flush()
    expect(top()).toBe(anchor)
    await list.press("down")
    expect(list.screen()).toMatch(/> ▸ ● Process 1 /)
    await list.press("tab")
    for (let index = 0; index < 11; index++) await list.press("down")
    expect(list.screen()).toContain("> ● Agent 11")
    // The question about a child stands in the footer's place, and the list keeps its row.
    await list.press("x")
    expect(list.screen()).toContain("Cancel Agent 11?")
    expect(list.screen()).toContain("Canceled work is final and cannot resume.")
    expect(list.screen()).toContain("╰")
    await list.click("Keep agent")
    expect(list.stopped).toEqual([])
    await list.press("tab")
    expect(list.screen()).toMatch(/> ▸ ● Process 1 /)
    await list.press("tab")
    expect(list.screen()).toContain("> ● Agent 11")
  })

  it("shows the heading of a group with the first row under it when the highlight comes from below", async () => {
    using list = await mount([
      ...Array.from({ length: 12 }, (_, index) => agent(`w${index}`, `Worker ${index}`, "running", index)),
      ...Array.from({ length: 12 }, (_, index) => agent(`f${index}`, `Failure ${index}`, "failed", index)),
    ], { height: 24 })
    await list.press("up")
    expect(list.screen()).toMatch(/> ✗ Failure 11 /)
    expect(list.screen()).not.toContain("Working 12")
    await list.press("down")
    expect(list.screen()).toMatch(/> ● Worker 0 /)
    expect(list.screen()).toContain("Working 12")
    await list.press("up")
    for (let index = 0; index < 11; index++) await list.press("up")
    expect(list.screen()).toMatch(/> ✗ Failure 0 /)
    expect(list.screen()).toContain("Failed 12")
  })

  it.each([[40, 24], [80, 24]])("wraps titles and the footer whole and keeps the frame on a %sx%s screen (PI-INTERACTION-192)", async (width, height) => {
    const goal = "Implement versioned workflow recovery so interrupted work can resume with its original settings"
    using list = await mount([agent("root", goal, "running", 1), agent("child", goal, "completed", 2, { parentRowId: "root" }), ...Array.from({ length: 12 }, (_, index) => agent(`a${index}`, `Agent ${index}`, "failed", index))], { width, height })
    const bottom = () => list.lines().findIndex((line) => line.includes("╰"))
    const place = bottom()
    expect(place).toBeGreaterThan(0)
    // No word of a title is cut, also beside its state.
    for (const word of goal.split(" ")) expect(list.screen()).toContain(word)
    for (const hint of ["enter open", "x cancel", "c show in conversation", "tab commands", "↑↓ move", "esc close"]) expect(list.screen()).toContain(hint)
    // A final child admits no Cancel, and the shorter footer moves nothing.
    await list.press("down")
    expect(list.screen()).not.toContain("x cancel")
    expect(bottom()).toBe(place)
    await list.press("tab")
    expect(list.screen()).toContain("No commands in this session")
    expect(list.screen()).toContain("tab agents")
    expect(list.screen()).not.toContain("enter")
  })
})
