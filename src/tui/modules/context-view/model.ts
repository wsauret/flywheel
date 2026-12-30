import type { ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, getOwner, on, runWithOwner, type Accessor } from "solid-js"
import { formatDateTime } from "../../../protocol/client/format.js"
import { currentOf, IDLE, shownOf, type Held } from "../../../protocol/runtime/reading.js"
import {
  CONTEXT_GROUP_TITLES, CONTEXT_NOTES, CONTEXT_OWN_REQUEST_NAMES, CONTEXT_OWN_REQUESTS_TITLE, contextGroupTokens, contextMoved, contextPartNotes, contextShare,
  type ContextPart, type ContextRequest, type ContextView,
} from "../../../protocol/modules/context-view.js"
import type { PromptSectionSwitch } from "../../../protocol/settings/prompt-sections.js"
import { createListModalKeys } from "../../components/modal/select/modal-list-keys.js"
import { createKeyedListSelection } from "../../components/modal/select/create-keyed-list-selection.js"
import { createModalScrollController } from "../../components/modal/scroll/modal-scroll-controller.js"
import { isReading, offersRetry } from "../../components/modal/reading-retry.js"
import { createReading, type HeldReading } from "../../hooks/state/domains/create-reading.js"
import type { TuiControllerHost } from "../../tui-module.js"

export type ContextViewHost = Pick<TuiControllerHost, "contextTokens" | "navigate" | "onLane"> & { readonly client: Pick<TuiControllerHost["client"], "query"> }

/** One line of the list, or one block of text. `depth` is its indent. What stands under a row has the row's key and a
 *  suffix after `#`. The surface gives each element the key of its line as its id. */
export type ContextLine = { readonly key: string; readonly depth: number } & (
  | { readonly kind: "heading"; readonly text: string }
  /** A group, a part, or a request of Flywheel's own, which Enter opens and closes. */
  | { readonly kind: "row"; readonly name: string; readonly size: string; readonly open: boolean; readonly toggle: () => void; readonly switch?: PromptSectionSwitch }
  | { readonly kind: "text"; readonly text: string; readonly tone: "text" | "muted" }
  /** The button that opens the switch of the section whose row has the key `row`. */
  | { readonly kind: "switch"; readonly row: string }
  | { readonly kind: "action"; readonly label: string; readonly run: () => void }
  /** What stands under an open row until its content is read. `run` reads it again after a failure. */
  | { readonly kind: "reading"; readonly of: Held<unknown>; readonly what: string; readonly run: () => void }
)

/** The scope of the rows of the latest request, in place of its id: the rows stay as they are when a newer request takes
 *  its place. A request of Flywheel's own has its id as its scope. */
const LATEST = "latest"

/** The pages of one part's text that were read, joined. */
interface PartText { readonly text: string; readonly next: number | null; readonly pages: number }
/** A part of one request, whose open row wants its text. */
interface OpenPart { readonly requestId: string; readonly part: string }
interface TextReader extends HeldReading<PartText> {
  /** Reads the next page, or after a failure the same pages again. It waits while a text is on its way. */
  readonly more: () => void
}

const fullCount = (tokens: number): string => tokens.toLocaleString("en-US")

/** The model, the time, and the size of one request. */
export function requestHead({ model, sentAt, total }: ContextRequest): string {
  return `${model} · ${formatDateTime(sentAt)} · ${fullCount(total)} tokens`
}

/** Whether the record keeps any of the part's text. */
const hasText = (part: ContextPart): boolean => part.missing?.extent !== "all"

/** The key of the row that `key` is, or stands under. */
const rowOf = (key: string | undefined): string | undefined => key?.split("#")[0]

function sizeText(tokens: number | null, total: number): string {
  return tokens === null ? CONTEXT_NOTES.noSize : `${fullCount(tokens)} ${contextShare(tokens, total).padStart(5)}`
}

/** One opening of the view on the chat `sessionId`. It reads the request once, and again only when the person asks. A
 *  part's text is read when its row opens, and again for a newer request while it is open. */
