import { batch, createComputed, createMemo, For, Match, on, Show, Switch, useContext, type JSX } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import { ClientContext, useClientExtensions } from "../../client-context.js"
import { markdownPreview } from "../../../../../src/protocol/client/work/markdown-preview.js"
import { toolActivity, toolProcess, type ProcessStatus } from "../../../../../src/protocol/client/chat/transcript/transcript-model.js"
import { reviewNoticeEntry, watchDeliveryWindow, watchRowView } from "../../../../../src/protocol/transcript/notice-rows.js"
import { splitFailureText } from "../../../../../src/protocol/transcript/failure-text.js"
import { isRefusedLaunchEntry } from "../../../../../src/protocol/transcript/refused-launch.js"
import type { StatusView } from "../../../../../src/protocol/session/status-protocol-types.js"
import type { RoleAssignmentView } from "../../../../../src/protocol/auth/role-protocol-types.js"
import { parseSessionLink } from "../../../../../src/protocol/client/session/session-links.js"
import { isReturnedInputNotice } from "../../../../../src/protocol/transcript/composer-returns.js"
import type { FrontendOutputBlock, FrontendToolEntry, FrontendToolStreamingText } from "../../../../../src/protocol/runtime/app-service-types.js"
import { disclosedCommand, fileChangeLines, isShellMutationEntry, mutationEvidenceNotices, rowPresentation, rowWritePolicy, selectFileChangeBody, showsShellMutationOutput, type FileChangeBody } from "../../../../../src/protocol/client/chat/transcript/file-change-body.js"
import type { WriteSyntaxThemeId } from "../../../../../src/protocol/settings/write-syntax-theme.js"

import type { ResidentBody } from "../../../../../src/protocol/client/chat/transcript/transcript-view.js"
import type { MutationEvidenceReader } from "../../../../../src/protocol/client/chat/transcript/mutation-evidence.js"
import type { BlockDisclosure } from "./block-disclosure.js"
import { FileDiff } from "./text/file-diff.js"
import { questionRecordRows } from "../../../client/questions/question-answer.js"
import { QuestionImage } from "./message/question-image.js"
import { mergeableRead, readRowLabel, readRowPath, showsMadePicture, type CallLine } from "../../../../../src/protocol/client/chat/transcript/tool-run-category.js"
import { ToolOutcome, toolRowDetail } from "./tool-outcome.js"
import { COMMAND_END_LABELS } from "../../../../../src/protocol/client/work/background-index.js"
import type { NestedAgents } from "../../../../../src/protocol/client/work/nested-agents.js"
import type { PresentedWebBlock, TurnFold } from "../../../client/session/residents/tool-runs.js"
import { turnFoldSummary } from "../../../client/session/residents/turn-folds.js"
import type { SessionReadingSource } from "../../../client/reading/session-reading.js"
import { ProcessActions } from "./process-actions.js"
import { createToolHydration, ToolBodyNotice, ToolText } from "./text/tool-output.js"
import { GrowingText } from "../../controls/growing-text.js"
import { PersonShellRow } from "./text/person-shell.js"
import { Markdown } from "./text/markdown-view.js"
import { ImageBoxes } from "./message/image-boxes.js"
import { UserMessage } from "./message/message.js"
import { writeSyntaxPresentation } from "./text/write-syntax.js"
import "../../../styles/blocks.css"
import "../../../styles/markdown.css"
import "../../../styles/write-syntax.css"
import { messageDisclosureEntry } from "../../../../../src/protocol/client/chat/message-sender.js"
import { isReviewNotice } from "../../../../../src/protocol/transcript/review-notice.js"
import { blockIdentity } from "../../../../../src/protocol/transcript/block-identity.js"
import { AgentGroup } from "./agents/agent-group.js"
import { BlockTime } from "../reading/row-time.js"

/** One transcript block.
 *
 *  Everything here is a projection of what the runtime already decided. The
 *  view chooses presentation and disclosure; it never derives status, identity,
 *  or ordering, all of which arrive settled. */

type FrontendQuestionBlock = Extract<FrontendOutputBlock, { kind: "question" }>
type SystemWatch = NonNullable<Extract<FrontendOutputBlock, { kind: "system" }>["watch"]>

interface ToolFileBodyMode {
  readonly bodyAvailable: boolean
  readonly advisory?: string
}

function toolFileBodyMode(entry: FrontendToolEntry, body: FileChangeBody): ToolFileBodyMode {
  if (entry.fileChangeKind === undefined) return { bodyAvailable: true }
  if (body.kind === "actual" && body.mutationEvidence !== undefined) return { bodyAvailable: true }
  if (entry.status === "error") return { bodyAvailable: false }
  if (body.kind === "advisory") return { bodyAvailable: false, advisory: body.message }
  return { bodyAvailable: true }
}

