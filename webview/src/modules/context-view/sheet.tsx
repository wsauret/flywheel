import { Key } from "@solid-primitives/keyed"
import { createMemo, createSignal, For, Index, Show, untrack, type Component, type JSX } from "solid-js"

import { CONTEXT_ACTIONS, CONTEXT_GROUP_TITLES, CONTEXT_NOTES, CONTEXT_OWN_REQUEST_NAMES, CONTEXT_OWN_REQUESTS_TITLE, CONTEXT_VIEW_COMMAND_NAME, contextGroupTokens, contextMoved, contextPartNotes, contextShare, type ContextPart, type ContextRequest, type ContextText, type ContextView } from "../../../../src/protocol/modules/context-view.js"
import { currentOf, newerOf, standsIn } from "../../../../src/protocol/runtime/reading.js"
import type { PromptSectionSwitch } from "../../../../src/protocol/settings/prompt-sections.js"
import { useClient } from "../../app/client-context.js"
import { scrollEdges } from "../../app/controls/scroll-edges.js"
import { openBuiltInInstructions } from "../../app/sheets/settings/instructions/built-in-instructions.js"
import { ReadingView, Sheet, SheetEmpty, SheetOrigin } from "../../app/sheets/sheet.js"
import { actionKey } from "../../client/action-key.js"
import { createReading } from "../../client/reading/create-reading.js"
import { formatClock } from "../../client/format/format-time.js"
import "./sheet.css"

/** What the chat in front sends (PI-INTERACTION-253). It reads when it opens, when another chat comes to the front, and
 *  when the person asks for the latest request, never on its own, so nothing moves under the reader. A new lane brings
 *  only an answer that is still missing. */
export function ContextSheet() {
  const client = useClient()
  const chat = createMemo(() => client.state().sessionId)
  /** The newest read, until it answers. */
  let missing: Promise<ContextView> | undefined
  const { query, onLane } = client.connection
  const reading = createReading<ContextView>({ query, onLane: (listener) => onLane((lane) => { if (missing) listener(lane) }) }, () => {
    const sessionId = chat()
    return sessionId === undefined ? undefined : { key: sessionId, read: async () => {
      const asked = client.connection.query({ type: "context.request", sessionId })
      missing = asked
      const view = await asked
      if (missing === asked) missing = undefined
      return view
    } }
  })
  const refreshKey = () => actionKey("context-view.refresh", chat())
  const refresh = () => { void client.actions.run(refreshKey(), reading.refresh) }
  const headerReading = createMemo(() => client.header.statistics()?.context?.contextPromptTokens ?? 0)
  const moved = createMemo(() => { const view = currentOf(reading.held())?.value; return view !== undefined && contextMoved(view, headerReading()) })
  /** Whose request is on screen. Each read that follows from it names this session, never the one that is wanted. */
  const owner = createMemo<string>((last) => { const held = reading.held(); return held.kind === "ready" ? held.scope : last }, "")

  // The switches open over this sheet, so the way back finds the reader's place.
  const [switches, setSwitches] = createSignal<Component>()
  const openSwitch = (id: PromptSectionSwitch) => openBuiltInInstructions({ ...client, openLocalSheet: (sheet) => setSwitches(() => sheet) }, id)

  return <>
    {/* The footer is always there while a chat is, so a newer request moves no row. */}
    <Sheet title={CONTEXT_VIEW_COMMAND_NAME} wide fill onClose={client.closeSheet} footer={chat() !== undefined && <>
      <span class="context-status" role="status">{moved() ? CONTEXT_NOTES.moved : ""}</span>
      <button class={moved() ? "primary" : "secondary"} aria-busy={client.actions.working(refreshKey()) || undefined} onClick={refresh}>{CONTEXT_ACTIONS.latest}</button>
    </>}>
      <ReadingView of={reading.held()} what="the request" scope={chat()} idle={<SheetEmpty>{CONTEXT_NOTES.nothingSent}</SheetEmpty>} onRetry={refresh}>{(held) => <>
        <Show when={held().request} fallback={<SheetEmpty>{CONTEXT_NOTES.nothingSent}</SheetEmpty>}>{(request) => <>
          <div class="context-head">
            <span class="sheet-row-label">{request().model}</span>
            <span class="context-note">{formatClock(request().sentAt)} · {request().total.toLocaleString()} tokens</span>
            <span class="context-note">{CONTEXT_NOTES.estimates}</span>
            <Show when={held().resetSince}><span class="context-note">{CONTEXT_NOTES.reset}</span></Show>
          </div>
          <Request request={request()} sessionId={owner()} shown openSwitch={openSwitch} />
        </>}</Show>
        <Show when={held().own.length > 0}>
          <div class="sheet-section">{CONTEXT_OWN_REQUESTS_TITLE}</div>
          <Key each={held().own} by="requestId">{(own) => {
            const [open, setOpen] = createSignal(false)
            return (
              <Disclosure label={CONTEXT_OWN_REQUEST_NAMES[own().purpose]} detail={`${own().model} · ${formatClock(own().sentAt)}`} value={own().tokens.toLocaleString()} open={open()} toggle={() => setOpen((shown) => !shown)}>
                <OwnRequest requestId={own().requestId} sessionId={owner()} shown={open()} openSwitch={openSwitch} />
              </Disclosure>
            )
          }}</Key>
        </Show>
      </>}</ReadingView>
    </Sheet>
    <Show when={switches()} keyed>{(Switches) => (
      <SheetOrigin.Provider value={{ label: CONTEXT_VIEW_COMMAND_NAME, back: () => setSwitches(undefined) }}><Switches /></SheetOrigin.Provider>
    )}</Show>
  </>
}

