import { createMemo, Index, Show, untrack } from "solid-js"

import { agentRowWords, type AgentEntry, type BackgroundMark } from "../../../../../src/protocol/client/work/background-index.js"
import type { BackgroundWorkRow } from "../../../../../src/protocol/session/background-index-protocol-types.js"
import { offeredSessionControls } from "../../../../../src/protocol/client/work/session-controls.js"
import { actionKey } from "../../../client/action-key.js"
import { createSessionReading } from "../../../client/reading/session-reading.js"
import { useClient } from "../../client-context.js"
import { useClientExtensions } from "../../client-extensions.js"
import { Icon, ICONS } from "../../controls/icons.js"
import { subagentControl } from "../../work/subagent-control.js"
import { WorkMark } from "../../work/work-mark.js"
import { CARD_ACTION_COPY, createCardActionMenu, revealOnPress, type CardAction } from "../../work/card-action-header.js"

/** What a row of the agents list does. Nothing happens while the rows of another session stand in. */
export interface BackgroundRowActions {
  readonly open: (row: BackgroundWorkRow) => void
  /** Shows the row's card in the conversation. */
  readonly show: (row: BackgroundWorkRow) => void
  /** Stops a command, or cancels a child after a question that offers Interrupt instead when it is `interruptible`. */
  readonly stop: (row: BackgroundWorkRow, interruptible?: boolean) => void
}

/** The states that no words of the row name. */
const MARK_LABELS = { running: "Running", done: "Completed", failed: "Failed", waiting: undefined, held: undefined, ended: undefined } as const satisfies { readonly [M in BackgroundMark]: string | undefined }

/** One agent of the list. A press opens it, and its menu holds the rest (PI-INTERACTION-094, PI-INTERACTION-095). */
export function AgentRow(props: { readonly entry: AgentEntry; readonly waiting: boolean; readonly on: BackgroundRowActions
  /** Takes the row's answer to whether it holds the focus or shows its menu. */
  readonly inUse: (asked: () => boolean) => void
}) {
  const client = useClient()
  const row = () => props.entry.row
  const roles = createSessionReading(() => row().roleSessionId, untrack(() => ({ get: client.state().roleAssignments, subscribe: client.state().subscribeRoleAssignments })))
  const words = createMemo(() => agentRowWords(row(), roles()))
  const mark = () => words().mark
  const working = () => mark() === "running" || mark() === "waiting"
  const settled = () => mark() === "done" || mark() === "ended"
  const detail = () => {
    const { kind, state, plain, failed, active, model } = words()
    return [kind, plain ? undefined : [state, failed].filter(Boolean).join(", "), active, model].filter(Boolean).join(" · ")
  }

  let root!: HTMLDivElement
  let head!: HTMLDivElement
  let main!: HTMLButtonElement
  const menu = createCardActionMenu({
    get actions() { return actions() }, working: client.actions.working, root: () => root, origin: () => main, scrollsIntoView: true,
  })
  props.inUse(() => menu.open() || root.contains(root.ownerDocument.activeElement))
  revealOnPress(() => head, { holds: target => target.closest(".agent-row-open") !== null, admits: () => !props.waiting, reveal: menu.reveal })

  // The runtime says what it admits only to an open menu, so a closed list reads nothing for its rows.
  const session = createMemo(() => { const { target } = row(); return target?.kind === "session" ? target.sessionId : undefined })
  const details = createSessionReading(() => menu.open() ? session() : undefined, {
    get: id => client.session.workspace.sessionDetail(id),
    subscribe: (id, listener) => client.session.workspace.subscribeSessionDetail(id, listener),
  })
  const moduleActions = useClientExtensions().flatMap(extension => extension.rowActions?.(row, menu.open) ?? [])
  const controls = (): readonly CardAction[] => {
    const { target } = row()
    if (settled() || target === undefined) return []
    const expected = working() ? "interrupt" : "resume"
    if (target.kind === "session") {
      const read = details()
      const control = (kind: "interrupt" | "resume") => subagentControl(client, kind, target.sessionId)
      if (read === undefined) return [{ ...control(expected), disabled: true }]
      const { primary } = offeredSessionControls(read, working())
      return primary === null ? [] : [control(primary)]
    }
    for (const read of moduleActions) { const admitted = read(); if (admitted !== undefined) return admitted }
    return [{ kind: expected, ...CARD_ACTION_COPY[expected], title: CARD_ACTION_COPY[expected].meaning, disabled: true, run() {} }]
  }
  const actions = (): readonly CardAction[] => {
    if (props.waiting) return []
    const { stop } = row()
    return [
      ...controls(),
      ...(stop === undefined ? [] : [{ kind: "stop", ...CARD_ACTION_COPY.stop, title: CARD_ACTION_COPY.stop.meaning, busyKey: actionKey("stop-tool", stop.toolUseId), run: () => props.on.stop(row(), working()) }]),
      { kind: "show", word: "Show in conversation", meaning: "Find its card.", title: "Find its card.", run: () => props.on.show(row()) },
    ]
  }
  const open = () => { menu.close(); props.on.open(row()) }

  return <div class="agent-row" ref={element => { root = element }}>
    <div class="agent-row-head" ref={element => { head = element }}>
      <Index each={props.entry.rails}>{rail => <span class="agent-rail" data-rail={rail()} />}</Index>
      <button type="button" class="agent-row-open" ref={element => { main = element }} data-opens={props.entry.opens || undefined}
        aria-disabled={props.waiting || row().target === undefined || undefined} onClick={open}>
        <WorkMark mark={mark()} label={MARK_LABELS[mark()]} />
        <span class="agent-row-text">
          <span class="agent-row-title">{row().title}</span>
          <span class="agent-row-detail">{detail()}</span>
          <Show when={words().parts}>{parts =>
            <span class="agent-row-bar" aria-hidden="true"><Index each={parts()}>{part => <span data-part={part()} />}</Index></span>
          }</Show>
        </span>
      </button>
      <button type="button" class="agent-row-end" aria-label={`${settled() ? "Open" : "Actions for"} ${row().title}`}
        aria-haspopup={settled() ? undefined : "menu"} aria-expanded={settled() ? undefined : menu.open()} aria-disabled={props.waiting || undefined}
        aria-busy={actions().some(({ busyKey }) => busyKey !== undefined && client.actions.working(busyKey)) || undefined}
        onClick={() => { if (settled()) open(); else menu.toggle() }}>
        <Icon path={settled() ? ICONS.chevronRight : ICONS.more} size={16} />
      </button>
    </div>
    {menu.view()}
  </div>
}