export interface BlockProps {
  inlineTime?: boolean
  block: PresentedWebBlock
  sessionId: string
  disclosure: BlockDisclosure
  /** The full body, once fetched, or with `newer` what the row showed before it. Absent means the wire form is all we have. */
  body?: ResidentBody | undefined
  mutationEvidence?: MutationEvidenceReader | undefined
  /** Whether the host can open a path. Without it a diff is evidence to read,
   *  not a door into an editor, and it must not offer one. */
  canOpenFiles: boolean
  onOpenFile: (path: string, executionCwd: string | undefined) => void
  onHydrate: (blockId: string) => void
  /** Stops or cancels the call `toolUseId` of the session `sessionId`. */
  onTerminateBackground: (sessionId: string, toolUseId: string) => void
  onDetachBash: (toolUseId: string) => void
  /** Whether the action under an action key runs, for a tool's Stop and Detach. */
  working: (key: string) => boolean
  /** Follows a link to another session, e.g. a workflow launched from this
   *  chat. `label` is the name the person tapped, which the destination shows
   *  until the session's own row names it, and `agentNodeId` the workflow
   *  agent the destination opens on, as a workflow card names it. */
  onSelectSession: (sessionId: string, label: string) => void
  initialMessageLabel?: string | undefined
  /** Present while a message is this client's own copy, before the runtime shows it. */
  delivery?: Parameters<typeof UserMessage>[0]["delivery"]
  roleAssignments: SessionReadingSource<RoleAssignmentView>
  /** The status of a child that an agent group card shows. */
  statuses: SessionReadingSource<StatusView>
  /** The agents that hang under a subagent's line, by the call that launched it. */
  nestedAgents: SessionReadingSource<NestedAgents>
  /** Live text for this block, when it is a tool that is still running. */
  streaming?: FrontendToolStreamingText | undefined
  processStatus?: ProcessStatus | undefined
  /** The block is the last of a running turn, so its text can still grow. */
  live?: boolean
  writeSyntaxTheme: WriteSyntaxThemeId
}

/** Modules replace only the blocks they own. Ordinary blocks keep their renderer. */
export function Block(props: BlockProps) {
  const contribution = useClientExtensions().find(client => client.block?.matches(props.block))?.block
  return contribution ? contribution.render(props) : <OrdinaryBlock {...props} />
}

function OrdinaryBlock(props: BlockProps) {
  return (
    <div class="timed-block">
    <Show when={props.block.kind !== "agentGroup" && (props.block.kind === "userMessage" || props.block.kind === "text" || props.block.kind === "thinking" || (props.block.kind === "tool" && !props.inlineTime))}>
      <BlockTime block={props.block} processStatus={props.processStatus} />
    </Show>
    <Switch fallback={null}>
      <Match when={props.block.kind === "userMessage" && props.block.injected ? props.block : undefined}>
        {(block) => <InjectedMessage content={block().content} disclosure={props.disclosure} sessionId={props.sessionId} id={blockIdentity(block())} />}
      </Match>

      <Match when={props.block.kind === "userMessage" && props.block.from && props.block.from.relation !== "parent" ? { block: props.block, from: props.block.from } : undefined}>
        {(message) => <Tool entry={messageDisclosureEntry(message().block, message().from)} disclosureId={`userMessage:${message().block.id}`}
          sessionId={props.sessionId} disclosure={props.disclosure} body={props.body}
          canOpenFiles={props.canOpenFiles} onOpenFile={props.onOpenFile} onSelectSession={props.onSelectSession}
          onHydrate={props.onHydrate} onTerminateBackground={props.onTerminateBackground}
          onDetachBash={props.onDetachBash} working={props.working} writeSyntaxTheme={props.writeSyntaxTheme} />}
      </Match>

      <Match when={props.block.kind === "userMessage" ? props.block : undefined}>
        {(block) => (
          <UserMessage block={block()} body={props.body} onHydrate={props.onHydrate} sessionId={props.sessionId} disclosure={props.disclosure} initialMessageLabel={props.initialMessageLabel} delivery={props.delivery} />
        )}
      </Match>

      <Match when={props.block.kind === "text" ? props.block : undefined}>
        {(block) => <div class="message"><Markdown class="block assistant" source={block().content} live={props.live === true} within={{ sessionId: props.sessionId, blockId: blockIdentity(block()) }} /></div>}
      </Match>

      {/* A thought reaches here only while Show thinking is on; the transcript
          filters the rest. Providers often obfuscate the reasoning stream, so
          the row leads with its first line and opens to whatever arrived. */}
      <Match when={props.block.kind === "thinking" ? props.block : undefined}>
        {(block) => <Thought content={block().content} streaming={block().status === "streaming"} disclosure={props.disclosure} sessionId={props.sessionId} id={blockIdentity(block())} />}
      </Match>

      <Match when={props.block.kind === "tool" ? props.block : undefined}>
        {(block) => (
          <Tool
            meta={props.inlineTime ? <BlockTime block={props.block} processStatus={props.processStatus} inline /> : undefined}
            entry={block()}
            sessionId={props.sessionId}
            disclosure={props.disclosure}
            body={props.body}
            mutationEvidence={props.mutationEvidence}
            canOpenFiles={props.canOpenFiles}
            onOpenFile={props.onOpenFile}
            onSelectSession={props.onSelectSession}
            onHydrate={props.onHydrate}
            onTerminateBackground={props.onTerminateBackground}
            onDetachBash={props.onDetachBash}
            working={props.working}
            streaming={props.streaming}
            processStatus={props.processStatus}
            writeSyntaxTheme={props.writeSyntaxTheme}
          />
        )}
      </Match>

      <Match when={props.block.kind === "question" ? props.block : undefined}>
        {(block) => <QuestionRecord block={block()} sessionId={props.sessionId} />}
      </Match>

      {/* Only a group passes inlineTime: there a review notice is one row of
          the group, and on its own it stays a notice. */}
      <Match when={props.inlineTime && isReviewNotice(props.block) ? props.block : undefined}>
        {(notice) => <Tool entry={reviewNoticeEntry(notice())} disclosureId={blockIdentity(notice())}
          sessionId={props.sessionId} disclosure={props.disclosure} mutationEvidence={props.mutationEvidence}
          canOpenFiles={props.canOpenFiles} onOpenFile={props.onOpenFile} onSelectSession={props.onSelectSession}
          onHydrate={props.onHydrate} onTerminateBackground={props.onTerminateBackground}
          onDetachBash={props.onDetachBash} working={props.working} writeSyntaxTheme={props.writeSyntaxTheme} />}
      </Match>

      <Match when={props.block.kind === "system" ? props.block : undefined}>
        {(block) => (
          <div class="block system" classList={{ error: block().level === "error", "returned-input": isReturnedInputNotice(block().id), watch: block().watch !== undefined }}>
            <Show when={block().watch} fallback={
              <Show when={block().level === "error"} fallback={block().message}>
                <FailureText text={block().message} />
              </Show>
            }>
              {(watch) => <WatchRowBody watch={watch()} message={block().message} sessionId={props.sessionId} disclosure={props.disclosure} disclosureId={`watch:${block().id}`} />}
            </Show>
          </div>
        )}
      </Match>

      <Match when={props.block.kind === "divider" ? props.block : undefined}>
        {(block) => <div class="divider"><span>{block().label}</span></div>}
      </Match>

      <Match when={props.block.kind === "agentGroup" ? props.block : undefined}>
        {(block) => (
          <AgentGroup
            block={block()}
            onSelectSession={props.onSelectSession}
            onTerminateBackground={props.onTerminateBackground}
            working={props.working}
            statuses={props.statuses}
            roleAssignments={props.roleAssignments}
            nestedAgents={props.nestedAgents}
            sessionId={props.sessionId}
          />
        )}
      </Match>

      <Match when={props.block.kind === "degraded"}>
        <div class="block system">Part of this transcript could not be displayed.</div>
      </Match>
    </Switch>
    </div>
  )
}

