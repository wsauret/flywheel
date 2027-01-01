import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, untrack } from "solid-js"

import { firstReadWords } from "../../../../src/protocol/runtime/reading.js"
import type { DiffRow, ParsedPatch } from "../../../../src/protocol/git/diff/patch.js"
import { placeComments, QUOTE_LINES_MAX, type Side } from "../../../../src/protocol/modules/review/anchors.js"
import { keyedRows } from "../../app/controls/keyed-rows.js"
import { languageFromPath } from "../../app/transcript/blocks/text/file-diff.js"
import { CommentCard, CommentForm, type CommentActions } from "./comments.js"
import { rowMarkup } from "./line-markup.js"
import { displayRows, placeSpan, readPatchLines, spanBetween, spanLabel, spanText, type LineSpan, type PatchLines, type PlacedSpan } from "./patch-lines.js"
import type { ReadingHold } from "./reading-hold.js"

import type { ReviewComment, ReviewFile, ReviewPatch, ReviewResult } from "../../../../src/protocol/modules/review/index.js"

export interface FileActions extends CommentActions {
  readonly snapshot: string
  readonly repositoryId: string
  readonly openFile?: ((file: ReviewFile) => void) | undefined
  readonly displayed: (file: ReviewFile) => void
  readonly load: (file: ReviewFile, whole: boolean, accept: (result: ReviewResult<ReviewPatch>) => void) => () => void
}

/** How many rows mount and leave together. */
const BLOCK_ROWS = 50

/** The rows mounted now, `from` to `to` (exclusive), as indexes of `lines`. */
interface Near { readonly from: number; readonly to: number; readonly lines: ReturnType<typeof displayRows> }

/** A comment being written. */
interface Draft extends LineSpan {
  readonly id: string
  /** The line chosen first. The span extends from it in both directions. */
  readonly origin: number
  /** The span as it stood when it was chosen, for when its lines are gone. */
  readonly chosen: PlacedSpan
  readonly quote: readonly string[]
}

/** What stands under a line. A saved comment has the span where it stands now, or its first one once it is outdated. */
type Under =
  | { readonly kind: "comment"; readonly comment: ReviewComment; readonly detached: boolean; readonly span: Pick<PlacedSpan, "side" | "line" | "endLine"> }
  | { readonly kind: "draft" }

/** A comment or the form, under row `after`, or above all rows at -1. */
type Card = Under & { readonly key: string; readonly after: number }

/** One element of the diff. `gap` is the height of the unmounted rows above it. */
type Item = { readonly key: string; readonly gap: number } & (Under | { readonly kind: "row"; readonly id: number; readonly index: number; readonly partner?: number; readonly source: readonly DiffRow[] })

/** One resident file model shared by its list entry and the diff. */
export function createReviewFile(file: () => ReviewFile) {
  const [expanded, setExpanded] = createSignal(false)
  const version = () => file().version
  const [fold, setFold] = createSignal<{ version: string; closed: boolean }>()
  const [seen, setSeen] = createSignal<string>()
  const folded = () => fold()?.version === version() ? fold()!.closed : file().additions + file().deletions > 2000
  const viewed = () => seen() === version()
  const setFolded = (value: boolean) => setFold({ version: version(), closed: value })
  const setViewed = (value: boolean) => setSeen(value ? version() : undefined)
  const status = () => ({ added: "A", deleted: "D", renamed: "R", modified: "M", copied: "A", typechange: "M" } as const)[file().status]
  const word = () => file().status
  return { file, status, word, expanded, setExpanded, folded, setFolded, viewed, setViewed }
}

/** One file: its header, its diff, and the comments on its lines.
 *
 *  Every row has the same height, so the page knows how tall the unmounted rows are and draws only the blocks near the
 *  screen. Comments and the form always stay mounted, because a form that leaves loses what the person types. */
