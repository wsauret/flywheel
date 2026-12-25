import { Key } from "@solid-primitives/keyed"
import { batch, createMemo, createResource, createSignal, For, Index, onMount, Show, type Component, type JSX } from "solid-js"

import { CONTEXT_ACTIONS, CONTEXT_GROUP_TITLES, CONTEXT_NOTES, CONTEXT_OWN_REQUEST_NAMES, CONTEXT_OWN_REQUESTS_TITLE, CONTEXT_VIEW_COMMAND_NAME, contextGroupTokens, contextMoved, contextPartNotes, contextShare, type ContextPart, type ContextRequest, type ContextView } from "../../../../src/protocol/modules/context-view.js"
import { readRetainedQuery, type QueryReading } from "../../../../src/protocol/client/modules/retained-query.js"
import type { PromptSectionSwitch } from "../../../../src/protocol/settings/prompt-sections.js"
import { useClient } from "../../app/client-context.js"
import { scrollEdges } from "../../app/controls/scroll-edges.js"
import { openBuiltInInstructions } from "../../app/sheets/settings/instructions/built-in-instructions.js"
import { Sheet, SheetEmpty, SheetLoading, SheetOrigin } from "../../app/sheets/sheet.js"
import { actionKey } from "../../client/action-key.js"
import { describeFailure } from "../../client/format/failure-message.js"
import { formatClock } from "../../client/format/format-time.js"
import "./sheet.css"

/** What the chat in front sends (PI-INTERACTION-253). It reads when it opens and when the person asks for the latest
 *  request, never on its own, so nothing moves under the reader. */
export function ContextSheet() {
  const client = useClient()
  const chat = createMemo(() => client.state().sessionId)
  return (
    <Show when={chat()} keyed fallback={<Sheet title={CONTEXT_VIEW_COMMAND_NAME} wide fill onClose={client.closeSheet}><SheetEmpty>{CONTEXT_NOTES.nothingSent}</SheetEmpty></Sheet>}>
      {(sessionId) => <ChatContext sessionId={sessionId} />}
    </Show>
  )
}

function ChatContext(props: { readonly sessionId: string }) {
  const client = useClient()
  const [reading, { refetch }] = createResource((_: true, { value }): Promise<QueryReading<ContextView>> =>
    readRetainedQuery(props.sessionId, () => client.connection.query({ type: "context.request", sessionId: props.sessionId }), value))
  const view = () => reading.latest?.value
  const refreshKey = actionKey("context-view.refresh", props.sessionId)
  const refresh = () => { void client.actions.run(refreshKey, async () => { await refetch() }) }
  const headerReading = createMemo(() => client.header.statistics()?.context?.contextPromptTokens ?? 0)
  const moved = createMemo(() => { const held = view(); return held !== undefined && contextMoved(held, headerReading()) })
  const failure = () => { const error = reading.latest?.error; return error && `Could not read the request: ${describeFailure(error)}` }

  // The switches open over this sheet, so the way back finds the reader's place.
  const [switches, setSwitches] = createSignal<Component>()
  const openSwitch = (id: PromptSectionSwitch) => openBuiltInInstructions({ ...client, openLocalSheet: (sheet) => setSwitches(() => sheet) }, id)

  return <>
    {/* The footer is always there, so a newer request or a failed read moves no row. */}
    <Sheet title={CONTEXT_VIEW_COMMAND_NAME} wide fill onClose={client.closeSheet} footer={<>
      <span class="context-status" role="status">{view() === undefined ? "" : failure() ?? (moved() ? CONTEXT_NOTES.moved : "")}</span>
      <button class={moved() ? "primary" : "secondary"} aria-busy={client.actions.working(refreshKey) || undefined} onClick={refresh}>{CONTEXT_ACTIONS.latest}</button>
    </>}>
      <Show when={view()} fallback={<Show when={failure()} fallback={<SheetLoading />}>{(message) => <div class="sheet-empty" role="alert">{message()}</div>}</Show>}>{(held) => <>
        <Show when={held().request} fallback={<SheetEmpty>{CONTEXT_NOTES.nothingSent}</SheetEmpty>}>{(request) => <>
          <div class="context-head">
            <span class="sheet-row-label">{request().model}</span>
            <span class="context-note">{formatClock(request().sentAt)} · {request().total.toLocaleString()} tokens</span>
            <span class="context-note">{CONTEXT_NOTES.estimates}</span>
            <Show when={held().resetSince}><span class="context-note">{CONTEXT_NOTES.reset}</span></Show>
          </div>
          <Request request={request()} sessionId={props.sessionId} openSwitch={openSwitch} />
        </>}</Show>
        <Show when={held().own.length > 0}>
          <div class="sheet-section">{CONTEXT_OWN_REQUESTS_TITLE}</div>
          <Key each={held().own} by="requestId">{(own) => {
            const [open, setOpen] = createSignal(false)
            return (
              <Disclosure label={CONTEXT_OWN_REQUEST_NAMES[own().purpose]} detail={`${own().model} · ${formatClock(own().sentAt)}`} value={own().tokens.toLocaleString()} open={open()} toggle={() => setOpen((shown) => !shown)}>
                <OwnRequest requestId={own().requestId} sessionId={props.sessionId} openSwitch={openSwitch} />
              </Disclosure>
            )
          }}</Key>
        </Show>
      </>}</Show>
    </Sheet>
    <Show when={switches()} keyed>{(Switches) => (
      <SheetOrigin.Provider value={{ label: CONTEXT_VIEW_COMMAND_NAME, back: () => setSwitches(undefined) }}><Switches /></SheetOrigin.Provider>
    )}</Show>
  </>
}