/** Reveals the work between the person's message and a settled final answer. */
export function TurnFoldBlock(props: { readonly fold: TurnFold; readonly onToggle: () => void }) {
  // Later output rebuilds the fold descriptor, even when this turn has not changed.
  const fold = createMemo(() => props.fold, undefined, {
    equals: (a, b) => a.open === b.open && a.timestamp === b.timestamp && a.duration === b.duration
      && (a.open || (a.rows.length === b.rows.length && a.rows.every((row, index) => row === b.rows[index]))),
  })
  const summary = createMemo(() => turnFoldSummary(fold()))
  return (
    <button class="disclosure turn-fold" aria-expanded={props.fold.open} onClick={props.onToggle}>
      <span class="chevron">{props.fold.open ? "▾" : "▸"}</span>
      <span>{summary()}</span>
    </button>
  )
}

/** Limit the plain preview without changing the source that opens below it. */
function summarise(content: string): string {
  const line = markdownPreview(content)
  return line.length > 120 ? `${line.slice(0, 119)}…` : line
}



/** A watch row: a muted label line, for an end how the watch ended in
 *  notice style, then the command's lines, as `watchRowView` selects them.
 *  The label of a summarized watch heads the row as a tool row's header does
 *  (PI-AGENT-159): its chevron, or its dot when it has no lines to open,
 *  takes the marker's place, and only its summary shortens to fit one line.
 *  A row keeps one label element, since its summary and its lines never
 *  change. */