export function FileDiff(props: {
  readonly holdChange: () => void
  readonly actions: FileActions
  readonly missing: boolean
  readonly model: ReturnType<typeof createReviewFile>
  readonly split?: boolean
  readonly hidden?: boolean
  readonly comments: readonly ReviewComment[]
  readonly reading: ReadingHold
  readonly rowHeight: number
  /** A finger is the main pointer: the keyboard must not cover the lines before the person asks for it. */
  readonly touch: boolean
}) {
  const reading = untrack(() => props.reading)
  const { file, status, word, expanded, setExpanded, viewed, setViewed, setFolded } = untrack(() => props.model)
  const folded = () => !props.missing && props.model.folded()
  const [visible, setVisible] = createSignal(false)
  const [shown, setShown] = createSignal<{ file: ReviewFile; snapshot: string; whole: boolean; patch: ReviewPatch }>()
  const [error, setError] = createSignal<string>()
  const [retry, setRetry] = createSignal(0)
  const fresh = () => shown()?.file === file() && shown()?.snapshot === props.actions.snapshot && shown()?.whole === expanded()
  createEffect(() => {
    retry()
    if (props.hidden || props.missing || props.actions.locked || folded() || !visible() || fresh()) return
    const target = file()
    const snapshot = props.actions.snapshot
    const whole = expanded()
    setError(undefined)
    let active = true
    const cancel = props.actions.load(target, whole, result => {
      if (!active) return
      if (!result.ok) { setError(result.error); return }
      props.holdChange()
      setShown({ file: target, snapshot, whole, patch: result.value })
    })
    onCleanup(() => { active = false; cancel() })
  })
  const patch = createMemo(() => shown()?.patch.text ?? "")
  const lines = createMemo<PatchLines>(previous => readPatchLines(patch(), previous))
  const summary = createMemo(() => fileSummary(lines(), file()))
  const display = createMemo(() => displayRows(lines(), !!props.split))
  const toggleContext = (start: boolean) => {
    const restore = reading.hold()
    setExpanded(!expanded())
    restore()
    if (start) section.scrollIntoView({ block: "start" })
  }
  const headers = createMemo(() => {
    const heads = patch().matchAll(/^@@ .*$/gm)
    const result = new Map<number, string>()
    for (const [index, row] of lines().patch.rows.entries()) if (row.kind === "hunk") result.set(index, heads.next().value?.[0] ?? "")
    return result
  })
  const rows = () => lines().patch.rows
  const [near, setNear] = createSignal<Near>({ from: 0, to: 0, lines: untrack(display) }, {
    equals: (a, b) => a.from === b.from && a.to === b.to && a.lines === b.lines,
  })
  // The mounted rows by index. After a refresh they are the same rows wherever they went, so the reader's row is there
  // to be held. The next measure adds the rows that arrived near the screen.
  const mounted = createMemo(() => {
    const { from, to, lines: measured } = near()
    if (props.missing) return []
    return [...new Set(measured.ids.slice(from, to).flatMap(id => {
      const index = lines().indexOf.get(id)
      return index === undefined ? [] : display().position[index] ?? []
    }))]
  })

  const [draft, setDraft] = createSignal<Draft>()
  const [limit, setLimit] = createSignal(false)
  const [selecting, setSelecting] = createSignal(false)
  const span = createMemo(() => {
    const written = draft()
    return !props.missing && written ? placeSpan(lines(), written) : undefined
  })
  const placed = createMemo(() => placeComments(props.missing ? [] : rows(), props.comments))

  const cards = createMemo((): Card[] => {
    const under: Card[] = placed().outside.map(comment => ({
      key: `comment:${comment.id}`, kind: "comment", comment, detached: true, after: -1, span: comment.anchor,
    }))
    for (const [after, comments] of placed().at) for (const comment of comments) {
      const { side, line, endLine } = comment.anchor
      const row = rows()[after]
      const end = (row?.kind === "line" ? row[side] : undefined) ?? endLine
      under.push({ key: `comment:${comment.id}`, kind: "comment", comment, detached: false, after, span: { side, line: end - (endLine - line), endLine: end } })
    }
    if (draft()) under.push({ key: "draft", kind: "draft", after: span()?.last ?? -1 })
    return under.map(card => ({ ...card, after: display().position[card.after] ?? -1 })).toSorted((a, b) => a.after - b.after)
  })

  const layout = createMemo(() => {
    const items: Item[] = []
    let next = 0
    let at = 0
    const gapTo = (row: number) => {
      const gap = (row - next) * props.rowHeight
      next = row
      return gap
    }
    const rowsBefore = (end: number) => {
      for (let slot = mounted()[at]; slot !== undefined && slot < end; slot = mounted()[++at]) {
        const entry = display().slots[slot]!
        const id = display().ids[slot]!
        items.push({ key: `row:${id}`, kind: "row", id, ...entry, source: rows(), gap: gapTo(slot) })
        next = slot + 1
      }
    }
    for (const card of cards()) {
      rowsBefore(card.after + 1)
      items.push({ ...card, gap: gapTo(card.after + 1) })
    }
    rowsBefore(display().ids.length)
    return { items, below: props.missing ? 0 : gapTo(display().ids.length) }
  })

  // The colours of a file that nobody has scrolled to are not worked out.
  const drawn = createMemo<boolean>(before => before || mounted().length > 0, false)
  const markup = createMemo(() => drawn() ? rowMarkup(lines().patch, languageFromPath(file().path)) : [])

  let body!: HTMLDivElement
  let field!: HTMLTextAreaElement
  const elements = new Map<string, HTMLElement>()
  const tracked = <E extends HTMLElement>(key: string, element: E): E => {
    elements.set(key, element)
    onCleanup(() => { if (elements.get(key) === element) elements.delete(key) })
    return element
  }

  /** The row at `y` pixels below the top of the diff. */
  const rowAt = (y: number): number => {
    let start = 0
    let rest = y
    for (const card of cards()) {
      const above = (card.after + 1 - start) * props.rowHeight
      if (rest < above) break
      const height = elements.get(card.key)?.offsetHeight ?? 0
      start = card.after + 1
      rest -= above
      if (rest < height) return start
      rest -= height
    }
    return Math.min(display().ids.length, start + Math.max(0, Math.floor(rest / props.rowHeight)))
  }
  let displayed: string | undefined
  const measure = () => untrack(() => {
    if (props.hidden || props.missing || folded()) { setVisible(false); return }
    const { top, height } = reading.view
    const box = section.getBoundingClientRect()
    setVisible(height > 0 && box.bottom >= top - height && box.top <= top + 2 * height)
    if (box.top < top + height && box.bottom > top && fresh() && !shown()?.patch.cut && displayed !== props.actions.snapshot) {
      displayed = props.actions.snapshot
      props.actions.displayed(file())
    }
    const start = top - body.getBoundingClientRect().top
    const from = Math.floor(rowAt(start - height) / BLOCK_ROWS) * BLOCK_ROWS
    const end = start + 2 * height
    const to = end <= 0 ? 0 : Math.min(display().ids.length, Math.ceil((rowAt(end) + 1) / BLOCK_ROWS) * BLOCK_ROWS)
    setNear({ from: Math.min(from, to), to, lines: display() })
  })

  createEffect(() => { if (!props.hidden && !props.missing && !folded()) measure() })
  onMount(() => {
    onCleanup(reading.add({
      measure,
      *landmarks() { for (const { key } of untrack(layout).items) { const element = elements.get(key); if (element) yield element } },
    }))
    measure()
  })

  const rowElement = (id: number) => {
    const index = lines().indexOf.get(id)
    if (index !== undefined) return elements.get(`row:${display().ids[display().position[index]!]}`)
    return undefined
  }
  const select = (side: Side, id: number, extend: boolean) => {
    const at = lines().indexOf.get(id)
    if (at === undefined) return
    const before = draft()
    const origin = before && span() && before.side === side && (extend || selecting()) ? lines().indexOf.get(before.origin) ?? at : at
    if (props.actions.locked || !fresh()) return
    const next = spanBetween(lines(), side, origin, at)
    if (next.ids.length > QUOTE_LINES_MAX) { setLimit(true); return }
    setLimit(false)
    const chosen = placeSpan(lines(), next)
    if (!chosen) return
    const restore = reading.hold(rowElement(id))
    setSelecting(false)
    setDraft({ ...next, id: before?.id ?? crypto.randomUUID(), origin: lines().ids[origin] ?? id, chosen, quote: spanText(lines(), next) })
    restore()
    const form = elements.get("draft")
    if (form) reading.reveal(form)
    if (!props.touch) field.focus({ preventScroll: true })
  }
  /** Closes the form and gives the focus to the line that it was about. */
  const close = () => {
    setLimit(false)
    const last = draft()
    const restore = reading.hold()
    setDraft(undefined)
    setSelecting(false)
    restore()
    const row = last && rowElement(last.ids.at(-1)!)
    if (last) row?.querySelector<HTMLElement>(`[data-side="${last.side}"]`)?.focus({ preventScroll: true })
  }
  const save = (text: string) => {
    const now = span()
    const written = draft()
    if (!now || !written || props.actions.locked || !fresh() || limit()) return
    props.actions.comment({
      kind: "add", id: written.id, snapshot: props.actions.snapshot, repositoryId: props.actions.repositoryId,
      fileId: file().id, side: now.side, line: now.line, endLine: now.endLine, body: text,
    }, close)
  }
  const selected = (index: number, row: DiffRow) => {
    const now = span()
    return now !== undefined && index >= now.first && index <= now.last && row.kind === "line" && row[now.side] !== undefined
  }

  const gone = () => span() ? undefined : draft()?.quote
  const gap = (item: Item) => ({ "margin-top": `${item.gap}px` })
  const renderRow = (first: Extract<Item, { kind: "row" }>, item: () => typeof first) => {
    const ref = (element: HTMLElement) => { tracked(first.key, element) }
    // A keyed row can still render while its replacement patch is shorter. Its indexes belong to its own patch.
    const source = (index: number) => item().source[index]!
    if (first.source[first.index]?.kind === "hunk") {
      return <div ref={ref} class="review-row review-hunk" style={gap(item())}>
        <span class="review-hunk-text">
          <Show when={!props.missing} fallback={<span class="review-expand" />}>
            <button type="button" class="review-expand" aria-label={expanded() ? "Hide unchanged lines" : "Show all unchanged lines"}
              title={expanded() ? "Hide unchanged lines" : "Show all unchanged lines"} onClick={() => { toggleContext(item().index === 0) }}>
              <span>{expanded() ? "−" : item().index === 0 ? "↑" : "↑↓"}</span>
            </button>
          </Show>
          {headers().get(item().index)}
        </span>
      </div>
    }
    const indexOn = (side: Side) => side === "new" ? item().partner ?? item().index : item().index
    const lineOn = (side: Side) => {
      const row = source(indexOn(side))
      return row.kind === "line" ? row[side] : undefined
    }
    const number = (side: Side) => (
      <Show when={lineOn(side)} fallback={<span class="review-number" data-side={side} />}>{line =>
        <button type="button" class="review-number" data-side={side} aria-label={`Comment on ${spanLabel({ side, line: line(), endLine: line() })}`}
          onMouseDown={event => { event.preventDefault() }}
          onClick={event => { select(side, lines().ids[indexOn(side)]!, event.shiftKey) }}>{line()}</button>
      }</Show>
    )
    const change = (index: number) => {
      const row = source(index)
      return row.kind === "line" ? row.change : "same"
    }
    const sign = (index: () => number) => <span class="review-sign" aria-hidden="true">{{ add: "+", remove: "-", same: "" }[change(index())]}</span>
    const code = (index: () => number) => <>
      <code class="review-code" innerHTML={markup()[index()] ?? ""} />
      <Show when={hasNoNewline(source(index()))}><span class="review-no-newline">No newline at end of file</span></Show>
    </>
    const half = (side: Side) => {
      const index = () => indexOn(side)
      const row = () => source(index())
      return <span class="review-half" data-change={lineOn(side) ? change(index()) : "empty"}
        data-selected={span()?.side === side && selected(index(), row()) || undefined}>
        {number(side)}
        <Show when={lineOn(side)}>
          {sign(index)}
          {code(index)}
        </Show>
      </span>
    }
    return (
      <div ref={ref} class="review-row" data-change={props.split ? undefined : change(item().index)}
        data-selected={!props.split && selected(item().index, source(item().index)) || undefined} style={gap(item())}>
        <Show when={props.split} fallback={<>
          <span class="review-gutter">{number("old")}{number("new")}</span>
          {sign(() => item().index)}
          {code(() => item().index)}
        </>}>{half("old")}{half("new")}</Show>
      </div>
    )
  }
  // Runs once for each key: a signal read here outside the markup would build an element that never reaches the page.
  const renderItem = (item: () => Item) => {
    const first = untrack(item)
    // A key names one kind of element, so an item never changes its kind.
    if (first.kind === "row") return renderRow(first, () => { const now = item(); return now.kind === "row" ? now : first })
    const saved = () => { const now = item(); return now.kind === "comment" ? now : undefined }
    return (
      <div class="review-under" ref={element => { tracked(first.key, element) }} style={gap(item())}>
        <Show when={saved()} fallback={
          <CommentForm label={spanLabel(span() ?? draft()?.chosen ?? { side: "new", line: 0, endLine: 0 })}
            writing={props.actions.writing} locked={props.actions.locked || !fresh() || limit()} outdated={gone()} selecting={selecting()} onSelecting={setSelecting}
            onSave={save} onCancel={() => { close() }} field={element => { field = element }} />
        }>{placedCard => <CommentCard label={spanLabel(placedCard().span)} comment={placedCard().comment} actions={props.actions}
          detached={placedCard().detached} />}</Show>
      </div>
    )
  }

  let section!: HTMLElement
  const fold = (value: boolean) => {
    if (value && section.getBoundingClientRect().top < reading.view.top) section.scrollIntoView({ block: "start" })
    setFolded(value)
    measure()
  }
  return (
    <section ref={element => { section = element }} class="review-file" hidden={props.hidden || (props.missing && !cards().length)} aria-label={file().path} data-split={props.split || undefined}>
      <header class="review-file-head">
        <Show when={!props.missing}><button class="review-fold" type="button" aria-expanded={!folded()} aria-label={`${folded() ? "Expand" : "Collapse"} ${file().path}`}
          onClick={() => { fold(!folded()) }} />
        <span class="review-status" data-status={status()} aria-label={word()}>{status()}</span></Show>
        <h3 class="review-path"><Show when={!props.missing && !!file().editorDirectory && props.actions.openFile} fallback={file().path}>{open =>
          <button type="button" class="ghost-text" onClick={() => { open()(file()) }}>{file().path}</button>
        }</Show></h3>
        <Show when={!props.missing}>
        <span class="review-counts">
          <span class="review-added">+{summary().added}</span>
          <span class="review-removed">-{summary().removed}</span>
          <span class="review-bars" aria-hidden="true">
            <For each={[0, 1, 2, 3, 4]}>{index => <i data-change={index < summary().green ? "add" : index < summary().blocks ? "remove" : undefined} />}</For>
          </span>
        </span>
        <button type="button" role="checkbox" class="review-viewed" aria-checked={viewed()}
          onClick={() => { setViewed(!viewed()); fold(viewed()) }}>Viewed</button></Show>
      </header>
      <Show when={!props.missing && !folded()}>
        <Show when={error()}>{message => <p role="alert" class="review-file-note">{message()} <button type="button" onClick={() => setRetry(n => n + 1)}>Retry</button></p>}</Show>
        <Show when={!fresh() && !error()}><p class="review-note review-file-note" role="status">{firstReadWords("Loading changes")}</p></Show>
        <Show when={shown()?.patch.cut}><p role="alert" class="review-file-note">Only part of this diff is available.</p></Show>
        <Show when={limit()}><p role="alert" class="review-file-note">Choose at most {QUOTE_LINES_MAX} lines.</p></Show>
      </Show>
      <Show when={!props.missing && fresh() && summary().note}>{note => <p hidden={folded()} class="review-note review-file-note">{note()}</p>}</Show>
      <div class="review-scroll" hidden={folded()} onScroll={event => {
        event.currentTarget.style.setProperty("--review-x", `${-event.currentTarget.scrollLeft}px`)
      }}>
        <div ref={element => { body = element; keyedRows(element, () => layout().items, item => item.key, renderItem) }} class="review-lines"
          style={{ "padding-bottom": `${layout().below}px`, "--review-row": `${props.rowHeight}px`, "--review-columns": String(lines().columns) }} />
      </div>
    </section>
  )
}

const hasNoNewline = (row: DiffRow) => row.kind === "line" && row.noNewline

type PatchNote = ParsedPatch["notes"][number]

/** What the header says about a file, read from its patch. */
function fileSummary({ patch }: PatchLines, file: ReviewFile) {
  const note = <K extends PatchNote["kind"]>(kind: K) => patch.notes.find((each): each is Extract<PatchNote, { kind: K }> => each.kind === kind)
  const renamed = note("renamed")
  const facts = [
    ...(renamed ? [`Renamed from ${renamed.from}`] : []),
    ...(note("binary") ? ["Binary file, no lines to show"] : patch.rows.length === 0 ? ["No changed lines"] : []),
  ]
  const { additions: added, deletions: removed } = file
  const blocks = Math.min(5, added + removed)
  const green = added && removed ? Math.max(1, Math.min(blocks - 1, Math.round(blocks * added / (added + removed)))) : Math.min(added, blocks)
  return { added, removed, blocks, green, note: facts.length > 0 ? facts.join(". ") : undefined }
}