/** What a level of the view passes to the next one. `shown` is false while a closed row above hides it. */
interface Level {
  readonly sessionId: string
  readonly shown: boolean
  readonly openSwitch: (id: PromptSectionSwitch) => void
}

/** A request that Flywheel sent by itself, read once, when its row opens. It was sent, so it never changes. */
function OwnRequest(props: Level & { readonly requestId: string }) {
  const client = useClient()
  let answer: { readonly key: string; readonly request: ContextRequest | null } | undefined
  const reading = createReading<ContextRequest | null>(client.connection, () => {
    const { requestId, sessionId, shown } = props
    const key = `${sessionId}/${requestId}`
    return { key, read: !shown ? undefined : async () => {
      if (answer?.key !== key) answer = { key, request: (await client.connection.query({ type: "context.request", sessionId, requestId })).request }
      return answer.request
    } }
  })
  return (
    <ReadingView of={reading.held()} quiet={!props.shown} what="the request" scope={props.sessionId} remark="context-note" onRetry={() => { void reading.refresh() }}>{(request) =>
      <Show when={request()} fallback={<p class="context-note">{CONTEXT_NOTES.noText}</p>}>{(sent) => <Request {...props} request={sent()} />}</Show>
    }</ReadingView>
  )
}

/** The groups of one request. What the person opened stays open when a newer request takes this one's place. A part of
 *  another session is another part, also under the same id. */
function Request(props: Level & { readonly request: ContextRequest }) {
  const [opened, setOpened] = createSignal<ReadonlySet<string>>(new Set())
  const toggle = (id: string) => setOpened((held) => { const next = new Set(held); if (!next.delete(id)) next.add(id); return next })
  const size = (tokens: number | null) => tokens === null ? CONTEXT_NOTES.noSize : `${tokens.toLocaleString()} · ${contextShare(tokens, props.request.total)}`
  const partKey = (id: string) => `${props.sessionId}/${id}`
  return <>
    <Show when={!props.request.exact}><p class="context-note">{CONTEXT_NOTES.inexact}</p></Show>
    <Key each={props.request.groups} by="id">{(group) => {
      const open = () => opened().has(group().id)
      return (
        <Disclosure label={CONTEXT_GROUP_TITLES[group().id]} value={size(group().parts.every(({ tokens }) => tokens === null) ? null : contextGroupTokens(group().parts))} open={open()} toggle={() => toggle(group().id)}>
          <Key each={group().parts} by={({ id }) => partKey(id)}>{(part) => {
            const key = untrack(() => partKey(part().id))
            return (
              <Disclosure label={part().name} value={size(part().tokens)} open={opened().has(key)} toggle={() => toggle(key)}>
                <Part {...props} part={part()} requestId={props.request.requestId} shown={props.shown && open() && opened().has(key)} />
              </Disclosure>
            )
          }}</Key>
        </Disclosure>
      )
    }}</Key>
  </>
}