function WatchRowBody(props: { watch: SystemWatch; message: string; sessionId: string; disclosure: BlockDisclosure; disclosureId: string }) {
  const open = () => props.disclosure.state(props.sessionId, props.disclosureId)().open
  const toggle = () => props.disclosure.setOpen(props.sessionId, props.disclosureId, !open())
  const view = createMemo(() => watchRowView(props, open()))
  const head = () => <>
    <span class="chevron">
      <Show when={view().expandable} fallback={<span class="marker-dot" />}>{open() ? "\u25be" : "\u25b8"}</Show>
    </span>
    <span class="watch-head-label">{view().label}</span>
    <Show when={view().counts}>{(counts) => <span class="watch-counts">{` · ${counts()}`}</span>}</Show>
  </>
  return <>
    <Show when={view().labelDiscloses} fallback={<div class="watch-label">{view().label}</div>}>
      <Show when={view().expandable} fallback={<div class="disclosure watch-head static">{head()}</div>}>
        <button class="disclosure watch-head" aria-expanded={open()} onClick={toggle}>{head()}</button>
      </Show>
    </Show>
    <Show when={view().ending}>{(text) => <div class="watch-summary">{text()}</div>}</Show>
    <Show when={view().lines.length > 0}><div class="watch-text">{view().lines.join("\n") || " "}</div></Show>
    <Show when={view().expandable && !view().labelDiscloses}>
      <button class="disclosure watch-more" aria-expanded={open()} onClick={toggle}>
        <span class="chevron">{open() ? "\u25be" : "\u25b8"}</span>
        <span class="tool-detail">{open() ? "Show fewer lines" : `${view().hidden} more lines`}</span>
      </button>
    </Show>
  </>
}

/** The model's reasoning, one muted line that opens to the full text. */
function Thought(props: { content: string; streaming: boolean; disclosure: BlockDisclosure; sessionId: string; id: string }) {
  const open = () => props.disclosure.state(props.sessionId, props.id)().open
  return (
    <div class="block thinking" classList={{ open: open(), streaming: props.streaming }}>
      <button class="disclosure" aria-expanded={open()} onClick={() => props.disclosure.setOpen(props.sessionId, props.id, !open())}>
        <span class="chevron">{open() ? "\u25be" : "\u25b8"}</span>
        <span class="tool-title">{props.streaming ? "Thinking…" : "Thought"}</span>
        <Show when={!open()}>
          <span class="tool-detail">{summarise(props.content)}</span>
        </Show>
      </button>
      <Show when={open()}>
        <Markdown class="thinking-body" source={props.content} live={props.streaming} within={{ sessionId: props.sessionId, blockId: props.id }} />
      </Show>
    </div>
  )
}

function FailureText(props: { text: string }) {
  const failure = createMemo(() => splitFailureText(props.text))
  return <>{failure().message}<Show when={failure().providerWords}>{words => <div class="provider-words">{words()}</div>}</Show></>
}

/** A runtime-injected message: the prompt of an agent of a workflow, a system nudge. It is
 *  plumbing the person can inspect, not something they said, so it renders the
 *  way the TUI renders it: one muted line, the body one click away. */
function InjectedMessage(props: { content: string; disclosure: BlockDisclosure; sessionId: string; id: string }) {
  const open = () => props.disclosure.state(props.sessionId, props.id)().open
  return (
    <div class="block injected" classList={{ open: open() }}>
      <button class="disclosure" aria-expanded={open()} onClick={() => props.disclosure.setOpen(props.sessionId, props.id, !open())}>
        <span class="chevron">{open() ? "\u25be" : "\u25b8"}</span>
        <span class="tool-title">{"\u21b3 System"}</span>
        <Show when={!open()}>
          <span class="tool-detail">{summarise(props.content)}</span>
        </Show>
      </button>
      <Show when={open()}>
        <Markdown class="thinking-body" source={props.content} within={{ sessionId: props.sessionId, blockId: props.id }} />
      </Show>
    </div>
  )
}

/** The line that a call shares, as its group holds it. */
interface SharedLine {
  readonly shared: CallLine
  /** A closed line of other calls than reads states how many failed. Each reason shows under its own row once the line opens. */
  readonly open: () => boolean
  readonly toggle: () => void
  /** Keeps the line open while the reader closes the call that opened it. */
  readonly keepOpen: () => void
  /** The script's next call can join the line. */
  readonly awaitsCall: () => boolean
}

export interface ToolProps extends Pick<BlockProps,
  | "sessionId" | "disclosure" | "body" | "mutationEvidence" | "streaming" | "processStatus" | "writeSyntaxTheme"
  | "canOpenFiles" | "onOpenFile" | "onSelectSession" | "onHydrate" | "onTerminateBackground" | "onDetachBash" | "working"
> {
  line?: SharedLine | undefined
  meta?: JSX.Element
  entry: FrontendToolEntry
  disclosureId?: string
}

function Tool(props: ToolProps) {
  const tool = createToolPresentation(props)
  return <Show when={props.entry.personShell} fallback={<ToolRow entry={props.entry} tool={tool} meta={props.meta} />}>
    <PersonShellRow entry={props.entry} tool={tool} onHydrate={props.onHydrate} />
  </Show>
}

/** One call. The row of the first call of a line also heads the line, so the
 *  row that showed the single call updates in place as others join. */