/** A request that Flywheel sent by itself, read when its row opens. */
function OwnRequest(props: { readonly requestId: string; readonly sessionId: string; readonly openSwitch: (id: PromptSectionSwitch) => void }) {
  const client = useClient()
  const [reading, { refetch }] = createResource(() => readRetainedQuery(props.requestId, () =>
    client.connection.query({ type: "context.request", sessionId: props.sessionId, requestId: props.requestId })))
  return (
    <Show when={reading.latest?.value?.request} fallback={<Pending what="request" error={reading.latest?.error} busy={reading.loading} retry={() => { void refetch() }} />}>
      {(request) => <Request request={request()} sessionId={props.sessionId} openSwitch={props.openSwitch} />}
    </Show>
  )
}

/** The groups of one request. What the person opened stays open when a newer request takes this one's place. */
function Request(props: { readonly request: ContextRequest; readonly sessionId: string; readonly openSwitch: (id: PromptSectionSwitch) => void }) {
  const [opened, setOpened] = createSignal<ReadonlySet<string>>(new Set())
  const toggle = (id: string) => setOpened((held) => { const next = new Set(held); if (!next.delete(id)) next.add(id); return next })
  const size = (tokens: number | null) => tokens === null ? CONTEXT_NOTES.noSize : `${tokens.toLocaleString()} · ${contextShare(tokens, props.request.total)}`
  return <>
    <Show when={!props.request.exact}><p class="context-note">{CONTEXT_NOTES.inexact}</p></Show>
    <Key each={props.request.groups} by="id">{(group) => (
      <Disclosure label={CONTEXT_GROUP_TITLES[group().id]} value={size(group().parts.every(({ tokens }) => tokens === null) ? null : contextGroupTokens(group().parts))} open={opened().has(group().id)} toggle={() => toggle(group().id)}>
        <Key each={group().parts} by="id">{(part) => (
          <Disclosure label={part().name} value={size(part().tokens)} open={opened().has(part().id)} toggle={() => toggle(part().id)}>
            <Part part={part()} requestId={props.request.requestId} sessionId={props.sessionId} openSwitch={props.openSwitch} />
          </Disclosure>
        )}</Key>
      </Disclosure>
    )}</Key>
  </>
}

