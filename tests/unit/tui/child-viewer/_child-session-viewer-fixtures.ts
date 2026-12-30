import { projectFilesFrom } from "../../../helpers/project-files.js"
import type { createChildViewerOpener } from "../../../../src/tui/child-viewer/create-child-viewer-opener.js"
import { createChatSubmissions } from "../../../../src/protocol/client/chat/chat-submissions.js"
import type { SessionSurface } from "../../../../src/tui/hooks/state/sessions/create-session-surface.js"
import type { WorkflowCards } from "../../../../src/tui/modules/workflows/cards.js"
import { transcriptOf } from "../transcript/output-window/_output-window-transcript.js"
import type { ChildSessionBodyProps } from "../../../../src/tui/child-viewer/child-session-body.js"
import type { ViewerComposerHost } from "../../../../src/tui/child-viewer/child-session-viewer.js"
import { createComposerAttachSlot } from "../../../../src/tui/components/composer/attachments/create-composer-attach-slot.js"
import { createKeymap } from "../../../../src/tui/terminal/keymap/keymap.js"

/** Workflow cards for viewers that show no workflow card. */
export const noWorkflowCards: WorkflowCards = {
  follow: () => ({ release: () => {} }), view: () => undefined, live: () => [], hold: () => ({ release: () => {} }), row: () => undefined,
  choices: () => undefined, choose: () => {}, interrupt: () => {}, resume: () => {}, restart: () => {}, openAgent: () => {},
  roleView: () => undefined,
  configure: () => {}, models: { pendingLabel: () => undefined },
}


export function viewerSurface(kind: "subagent" | "workflow-agent", overrides: Partial<SessionSurface> = {}): SessionSurface {
  return {
    sessionId: () => "child",
    summary: () => ({
      id: "child", title: "Child", lifecycleState: "active", notices: [], lastUpdated: "", executionCwd: "/repo",
      parentSessionId: "parent", parentToolUseId: "tool-7",
      ...(kind === "subagent"
        ? { kind: "subagent" as const, inputMode: { kind: "message" as const }, admittedActions: ["session.send" as const] }
        : { kind: "workflow-agent" as const, workflowMembership: { kind: "attempt" as const, workflowId: "workflow", attemptId: "agent-1" }, inputMode: { kind: "message" as const }, admittedActions: ["session.send" as const] }),
      totalsLoading: false, totalCost: 0, totalBilledCost: 0, priceUnavailable: false,
      totalTokens: 0, contextPercent: 0, contextPromptTokens: 0, durationMs: 0,
    }),
    detail: () => null, loadResult: () => undefined, transcript: transcriptOf([]), outputView: () => undefined,
    status: () => undefined, budget: () => undefined,
    pendingQuestion: () => undefined, streamingToolText: () => ({}), streamingOutputChars: () => 0,
    agentState: () => "idle", interruptible: () => false, activeSubagentCount: () => 0, waitingOnBackgroundWork: () => false,
    activeBackgroundCommands: () => [], sessionKind: () => kind, sessionState: () => "active",
    elapsed: () => 0, pageOutput: () => {},
    ...overrides,
  }
}

export function childBodyProps(): Pick<ChildSessionBodyProps, "layoutSlot" | "createProcessControls" | "sessionIntro" | "showThinking" | "diffColors" | "roleView" | "childStatus" | "ensureChildViews" | "modelLabel" | "onOpenModel" | "transcriptInView" | "onOpenBackground" | "followBackground"> {
  return {
    layoutSlot: {},
    createProcessControls: () => ({ status: () => undefined, onDetach: () => {}, onStop: () => {} }),
    sessionIntro: { runtimeIdentity: () => ({ version: "test", buildId: null }), showBuild: () => false, projectRoot: () => "/repo", accountHome: "/home", userDataRoot: "/home/.flywheel",
      branchName: () => undefined, modelLabel: () => undefined, profileName: () => undefined,
      fontTipDismissed: () => true, onOpenProfile: () => {}, moduleRows: () => [] },
    showThinking: () => false, diffColors: () => "theme", roleView: () => undefined, childStatus: () => ({ waitingOn: undefined }), ensureChildViews: () => {},
    modelLabel: () => undefined, onOpenModel: () => {}, transcriptInView: { show: () => {} }, onOpenBackground: () => {}, followBackground: () => () => {},
  }
}

/** The props the shell's viewer factory supplies to every viewer the opener pushes. */
export function openerViewerProps(overrides: Partial<ReturnType<Parameters<typeof createChildViewerOpener>[0]["viewer"]>> = {}): ReturnType<Parameters<typeof createChildViewerOpener>[0]["viewer"]> {
  return {
    ...childBodyProps(),
    createSurface: () => viewerSurface("subagent"),
    appService: { dispatch: async () => { throw new Error("unexpected dispatch") }, query: async () => { throw new Error("unexpected query") } },
    submissions: createChatSubmissions({ lanes: { onLane: () => () => {} }, dispatch: async () => { throw new Error("unexpected send") } }),
    readingsOf: () => [],
    ...overrides,
  }
}

/** A viewer composer's host with an empty clipboard and a slot of its own,
 *  and nowhere to say an attachment refusal. */
export function viewerComposer(overrides: Partial<ViewerComposerHost> = {}): ViewerComposerHost & { report: (message: string) => void } {
  return {
    keymap: createKeymap().keymap,
    slashCatalog: () => [
      { id: "effort", value: "/effort", title: "Effort", description: "Change the effort" },
      { id: "settings", value: "/settings", title: "Settings", description: "Change how it works", aliases: ["config"], footer: "/settings /config" },
      { id: "help", value: "/help", title: "Commands" },
    ],
    dispatchableNames: () => ["effort", "settings", "config", "set", "help", "resume"],
    commandFrequency: () => new Map([["settings", 3]]),
    history: { entries: () => ["earlier message"], add: () => {} },
    projectFiles: projectFilesFrom(),
    clipboard: { copy: async () => "clipboard", readImage: async () => null }, attachSlot: createComposerAttachSlot(), report: () => {}, ...overrides,
  }
}
