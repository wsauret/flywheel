import { Key } from "@solid-primitives/keyed"
import { createEffect, createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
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
import { Sheet } from "../../sheets/sheet.js"
import { feedSummary } from "../rows/account-items.js"
import type { FeedProjectChats } from "../../../../../src/protocol/client/session/account-feed-reader.js"
import type { SessionListActions, SessionRowActions } from "../rows/session-rows.js"
import { Icon, ICONS } from "../../controls/icons.js"
import { ProjectChip } from "../project-chip.js"

function previewStats(row: SessionRow | AccountFeedChat["usage"]): string {
  if (!row || ("totalsLoading" in row && row.totalsLoading)) return "Loading totals..."
  const context = Math.round(row.contextPercent)
  return [Math.round(row.durationMs) > 0 && formatDuration(row.durationMs), formatCostSplit(row.totalCost, row.totalBilledCost), row.priceUnavailable && "price unavailable",
    row.totalTokens > 0 && `${formatTokens(row.totalTokens)} tokens`, context > 0 && `${context}% context`].filter(Boolean).join(" · ")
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
  const [detail, setDetail] = createSignal(client.sessionDetails?.get(id))
  const [status, setStatus] = createSignal<StatusView>()
  if (client.sessionDetails) onCleanup(client.sessionDetails.subscribe(id, setDetail))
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
  resumable?: boolean | undefined
  dismissTray?: () => void
  control?: ReturnType<typeof createRunControl>
}) {
  const client = useClient()
  const id = props.session.id
  // A foreign hint only chooses the request. Its destination checks admission.
  const primary: () => "interrupt" | "resume" | null = props.foreign
    ? () => props.session.working ? "interrupt" : props.resumable ? "resume" : null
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

export function SessionButtons(props: { session: SessionSummary; unread: boolean; actions: SessionRowActions; dismiss: () => void }) {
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
  const markLabel = () => mark() === "read" ? "Mark read" : "Mark unread"
  const pinLabel = () => props.actions.pinned?.(session().id) ? "Unpin" : "Pin"
  return <>
    {/* One button for both marks: a read patch changes its words and
        keeps the node, so a focused button keeps its focus. */}
    <Show when={mark() !== undefined}>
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
    <Show when={session().active && props.actions.onClose}>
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
function PreviewStep(props: { block: FrontendOutputBlock }) {
  const prose = () => props.block.kind === "text" || props.block.kind === "thinking"
  const tool = () => props.block.kind === "tool" ? props.block : undefined
  return (
    <div class="peek-step" classList={{
      "peek-tool": props.block.kind === "tool",
      "peek-person": props.block.kind === "userMessage",
      "peek-question": props.block.kind === "question",
      "peek-live": tool()?.status === "pending" || tool()?.status === "streaming",
    }}>
      <Show when={tool()} fallback={
        <Show when={prose()} fallback={<span class="peek-text">{previewText(props.block)}</span>}>
          <Markdown class="block assistant" source={previewText(props.block)} />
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

/** A foreign preview requests output or a run action only by switching projects. */
export function PreviewSheet(props: { id: string; projectId?: string | undefined; actions: SessionListActions; dismiss?: () => void }) {
  const client = useClient()
  const account = client.account
  const projectId = props.projectId ?? account?.host.projectId
  const dismiss = props.dismiss ?? client.closeSheet
  const actions = props.actions
  const project = createMemo(() => account?.projects().find(entry => entry.id === projectId))
  if (!account || !projectId || !actions.onLivePreview) {
    return <LocalPreview id={props.id} actions={actions} dismiss={dismiss} project={project()} />
  }
  const id = props.id
  const chat = createMemo(() => project()?.listed.find(row => row.id === id))
  createEffect(() => { if (!chat()) dismiss() })
  return <Show when={chat()}>{row => {
    const session = createMemo(() => feedSummary(row()))
    const footer = <>
      <button class="secondary" onClick={() => actions.onLivePreview?.(id)}>Live preview</button>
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
      <div class="peek-actions">
        <Show when={actions.onRun}>{run => <RunButton session={session()} run={run()} foreign resumable={row().resumable} />}</Show>
        <SessionButtons session={session()} unread={row().unread || !!row().stopped} actions={actions} dismiss={dismiss} />
      </div>
    </Sheet>
  }}</Show>
}

/** Follow the catalog by id even when the originating row leaves its list. */
function LocalPreview(props: { id: string; actions: SessionListActions; dismiss: () => void; project: FeedProjectChats | undefined }) {
  const client = useClient()
  const dismiss = props.dismiss
  const id = props.id
  const sessions = createMemo(() => client.state().sessions)
  const session = createMemo(() => sessions().find(row => row.id === id))
  const needs = createMemo(() => client.state().needsYou)
  const unread = createMemo(() => needs().unread.has(id) || needs().rows.some(row => row.sessionId === id && row.kind === "stopped"))
  const control = createRunControl(id)
  const updating = () => control.detail()?.totalsUpdating === true
  // Once shown, the mark keeps its room until the sheet closes, so exact
  // totals never move the steps that the person reads below it.
  const marked = createMemo<boolean>((was) => was || updating(), false)
  const [blocks, setBlocks] = createSignal<readonly FrontendOutputBlock[]>([])
  const showThinking = createMemo(() => client.state().settings?.showThinking === true)
  const visible = createMemo(() => showThinking() ? blocks() : blocks().filter((block) => block.kind !== "thinking"))
  const [notice, setNotice] = createSignal("Loading preview...")
  let output: HTMLDivElement | undefined
  onMount(() => {
    // The preview watches output only. It never selects the chat or activates a runner.
    const transcript = createTranscriptStore({
      connection: client.connection, sessionId: id, pageBlocks: 32, maxResidentBlocks: 32, pageBytes: 256 * 1024,
    })
    onCleanup(transcript.dispose)
    onCleanup(transcript.onChange(() => {
      if (transcript.status === "unavailable" || transcript.status === "recovery-failed") {
        setNotice(transcript.unavailable?.message ?? "Preview unavailable")
        return
      }
      if (transcript.status !== "ready") return
      const next = transcript.view.blocks
      const following = !blocks().length || (output && output.scrollTop + output.clientHeight >= output.scrollHeight - 1)
      setBlocks(next)
      setNotice(next.length ? "" : "No messages to preview")
      if (following && output) output.scrollTop = output.scrollHeight
    }))
  })
  createEffect(() => { if (!session()) dismiss() })
  return <Show when={session()}>{row => {
    const footer = <>
      <Show when={props.actions.onRun}>{run => <RunButton session={row()} run={run()} control={control} />}</Show>
      <button class="primary peek-open" aria-label={`Open session ${row().title}`} onClick={() => props.actions.onSelect(id)}>Open session</button>
    </>
    return <Sheet title={row().title} onClose={dismiss} footer={footer}>
      <div class="peek-head">
        <Show when={props.project}>{project => <ProjectChip label={project().label} slot={project().colorSlot} />}</Show>
        <div class="peek-stats"><span>{previewStats(control.detail())}</span><Show when={marked()}><span style={{ visibility: updating() ? "visible" : "hidden" }}>totals updating</span></Show><SessionDiff session={row()} /></div>
      </div>
      <div class="peek-steps" tabIndex={0} ref={element => { output = element }} aria-label="Latest steps">
        <Key each={visible()} by={blockIdentity}>{block => <PreviewStep block={block()} />}</Key>
        <Show when={notice()}><div role="status" class="peek-notice">{notice()}</div></Show>
      </div>
      <div class="peek-actions">
        <SessionButtons session={row()} unread={unread()} actions={props.actions} dismiss={dismiss} />
      </div>
    </Sheet>
  }}</Show>
}
