import { Key } from "@solid-primitives/keyed"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, untrack, type JSX } from "solid-js"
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

/** The toggle and preview are siblings of the selectable face, never part of its swipe target. */
export function PreviewRow(props: {
  session: SessionSummary
  expanded: boolean
  shown: boolean
  toggle: (id: string) => void
  select: (id: string) => void
  children: JSX.Element
}) {
  return <>
    <div class="session-face">
      {props.children}
      <button class="ghost" title="Preview and run controls" aria-label={`Preview ${props.session.title}`} aria-expanded={props.expanded} onClick={() => props.toggle(props.session.id)}>
        <Icon path={props.expanded ? ICONS.chevronUp : ICONS.chevronDown} />
      </button>
    </div>
    <Show when={props.expanded}><SessionPreview session={props.session} shown={props.shown} select={props.select} /></Show>
  </>
}

function stats(row: SessionRow | undefined): string {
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
    case "tool": return block.presentation.summary || block.presentation.detail || block.name
    case "agentGroup": return `${block.label}: ${block.summary || block.description}`
    case "divider": return block.label
    case "degraded": return block.notice
  }
}

function SessionPreview(props: { session: SessionSummary; shown: boolean; select: (id: string) => void }) {
  const client = useClient()
  const id = props.session.id
  const [detail, setDetail] = createSignal<SessionRow>()
  const [status, setStatus] = createSignal<StatusView>()
  const [blocks, setBlocks] = createSignal<readonly FrontendOutputBlock[]>([])
  const showThinking = createMemo(() => client.state().settings?.showThinking === true)
  const visible = createMemo(() => showThinking() ? blocks() : blocks().filter((block) => block.kind !== "thinking"))
  const [notice, setNotice] = createSignal("Loading preview...")
  let output: HTMLDivElement | undefined
  createEffect(on(() => props.shown, (shown) => {
    if (!shown) return
    const details = client.sessionDetails
    if (details) {
      setDetail(details.get(id))
      onCleanup(details.subscribe(id, setDetail))
    }
    onCleanup(client.state().subscribeStatus(id, setStatus))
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
      const following = !untrack(blocks).length || (output && output.scrollTop + output.clientHeight >= output.scrollHeight - 1)
      setBlocks(next)
      setNotice(next.length ? "" : "No messages to preview")
      if (following && output) output.scrollTop = output.scrollHeight
    }))
  }))
  const primary = createMemo(() => {
    const row = detail()
    if (row?.kind !== "chat") return null
    const live = status()
    return offeredSessionControls(row, live ? isInterruptible(live) : isActiveActivity(row.activity)).primary
  })
  const run = () => {
    const action = primary()
    if (!action) return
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
  return (
    <section class="session-preview" aria-label={`Preview of ${props.session.title}`}>
      <div class="session-preview-stats">{stats(detail())}</div>
      <div class="session-preview-output" tabIndex={0} ref={element => { output = element }}>
        <Key each={visible()} by={blockIdentity}>{(block) => <div classList={{ "session-preview-person": block().kind === "userMessage" }}>{previewText(block())}</div>}</Key>
        <Show when={notice()}><div role="status">{notice()}</div></Show>
      </div>
      <Show when={primary()}>{(action) => (
        <button class="secondary" aria-label={`${action() === "resume" ? "Resume and open" : "Interrupt"} ${props.session.title}`} aria-busy={client.actions.working(controlActionKey(action(), id)) || undefined} onClick={run}>
          {action() === "resume" ? "Resume and open" : "Interrupt"}
        </button>
      )}</Show>
    </section>
  )
}
