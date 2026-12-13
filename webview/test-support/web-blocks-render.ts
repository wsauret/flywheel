import { createComponent } from "solid-js"
import { renderToString } from "solid-js/web"

import type { FrontendOutputBlock, FrontendToolEntry, FrontendToolStreamingText } from "../../src/protocol/runtime/app-service-types.js"
import type { HydratedOutputBlockBody } from "../../src/protocol/transcript/transcript-protocol-types.js"
import type { RoleAssignmentView } from "../../src/protocol/auth/role-protocol-types.js"
import type { StatusView } from "../../src/protocol/session/status-protocol-types.js"
import { createBlockDisclosure } from "../src/app/transcript/blocks/block-disclosure.js"
import { Block, createToolPresentation, TurnFoldBlock } from "../src/app/transcript/blocks/blocks.js"
import { foldWebTurns } from "../src/client/session/residents/turn-folds.js"
import { CompactToolRow } from "../src/app/transcript/blocks/compact-tool-row.js"
import type { RunRow } from "../../src/protocol/client/chat/transcript/tool-run-category.js"
import { foldTranscript } from "../../src/protocol/client/chat/transcript/transcript-model.js"
import { isReviewNotice } from "../../src/protocol/transcript/review-notice.js"
import { blockEndTimes, presentWebTranscript } from "../src/client/session/residents/tool-runs.js"
import { presentedBlock } from "../src/client/session/residents/presented-block-fixture.js"
import { fakeClient, fakeWebModuleHost } from "../src/app/client-context-fixture.js"
import { ClientContext } from "../src/app/client-context.js"
import { ToolGroupBlock } from "../src/app/transcript/blocks/tools/tool-group.js"
import { LocalUserMessage } from "../src/app/transcript/blocks/message/message.js"
import type { LocalChatSubmission } from "../../src/protocol/client/chat/chat-submissions.js"
import { TranscriptClock } from "../src/app/transcript/reading/row-time.js"
import { TurnChanges } from "../src/app/transcript/blocks/turn-changes.js"
import type { MutationEvidenceReader } from "../../src/protocol/client/chat/transcript/mutation-evidence.js"
import { WorkflowActivity } from "../src/modules/workflows/activity.js"
import { WorkflowsProvider, type WorkflowsClient } from "../src/modules/workflows/context.js"
import { ClientExtensionsProvider } from "../src/app/client-extensions.js"
import type { WebModuleClient } from "../src/web-module-client.js"

const workflows: WorkflowsClient = {
  host: fakeWebModuleHost(), choices: () => undefined, choose() {}, place: () => undefined, control() {}, open() {},
  configure() {}, models: { pendingLabel: () => undefined },
  subscribe: () => Object.assign(() => {}, { update() {} }),
}
const workflowExtension: WebModuleClient = {
  provide: render => render(), header: () => undefined, surface: () => undefined, input: () => undefined,
  coversConversation: () => false, openUri: () => false, move: () => false, back: () => false,
  block: {
    matches: block => block.kind === "agentGroup" && block.containerKind === "workflow",
    render: props => createComponent(WorkflowsProvider, {
      value: workflows,
      get children() { return createComponent(WorkflowActivity, props) },
    }),
  },
}

interface RenderBlockOptions {
  readonly inlineTime?: boolean | undefined
  readonly streaming?: FrontendToolStreamingText
  readonly body?: HydratedOutputBlockBody
  readonly reopened?: boolean
  readonly roles?: RoleAssignmentView
  /** Process membership; a test that does not name held commands holds none. */
  readonly processStatus?: Pick<StatusView, "activeBackgroundCommands" | "activeForegroundBashToolCallIds"> & Partial<Pick<StatusView, "processorHeldToolCallIds">>
  /** The status every linked child session reports. */
  readonly childStatus?: StatusView
  readonly collapsed?: boolean
  /** Opens a watch row, which renders closed otherwise. */
  readonly openWatch?: boolean
  readonly canOpenFiles?: boolean
  readonly now?: number
  readonly end?: number
  readonly tailCanGrow?: boolean
  readonly mutationEvidence?: MutationEvidenceReader
}

function processStatus(options: RenderBlockOptions) {
  return options.processStatus === undefined ? undefined : { processorHeldToolCallIds: [], ...options.processStatus }
}

export function renderBlock(block: FrontendOutputBlock, options: RenderBlockOptions = {}): string {
  return renderToString(() => createComponent(TranscriptClock.Provider, {
    value: { now: () => options.now ?? Date.now(), end: () => options.end },
    get children() { return createComponent(ClientContext.Provider, {
      value: fakeClient(),
      get children() { return createComponent(ClientExtensionsProvider, {
        value: [workflowExtension],
        get children() { return blockComponent(block, options) },
      }) },
    }) },
  }))
}