/** An open part: what there is to say about it, and its text. */
function Part(props: Level & { readonly part: ContextPart; readonly requestId: string }) {
  const sectionSwitch = () => props.part.section && "switch" in props.part.section ? props.part.section.switch : undefined
  return <>
    <For each={contextPartNotes(props.part)}>{(note) => <p class="context-note">{note}</p>}</For>
    <Show when={sectionSwitch()}>{(id) => <button class="secondary" onClick={() => props.openSwitch(id())}>{CONTEXT_ACTIONS.openSwitch}</button>}</Show>
    <Show when={props.part.missing?.extent !== "all"}><PartText name={props.part.name} part={props.part.id} requestId={props.requestId} sessionId={props.sessionId} shown={props.shown} /></Show>
  </>
}

/** The pages of a text that were read, and where the next one starts, or null after the last one. */
interface Passage {
  readonly name: string
  readonly pages: readonly string[]
  readonly next: number | null
}

/** The text of one part of one request, page by page. The text of the request before stays until as many pages of the
 *  new one are here, and a part that is out of sight reads when it shows. */
function PartText(props: { readonly name: string; readonly part: string; readonly requestId: string; readonly sessionId: string; readonly shown: boolean }) {
  const client = useClient()
  const [wanted, setWanted] = createSignal(1)
  let box: HTMLDivElement | undefined
  let more: HTMLButtonElement | undefined
  /** What the last read of a text brought, which the read of its next page goes on from. */
  let read: { readonly key: string; readonly passage: Passage } | undefined
  const text = createReading<Passage>(client.connection, () => {
    const { name, part, requestId, sessionId, shown } = props
    const count = wanted()
    const key = `${sessionId}/${requestId}/${part}`
    return { key, revision: count, read: !shown ? undefined : async () => {
      const known = read?.key === key ? read.passage : undefined
      const pages = [...known?.pages ?? []]
      let next = known ? known.next : 0
      while (pages.length < count && next !== null) {
        const page: ContextText = await client.connection.query({ type: "context.text", sessionId, requestId, part, offset: next })
        pages.push(page.text)
        next = page.next
      }
      // The last page takes the button away, and the focus on it goes to the text that it showed.
      if (next === null && more && more.ownerDocument.activeElement === more) box?.focus({ preventScroll: true })
      const passage = { name, pages, next }
      read = { key, passage }
      return passage
    } }
  })
  const busy = () => newerOf(text.held())?.kind === "reading"
  const showMore = () => {
    const current = currentOf(text.held())
    if (current === undefined || busy()) return
    // After a failure the page that is wanted is still the same one.
    if (current.value.pages.length < wanted()) void text.refresh()
    else setWanted(current.value.pages.length + 1)
  }
  return (
    <ReadingView of={text.held()} quiet={!props.shown} what="the text" scope={[props.sessionId, props.requestId, props.part].join("/")} remark="context-note" onRetry={() => { void text.refresh() }}>{(passage) =>
      <Show when={passage().pages[0] !== "" || passage().next !== null} fallback={<p class="context-note">{CONTEXT_NOTES.noText}</p>}>
        <div class="context-box"><div ref={(element) => { box = element; scrollEdges(element) }} class="context-text scroll-edges" role="region" aria-label={passage().name} aria-busy={standsIn(text.held()) || undefined} tabIndex={0}><div>
          <p class="context-passage"><Index each={passage().pages}>{(page) => <>{page()}</>}</Index></p>
          <Show when={passage().next !== null}>
            <button ref={(element) => { more = element }} class="secondary" aria-busy={busy() || undefined} aria-disabled={standsIn(text.held()) || undefined} onClick={showMore}>Show more</button>
          </Show>
        </div></div></div>
      </Show>
    }</ReadingView>
  )
}

/** One row that opens in place. What it holds is made as it first opens, and then only hidden, so it opens again as the
 *  person left it. */
function Disclosure(props: { readonly label: string; readonly detail?: string; readonly value: string; readonly open: boolean; readonly toggle: () => void; readonly children: JSX.Element }) {
  const opened = createMemo<boolean>((before) => before || props.open, false)
  return <>
    <button type="button" class="sheet-row sheet-row-button context-row" aria-expanded={props.open} onClick={props.toggle}>
      <span class="chevron" aria-hidden="true">{props.open ? "▾" : "▸"}</span>
      <span class="sheet-row-main">
        <span class="sheet-row-label">{props.label}</span>
        <Show when={props.detail}><span class="sheet-row-detail">{props.detail}</span></Show>
      </span>
      <span class="sheet-row-value">{props.value}</span>
    </button>
    <Show when={opened()}><div class="context-open" hidden={!props.open}>{props.children}</div></Show>
  </>
}