export function ToolRow(props: {
  entry: FrontendToolEntry
  tool: ReturnType<typeof createToolPresentation>
  meta?: JSX.Element
  onOpenOutput?: () => void
  /** The heading of the call's line comes above the call's own row, or leaves
   *  it. `call` is still laid out as it was before. */
  onOwnRow?: (call: HTMLElement) => void
}) {
  let call: HTMLElement | undefined
  const ownRow = createMemo(() => props.tool.lineCall() && props.tool.heading.line() !== undefined)
  // A computation runs before the page changes, and not when the call itself leaves.
  createComputed(on(ownRow, () => { if (call) props.onOwnRow?.(call) }, { defer: true }))
  const head = (heading: ReturnType<typeof createToolPresentation>["heading"]) =>
    <div class="tool-head" classList={{ "line-head": heading.line() !== undefined }} data-expansion-pending={(props.tool.continuation() && heading.expansionPending()) || undefined}>
      <Show when={!props.tool.continuation()}>
        <button class="disclosure" classList={{ static: heading.static() }} aria-expanded={heading.expanded()} aria-busy={heading.updating() || undefined} title={heading.hint()}
          onClick={() => {
            heading.activate()
            if (heading.expanded()) props.onOpenOutput?.()
          }}
          data-expansion-pending={heading.expansionPending() || undefined}
          data-watch-tool={props.entry.watchCommand && props.entry.id} data-watch-lines={props.entry.watchCommand?.lineCount}>
          {heading.marker}{heading.label}
        </button>
      </Show>
      {props.meta}
      {heading.actions}
    </div>
  return (
    <div class="block tool chain" ref={element => { call = element }} data-find-block={blockIdentity(props.entry)}
      classList={{ open: props.tool.open(), [`status-${props.entry.status}`]: true, "execute-summary": props.entry.runCategoryOverride === "execute" && !props.tool.fileHeading(),
        "line-continuation": props.tool.continuation(), "line-call": props.tool.lineCall(), "file-heading": props.tool.fileHeading(), handoff: props.entry.action === "handoff_write" }}>
      {head(props.tool.heading)}
      <Show when={ownRow()}>{head(props.tool.ownHeading)}</Show>
      {props.tool.notices}
      {props.tool.body}
    </div>
  )
}

/** Tool rows share their presentation with a collapsed command's controls.
 * The body owns hydration, so showing the controls never fetches output. */
