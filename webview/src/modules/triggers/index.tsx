import { createMemo, createSignal, onCleanup, Show } from "solid-js"

import { formatDateTime } from "../../../../src/protocol/client/format.js"
import { subagentTitle } from "../../../../src/protocol/client/work/background-index.js"
import { triggersDomain, type TriggerRow } from "../../../../src/protocol/modules/triggers.js"
import { useClient } from "../../app/client-context.js"
import { Icon, ICONS } from "../../app/controls/icons.js"
import { keyedRows } from "../../app/controls/keyed-rows.js"
import { actionKey } from "../../client/action-key.js"
import { pageDomainReader } from "../../client/domains/module-domain-views.js"
import { summaryOf } from "../../client/session/view-state.js"
import type { WebModule } from "../../web-module.js"
import "./watching.css"

// A streamed frame republishes the workspace, not the watch list. Index each list once for every open pane.
const bySession = new WeakMap<readonly TriggerRow[], Map<string, TriggerRow[]>>()

function watches(rows: readonly TriggerRow[] | undefined, sessionId: string | undefined) {
  if (!rows || !sessionId) return undefined
  let index = bySession.get(rows)
  if (!index) {
    index = new Map()
    for (const row of rows) {
      for (const id of new Set([row.ownerId, row.targetId])) {
        const list = index.get(id)
        if (list) list.push(row)
        else index.set(id, [row])
      }
    }
    bySession.set(rows, index)
  }
  return index.get(sessionId)
}

export const triggersWeb = {
  id: "triggers",
  agentsOverview: (read, sessionId) => watches(read(triggersDomain), sessionId) ? Watching : undefined,
} as const satisfies WebModule

function Watching() {
  const client = useClient()
  const read = pageDomainReader(client.state)
  const rows = createMemo(() => watches(read(triggersDomain), client.state().sessionId) ?? [])
  const sessions = createMemo(() => client.state().sessions)
  const children = createMemo(() => client.state().children)
  const background = createMemo(() => client.state().backgroundIndex)
  const name = (id: string) => summaryOf({ sessions: sessions(), children: children() }, id)?.title || subagentTitle(background(), id) || id
  return <>
    <h3 class="agents-heading">Watching <span class="agents-heading-count">{rows().length}</span></h3>
    <div ref={parent => keyedRows(parent, rows, row => row.id, row => <Watch row={row()} name={name} />)} />
  </>
}

function Watch(props: { readonly row: TriggerRow; readonly name: (id: string) => string }) {
  const client = useClient()
  const [open, setOpen] = createSignal(false)
  const [draft, setDraft] = createSignal<string>()
  const lifetime = new AbortController()
  onCleanup(() => lifetime.abort())
  const key = () => actionKey("triggers.control", props.row.id)
  const busy = () => client.actions.working(key())
  const control = async (action: "pause" | "resume" | "stop" | "edit") => {
    if (action === "stop" && !await client.confirm({
      title: `Stop ${props.row.title}?`, detail: "This watch will not start any more assignments.", confirmLabel: "Stop", destructive: true,
    }, lifetime.signal)) return
    if (lifetime.signal.aborted || busy()) return
    const instructions = draft()?.trim()
    const saved = await client.actions.run(key(), async () => {
      const result = await client.connection.dispatch({
        type: "triggers.control", id: props.row.id, action, ...(action === "edit" && instructions ? { instructions } : {}),
      })
      if (!result.ok) throw new Error(result.error)
    })
    if (saved && action === "edit") setDraft(undefined)
  }
  return <div>
    <button type="button" class="agent-row-head agents-overview-action" aria-expanded={open()} onClick={() => setOpen(value => !value)}>
      <span>
        <span class="agent-row-title">{props.row.title}</span>
        <span class="agent-row-detail">{props.row.status} · {props.row.rule}</span>
      </span>
      <Icon path={open() ? ICONS.chevronDown : ICONS.chevronRight} />
    </button>
    <Show when={open()}>
      <div class="watch-details" aria-busy={busy()}>
        <div class="agent-row-detail">Owner: {props.name(props.row.ownerId)}</div>
        <Show when={props.row.targetId !== props.row.ownerId}>
          <div class="agent-row-detail">Assigned to: {props.name(props.row.targetId)}</div>
        </Show>
        <Show when={props.row.lastEvent}>{event => <div class="agent-row-detail">Last event: {event()}</div>}</Show>
        <Show when={props.row.nextAt !== null && formatDateTime(props.row.nextAt)}>
          {time => <div class="agent-row-detail">Next check: {time()}</div>}
        </Show>
        <Show when={draft() !== undefined} fallback={
          <>
            <div class="watch-instructions">{props.row.instructions}</div>
            <div class="watch-actions">
              <button type="button" class="command-row-action" disabled={busy()} onClick={() => { void control(props.row.paused ? "resume" : "pause") }}>{props.row.paused ? "Resume" : "Pause"}</button>
              <button type="button" class="command-row-action" disabled={busy()} onClick={() => setDraft(props.row.instructions)}>Edit</button>
              <button type="button" class="command-row-action" disabled={busy()} onClick={() => { void control("stop") }}>Stop</button>
            </div>
          </>
        }>
          <textarea class="dialog-input" rows={4} aria-label="Watch instructions" value={draft()} disabled={busy()} onInput={event => setDraft(event.currentTarget.value)} />
          <div class="watch-actions">
            <button type="button" class="command-row-action" disabled={busy() || !draft()?.trim()} onClick={() => { void control("edit") }}>Save</button>
            <button type="button" class="command-row-action" disabled={busy()} onClick={() => setDraft(undefined)}>Cancel</button>
          </div>
        </Show>
      </div>
    </Show>
  </div>
}
