import { Key } from "@solid-primitives/keyed"
import { createEffect, createMemo, createSignal, on, onCleanup, Show, untrack } from "solid-js"
import { hold, IDLE, newestAttempt, READING, type Held, type Reading } from "../../../../../src/protocol/runtime/reading.js"
import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { markdownPreview } from "../../../../../src/protocol/client/work/markdown-preview.js"
import { createTranscriptStore } from "../../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { formatCostSplit, formatDuration, formatTokens } from "../../../../../src/protocol/client/format.js"
import { isInterruptible, offeredSessionControls } from "../../../../../src/protocol/client/work/session-controls.js"
import { isActiveActivity, type FrontendOutputBlock, type SessionRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { AccountFeedChat } from "../../../../../src/protocol/rpc/account-feed.js"
import type { StatusView } from "../../../../../src/protocol/session/status-protocol-types.js"
import { blockIdentity } from "../../../../../src/protocol/transcript/block-identity.js"
import { visibleThinking } from "../../../../../src/protocol/transcript/transcript-find.js"
import { controlActionKey } from "../../../client/action-key.js"
import type { SessionSummary } from "../../../client/session/view-state.js"
import { useClient } from "../../client-context.js"
import { Markdown } from "../../transcript/blocks/text/markdown-view.js"
import { ReadingView, Sheet } from "../../sheets/sheet.js"
import { feedSummary } from "../rows/account-items.js"
import type { FeedProjectChats } from "../../../../../src/protocol/client/session/account-feed-reader.js"
import type { SessionListActions, SessionRowActions } from "../rows/session-rows.js"
import { Icon, ICONS } from "../../controls/icons.js"
import { ProjectChip } from "../project-chip.js"

type ReadTotals = Extract<SessionRow, { readonly totalsLoading: false }>

function previewStats(row: ReadTotals | NonNullable<AccountFeedChat["usage"]>): string {
  const context = Math.round(row.contextPercent)
  return [Math.round(row.durationMs) > 0 && formatDuration(row.durationMs), formatCostSplit(row.totalCost, row.totalBilledCost), row.priceUnavailable && "price unavailable",
    row.totalTokens > 0 && `${formatTokens(row.totalTokens)} tokens`, context > 0 && `${context}% of window`].filter(Boolean).join(" · ")
}

function previewText(block: FrontendOutputBlock): string {
  switch (block.kind) {
    case "userMessage": return block.content || (block.imageCount ? "Image" : "")
    case "text": return block.content
    case "thinking": return visibleThinking(block) || "Thinking"
    case "system": return block.message
    case "question": return block.questions.map((entry) => entry.question).join("\n")
    case "tool": return block.presentation.summary || block.name
    case "agentGroup": return `${block.label}: ${markdownPreview(block.summary || block.description)}`
    case "divider": return block.label
    case "degraded": return block.notice
  }
}

/** Only an open tray or sheet holds detail. A listing alone cannot admit Resume. */
function createRunControl(id: string) {
  const client = useClient()
  const { workspace } = client.session
  const [detail, setDetail] = createSignal(workspace.sessionDetail(id))
  const [status, setStatus] = createSignal<StatusView>()
  onCleanup(workspace.subscribeSessionDetail(id, setDetail))
  onCleanup(client.state().subscribeStatus(id, setStatus))
  const primary = createMemo(() => {
    const row = detail()
    if (row?.kind !== "chat") return null
    const live = status()
    return offeredSessionControls(row, live ? isInterruptible(live) : isActiveActivity(row.activity)).primary
  })
  return { detail, primary }
}

/** The tray and preview offer the same single run slot. Resume opens the chat. */
export function RunButton(props: {
  session: SessionSummary
  run: NonNullable<SessionListActions["onRun"]>
  foreign?: boolean | undefined
  /** The control that the account feed states for a foreign session. */
  offered?: AccountFeedChat["control"]
  dismissTray?: () => void
  control?: ReturnType<typeof createRunControl>
}) {
  const client = useClient()
  const id = props.session.id
  // A foreign hint only chooses the request. Its destination checks admission.
  const primary: () => "interrupt" | "resume" | null = props.foreign
    ? () => props.offered ?? null
    : (props.control ?? createRunControl(id)).primary
  const run = (event: MouseEvent) => {
    event.stopPropagation()
    const action = primary()
    if (!action) return
    props.dismissTray?.()
    props.run(id, action)
  }
  return <Show when={primary()}>{action => (
    <button class={props.control ? "secondary peek-run" : "row-action run-action"}
      title={action() === "resume" ? "Resume and open" : "Interrupt"}
      aria-label={`${action() === "resume" ? "Resume and open" : "Interrupt"} ${props.session.title}`}
      aria-busy={(props.foreign ? client.account?.opening() !== undefined : client.actions.working(controlActionKey(action(), id))) || undefined} onClick={run}>
      <Icon path={action() === "resume" ? ICONS.play : ICONS.pause} size={13} />
      <span class={props.control ? undefined : "row-action-label"}>{action() === "resume" ? "Resume" : "Interrupt"}</span>
    </button>
  )}</Show>
}

export function SessionButtons(props: { session: SessionSummary; unread: boolean; actions: SessionRowActions; dismiss: () => void; placed?: boolean }) {
  const session = () => props.session
  const invoke = (event: MouseEvent, action: ((id: string) => void) | undefined) => {
    event.stopPropagation()
    const id = session().id
    props.dismiss()
    action?.(id)
  }
  // Mark read clears what the row marks; Mark unread brings a read chat
  // back. A question is answered, not read.
  const mark = (): "read" | "unread" | undefined => {
    if (props.unread) return props.actions.onMarkRead ? "read" : undefined
    return session().kind === "chat" && !session().awaitingAnswer && props.actions.onMarkUnread ? "unread" : undefined
  }
  // The controls that a person can reach now stay under the finger, also when the session changes what it admits.
  const offered = createMemo<{ readonly mark: boolean; readonly close: boolean }>(last => last !== undefined && props.placed ? last : { mark: mark() !== undefined, close: session().active && !!props.actions.onClose })
  const markLabel = () => mark() === "read" ? "Mark read" : "Mark unread"
  const pinLabel = () => props.actions.pinned?.(session().id) ? "Unpin" : "Pin"
  return <>
    {/* One button for both marks: a read patch changes its words and
        keeps the node, so a focused button keeps its focus. */}
    <Show when={offered().mark}>
      <button
        class="row-action"
        title={markLabel()}
        aria-label={`Mark ${session().title} ${mark() ?? ""}`}
        onClick={event => invoke(event, mark() === "read" ? props.actions.onMarkRead : props.actions.onMarkUnread)}
      >
        <Icon path={mark() === "read" ? ICONS.check : ICONS.unread} size={13} />
        <span class="row-action-label">{markLabel()}</span>
      </button>
    </Show>
    <Show when={props.actions.onPin}>
      <button class="row-action pin-action" title={pinLabel()} aria-label={`${pinLabel()} ${session().title}`} onClick={event => invoke(event, props.actions.onPin)}>
        <Icon path={ICONS.pin} size={13} />
        <span class="row-action-label">{pinLabel()}</span>
      </button>
    </Show>
    <Show when={props.actions.onCopy}>
      <button class="row-action copy-action" title="Copy session ID" aria-label={`Copy session ID for ${session().title}`} onClick={event => invoke(event, props.actions.onCopy)}>
        <Icon path={ICONS.copy} size={13} />
        <span class="row-action-label">Copy ID</span>
      </button>
    </Show>
    <Show when={props.actions.onRename}>
      <button class="row-action" title="Rename" aria-label={`Rename ${session().title}`} onClick={event => invoke(event, props.actions.onRename)}>
        <Icon path={ICONS.pencil} size={13} />
        <span class="row-action-label">Rename</span>
      </button>
    </Show>
    <Show when={offered().close}>
      <button class="row-action" title="Close session" aria-label={`Close session ${session().title}`} onClick={event => invoke(event, props.actions.onClose)}>
        <Icon path={ICONS.close} size={13} />
        <span class="row-action-label">Close</span>
      </button>
    </Show>
    <Show when={props.actions.onDelete}>
      <button class="row-action danger-action" title="Delete permanently" aria-label={`Delete ${session().title}`} onClick={event => invoke(event, props.actions.onDelete)}>
        <Icon path={ICONS.trash} size={13} />
        <span class="row-action-label">Delete</span>
      </button>
    </Show>
  </>
}

function SessionDiff(props: { session: SessionSummary }) {
  const diff = () => props.session.diffStats
  const hasDiff = () => { const stats = diff(); return stats !== undefined && (stats.added > 0 || stats.removed > 0 || stats.modified > 0) }
  return (
    <Show when={hasDiff()}>
      <span class="session-diff" title="Lines added, changed, and removed this session">
        <Show when={(diff()?.added ?? 0) > 0}><span class="session-diff-add">+{diff()?.added}</span></Show>
        <Show when={(diff()?.modified ?? 0) > 0}><span class="session-diff-mod">~{diff()?.modified}</span></Show>
        <Show when={(diff()?.removed ?? 0) > 0}><span class="session-diff-del">-{diff()?.removed}</span></Show>
      </span>
    </Show>
  )
}

/** The viewport scrolls whole paragraphs so the newest words stay reachable. */
function PreviewStep(props: { sessionId: string; block: FrontendOutputBlock; ref: (element: HTMLElement) => void }) {
  const prose = () => props.block.kind === "text" || props.block.kind === "thinking"
  const tool = () => props.block.kind === "tool" ? props.block : undefined
  return (
    <div class="peek-step" ref={props.ref} classList={{
      "peek-tool": props.block.kind === "tool",
      "peek-person": props.block.kind === "userMessage",
      "peek-question": props.block.kind === "question",
      "peek-live": tool()?.status === "pending" || tool()?.status === "streaming",
    }}>
      <Show when={tool()} fallback={
        <Show when={prose()} fallback={<span class="peek-text">{previewText(props.block)}</span>}>
          <Markdown class="block assistant" source={previewText(props.block)} within={{ sessionId: props.sessionId, blockId: blockIdentity(props.block) }} />
        </Show>
      }>
        {(entry) => <>
          <span class="peek-glyph" aria-hidden="true" />
          <span class="peek-tool-name">{entry().presentation.name ?? entry().name}</span>
          <span class="peek-tool-detail">{entry().presentation.summary || entry().presentation.detail}</span>
        </>}
      </Show>
    </div>
  )
}

/** The preview of one session. `dismiss` closes the sheet, as before a control acts. `onClose` is the person's close,
 *  which can also have to leave a project that the page only visits. */
export function PreviewSheet(props: { id: string; projectId?: string | undefined; actions: SessionListActions; dismiss?: () => void; onClose?: () => void }) {
  const client = useClient()
  const account = client.account
  const projectId = props.projectId ?? account?.host.projectId
  const dismiss = props.dismiss ?? client.closeSheet
  const actions = props.actions
  const project = createMemo(() => account?.projects().find(entry => entry.id === projectId))
  if (!account || !projectId || !actions.onLivePreview) {
    return <LocalPreview id={props.id} actions={actions} dismiss={dismiss} onClose={props.onClose ?? dismiss} project={project()} />
  }
  const id = props.id
  const chat = createMemo(() => project()?.listed.find(row => row.id === id))
  createEffect(() => { if (!chat()) dismiss() })
  const [live, setLive] = createSignal(false)
  // This project's own connection was refused, and only the project switch asks for it again.
  const beside = client.connectPreview !== undefined && projectId !== account.host.projectId
  const goLive = () => { if (beside) setLive(true); else actions.onLivePreview?.(id) }
  // A visit that still opens ends with the sheet that asked for it. A departure that a control of the sheet chose stands.
  onCleanup(() => account.withdraw(projectId, { kind: "session", sessionId: id, action: "preview" }))
  return <Show when={chat()}>{row => {
    const session = createMemo(() => feedSummary(row()))
    const footer = <>
      <button class="secondary" aria-disabled={live() || undefined} onClick={() => { if (!live()) goLive() }}>Live preview</button>
      <button class="primary peek-open" aria-label={`Open session ${row().title}`} onClick={() => actions.onSelect(id)}>Open session</button>
    </>
    return <Sheet title={row().title} onClose={dismiss} footer={footer}>
      <div class="peek-head">
        <span role="status"><Show when={account.opening() === projectId} fallback={<Show when={project()}>{entry => <ProjectChip label={entry().label} slot={entry().colorSlot} />}</Show>}>Opening {project()?.label}...</Show></span>
        <div class="peek-stats">
          <Show when={row().usage}>{usage => <span>{previewStats(usage())}{usage().totalsUpdating ? " · totals updating" : ""}</span>}</Show>
          <SessionDiff session={session()} />
        </div>
        <span class="peek-text">{session().step ?? row().stopped?.firstLine}</span>
      </div>
      <Show when={live()}><BesideSteps id={id} projectId={projectId} label={project()?.label} /></Show>
      <div class="peek-actions">
        <Show when={actions.onRun}>{run => <RunButton session={session()} run={run()} foreign offered={row().control} />}</Show>
        <SessionButtons session={session()} unread={row().unread || !!row().stopped} actions={actions} dismiss={dismiss} />
      </div>
    </Sheet>
  }}</Show>
}

/** The output of a session of another project, over a connection of its own that lasts as long as the sheet. The page
 *  behind it keeps its project, session, draft and reading place. */
function BesideSteps(props: { id: string; projectId: string; label: string | undefined }) {
  const { connectPreview } = useClient()
  const [connection, setConnection] = createSignal<RuntimeConnection>()
  const [problem, setProblem] = createSignal<{ readonly cause: unknown }>()
  let closed = false
  let release = () => {}
  const connect = async () => {
    release()
    setConnection(undefined)
    setProblem(undefined)
    let opened: RuntimeConnection
    try {
      opened = await connectPreview!(props.projectId)
    } catch (cause) {
      if (!closed) setProblem({ cause })
      return
    }
    const forget = opened.onHealthChange(health => setProblem(health.kind === "faulted" ? { cause: health.cause } : undefined))
    release = () => { forget(); void opened.close(); release = () => {} }
    if (closed) release()
    else setConnection(opened)
  }
  void connect()
  onCleanup(() => { closed = true; release() })
  return <LatestSteps id={props.id} connection={connection()} doing={connection() ? undefined : `Opening ${props.label ?? "the project"}`} problem={problem()} reconnect={() => { void connect() }} />
}

/** The newest output of a session as it streams. It watches output only and never selects the chat or activates a runner.
 *  A connection that finds no runtime has a `problem`, because no read over it answers then. */
function LatestSteps(props: { id: string; connection: RuntimeConnection | undefined; doing?: string | undefined; problem?: { readonly cause: unknown } | undefined; reconnect?: () => void }) {
  const client = useClient()
  const id = props.id
  const [output, setOutput] = createSignal<Held<readonly FrontendOutputBlock[]>>(hold(IDLE, id, READING))
  const shown = createMemo(() => {
    const held = output()
    return props.problem === undefined || newestAttempt(held)?.kind === "failed" ? held : hold(held, id, { kind: "failed", cause: props.problem.cause })
  })
  const showThinking = createMemo(() => client.state().settings?.showThinking === true)
  let pane: HTMLDivElement | undefined
  const steps = new Map<string, HTMLElement>()
  let reread = () => {}
  let scrolled = () => {}
  const atEnd = () => pane === undefined || pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 1
  /** The steps in view, which the bounded window must keep while the person reads them. */
  const stepsInView = () => {
    const view = pane!.getBoundingClientRect()
    return [...steps].flatMap(([step, element]) => {
      const { top, bottom } = element.getBoundingClientRect()
      return bottom > view.top && top < view.bottom ? [step] : []
    })
  }
  createEffect(on(() => props.connection, connection => {
    if (!connection) return
    const transcript = createTranscriptStore({
      connection, sessionId: id, pageBlocks: 32, maxResidentBlocks: 32, pageBytes: 256 * 1024,
      reader: () => atEnd() ? { following: true, blockIds: [] } : { following: false, blockIds: stepsInView() },
    })
    onCleanup(transcript.dispose)
    reread = () => { setOutput((held) => hold(held, id, READING)); void transcript.refresh() }
    // Output that arrived while the person read earlier steps lies past the window, so its end asks for the latest.
    scrolled = () => { if (atEnd() && !transcript.view.atTail) void transcript.jumpToLatest() }
    const read = (): Reading<readonly FrontendOutputBlock[]> => {
      if (transcript.status === "ready") return { kind: "ready", value: transcript.view.blocks }
      // The message of a read that failed only says that it failed. That of an unavailable session gives the reason.
      if (transcript.status === "recovery-failed") return { kind: "failed", cause: transcript.unavailable?.diagnostic }
      if (transcript.status === "unavailable") return { kind: "failed", cause: transcript.unavailable?.message }
      return READING
    }
    onCleanup(transcript.onChange(() => {
      const following = untrack(output).kind !== "ready" || atEnd()
      setOutput((held) => hold(held, id, read()))
      if (following && pane) pane.scrollTop = pane.scrollHeight
    }))
  }))
  return <div class="peek-steps" tabIndex={0} ref={element => { pane = element }} onScroll={() => scrolled()} aria-label="Latest steps">
    <ReadingView of={shown()} what="this session" doing={props.doing} remark="peek-notice" onRetry={() => { if (props.problem === undefined) reread(); else props.reconnect?.() }}>{blocks => <>
      <Key each={showThinking() ? blocks() : blocks().filter((block) => block.kind !== "thinking")} by={blockIdentity}>{block => {
        const step = untrack(() => blockIdentity(block()))
        onCleanup(() => steps.delete(step))
        return <PreviewStep sessionId={id} block={block()} ref={element => { steps.set(step, element) }} />
      }}</Key>
      <Show when={blocks().length === 0}><div role="status" class="peek-notice">No messages to preview</div></Show>
    </>}</ReadingView>
  </div>
}

/** Follow the catalog by id even when the originating row leaves its list. */
function LocalPreview(props: { id: string; actions: SessionListActions; dismiss: () => void; onClose: () => void; project: FeedProjectChats | undefined }) {
  const client = useClient()
  const dismiss = props.dismiss
  const id = props.id
  const sessions = createMemo(() => client.state().sessions)
  const session = createMemo(() => sessions().find(row => row.id === id))
  const needs = createMemo(() => client.state().needsYou)
  const unread = createMemo(() => needs().unread.has(id) || needs().rows.some(row => row.sessionId === id && row.kind === "stopped"))
  const control = createRunControl(id)
  const totals = createMemo<Held<ReadTotals>>((held) => {
    const row = control.detail()
    return hold(held, id, row === undefined || row.totalsLoading ? READING : { kind: "ready", value: row })
  }, IDLE)
  const updating = () => control.detail()?.totalsUpdating === true
  // Once shown, the mark keeps its room until the sheet closes, so exact
  // totals never move the steps that the person reads below it.
  const marked = createMemo<boolean>((was) => was || updating(), false)
  createEffect(() => { if (!session()) props.onClose() })
  return <Show when={session()}>{row => {
    const footer = <>
      <Show when={props.actions.onRun}>{run => <RunButton session={row()} run={run()} control={control} />}</Show>
      <button class="primary peek-open" aria-label={`Open session ${row().title}`} onClick={() => props.actions.onSelect(id)}>Open session</button>
    </>
    return <Sheet title={row().title} onClose={() => props.onClose()} footer={footer}>
      <div class="peek-head">
        <Show when={props.project}>{project => <ProjectChip label={project().label} slot={project().colorSlot} />}</Show>
        <div class="peek-stats">
          {/* The detail reads again by itself, and its source publishes no failure. */}
          <ReadingView of={totals()} what="the totals" remark="peek-notice" onRetry={() => {}}>{read => <span>{previewStats(read())}</span>}</ReadingView>
          <Show when={marked()}><span style={{ visibility: updating() ? "visible" : "hidden" }}>totals updating</span></Show>
          <SessionDiff session={row()} />
        </div>
      </div>
      <LatestSteps id={id} connection={client.connection} />
      <div class="peek-actions">
        <SessionButtons session={row()} unread={unread()} actions={props.actions} dismiss={dismiss} />
      </div>
    </Sheet>
  }}</Show>
}
