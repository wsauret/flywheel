import { Key } from "@solid-primitives/keyed"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { createTranscriptStore } from "../../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { formatCostSplit, formatDuration, formatTokens } from "../../../../../src/protocol/client/format.js"
import { dispatchInterrupt, isInterruptible, offeredSessionControls, resumeNotice } from "../../../../../src/protocol/client/work/session-controls.js"
import { isActiveActivity, type FrontendOutputBlock, type SessionRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { StatusView } from "../../../../../src/protocol/session/status-protocol-types.js"
import { blockIdentity } from "../../../../../src/protocol/transcript/block-identity.js"
import { visibleThinking } from "../../../../../src/protocol/transcript/transcript-find.js"
import { actionKey, controlActionKey } from "../../../client/action-key.js"
import type { SessionPlaces } from "../../../client/session/residents/session-holds.js"
import type { SessionSummary } from "../../../client/session/view-state.js"
import { useClient } from "../../client-context.js"
import { Sheet } from "../../sheets/sheet.js"
import type { SessionRowActions } from "../session-rows.js"
import { Icon, ICONS } from "../../controls/icons.js"

export function OpenPlaces(props: {
  places: SessionPlaces
  sessions: readonly SessionSummary[]
  filter: string | undefined
  select: (id: string) => void
}) {
  const client = useClient()
  const titles = createMemo(() => new Map(props.sessions.map((row) => [row.id, row.title])))
  const ids = () => props.places.ids()
  return (
    <details class="session-places" hidden={ids().length === 0 || !!props.filter?.trim()}>
      <summary class="session-group-label">Open tabs ({ids().length})</summary>
      <For each={ids()}>{(id, index) => {
        const title = () => titles().get(id) ?? id
        const move = (button: HTMLButtonElement, step: -1 | 1) => {
          props.places.move(id, step)
          button.focus({ preventScroll: true })
        }
        return (
          <div class="session-place" data-place={id}>
            <button class="ghost-text" aria-current={client.state().rootSessionId === id || undefined} aria-label={`Switch to ${title()}`} onClick={() => props.select(id)}>{title()}</button>
            <button class="ghost" aria-label={`Move ${title()} up`} title="Move up" aria-disabled={index() === 0} onClick={(event) => move(event.currentTarget, -1)}><Icon path={ICONS.arrowUp} /></button>
            <button class="ghost" aria-label={`Move ${title()} down`} title="Move down" aria-disabled={index() === ids().length - 1} onClick={(event) => move(event.currentTarget, 1)}><Icon path={ICONS.arrowDown} /></button>
            <button class="ghost" aria-label={`Close tab ${title()}`} title="Close tab" onClick={() => { void client.actions.run(actionKey("close", id, "tab"), () => props.places.close(id)) }}><Icon path={ICONS.close} /></button>
          </div>
        )
      }}</For>
    </details>
  )
}

function previewStats(row: SessionRow | undefined): string {
  if (!row || row.totalsLoading) return "Loading totals..."
  return [formatDuration(row.durationMs), formatCostSplit(row.totalCost, row.totalBilledCost), row.priceUnavailable && "price unavailable",
    `${formatTokens(row.totalTokens)} tokens`, `${Math.round(row.contextPercent)}% context`].filter(Boolean).join(" · ")
}

function previewText(block: FrontendOutputBlock): string {
  switch (block.kind) {
    case "userMessage": return block.content || (block.imageCount ? "Image" : "")
    case "text": return block.content
    case "thinking": return visibleThinking(block) || "Thinking"
    case "system": return block.message
    case "question": return block.questions.map((entry) => entry.question).join("\n")
    case "tool": return block.presentation.summary || block.name
    case "agentGroup": return `${block.label}: ${block.summary || block.description}`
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
  select: (id: string) => void
  dismissTray?: () => void
  control?: ReturnType<typeof createRunControl>
}) {
  const client = useClient()
  const id = props.session.id
  const { primary } = props.control ?? createRunControl(id)
  const run = (event: MouseEvent) => {
    event.stopPropagation()
    const action = primary()
    if (!action) return
    props.dismissTray?.()
    void client.actions.run(controlActionKey(action, id), async () => {
      if (action === "interrupt") {
        const refusal = await dispatchInterrupt(client.connection, { id, kind: "chat" })
        if (refusal) throw new Error(refusal.reason)
      } else {
        props.select(id)
        const result = await client.connection.dispatch({ type: "chat.resume", sessionId: id })
        if (!result.ok) throw new Error(result.error)
        const message = resumeNotice(result)
        if (message) client.report("info", message)
      }
    })
  }
  return <Show when={primary()}>{action => (
    <button class={props.control ? "secondary peek-run" : "row-action run-action"}
      title={action() === "resume" ? "Resume and open" : "Interrupt"}
      aria-label={`${action() === "resume" ? "Resume and open" : "Interrupt"} ${props.session.title}`}
      aria-busy={client.actions.working(controlActionKey(action(), id)) || undefined} onClick={run}>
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
  return <>
    {/* One button for both marks: a read patch changes its words and
        keeps the node, so a focused button keeps its focus. */}
    <Show when={mark() !== undefined}>
      <button
        class="row-action"
        title={mark() === "read" ? "Mark read" : "Mark unread"}
        aria-label={`Mark ${session().title} ${mark() ?? ""}`}
        onClick={event => invoke(event, mark() === "read" ? props.actions.onMarkRead : props.actions.onMarkUnread)}
      >
        <Icon path={mark() === "read" ? ICONS.check : ICONS.unread} size={13} />
        <span class="row-action-label">{mark() === "read" ? "Read" : "Unread"}</span>
      </button>
    </Show>
    <Show when={props.actions.onCopy}>
      <button class="row-action" title="Copy session ID" aria-label={`Copy session ID for ${session().title}`} onClick={event => invoke(event, props.actions.onCopy)}>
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
      <button class="row-action" title="Close chat" aria-label={`Close chat ${session().title}`} onClick={event => invoke(event, props.actions.onClose)}>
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

export function SessionDiff(props: { session: SessionSummary }) {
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
  const tool = () => props.block.kind === "tool" ? props.block : undefined
  return (
    <div class="peek-step" classList={{
      "peek-tool": props.block.kind === "tool",
      "peek-person": props.block.kind === "userMessage",
      "peek-question": props.block.kind === "question",
      "peek-live": tool()?.status === "pending" || tool()?.status === "streaming",
    }}>
      <Show when={tool()} fallback={<span class="peek-text">{previewText(props.block)}</span>}>
        {(entry) => <>
          <span class="peek-glyph" aria-hidden="true" />
          <span class="peek-tool-name">{entry().presentation.name ?? entry().name}</span>
          <span class="peek-tool-detail">{entry().presentation.summary || entry().presentation.detail}</span>
        </>}
      </Show>
    </div>
  )
}

/** Follow the catalog by id even when the originating row leaves its list. */
export function PreviewSheet(props: { id: string; actions: SessionRowActions; dismiss?: () => void }) {
  const client = useClient()
  const dismiss = props.dismiss ?? client.closeSheet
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
      <RunButton session={row()} select={props.actions.onSelect} control={control} />
      <button class="primary peek-open" aria-label={`Open chat ${row().title}`} onClick={() => props.actions.onSelect(id)}>Open chat</button>
    </>
    return <Sheet title={row().title} onClose={dismiss} footer={footer}>
      <div class="peek-head">
        <Show when={row().subtitle}>{line => <div class="peek-desc">{line()}</div>}</Show>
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
