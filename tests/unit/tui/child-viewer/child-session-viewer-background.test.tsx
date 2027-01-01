/** @jsxImportSource @opentui/solid */
import { expect, mock, test } from "bun:test"
import { testRender } from "../../../helpers/tui-render.js"
import { ChildSessionViewer, createChildSessionViewerInput } from "../../../../src/tui/child-viewer/child-session-viewer.js"
import { ThemeProvider } from "../../../../src/tui/context/theme.js"
import { TickPoolProvider } from "../../../../src/tui/context/tick-pool-context.js"
import type { BackgroundModalTarget } from "../../../../src/tui/hooks/overlays/modals/use-background-modal.js"
import type { StatusView } from "../../../../src/protocol/session/status-protocol-types.js"
import { createSignal } from "solid-js"
import type { BackgroundTab } from "../../../../src/protocol/client/work/background-index.js"
import type { BackgroundWorkRow } from "../../../../src/protocol/session/background-index-protocol-types.js"
import { transcriptOf } from "../transcript/output-window/_output-window-transcript.js"
import { viewerSurface, viewerComposer } from "./_child-session-viewer-fixtures.js"
import { createChatSubmissions } from "../../../../src/protocol/client/chat/chat-submissions.js"

test("follows the subagent's index while open, opens it on Commands and Agents from the prompt bar, and lands in its viewer's transcript", async () => {
  const command: BackgroundWorkRow = { id: "bash-bg", kind: "command", title: "Background proof", startedAtMs: 1, cardToolUseId: "bash-bg", status: "running" }
  const [rows, setRows] = createSignal<readonly BackgroundWorkRow[]>([command])
  const status: StatusView = {
    activity: "idle", activityStartedAt: 0, settledOutputPosition: null, connectionState: "connected", activeSubagentCount: 0,
    activeBackgroundCommands: [], activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [], waitingOnBackgroundWork: true,
    startedAt: 0, streamingStartedAt: null, accumulatedActiveMs: 0,
    compactionStartedAt: null, replyWaits: [],
  }
  const loadAround = mock(async (_entryId: string) => {})
  const surface = viewerSurface("subagent", {
    status: () => status, waitingOnBackgroundWork: () => true,
    streamingToolText: () => ({ "bash-bg": { content: "viewer output" } }),
    transcript: { ...transcriptOf([{ kind: "text", id: "background-entry", content: "Background command output", timestamp: 1 }]), loadAround },
  })
  const input = createChildSessionViewerInput({ onClose: () => {}, dispatchCommand: async () => false, ...viewerComposer() })
  const onOpenBackground = mock((_target: BackgroundModalTarget, _tab: BackgroundTab) => {})
  const unfollow = mock(() => {})
  const followBackground = mock((_sessionId: string) => unfollow)
  const render = await testRender(() => <ThemeProvider mode="dark"><TickPoolProvider>
    <ChildSessionViewer sessionId="child" createSurface={() => surface} input={input} active={() => true} focused={() => true}
      layoutSlot={{}} appService={{ query: async () => { throw new Error("unexpected query") }, dispatch: async () => { throw new Error("unexpected dispatch") } }}
      submissions={createChatSubmissions({ lanes: { onLane: () => () => {} }, dispatch: async () => { throw new Error("unexpected send") } })}
      createProcessControls={() => ({ status: () => undefined, onDetach: () => {}, onStop: () => {} })}
      sessionIntro={{ runtimeIdentity: () => ({ version: "test", buildId: null }), showBuild: () => false, projectRoot: () => "/repo", accountHome: "/home", userDataRoot: "/home/.flywheel",
        branchName: () => undefined, branchUpdating: () => false, modelLabel: () => "Child model", profileName: () => undefined,
        fontTipDismissed: () => true, onOpenProfile: () => {}, moduleRows: () => [] }}
      showThinking={() => false} diffColors={() => "theme"} onClose={() => {}} showToast={() => {}}
      roleView={() => undefined} childStatus={() => ({ waitingOn: undefined })} linkDirectory={() => undefined} ensureChildViews={() => {}}
      modelLabel={() => "Child model"} onOpenModel={() => {}} transcriptInView={{ show: () => {} }} onOpenBackground={onOpenBackground} followBackground={followBackground} backgroundIndex={() => ({ status: "ready", rows: rows() })} readingsOf={() => []} />
  </TickPoolProvider></ThemeProvider>, { width: 100, height: 32 })
  try {
    await render.renderOnce()
    expect(followBackground.mock.calls).toEqual([["child"]])
    const lines = render.captureCharFrame().split("\n")
    const y = lines.findIndex((row) => row.includes("1 command running"))
    expect(y).toBeGreaterThanOrEqual(0)
    await render.mockMouse.click(lines[y]!.indexOf("1 command running") + 4, y)
    expect(onOpenBackground).toHaveBeenCalledWith({
      sessionId: "child", streamingToolText: surface.streamingToolText, navigateToProcess: expect.any(Function),
    }, "commands")
    // No agent, no count.
    expect(render.captureCharFrame()).not.toMatch(/working|Agents/)
    setRows([command, { ...command, id: "nested", kind: "subagent" }])
    await render.renderOnce()
    const shown = render.captureCharFrame().split("\n")
    expect(shown[y]).toMatch(/Waiting on work .*1 command running/)
    const top = shown.findIndex((row) => row.includes("● 1 working"))
    expect(shown[top]).toMatch(/● 1 working [─ ]+Child model ─╮/)
    await render.mockMouse.click(shown[top]!.indexOf("1 working"), top)
    expect(onOpenBackground.mock.calls.at(-1)?.[1]).toBe("agents")
    onOpenBackground.mock.calls[0]![0].navigateToProcess("background-entry")
    await render.renderOnce()
    expect(loadAround).toHaveBeenCalledTimes(1)
    expect(loadAround).toHaveBeenCalledWith("background-entry")
    expect(render.captureCharFrame()).toContain("Background command output")
    render.renderer.resize(34, 32)
    await render.renderOnce()
    expect(render.captureCharFrame()).toMatch(/● 1 working /)
    expect(unfollow).not.toHaveBeenCalled()
  } finally { render.renderer.destroy() }
  // The viewer's close ends its follow.
  expect(unfollow).toHaveBeenCalledTimes(1)
})