export function createToolPresentation(props: ToolProps) {
  const extensions = useClientExtensions()
  const client = useContext(ClientContext)
  const disclosureKey = () => props.disclosureId ?? `tool:${props.entry.id}`
  const disclosure = () => props.disclosure.state(props.sessionId, disclosureKey())()
  /** Reads open together under their line. Any other call opens on its own, inside an open line. */
  const reads = () => props.line?.shared.reads ? props.line : undefined
  const open = () => reads()?.open() ?? (props.line?.open() !== false && (disclosure().chosen ? disclosure().open : showsMadePicture(props.entry)))
  const headsLine = () => props.line?.shared.id === disclosureKey()
  /** An open line whose calls show as rows of their own. */
  const lineCall = () => props.line !== undefined && reads() === undefined && props.line.open()
  const continuation = () => props.line !== undefined && !headsLine() && !lineCall()
  const watch = () => props.entry.watchCommand
  const title = () => watch() ? "Watch" : rowPresentation(props.entry, activity().active).name
  // The command a summary stands in for, which the open row shows above its output (PI-INTERACTION-198).
  const command = () => disclosedCommand(props.entry)
  const linkedSession = () => parseSessionLink(props.entry.linkUri)?.sessionId
  const readPath = () => props.canOpenFiles ? readRowPath(props.entry) : undefined
  const failedRead = () => props.entry.name === "read" && props.entry.status === "error"
  const detail = () => failedRead() ? props.entry.presentation.detail : toolRowDetail(props.entry, activity().active, fileChangeBody())
  // A summary is prose, so it reads in the body face; a command, a path, or a running line keeps the code face.
  const summarized = () => (watch() ? props.entry.presentation : rowPresentation(props.entry, activity().active)).summary !== undefined
  const imageCount = () => props.entry.imageCount ?? 0
  const hidesMessageOutput = () => props.entry.name === "message_session"
    && (invocationBody() !== undefined || (props.entry.invocationBodyOmittedBytes ?? 0) > 0 || props.entry.status === "error" || props.entry.status === "blocked")

  /** How much of this body the wire left out. The runtime truncates a tool body
   *  to a preview and states the loss in these two counts; a view that reads
   *  the preview and ignores them tells the reader an excerpt is the whole
   *  thing. */
  const omitted = () => ({
    contentLines: suppressesShellOutput() || hidesMessageOutput() ? 0 : props.entry.contentOmittedLines ?? 0,
    invocationBytes: props.entry.invocationBodyOmittedBytes ?? 0,
  })
  const anyOmitted = () => {
    const o = omitted()
    return o.contentLines > 0 || o.invocationBytes > 0
  }
  const fileChangeBody = createMemo(() => selectFileChangeBody(props.entry, props.streaming, props.body))
  const changedLines = createMemo(() => fileChangeLines(props.entry, fileChangeBody()))
  const hasEvidenceReference = () => {
    const body = fileChangeBody()
    return body.kind === "actual" && body.mutationEvidence !== undefined
  }
  // A watched edit has two independent bodies: file evidence and command output. Images are a body of their own too.
  const needsBody = () => (props.body === undefined || props.body.newer !== undefined) && (!hasEvidenceReference() || imageCount() > 0 || (watch() !== undefined && omitted().contentLines > 0))
  const fileBodyMode = createMemo(() => toolFileBodyMode(props.entry, fileChangeBody()))
  const singleFileChange = () => props.entry.fileChangeKind === "create" || props.entry.fileChangeKind === "replace"
  const suppressesShellOutput = () => !watch() && isShellMutationEntry(props.entry)
    && !showsShellMutationOutput(props.entry, activity().active, props.body)

  // A body the wire dropped entirely still has something to show, so the row
  // must not disable its own disclosure and assert there is nothing there.
  const hasBody = () =>
    fileBodyMode().bodyAvailable
    && (
      Boolean(invocationBody() || (!suppressesShellOutput() && contentBody()))
      || (watch()?.lineCount ?? 0) > 0
      || command() !== undefined
      || anyOmitted()
      || props.body !== undefined
      || fileChangeBody().kind !== "unavailable"
      || (props.entry.name === "message_session" && (props.entry.status === "error" || props.entry.status === "blocked"))
      || imageCount() > 0
    )

  // The error line of a refused launch wraps, so it states the whole reason and leaves nothing to open.
  const contentBody = () => hidesMessageOutput() || isRefusedLaunchEntry(props.entry)
    ? undefined
    : props.streaming?.content ?? props.body?.content ?? props.entry.content
  const invocationBody = () => props.body?.invocationBody ?? props.entry.invocationBody
  const filetype = () => props.body?.filetype ?? props.entry.filetype ?? props.streaming?.filetype
  // A Write body is file rows or plain code, so its palette scopes the whole body.
  const writeSyntax = createMemo(() => writeSyntaxPresentation(props.entry.fileChangeKind, props.writeSyntaxTheme))

  const activity = createMemo(() => toolActivity(props.entry, toolProcess(props.processStatus, props.entry.id)), undefined, { equals: (a, b) => a.active === b.active && a.control === b.control })

  // The reader checks the button before the click opens the row and requests its body.
  const expansionPending = () => needsBody() && (anyOmitted() || imageCount() > 0) && hasBody()

  /** The heading of the call, or of `line` while it returns one. The heading
   *  keeps its button either way, so a line forms in place. */
  const createHeading = (line: () => SharedLine | undefined) => ({
    line,
    /** Opening a line of calls loads no body. */
    expansionPending: () => (line() === undefined || reads() !== undefined) && expansionPending(),
    /** The open row shows its earlier text while the text that replaces it is read. */
    updating: () => line() === undefined && open() && props.body?.newer !== undefined && expansionPending(),
    // A row with nothing to open is static, never disabled: a disabled button
    // dims, and a dimmed row reads as work that failed or was skipped.
    static: () => line() === undefined && !hasBody() && linkedSession() === undefined && readPath() === undefined,
    expanded: () => line()?.open() ?? (linkedSession() === undefined && hasBody() ? open() : undefined),
    hint: () => line() ? undefined : linkedSession() !== undefined ? "Open this run"
      : !hasBody() && readPath() !== undefined ? "Open this file in the editor" : undefined,
    activate: () => {
      const shared = line()
      if (shared) return shared.toggle()
      const uri = props.entry.linkUri
      if (uri !== undefined && extensions.some(extension => extension.openUri(uri))) return
      const target = linkedSession()
      if (target !== undefined) { props.onSelectSession(target, title()); return }
      if (!hasBody()) {
        const path = readPath()
        if (path !== undefined) props.onOpenFile(path, props.entry.executionCwd)
        return
      }
      batch(() => {
        props.line?.keepOpen()
        props.disclosure.setOpen(props.sessionId, disclosureKey(), !open())
      })
    },
    // Running work is the one thing the marker column signals: a pulsing dot while the
    // call is in flight, then the chevron or the resting dot the row settles to.
    get marker() {
      const active = () => { const shared = line(); return shared ? shared.shared.status === "active" : activity().active }
      return <span class="chevron">{active() ? <span class="marker-dot live" /> : !line() && linkedSession() !== undefined ? "\u2197" : (line()?.open() ?? open()) ? "▾" : <Show when={line() || hasBody()} fallback={<span class="marker-dot" />}>▸</Show>}</span>
    },
    get label() {
      const shown = () => line()?.shared.presentation.detail ?? detail()
      const interrupted = () => { const shared = line()?.shared; return shared ? !shared.reads && shared.status === "interrupted" : props.entry.status === "interrupted" && !watch()?.outcome }
      return <>
        <span class="tool-title">{title()}</span>
        <Show when={shown()}><span class={summarized() ? "tool-detail tool-summary" : "tool-detail"}>{shown()}</span></Show>
        <Show when={!line() && changedLines()}>{lines => <span class="changed-lines">
          <span aria-hidden="true"><span class="lines-added">{lines().added}</span> <span class="lines-removed">{lines().removed}</span></span>
          <span class="visually-hidden">{lines().spoken}</span>
        </span>}</Show>
        <Show when={line()?.shared.count}>{count => <span class="line-count">{count()}</span>}</Show>
        <Show when={line()?.shared.ending}>{ending => <span class={summarized() ? "line-ending tool-summary" : "line-ending"}>{ending()}</span>}</Show>
        <Show when={line()?.shared.failures}>{failures => <span class="line-failures">{failures()}</span>}</Show>
        <Show when={watch()}>{current =>
          <span class="watch-counts">{` · ${current().lineCount} ${current().lineCount === 1 ? "line" : "lines"}`}</span>
        }</Show>
        <Show when={!line() && !watch()?.outcome && props.entry.exitCode !== undefined && props.entry.exitCode !== 0}>
          <span class="exit-code">exit {props.entry.exitCode}</span>
        </Show>
        <Show when={!line() && props.entry.endedAs}>{ended => <span>{COMMAND_END_LABELS[ended()]}</span>}</Show>
        <Show when={interrupted()}><span>Interrupted</span></Show>
      </>
    },
    /** An open line leaves the controls to the rows of its calls, and a closed one offers those of the one that runs.
     *  A closed line of a script's shell calls keeps the place of Detach also between two of them. */
    get actions() {
      const controlled = () => {
        const shared = line()
        if (shared) return shared.open() ? undefined : shared.shared.running
        return continuation() ? undefined : props.entry
      }
      const reserved = () => { const shared = line(); return shared !== undefined && !shared.open() && shared.awaitsCall() && props.entry.action === "shell_exec" }
      return <ProcessActions {...props} call={controlled()} reserved={reserved()} />
    },
  })
  const heading = createHeading(() => headsLine() ? props.line : undefined)
  return {
    open,
    activity,
    expansionPending,
    activate: heading.activate,
    contentBody,
    continuation,
    lineCall,
    fileHeading: () => mergeableRead(props.entry) || title() === "Edit" || title() === "Write",
    heading,
    ownHeading: createHeading(() => undefined),
    get actions() { return heading.actions },
    get notices() { return <>
      <Show when={reads() && !open()}><ToolOutcome entry={props.entry} named /></Show>
      <Show when={watch()?.dropped}>{count => <div class="tool-notice">{count()} dropped</div>}</Show>
      <Show when={watch()?.outcome}>{outcome =>
        <div class="watch-outcome" classList={{ "tool-error": props.entry.status === "error" || (props.entry.exitCode ?? 0) !== 0 }}>{outcome()}</div>
      }</Show>
      <Show when={!reads() && props.line?.open() !== false && props.entry.status === "error" && props.entry.name !== "message_session"}>
        <div class="tool-error">{isRefusedLaunchEntry(props.entry) ? props.entry.content : "errorMessage" in props.entry ? props.entry.errorMessage : ""}</div>
      </Show>
      {/* A call whose work waits, such as a held message, did not fail: its
          line is a notice, as the terminal colors it. */}
      <Show when={!reads() && props.entry.status === "blocked" && props.entry.name !== "message_session"}>
        <div class="tool-notice">{"statusMessage" in props.entry ? props.entry.statusMessage : ""}</div>
      </Show>
      <Show when={fileBodyMode().advisory}>
        {(advisory) => <div class="tool-advisory">Preview check: {advisory()}</div>}
      </Show>
      <For each={mutationEvidenceNotices(props.entry.mutationEvidence)}>
        {(notice) => <div class="tool-notice">{notice}</div>}
      </For>
    </> },
    get body() {
      const hydration = createToolHydration(
        () => open() && expansionPending() ? props.entry : undefined,
        () => (reads() !== undefined || !disclosure().chosen) && client?.markedBlock() !== disclosureKey(),
        props.onHydrate,
      )
      const readHeading = () => failedRead() ? props.entry.presentation.detail : mergeableRead(props.entry) ? readRowLabel(props.entry) : undefined
      return <Show when={open() && (reads() || hasBody())}>
        <div ref={hydration.observe} class="tool-body" classList={{ "write-syntax": writeSyntax().class !== undefined }} style={writeSyntax().style}
          data-command-body={((command() !== undefined || props.entry.name === "bash") && fileChangeBody().kind === "unavailable") || undefined}>
          <Show when={!failedRead() || reads()}>
            <Show when={readPath()} fallback={<Show when={readHeading()}>{label => <span class="tool-file-path">{label()}</span>}</Show>}>
              {(path) => <button class="tool-file-path" title="Open this file in the editor" onClick={() => props.onOpenFile(path(), props.entry.executionCwd)}>{readHeading() ?? props.entry.presentation.detail}</button>}
            </Show>
          </Show>
          <Show when={reads()}><ToolOutcome entry={props.entry} named={false} /></Show>
          <Show when={props.entry.name === "message_session" && props.entry.status === "error"}>
            <div class="tool-error">{"errorMessage" in props.entry ? props.entry.errorMessage : ""}</div>
          </Show>
          <Show when={props.entry.name === "message_session" && props.entry.status === "blocked"}>
            <div class="tool-notice">{"statusMessage" in props.entry ? props.entry.statusMessage : ""}</div>
          </Show>
          <Show when={command()}>
            {(text) => <GrowingText class="code tool-command" text={text()} />}
          </Show>
          <Show when={invocationBody()}>
            {body => <ToolText message={props.entry.name === "message_session"} marked={client?.markedBlock() === blockIdentity(props.entry)}
              content={body().content} filetype={body().filetype} />}
          </Show>
          <ImageBoxes count={imageCount()} names={props.entry.imageText} body={props.body} />
          <Show when={fileChangeBody().kind !== "unavailable"}>
            <FileDiff
              body={fileChangeBody()}
              evidenceReader={props.mutationEvidence}
              evidenceOwner={props.entry.id}
              evidenceExecutionCwd={props.entry.executionCwd}
              writes={rowWritePolicy(props.entry)}
              writeSyntaxTheme={props.writeSyntaxTheme}
              fileExpanded={(file) => props.disclosure.fileExpanded(props.sessionId, disclosureKey(), file, singleFileChange())}
              onToggleFile={(file) => props.disclosure.setFileExpanded(props.sessionId, disclosureKey(), file, !file.expanded, singleFileChange())}
              onOpenFile={props.canOpenFiles ? (path) => props.onOpenFile(path, props.entry.executionCwd) : undefined}
            />
          </Show>
          <Show when={watch()}>{current => {
            const selectedText = createMemo(() => {
              if (!client || client.markedBlock() !== blockIdentity(props.entry)) return
              const hit = client.session.workspace.memory(props.sessionId)?.watchHit
              if (hit?.watch?.toolUseId !== props.entry.id) return
              const text = contentBody()
              const tail = text ? text.replace(/\n$/, "").split("\n") : []
              const window = watchDeliveryWindow(current().lineCount, tail, hit)
              return window && [...window.before, ...window.delivery, ...window.after].join("\n")
            })
            const omittedLines = createMemo(() => {
              if (selectedText() !== undefined) return 0
              const text = contentBody()
              if (!text && omitted().contentLines > 0 && !props.body) return 0
              return current().lineCount - (text ? text.replace(/\n$/, "").split("\n").length : 0)
            })
            return <>
              <Show when={omittedLines() > 0}><div class="omitted">{omittedLines()} {omittedLines() === 1 ? "line" : "lines"} omitted</div></Show>
              <div class="watch-text">{selectedText() ?? contentBody()}</div>
            </>
          }}</Show>
          <Show when={watch() || suppressesShellOutput() || hasEvidenceReference() ? undefined : contentBody()}>
            {content => <ToolText content={content()} filetype={filetype()} marked={client?.markedBlock() === blockIdentity(props.entry)} />}
          </Show>
          {/* What is missing is stated where the reader is looking, not left to
              be inferred from a body that simply stops. */}
          <ToolBodyNotice body={props.body} hydration={hydration} omitted={omitted()} imageCount={imageCount()} />
        </div>
      </Show>
    },
  }
}

