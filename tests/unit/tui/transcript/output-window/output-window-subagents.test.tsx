/** @jsxImportSource @opentui/solid */
import { expect, it, mock } from "bun:test"
import { testRender } from "../../../../helpers/tui-render.js"
import { createRoot, createSignal, type Accessor } from "solid-js"
import type { AgentGroupBlock, AnyBlock } from "../../../../../src/infra/substrate/events/output-blocks.js"
import type { BackgroundIndexState } from "../../../../../src/protocol/client/work/background-index.js"
import type { BackgroundWorkRow } from "../../../../../src/protocol/session/background-index-protocol-types.js"
import { createNestedAgents, NestedAgentsProvider } from "../../../../../src/tui/context/agent-cards/nested-agents.js"
import { ThemeProvider } from "../../../../../src/tui/context/theme.js"
import { TickPoolProvider } from "../../../../../src/tui/context/tick-pool-context.js"
import { OutputWindow } from "../../../../../src/tui/transcript/output-window/output-window.js"
import type { RowProcessControls } from "../../../../../src/tui/transcript/output-blocks/stop-affordance.js"
import { createOutputTranscriptCache } from "../../../../../src/tui/transcript/transcript-store/create-output-transcript-cache.js"
import type { OutputTranscriptView } from "../../../../../src/tui/transcript/transcript-store/output-transcript-cache-types.js"
import { fakeRuntimeClient } from "../../hooks/_output-transcript-cache-fixtures.js"
import { transcriptOf } from "./_output-window-transcript.js"

const intro: Parameters<typeof OutputWindow>[0]["sessionIntro"] = {
  moduleRows: () => [], runtimeIdentity: () => ({ version: "0.0.1", buildId: null }), showBuild: () => false,
  projectRoot: () => "/scratch/project", accountHome: "/scratch", userDataRoot: "/scratch/.flywheel", branchName: () => undefined, branchUpdating: () => false,
  sessionKind: () => "chat", modelLabel: () => "model high", profileName: () => "default", fontTipDismissed: () => true,
  onOpenProfile: () => {}, availableWidth: () => 80, noProviderReady: () => false,
}

async function mount(transcript: OutputTranscriptView, processControls?: RowProcessControls, index: Accessor<BackgroundIndexState | undefined> = () => undefined) {
  return testRender(() => <ThemeProvider mode="dark"><TickPoolProvider><NestedAgentsProvider value={createNestedAgents(index)}>
    <OutputWindow layoutSlot={{}} wheel={{ baseRows: 1, frameShare: 1 }} transcript={transcript} running={false} sessionIntro={intro} processControls={processControls} />
  </NestedAgentsProvider></TickPoolProvider></ThemeProvider>, { width: 100, height: 20 })
}

it.each([{ place: "above the reader", scroll: 36 }, { place: "at the live end", scroll: 0 }])("keeps the reader's rows in place when the nested agents of a subagent arrive late $place", async ({ scroll }) => {
  const card = (id: string): AgentGroupBlock => ({
    kind: "agentGroup", containerKind: "subagent", id, toolUseId: `${id}-call`, totalToolCount: 0, label: "Explorer", description: `Goal of ${id}`,
    status: "completed", linkUri: `flywheel://session/${id}`, children: [], timestamp: 1, duration: 1_000,
  })
  const [index, setIndex] = createSignal<BackgroundIndexState>({ status: "loading" })
  const blocks: AnyBlock[] = [
    ...Array.from({ length: 6 }, (_, at): AnyBlock => ({ kind: "text", id: `before-${at}`, content: `before ${at}`, timestamp: 0 })), card("one"), card("two"),
    ...Array.from({ length: 30 }, (_, at): AnyBlock => ({ kind: "text", id: `after-${at}`, content: `after ${at}`, timestamp: 2 })),
  ]
  const result = await mount(transcriptOf(blocks), undefined, index)
  const shown = () => result.captureCharFrame().split("\n").map((line) => /(?:before|after) \d+/.exec(line)?.[0] ?? "").join("\n")
  try {
    await result.flush()
    for (let step = 0; step < scroll; step++) await result.mockMouse.scroll(5, 5, "up")
    await result.flush()
    const before = shown()
    expect(before).toMatch(/after/)
    const nested = (id: string, status: BackgroundWorkRow["status"], parentRowId?: string): BackgroundWorkRow => ({ id, kind: "subagent", status, startedAtMs: 1, title: id, cardToolUseId: "one-call", ...(parentRowId === undefined ? {} : { parentRowId }) })
    setIndex({ status: "ready", rows: [nested("one", "completed"), nested("first", "running", "one"), nested("deep", "running", "first")] })
    for (let pass = 0; pass < 3; pass++) await result.flush()
    expect(shown()).toBe(before)
    for (let step = scroll; step < 48; step++) await result.mockMouse.scroll(5, 5, "up")
    await result.flush()
    expect(result.captureCharFrame()).toMatch(/• Explorer · Goal of one.*\n {3}└ ✓ 2 agents working.*\n {5}└ ● first.*\n {7}└ ● deep.*\n[ █▄▀]*\n • Explorer · Goal of two/)
  } finally {
    result.renderer.destroy()
  }
})

it("offers Cancel on the line of a running subagent under the pointer in a transcript that was read, and none on a completed one", async () => {
  const card = (id: string, description: string, status: "active" | "completed"): AgentGroupBlock => ({
    kind: "agentGroup", containerKind: "subagent", id, toolUseId: `${id}-call`, totalToolCount: 0, label: "Explorer", description,
    status, model: "gpt-6-astra high", activeStartedAt: Date.now(), linkUri: `flywheel://session/${id}`, children: [], timestamp: 1,
  })
  const fake = fakeRuntimeClient({ s1: [card("finished", "Review the change", "completed"), card("running", "Trace recovery", "active")] })
  const { cache, dispose } = createRoot((disposeRoot) => ({ cache: createOutputTranscriptCache({ appService: fake.client }), dispose: disposeRoot }))
  await cache.open("s1")
  const stopChild = mock<NonNullable<RowProcessControls["onStopChild"]>>(() => {})
  const result = await mount(cache.bindSession(() => "s1"), {
    status: () => undefined, onDetach: () => {}, onStop: () => {}, onStopChild: stopChild,
  })
  try {
    await result.flush()
    const lines = () => result.captureCharFrame().split("\n")
    const finished = lines().findIndex((line) => line.includes("Review the change"))
    const running = lines().findIndex((line) => line.includes("Trace recovery"))
    const pointAt = async (row: number) => { await result.mockMouse.moveTo(6, row); await result.flush(); return lines()[row]! }
    // One blank row stands between the two lines of a subagent and the next subagent.
    expect(running).toBe(finished + 3)
    expect(lines()[running - 1]!.trim()).toBe("")
    expect(await pointAt(finished)).not.toContain("Cancel")
    await result.mockMouse.click((await pointAt(running)).indexOf("Cancel") + 1, running)
    expect(stopChild.mock.calls).toEqual([["running-call", "Trace recovery", { kind: "subagent", interruptible: false }]])
  } finally {
    result.renderer.destroy()
    dispose()
  }
})