function blockComponent(block: FrontendOutputBlock, options: RenderBlockOptions = {}) {
  const disclosure = createBlockDisclosure()
  if ((block.kind === "tool" || isReviewNotice(block) || (block.kind === "userMessage" && block.from?.relation !== "parent")) && !options.collapsed) {
    const key = `${block.kind}:${block.id}`
    disclosure.setOpen("session-1", key, true)
    if (options.reopened === true) {
      disclosure.setOpen("session-1", key, false)
      disclosure.setOpen("session-1", key, true)
    }
  }
  if (block.kind === "system" && options.openWatch === true) disclosure.setOpen("session-1", `watch:${block.id}`, true)
  return createComponent(Block, {
    block: presentedBlock(block),
    inlineTime: options.inlineTime,
    sessionId: "session-1",
    disclosure,
    body: options.body,
    mutationEvidence: options.mutationEvidence,
    canOpenFiles: options.canOpenFiles ?? false,
    onOpenFile: () => {},
    onHydrate: () => {},
    onTerminateBackground: () => {},
    onDetachBash: () => {},
    working: () => false,
    onHydrateGroup: () => {},
    onSelectSession: () => {},
    roleAssignments: {
      get: () => options.roles,
      subscribe: (_sessionId, listener) => { listener(options.roles); return () => {} },
    },
    statuses: { get: () => options.childStatus, subscribe: () => () => {} },
    streaming: options.streaming,
    processStatus: processStatus(options),
    writeSyntaxTheme: "vesper",
  })
}

type RegularToolEntry = Extract<FrontendToolEntry, { readonly status: "pending" | "streaming" | "completed" | "interrupted" }>

export function tool(overrides: Partial<RegularToolEntry> = {}): FrontendToolEntry {
  return {
    kind: "tool",
    id: "write-1",
    name: "write",
    presentation: { name: "Write", detail: "src/example.ts" },
    timestamp: 0,
    status: "streaming",
    fileChangeKind: "create",
    ...overrides,
  }
}

export function renderCompactRow(row: RunRow, onOpenFile?: (path: string, executionCwd: string | undefined) => void): string {
  return renderToString(() => createComponent(CompactToolRow, { row, onOpenFile }))
}

/** Renders the stretch of calls the way the transcript would: folded into a
 *  group, with each call's own row rendered through `renderBlock`. */
export function renderGroup(children: readonly FrontendOutputBlock[], options: RenderBlockOptions = {}): string {
  const [group] = presentWebTranscript(foldTranscript(children, false)).rows
  if (group?.kind !== "toolGroup") throw new Error("expected the calls to fold into one group")
  const ends = blockEndTimes(children)
  const timedGroup = { ...group, endTimestamp: options.end ?? group.endTimestamp }
  const disclosure = createBlockDisclosure()
  if (options.reopened) disclosure.setOpen("session-1", group.id, true)
  if (!options.collapsed) {
    for (const member of group.members) {
      if (member.kind === "userMessage" || (member.kind === "tool" && group.children.length === 1 && group.status !== "active" && !options.tailCanGrow)) {
        disclosure.setOpen("session-1", `${member.kind}:${member.id}`, true)
      }
    }
  }
  const presentation: Parameters<typeof ToolGroupBlock>[0]["presentation"] = (entry, key) => createToolPresentation({
    get entry() { return entry() },
    get disclosureId() { return key() },
    sessionId: "session-1", disclosure,
    body: options.body, mutationEvidence: options.mutationEvidence,
    streaming: options.streaming, processStatus: processStatus(options),
    canOpenFiles: options.canOpenFiles ?? false, onOpenFile() {}, onSelectSession() {},
    onHydrate() {}, onTerminateBackground() {}, onDetachBash() {}, working: () => false,
    writeSyntaxTheme: "vesper",
  })
  return renderToString(() => createComponent(TranscriptClock.Provider, {
    value: { now: () => options.now ?? Date.now(), end: id => ends.get(id) ?? options.end },
    get children() { return createComponent(ToolGroupBlock, { group: timedGroup, tailCanGrow: options.tailCanGrow ?? false, sessionId: "session-1", disclosure, processStatus: processStatus(options), presentation, row: (child, inlineTime) => blockComponent(child(), { ...options, inlineTime }) }) },
  }))
}

export function renderTurnFold(blocks: readonly FrontendOutputBlock[]): string {
  const fold = foldWebTurns(presentWebTranscript(foldTranscript(blocks, true)), true).rows.find(row => row.kind === "turnFold")
  if (fold?.kind !== "turnFold") throw new Error("expected a settled turn fold")
  return renderToString(() => createComponent(TurnFoldBlock, { fold, onToggle() {} }))
}

export function renderTurnChanges(blocks: readonly FrontendOutputBlock[], openPath?: string): string {
  const fold = foldWebTurns(presentWebTranscript(foldTranscript(blocks, true)), true).rows.find(row => row.kind === "turnFold")
  if (fold?.kind !== "turnFold") throw new Error("expected a settled turn fold")
  const disclosure = createBlockDisclosure()
  if (openPath) disclosure.setOpen("session-1", `${fold.id}:changes:${openPath}`, true)
  return renderToString(() => createComponent(TurnChanges, { fold, sessionId: "session-1", disclosure, bodies: {}, onHydrate() {}, projectRoot: "/project", executionCwd: "/project" }))
}

/** Renders a message this client sent that the runtime has not shown back yet. */
export function renderLocalMessage(entry: LocalChatSubmission): string {
  return renderToString(() => createComponent(LocalUserMessage, { entry, onEdit() {}, sessionId: "session-1", disclosure: createBlockDisclosure() }))
}