/** The transcript's record of a question. While the question is pending the
 *  composer's panel owns it and nothing renders here, as in the TUI; once it
 *  resolves it reads like a tool run: an "Ask User" heading with each question
 *  as its own railed row, the title where a tool name goes and the answer as
 *  the detail, and the images of the choices the person picked under it. */
function QuestionRecord(props: { block: FrontendQuestionBlock; sessionId: string }) {
  const settled = () => props.block.answers !== undefined || props.block.cancelled === true
  return (
    <Show when={settled()}>
      <div class="block question-record chain">
        <div class="disclosure static">
          <span class="chevron"><span class="marker-dot" /></span>
          <span class="tool-title">Ask User</span>
        </div>
        <div class="group-body">
          <Key each={questionRecordRows(props.block)} by="id">
            {(row) => (
              <div class="block tool chain" classList={{ [`status-${row().status}`]: true }}>
                <div class="disclosure static">
                  <span class="chevron"><span class="marker-dot" /></span>
                  <div class="question-record-text">
                    <Show when={/[\r\n]/.test(row().title)} fallback={<span class="tool-title">{row().title}</span>}>
                      <Markdown class="tool-title" source={row().title} within={{ sessionId: props.sessionId, blockId: blockIdentity(props.block) }} />
                    </Show>
                    <span class="tool-detail" classList={{ muted: !row().answered }}>{row().detail}</span>
                  </div>
                </div>
                <Show when={row().images.length > 0}>
                  <div class="question-record-images">
                    <Key each={row().images} by="choiceId">
                      {(shown) => <QuestionImage sessionId={props.sessionId} toolUseId={props.block.toolUseId} question={row().question} choiceId={shown().choiceId} image={shown().image} label={shown().label} />}
                    </Key>
                  </div>
                </Show>
              </div>
            )}
          </Key>
        </div>
      </div>
    </Show>
  )
}
