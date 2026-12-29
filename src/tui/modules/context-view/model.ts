import type { ScrollBoxRenderable } from "@opentui/core"
import { createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { formatDateTime } from "../../../protocol/client/format.js"
import { readRetainedQuery, type QueryReading } from "../../../protocol/client/modules/retained-query.js"
import {
  CONTEXT_GROUP_TITLES, CONTEXT_NOTES, CONTEXT_OWN_REQUEST_NAMES, CONTEXT_OWN_REQUESTS_TITLE, contextGroupTokens, contextMoved, contextPartNotes, contextShare,
  type ContextPart, type ContextRequest, type ContextView,
} from "../../../protocol/modules/context-view.js"
import type { PromptSectionSwitch } from "../../../protocol/settings/prompt-sections.js"
import { createListModalKeys } from "../../components/modal/select/modal-list-keys.js"
import { createKeyedListSelection } from "../../components/modal/select/create-keyed-list-selection.js"
import { createModalScrollController } from "../../components/modal/scroll/modal-scroll-controller.js"
import type { TuiControllerHost } from "../../tui-module.js"

export type ContextViewHost = Pick<TuiControllerHost, "contextTokens" | "navigate"> & { readonly client: Pick<TuiControllerHost["client"], "query"> }

/** One line of the list, or one block of text. `depth` is its indent. What stands under a row has the row's key and a
 *  suffix after `#`. The surface gives each element the key of its line as its id. */
export type ContextLine = { readonly key: string; readonly depth: number } & (
  | { readonly kind: "heading"; readonly text: string }
  /** A group, a part, or a request of Flywheel's own, which Enter opens and closes. */
  | { readonly kind: "row"; readonly name: string; readonly size: string; readonly open: boolean; readonly toggle: () => void; readonly switch?: PromptSectionSwitch }
  | { readonly kind: "text"; readonly text: string; readonly tone: "text" | "muted" | "error" }
  /** The button that opens the switch of the section whose row has the key `row`. */
  | { readonly kind: "switch"; readonly row: string }
  | { readonly kind: "action"; readonly label: string; readonly run: () => void }
)

/** What was read of a part's text, or of one of Flywheel's own requests. */
interface Held { readonly reading: boolean; readonly error?: string | undefined }
interface HeldText extends Held { readonly text: string; readonly next: number | null }
interface HeldRequest extends Held { readonly request?: ContextRequest | undefined }
interface HeldTexts { [key: string]: HeldText }
interface HeldRequests { [requestId: string]: HeldRequest }

const fullCount = (tokens: number): string => tokens.toLocaleString("en-US")

/** The model, the time, and the size of one request. */
export function requestHead({ model, sentAt, total }: ContextRequest): string {
  return `${model} · ${formatDateTime(sentAt)} · ${fullCount(total)} tokens`
}

export function requestFailure(reason: string): string {
  return `Could not read the request: ${reason}`
}

/** The key of the row that `key` is, or stands under. */
const rowOf = (key: string | undefined): string | undefined => key?.split("#")[0]

function sizeText(tokens: number | null, total: number): string {
  return tokens === null ? CONTEXT_NOTES.noSize : `${fullCount(tokens)} ${contextShare(tokens, total).padStart(5)}`
}

/** One opening of the view on the chat `sessionId`. It reads the request once, and again only when the person asks. A
 *  part's text is read when its row opens. What is open and selected outlives a view that covers this one. */
export function createContextViewModel(host: ContextViewHost, sessionId: string | undefined, close: () => void) {
  const [latest, setLatest] = createSignal<QueryReading<ContextView>>()
  const [refreshing, setRefreshing] = createSignal(false)
  const [own, setOwn] = createStore<HeldRequests>({})
  const [texts, setTexts] = createStore<HeldTexts>({})
  const [open, setOpen] = createSignal<ReadonlySet<string>>(new Set())
  const scroll = createModalScrollController()
  let list: ScrollBoxRenderable | undefined
  let active = true
  onCleanup(() => { active = false })
  /** Holds the first line on screen where it is while text arrives, also above it (PI-INTERACTION-098). */
  function keepPlace(): void {
    const top = list && scroll.firstVisible(list.getChildren())
    if (top) scroll.preserveAnchor(top)
  }

  const view = () => latest()?.value
  const moved = () => { const current = view(); return current !== undefined && contextMoved(current, host.contextTokens()) }

  async function refresh(): Promise<void> {
    if (sessionId === undefined || refreshing()) return
    setRefreshing(true)
    const next = await readRetainedQuery(sessionId, () => host.client.query({ type: "context.request", sessionId }), latest())
    if (!active) return
    setLatest(next)
    setRefreshing(false)
  }

  async function readOwn(requestId: string): Promise<void> {
    if (sessionId === undefined || own[requestId]?.reading) return
    setOwn(requestId, { reading: true, error: undefined })
    const { value, error } = await readRetainedQuery(requestId, () => host.client.query({ type: "context.request", sessionId, requestId }))
    if (!active) return
    keepPlace()
    setOwn(requestId, { reading: false, error, request: value?.request ?? undefined })
  }

  async function readText(key: string, requestId: string, part: string): Promise<void> {
    const held = texts[key]
    if (sessionId === undefined || held?.reading) return
    const { text, next } = held ?? { text: "", next: 0 }
    if (next === null) return
    setTexts(key, { text, next, reading: true, error: undefined })
    const { value, error } = await readRetainedQuery(key, () => host.client.query({ type: "context.text", sessionId, requestId, part, offset: next }))
    if (!active) return
    keepPlace()
    setTexts(key, value === undefined ? { reading: false, error } : { reading: false, text: text + value.text, next: value.next })
  }

  function toggle(key: string, read?: () => void): void {
    const opens = !open().has(key)
    setOpen((keys) => { const next = new Set(keys); if (opens) next.add(key); else next.delete(key); return next })
    if (opens) read?.()
  }

  // ── The lines ───────────────────────────────────────────────────

  function partLines(request: ContextRequest, part: ContextPart, depth: number): readonly ContextLine[] {
    const key = `${request.requestId}/${part.id}`
    const turnsOff = part.section !== undefined && "switch" in part.section ? part.section.switch : undefined
    const kept = part.missing?.extent !== "all"
    const read = () => { void readText(key, request.requestId, part.id) }
    const row: ContextLine = {
      kind: "row", key, depth, name: part.name, size: sizeText(part.tokens, request.total), open: open().has(key),
      toggle: () => toggle(key, kept && texts[key] === undefined ? read : undefined),
      ...turnsOff === undefined ? {} : { switch: turnsOff },
    }
    if (!row.open) return [row]
    const notes = contextPartNotes(part).map((text, index): ContextLine => ({ kind: "text", key: `${key}#note${index}`, depth, text, tone: "muted" }))
    const button: readonly ContextLine[] = turnsOff === undefined ? [] : [{ kind: "switch", key: `${key}#switch`, depth, row: key }]
    return [row, ...notes, ...button, ...kept ? textLines(key, depth, read) : []]
  }

  function textLines(key: string, depth: number, read: () => void): readonly ContextLine[] {
    const held = texts[key]
    const lines: ContextLine[] = []
    if (held?.text) lines.push({ kind: "text", key: `${key}#text`, depth, text: held.text, tone: "text" })
    // The line keeps its key while it reads, so a second Enter on it never closes the row above it.
    if (held === undefined || held.reading) lines.push({ kind: "action", key: `${key}#action`, depth, label: "Reading the text...", run: read })
    else if (held.error !== undefined) lines.push(...failedLines(key, depth, `Could not read the text: ${held.error}`, read))
    else if (held.next !== null) lines.push({ kind: "action", key: `${key}#action`, depth, label: "Show more", run: read })
    else if (held.text === "") lines.push({ kind: "text", key: `${key}#state`, depth, text: CONTEXT_NOTES.noText, tone: "muted" })
    return lines
  }

  function failedLines(key: string, depth: number, text: string, run: () => void): readonly ContextLine[] {
    return [{ kind: "text", key: `${key}#state`, depth, text, tone: "error" }, { kind: "action", key: `${key}#action`, depth, label: "Try again", run }]
  }

  function requestLines(request: ContextRequest, depth: number): readonly ContextLine[] {
    const inexact: readonly ContextLine[] = request.exact ? [] : [{ kind: "text", key: `${request.requestId}#inexact`, depth, text: CONTEXT_NOTES.inexact, tone: "muted" }]
    return [...inexact, ...request.groups.flatMap(({ id, parts }): readonly ContextLine[] => {
      const key = `${request.requestId}/${id}`
      const tokens = parts.some((part) => part.tokens !== null) ? contextGroupTokens(parts) : null
      const row: ContextLine = { kind: "row", key, depth, name: CONTEXT_GROUP_TITLES[id], size: sizeText(tokens, request.total), open: open().has(key), toggle: () => toggle(key) }
      return row.open ? [row, ...parts.flatMap((part) => partLines(request, part, depth + 1))] : [row]
    })]
  }

  function ownLines({ requestId, purpose, sentAt, tokens }: ContextView["own"][number]): readonly ContextLine[] {
    const held = own[requestId]
    const read = () => { void readOwn(requestId) }
    const row: ContextLine = {
      kind: "row", key: requestId, depth: 0, name: `${CONTEXT_OWN_REQUEST_NAMES[purpose]} · ${formatDateTime(sentAt)}`, size: fullCount(tokens), open: open().has(requestId),
      toggle: () => toggle(requestId, held?.request === undefined ? read : undefined),
    }
    if (!row.open) return [row]
    if (held?.request) return [row, { kind: "text", key: `${requestId}#head`, depth: 0, text: requestHead(held.request), tone: "muted" }, ...requestLines(held.request, 1)]
    if (held?.error !== undefined) return [row, ...failedLines(requestId, 0, requestFailure(held.error), read)]
    return [row, { kind: "action", key: `${requestId}#action`, depth: 0, label: "Reading the request...", run: read }]
  }

  const lines = createMemo((): readonly ContextLine[] => {
    const current = view()
    if (current === undefined) return []
    return [
      ...current.request === null ? [{ kind: "text", key: "nothing-sent", depth: 0, text: CONTEXT_NOTES.nothingSent, tone: "muted" } as const] : requestLines(current.request, 0),
      ...current.own.length === 0 ? [] : [{ kind: "heading", key: "own", depth: 0, text: CONTEXT_OWN_REQUESTS_TITLE } as const, ...current.own.flatMap(ownLines)],
    ]
  })

  // ── The selection and the keys ──────────────────────────────────

  const selectable = (line: ContextLine): boolean => line.kind === "row" || line.kind === "action"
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
    else if (line.kind === "action") line.run()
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
      case "r": void refresh(); return true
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

  onMount(() => { void refresh() })
  return {
    view, error: () => latest()?.error, refreshing, moved, refresh, lines, selected, activate, openSwitch, key, close,
    attach(element: ScrollBoxRenderable) { list = element; scroll.attach(element) },
    /** The next scroll box, once the view comes back from under another one, starts where this one was. */
    detach() {
      const top = list?.scrollTop ?? 0
      list = undefined
      scroll.detach()
      scroll.scrollTo(top)
    },
    /** False while the view knows no chat to read. */
    hasChat: sessionId !== undefined,
  }
}

export type ContextViewModel = ReturnType<typeof createContextViewModel>