/** An open part: what there is to say about it, and its text, which starts over with each request. */
function Part(props: { readonly part: ContextPart; readonly requestId: string; readonly sessionId: string; readonly openSwitch: (id: PromptSectionSwitch) => void }) {
  const sectionSwitch = () => props.part.section && "switch" in props.part.section ? props.part.section.switch : undefined
  return <>
    <For each={contextPartNotes(props.part)}>{(note) => <p class="context-note">{note}</p>}</For>
    <Show when={sectionSwitch()}>{(id) => <button class="secondary" onClick={() => props.openSwitch(id())}>{CONTEXT_ACTIONS.openSwitch}</button>}</Show>
    <Show when={props.part.missing?.extent !== "all" && props.requestId} keyed>{(requestId) => <PartText name={props.part.name} part={props.part.id} requestId={requestId} sessionId={props.sessionId} />}</Show>
  </>
}

/** The text of one part of one request, page by page. */
function PartText(props: { readonly name: string; readonly part: string; readonly requestId: string; readonly sessionId: string }) {
  const client = useClient()
  const [pages, setPages] = createSignal<readonly string[]>([])
  /** Where the next page starts, or null after the last one. */
  const [nextOffset, setNextOffset] = createSignal<number | null>(0)
  const [failed, setFailed] = createSignal<{ readonly cause: unknown }>()
  const [busy, setBusy] = createSignal(false)
  let box: HTMLDivElement | undefined
  let more: HTMLButtonElement | undefined
  const read = async () => {
    const offset = nextOffset()
    if (offset === null || busy()) return
    setBusy(true)
    try {
      const page = await client.connection.query({ type: "context.text", sessionId: props.sessionId, requestId: props.requestId, part: props.part, offset })
      // The last page takes the button away, and the focus on it goes to the text that it showed.
      if (page.next === null && more && more.ownerDocument.activeElement === more) box?.focus({ preventScroll: true })
      batch(() => { setPages((held) => [...held, page.text]); setNextOffset(page.next); setFailed(undefined); setBusy(false) })
    } catch (cause) {
      batch(() => { setFailed({ cause }); setBusy(false) })
    }
  }
  onMount(() => { void read() })
  return (
    <Show when={pages().length > 0} fallback={<Pending what="text" error={failed()?.cause} busy={busy()} retry={() => { void read() }} />}>
      <Show when={pages()[0] !== "" || nextOffset() !== null} fallback={<p class="context-note">{CONTEXT_NOTES.noText}</p>}>
        <div class="context-box"><div ref={(element) => { box = element; scrollEdges(element) }} class="context-text scroll-edges" role="region" aria-label={props.name} tabIndex={0}><div>
          <p class="context-passage"><Index each={pages()}>{(page) => <>{page()}</>}</Index></p>
          <Show when={failed()}>{(failure) => <p class="context-note" role="alert">Could not read the text: {describeFailure(failure().cause)}</p>}</Show>
          <Show when={failed() !== undefined || nextOffset() !== null}>
            <button ref={(element) => { more = element }} class="secondary" aria-busy={busy() || undefined} onClick={() => { void read() }}>{failed() ? "Try again" : "Show more"}</button>
          </Show>
        </div></div></div>
      </Show>
    </Show>
  )
}

/** What stands in place of something that is not read yet: that the read runs, or why it failed. */
function Pending(props: { readonly what: "request" | "text"; readonly error: unknown; readonly busy: boolean; readonly retry: () => void }) {
  return (
    <Show when={props.error} fallback={<p class="context-note" aria-busy="true">Reading…</p>}>{(error) => <>
      <p class="context-note" role="alert">Could not read the {props.what}: {describeFailure(error())}</p>
      <button class="secondary" aria-busy={props.busy || undefined} onClick={props.retry}>Try again</button>
    </>}</Show>
  )
}

/** One row that opens in place. */
function Disclosure(props: { readonly label: string; readonly detail?: string; readonly value: string; readonly open: boolean; readonly toggle: () => void; readonly children: JSX.Element }) {
  return <>
    <button type="button" class="sheet-row sheet-row-button context-row" aria-expanded={props.open} onClick={props.toggle}>
      <span class="chevron" aria-hidden="true">{props.open ? "▾" : "▸"}</span>
      <span class="sheet-row-main">
        <span class="sheet-row-label">{props.label}</span>
        <Show when={props.detail}><span class="sheet-row-detail">{props.detail}</span></Show>
      </span>
      <span class="sheet-row-value">{props.value}</span>
    </button>
    <Show when={props.open}><div class="context-open">{props.children}</div></Show>
  </>
}