export function createContextViewModel(host: ContextViewHost, sessionId: string | undefined, close: () => void) {
  const client = { query: host.client.query, onLane: host.onLane }
  const owner = getOwner()
  const [asked, setAsked] = createSignal(0)
  const own = new Map<string, HeldReading<ContextRequest | null>>()
  const texts = new Map<string, TextReader>()
  const [open, setOpen] = createSignal<ReadonlySet<string>>(new Set())
  const scroll = createModalScrollController()
  let list: ScrollBoxRenderable | undefined
  /** Holds the first line on screen where it is while text arrives, also above it (PI-INTERACTION-098). */
  function keepPlace(): void {
    const top = list && scroll.firstVisible(list.getChildren())
    if (top) scroll.preserveAnchor(top)
  }

  /** A reading of recorded data. The record of a request does not change, so a new connection reads only what has not
   *  answered yet, and a newer request comes only when the person asks. A `revision` is one such ask. */
  function createRecordReading<Value>(wanted: () => { readonly key: string; readonly revision?: number; readonly read: () => Promise<Value> } | undefined): HeldReading<Value> {
    let answered: { readonly key: string; readonly revision: number | undefined; readonly value: Value } | undefined
    const reading = createReading<Value>(client, () => {
      const record = wanted()
      return record && { ...record, read: async () => {
        const { key, revision } = record
        if (answered?.key !== key || answered.revision !== revision) answered = { key, revision, value: await record.read() }
        return answered.value
      } }
    })
    createEffect(on(reading.held, (held) => { if (!isReading(held)) keepPlace() }, { defer: true }))
    return reading
  }

  const latest = createRecordReading<ContextView>(() => sessionId === undefined ? undefined
    : { key: sessionId, revision: asked(), read: () => client.query({ type: "context.request", sessionId }) }).held
  const view = () => shownOf(latest())
  const refreshing = () => isReading(latest())
  const moved = () => { const current = view(); return current !== undefined && contextMoved(current, host.contextTokens()) }
  const refresh = (): void => { if (!refreshing()) setAsked((count) => count + 1) }

  /** The parts on screen whose rows are open and keep a text, by the key of the row. */
  const openParts = createMemo((): ReadonlyMap<string, OpenPart> => {
    const current = view()
    const opened = (scope: string, request: ContextRequest | null | undefined) => (request?.groups ?? [])
      .filter(({ id }) => open().has(`${scope}/${id}`))
      .flatMap(({ parts }) => parts.filter(hasText).map((part) => [`${scope}/${part.id}`, { requestId: request?.requestId ?? "", part: part.id }] as const))
      .filter(([key]) => open().has(key))
    return new Map([
      ...opened(LATEST, current?.request),
      ...(current?.own ?? []).flatMap(({ requestId }) => open().has(requestId) ? opened(requestId, shownOf(own.get(requestId)?.held() ?? IDLE)) : []),
    ])
  })

  /** Reads a part's text for the request that its row shows. The text of the request before stays until then. A row that
   *  is closed, or that left, keeps what it read and asks for nothing. */
  function createTextReader(key: string, id: string): TextReader {
    const [pages, setPages] = createSignal(1)
    const target = createMemo<OpenPart | undefined>((previous) => openParts().get(key) ?? previous)
    const reading: HeldReading<PartText> = createRecordReading(() => {
      // oxlint-disable-next-line solid/reactivity -- boundary: a read asks for the request and the part that its key names.
      const wanted = target()
      return wanted && { key: `${wanted.requestId}/${wanted.part}`, revision: pages(), read: () => readPages(id, wanted, pages(), reading.held) }
    })
    return { ...reading, more: () => {
      const { held } = reading
      const text = currentOf(held())?.value
      if (isReading(held())) return
      if (offersRetry(held())) void reading.refresh()
      else if (text !== undefined && text.next !== null) setPages(text.pages + 1)
    } }
  }

  /** The first `pages` pages of a text. It starts after the pages of the same request that are held. */
  async function readPages(id: string, { requestId, part }: OpenPart, pages: number, held: Accessor<Held<PartText>>): Promise<PartText> {
    let read: PartText = currentOf(held())?.value ?? { text: "", next: 0, pages: 0 }
    while (read.next !== null && read.pages < pages) {
      const answer = await client.query({ type: "context.text", sessionId: id, requestId, part, offset: read.next })
      read = { text: read.text + answer.text, next: answer.next, pages: read.pages + 1 }
    }
    return read
  }

  /** The reader of a row that opens. It outlives the opening, so a row that opens again shows what it read. A failed one
   *  reads again. */
  function openReader<Value, Reader extends HeldReading<Value>>(readers: Map<string, Reader>, key: string, create: () => Reader): void {
    const known = readers.get(key)
    if (known !== undefined) { if (offersRetry(known.held())) void known.refresh(); return }
    const reader = runWithOwner(owner, create)
    if (reader !== undefined) readers.set(key, reader)
  }
  const openText = (key: string): void => { if (sessionId !== undefined) openReader(texts, key, () => createTextReader(key, sessionId)) }
  const openOwn = (requestId: string): void => {
    if (sessionId !== undefined) openReader(own, requestId, () => createRecordReading(() => ({
      key: requestId, read: async () => (await client.query({ type: "context.request", sessionId, requestId })).request,
    })))
  }

  /** The text on screen that is read, for the mark in the frame. Why one failed stands under its row. */
  const readingText = createMemo(() => {
    for (const key of openParts().keys()) {
      const held = texts.get(key)?.held()
      if (held?.kind === "ready" && held.newer !== undefined && held.newer.kind !== "failed") return held
    }
    return IDLE
  })

  function toggle(key: string, read?: (key: string) => void): void {
    const opens = !open().has(key)
    if (opens) read?.(key)
    setOpen((keys) => { const next = new Set(keys); if (opens) next.add(key); else next.delete(key); return next })
  }

  // ── The lines ───────────────────────────────────────────────────

  function partLines(scope: string, request: ContextRequest, part: ContextPart, depth: number): readonly ContextLine[] {
    const key = `${scope}/${part.id}`
    const turnsOff = part.section !== undefined && "switch" in part.section ? part.section.switch : undefined
    const row: ContextLine = {
      kind: "row", key, depth, name: part.name, size: sizeText(part.tokens, request.total), open: open().has(key),
      toggle: () => toggle(key, openText),
      ...turnsOff === undefined ? {} : { switch: turnsOff },
    }
    if (!row.open) return [row]
    const notes = contextPartNotes(part).map((text, index): ContextLine => ({ kind: "text", key: `${key}#note${index}`, depth, text, tone: "muted" }))
    const button: readonly ContextLine[] = turnsOff === undefined ? [] : [{ kind: "switch", key: `${key}#switch`, depth, row: key }]
    return [row, ...notes, ...button, ...hasText(part) ? textLines(key, depth) : []]
  }

  function textLines(key: string, depth: number): readonly ContextLine[] {
    const reader = texts.get(key)
    const held = reader?.held() ?? IDLE
    const shown = shownOf(held)
    const missing = held.kind !== "ready" ? held : held.newer?.kind === "failed" ? held.newer : undefined
    const run = () => { reader?.more() }
    const lines: ContextLine[] = []
    if (shown?.text) lines.push({ kind: "text", key: `${key}#text`, depth, text: shown.text, tone: "text" })
    // The line keeps its key while it reads, so a second Enter on it never closes the row above it.
    if (missing !== undefined) lines.push({ kind: "reading", key: `${key}#action`, depth, of: missing, what: shown === undefined ? "the text" : "the rest of the text", run })
    else if (shown && shown.next !== null) lines.push({ kind: "action", key: `${key}#action`, depth, label: "Show more", run })
    else if (shown?.text === "") lines.push({ kind: "text", key: `${key}#state`, depth, text: CONTEXT_NOTES.noText, tone: "muted" })
    return lines
  }

  function requestLines(scope: string, request: ContextRequest, depth: number): readonly ContextLine[] {
    const inexact: readonly ContextLine[] = request.exact ? [] : [{ kind: "text", key: `${scope}#inexact`, depth, text: CONTEXT_NOTES.inexact, tone: "muted" }]
    return [...inexact, ...request.groups.flatMap(({ id, parts }): readonly ContextLine[] => {
      const key = `${scope}/${id}`
      const tokens = parts.some((part) => part.tokens !== null) ? contextGroupTokens(parts) : null
      const row: ContextLine = { kind: "row", key, depth, name: CONTEXT_GROUP_TITLES[id], size: sizeText(tokens, request.total), open: open().has(key), toggle: () => toggle(key) }
      return row.open ? [row, ...parts.flatMap((part) => partLines(scope, request, part, depth + 1))] : [row]
    })]
  }

  function ownLines({ requestId, purpose, sentAt, tokens }: ContextView["own"][number]): readonly ContextLine[] {
    const reader = own.get(requestId)
    const held = reader?.held() ?? IDLE
    const request = shownOf(held)
    const row: ContextLine = {
      kind: "row", key: requestId, depth: 0, name: `${CONTEXT_OWN_REQUEST_NAMES[purpose]} · ${formatDateTime(sentAt)}`, size: fullCount(tokens), open: open().has(requestId),
      toggle: () => toggle(requestId, openOwn),
    }
    if (!row.open) return [row]
    if (request) return [row, { kind: "text", key: `${requestId}#head`, depth: 0, text: requestHead(request), tone: "muted" }, ...requestLines(requestId, request, 1)]
    const run = () => { if (!isReading(held)) void reader?.refresh() }
    return [row, { kind: "reading", key: `${requestId}#action`, depth: 0, of: held, what: "the request", run }]
  }

  const lines = createMemo((): readonly ContextLine[] => {
    const current = view()
    if (current === undefined) return []
    return [
      ...current.request === null ? [{ kind: "text", key: "nothing-sent", depth: 0, text: CONTEXT_NOTES.nothingSent, tone: "muted" } as const] : requestLines(LATEST, current.request, 0),
      ...current.own.length === 0 ? [] : [{ kind: "heading", key: "own", depth: 0, text: CONTEXT_OWN_REQUESTS_TITLE } as const, ...current.own.flatMap(ownLines)],
    ]
  })

  // ── The selection and the keys ──────────────────────────────────

  const selectable = (line: ContextLine): boolean => line.kind === "row" || line.kind === "action" || line.kind === "reading"
  /** A line that leaves, as "Show more" does after the last page, gives the highlight to the row above it. */
  const selection = createKeyedListSelection(() => lines().map((line) => selectable(line) ? line.key : undefined), { parent: rowOf })
  const selected = selection.key
  /** Moves the selection, and scrolls the list to it. */
  function select(key: string | undefined): void {
    selection.choose(key)
    reveal()
  }
  function reveal(): void {
    const element = list?.getRenderable(selected() ?? "")
    if (element) scroll.scrollIntoView(element)
  }
  /** The selection stays while its row or what stands under it is on screen. Else it goes to the first line on screen
   *  that takes one, or to the row whose text fills the screen, so the next key acts where the person reads. */
  function page(direction: -1 | 1): void {
    scroll.pageBy(direction)
    const elements = list?.getChildren() ?? []
    if (scroll.firstVisible(elements.filter(({ id }) => rowOf(id) === rowOf(selected())))) return
    const choices = new Set(lines().filter(selectable).map((line) => line.key))
    selection.choose(scroll.firstVisible(elements.filter(({ id }) => choices.has(id)))?.id ?? rowOf(scroll.firstVisible(elements)?.id))
  }
  function activate(line: ContextLine | undefined): void {
    if (line === undefined || !selectable(line)) return
    const claimed = selection.claim(lines().indexOf(line))
    reveal()
    if (!claimed) return
    if (line.kind === "row") line.toggle()
    else if (line.kind === "action" || line.kind === "reading") line.run()
  }
  /** Opens the switch of the section whose row has this key, for its button and for the key. A press or a key that only
   *  confirms the row also shows it, so the next one acts on a row that the person saw. */
  function openSwitch(row: string | undefined): void {
    const index = lines().findIndex((line) => line.key === row)
    const line = lines()[index]
    if (line?.kind !== "row" || line.switch === undefined) return
    if (selection.claim(index)) void host.navigate.openSettings({ kind: "prompt-section", section: line.switch })
    else reveal()
  }

  function act(name: string): boolean {
    switch (name) {
      case "pageup": page(-1); return true
      case "pagedown": page(1); return true
      case "r": refresh(); return true
      case "s": openSwitch(selected()); return true
      default: return false
    }
  }
  const key = createListModalKeys<ContextLine>({
    rows: lines, cursor: selection.cursor, selectable, onClose: close,
    setCursor: (index) => select(lines()[index]?.key),
    onSelect: (index) => activate(lines()[index]),
    extra: (event) => {
      if (event.ctrl || event.meta || !act(event.name.toLowerCase())) return false
      event.preventDefault?.()
      return true
    },
  })

  return {
    latest, readingText, view, refreshing, moved, refresh, lines, selected, activate, openSwitch, key, close,
    attach(element: ScrollBoxRenderable) { list = element; scroll.attach(element) },
    detach() { list = undefined; scroll.detach() },
    /** False while the view knows no chat to read. */
    hasChat: sessionId !== undefined,
  }
}

export type ContextViewModel = ReturnType<typeof createContextViewModel>
