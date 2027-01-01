import { createContext, createEffect, createMemo, createSignal, createUniqueId, on, onCleanup, Show, untrack, useContext, type Accessor, type JSX } from "solid-js"

import { trapFocus } from "../dialogs/focus-trap.js"
import { scrollEdges } from "../controls/scroll-edges.js"
import { Icon, ICONS } from "../controls/icons.js"
import { firstReadWords, newerOf, newerWords, type Held, type Unanswered } from "../../../../src/protocol/runtime/reading.js"
import { describeFailure } from "../../client/format/failure-message.js"
import type { ModuleRow, ModuleRowAction } from "../../../../src/protocol/protocol-module.js"
import "../../styles/sheets.css"

/** A destination can return to the still-mounted sheet that opened it. */
export const SheetOrigin = createContext<{ readonly label: string; readonly back: () => void }>()

/** Ranked results carry their own topic beside the row's scope. */
export const ResultTopic = createContext<() => JSX.Element>()

/** Content of the page that a pointer still moves while a sheet covers it. The
 *  page stays inert, so the scrim gets every pointer event and passes it on.
 *  That also reaches content which the scrim cannot be stacked under. */
export interface SheetBackdrop {
  /** Takes a press on the scrim, or answers false for one that is not on this
   *  content. A press that it takes does not close the sheet. */
  readonly press: (event: PointerEvent) => boolean
  readonly onPointerMove: (event: PointerEvent & { readonly currentTarget: HTMLElement }) => void
  readonly onPointerUp: (event: PointerEvent) => void
  readonly onPointerCancel: (event: PointerEvent) => void
  /** Drops what a pointer still holds when the sheet closes. */
  readonly release: () => void
}

/** The frame every client sheet renders in.
 *
 *  On a narrow container it rises from the bottom and takes the full width,
 *  which is what a thumb reaches; on a wide one it floats centred like a
 *  dialog. The switch is a container query in the stylesheet, so the component
 *  knows nothing about where it is. Escape and the scrim close it, focus stays
 *  inside it, and the body scrolls on its own so the header never leaves. */
export function Sheet(props: {
  readonly title: JSX.Element
  /** Controls that take the title's place, such as tabs. The title then only names the sheet. */
  readonly heading?: JSX.Element
  /** What the sheet's settings apply to, after the title, when that is not every project. */
  readonly mark?: string | undefined
  readonly onClose: () => void
  /** A local page returns before the sheet returns to its origin. */
  readonly onBack?: (() => void) | undefined
  /** The sheet stays mounted out of sight, without modal isolation, as under a destination that is docked. */
  readonly suspended?: boolean | undefined
  /** The frame stands as a panel beside the page, which stays in reach. A change keeps the frame and all in it. */
  readonly docked?: boolean | undefined
  /** Whether a docked frame takes the keyboard as it comes to the front. Absent means yes. */
  readonly takesFocus?: (() => boolean) | undefined
  /** Names what a docked frame shows, when a control of the page can give it another. The frame then takes the keyboard as it does when it opens. */
  readonly subject?: string | undefined
  /** The content fills the frame and scrolls itself, as a conversation does. */
  readonly pane?: boolean | undefined
  /** A row of controls beside the title: a refresh button, a filter. */
  readonly tools?: JSX.Element
  /** Keep search visible when focus or selection scrolls the results. */
  readonly search?: JSX.Element
  readonly children: JSX.Element
  /** Actions pinned under the body, for sheets that commit. */
  readonly footer?: JSX.Element
  /** Takes the wider frame where the container allows one, for a body made of
   *  code lines rather than rows. */
  readonly wide?: boolean
  /** Holds the frame's full height whatever the body shows, for a body whose
   *  rows come and go under a search field, so the field and the rows above a
   *  change keep their place on the screen. A compact frame holds a short fixed set of rows and a notice. */
  readonly fill?: boolean | "compact"
  /** Names the page a sheet with several pages shows. The body keeps each
   *  page's scroll position, so a return from a sub-page lands where the
   *  person left. */
  readonly place?: string
  readonly backdrop?: SheetBackdrop | undefined
}) {
  const [marks, setMarks] = createSignal<readonly ReadingMark[]>([])
  const addMark = (mark: ReadingMark) => {
    setMarks((all) => [...all, mark])
    onCleanup(() => setMarks((all) => all.filter((entry) => entry !== mark)))
  }
  let root: HTMLElement | undefined
  let body: HTMLDivElement | undefined
  const titleId = createUniqueId()
  const origin = useContext(SheetOrigin)
  // Read twice below, and each read of the property would make its controls again.
  const heading = createMemo(() => props.heading)
  const closeLabel = () => props.docked ? "Close panel" : "Close"
  // A memo, because each run of the trap puts this sheet on top. A run for an unchanged reading, as after a change of
  // the window's width, would take the input from a sheet that this one opened.
  const suspended = createMemo(() => props.suspended)
  trapFocus(() => suspended() ? undefined : root, () => !props.docked, () => props.takesFocus?.() !== false, createMemo(() => props.subject))
  const offsets = new Map<string, number>()
  // The new page has rendered when this runs, so its saved offset applies to its own content.
  // A memo, so a page that re-renders under the same name keeps its offset.
  const place = createMemo(() => props.place)
  const remember = () => {
    const shown = place()
    if (body !== undefined && shown !== undefined) offsets.set(shown, body.scrollTop)
  }
  createEffect(on(place, (shown) => { if (body !== undefined && shown !== undefined) body.scrollTop = offsets.get(shown) ?? 0 }, { defer: true }))
  let taken = false
  onCleanup(() => props.backdrop?.release())
  return (
    <div
      class={props.docked ? "workspace-panel" : "scrim sheet-scrim"}
      classList={{ "scrim-backdrop": props.backdrop !== undefined }}
      data-suspended={props.suspended || undefined}
      onPointerDown={(event) => { taken = event.target === event.currentTarget && props.backdrop?.press(event) === true }}
      // Without this, the press takes the focus out of the sheet, and Escape and Tab with it.
      onMouseDown={(event) => { if (taken) event.preventDefault() }}
      onPointerMove={(event) => props.backdrop?.onPointerMove(event)}
      onPointerUp={(event) => props.backdrop?.onPointerUp(event)}
      onPointerCancel={(event) => props.backdrop?.onPointerCancel(event)}
      onClick={(event) => { if (event.target === event.currentTarget && !taken && !props.docked) props.onClose() }}
    >
      <section
        class="sheet"
        classList={{ "sheet-wide": props.wide === true, "sheet-fill": props.fill === true }}
        data-size={props.fill === "compact" ? "compact" : undefined}
        role={props.docked ? "complementary" : "dialog"}
        aria-modal={props.docked ? undefined : "true"}
        aria-labelledby={titleId}
        ref={(el) => (root = el)}
        onKeyDown={(event) => {
          // A control inside, such as a prompt that interrupts its agent, can have used the key.
          if (event.key !== "Escape" || event.defaultPrevented) return
          event.preventDefault()
          // Beside the page, Escape must not also reach the transcript's interrupt.
          if (props.docked) event.stopPropagation()
          props.onClose()
        }}
      >
        <header class="sheet-header">
          <h2 class="sheet-title" classList={{ "visually-hidden": heading() !== undefined }} id={titleId}>{props.title}<ScopeMark mark={props.mark} /></h2>
          {heading()}
          <SheetUpdating marks={marks()} />
          <Show when={origin || props.onBack || props.tools}>
            <div class="sheet-tools">
              <Show when={props.onBack || origin}>
                <button class="ghost-text" onClick={() => (props.onBack ?? origin?.back)?.()}>{props.onBack ? "Back" : `Back to ${origin?.label}`}</button>
              </Show>
              {props.tools}
            </div>
          </Show>
          <button class="ghost" title={closeLabel()} aria-label={closeLabel()} data-autofocus={props.docked ? "" : undefined} onClick={props.onClose}>
            <Icon path={ICONS.close} />
          </button>
        </header>
        <Show when={props.search}>{search => <div class="sheet-filter">{search()}</div>}</Show>
        <Show when={props.pane} fallback={
          <div class="sheet-body scroll-edges" ref={(el) => { body = el; scrollEdges(el) }} onScroll={remember}><div><ReadingMarks.Provider value={addMark}>{props.children}</ReadingMarks.Provider></div></div>
        }><ReadingMarks.Provider value={addMark}>{props.children}</ReadingMarks.Provider></Show>
        <SheetNotUpdated marks={marks()} />
        <Show when={props.footer}>{(footer) => <footer class="sheet-footer">{footer()}</footer>}</Show>
      </section>
    </div>
  )
}

/** One labelled row inside a sheet: a name, a value, and optionally something
 *  to do about it. The same grammar the command panel uses, so a reading in a
 *  sheet and a setting in the panel look like the same kind of thing. */
export function SheetRow(props: {
  readonly label: JSX.Element
  /** One short remark after the name: what a settings row applies to when that
   *  is not every project, or that the row's numbers are being recalculated. */
  readonly mark?: string | undefined
  readonly value?: JSX.Element
  readonly detail?: JSX.Element
  /** Marks the visible detail as incomplete without changing layout. */
  readonly detailBusy?: boolean
  /** Marks the visible value as incomplete without changing layout. */
  readonly valueBusy?: boolean
  readonly tone?: "ok" | "warn" | "error"
  /** A row that discloses controls below it shows the fold mark. */
  readonly expanded?: boolean
  readonly onClick?: () => void
  /** Suppresses activation and exposes aria-disabled while the row remains mounted and focusable. */
  readonly disabled?: boolean
  /** True while the row's action waits on the runtime. The row stays active:
   *  a second tap joins the running action. */
  readonly working?: boolean
  /** Receives the row's focusable element so the owner can restore focus when the row is removed. */
  readonly rowRef?: (element: HTMLElement) => void
  readonly children?: JSX.Element
}) {
  const body = (
    <>
      <Show when={props.expanded !== undefined}><span class="chevron" aria-hidden="true">{props.expanded ? "▾" : "▸"}</span></Show>
      <span class="sheet-row-main">
        <span class="sheet-row-name"><span class="sheet-row-label" classList={{ [`tone-${props.tone ?? "plain"}`]: true }}>{props.label}</span><ScopeMark mark={props.mark} /></span>
        <Show when={props.detail}><span class="sheet-row-detail" aria-busy={props.detailBusy || undefined}>{props.detail}</span></Show>
      </span>
      <Show when={props.value}><span class="sheet-row-value" aria-busy={props.valueBusy || undefined}>{props.value}</span></Show>
      {props.children}
    </>
  )
  const activate = (event: KeyboardEvent) => {
    if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return
    event.preventDefault()
    if (props.disabled) return
    props.onClick?.()
  }
  return (
    <Show when={props.onClick} fallback={<div class="sheet-row">{body}</div>}>
      <Show
        when={props.children}
        fallback={<button class="sheet-row sheet-row-button" ref={props.rowRef} aria-expanded={props.expanded} aria-disabled={props.disabled || undefined} aria-busy={props.working || undefined} onClick={() => { if (!props.disabled) props.onClick?.() }}>{body}</button>}
      >
        <div class="sheet-row sheet-row-button" ref={props.rowRef} aria-expanded={props.expanded} role="button" aria-disabled={props.disabled || undefined} aria-busy={props.working || undefined} tabIndex={0} onClick={() => { if (!props.disabled) props.onClick?.() }} onKeyDown={activate}>{body}</div>
      </Show>
    </Show>
  )
}

/** One module row as a sheet row, in Status or Settings: the hint is the
 *  detail under the label, a warning tone colours the label, and an action
 *  makes the row a button. */
export function ModuleRowView(props: {
  readonly row: ModuleRow
  /** What the row applies to in Settings, when that is not every project. */
  readonly mark?: string | undefined
  readonly onAction: (action: ModuleRowAction) => void
}): JSX.Element {
  const action = () => props.row.action
  return (
    <SheetRow
      label={props.row.label}
      mark={props.mark}
      value={props.row.value}
      tone={props.row.tone === "warning" ? "warn" : undefined}
      detail={props.row.hint}
      onClick={action() === undefined ? undefined : () => { const current = action(); if (current) props.onAction(current) }}
    />
  )
}

export function SheetEmpty(props: { readonly children: JSX.Element }) {
  return <div class="sheet-empty">{props.children}</div>
}

/** The words of a first read. */
function SheetLoading(props: { readonly class?: string | undefined; readonly doing?: string | undefined }) {
  return <div class={props.class ?? "sheet-empty"} aria-busy="true">{firstReadWords(props.doing)}</div>
}

/** What one reading of a sheet says beside its content. */
interface ReadingMark {
  readonly newer: Accessor<Unanswered | undefined>
  readonly retry: () => void
}
const ReadingMarks = createContext<(mark: ReadingMark) => void>()

/** The one place where a sheet says that its content updates. The words lie over the header's lower edge, so they take
 *  no room from the title and move no row. */
function SheetUpdating(props: { readonly marks: readonly ReadingMark[] }) {
  const says = (kind: Unanswered["kind"]) => props.marks.some(({ newer }) => newer()?.kind === kind)
  return <span class="sheet-updating" aria-live="polite">{newerWords(says("reading") ? "reading" : says("delayed") ? "delayed" : undefined)}</span>
}

/** The one place where a sheet says why its content was not updated. The strip stands under the scrolling body, so it
 *  has room for the reason and a whole Retry, and in a sheet with `fill` it moves no row. It stays while Retry reads, so
 *  the pressed button keeps the focus and a second failure only changes the reason. */
function SheetNotUpdated(props: { readonly marks: readonly ReadingMark[] }) {
  const failure = createMemo<{ readonly mark: ReadingMark; readonly reason: string } | undefined>((last) => {
    for (const mark of props.marks) {
      const newer = mark.newer()
      if (newer?.kind === "failed") return { mark, reason: describeFailure(newer.cause) }
    }
    return last !== undefined && props.marks.includes(last.mark) && last.mark.newer() !== undefined ? last : undefined
  })
  return (
    <Show when={failure()}>{(shown) => (
      <div class="sheet-notice">
        <span class="sheet-notice-text" role="alert">Not updated: {shown().reason}</span>
        <button class="ghost-text" aria-busy={shown().mark.newer()?.kind === "reading" || undefined} onClick={() => shown().mark.retry()}>Retry</button>
      </div>
    )}</Show>
  )
}

/** Says why the reading of a page outside a sheet was not updated, with Retry. The page places it where it moves no
 *  row. */
export function ReadingNotUpdated(props: { readonly of: Held<unknown>; readonly onRetry: () => void }) {
  const newer = createMemo(() => newerOf(props.of))
  return <SheetNotUpdated marks={[{ newer, retry: () => props.onRetry() }]} />
}

/** Whether the `ReadingView` around a control takes it away: its content is another scope's, which leaves when the wanted
 *  scope answers, or it has no content any more. For a cleanup, so it reads no reactive value. */
export const ReadingTakesAway = createContext<() => boolean>()

const isUnanswered = (held: Held<unknown>) => held.kind === "reading" || held.kind === "delayed"

/** Draws one reading inside a `Sheet`. It alone decides between the content, the words of a first read, and the reason
 *  why a first read failed. Content stays mounted while the reading has a value, also another scope's, and the sheet's
 *  frame says that a newer one is on its way or why it did not come (PI-INTERACTION-298). Outside a sheet the surface
 *  marks its own content as updating, and the view itself says under it why a newer one did not come. */
export function ReadingView<Value>(props: {
  readonly of: Held<Value>
  /** What is read, which completes "Could not read". */
  readonly what: string
  /** What the words of a first read say that it does, where the place of the words does not name the content. */
  readonly doing?: string | undefined
  /** What the person chose, for a reading whose scope also names what its own Retry finds out, such as the profile of a
   *  chat. The reason of a failure then stays until the whole Retry ends. Without it the scope of `of` is the choice. */
  readonly choice?: string
  /** Shown while nothing is chosen. */
  readonly idle?: JSX.Element
  /** The class of the words of a first read and of its failure, for a region inside the body whose own remarks they
   *  replace. Without it they are the empty state of the whole body. */
  readonly remark?: string
  /** The frame says nothing about a newer read: the region is out of sight, or a line of its own says it. */
  readonly quiet?: boolean
  readonly onRetry: () => void
  readonly children: (value: Accessor<Value>) => JSX.Element
}) {
  // A memo, because the frame reads the mark, and `props.of` of a nested region can throw once the content around it left.
  const newer = createMemo(() => props.quiet ? undefined : newerOf(props.of))
  const mark: ReadingMark = { newer, retry: () => props.onRetry() }
  const addMark = useContext(ReadingMarks)
  addMark?.(mark)
  // A cleanup of the content runs before the effects of the update that removes it. So a reading that lost its value says
  // so at once, and the end of a hold says so only after what left with it is gone.
  let takesAway = false
  const ready = createMemo(() => {
    if (props.of.kind === "ready") return props.of
    takesAway = true
    return undefined
  })
  createEffect(() => { takesAway = ready()?.current !== true })
  const outer = useContext(ReadingTakesAway)
  // The reason stays while its Retry reads, so the pressed button keeps the focus and a second failure changes only the
  // reason. A press lasts until its read ends, because the old failure can be published again before that read starts, or
  // until the person chose something else, whose own read has not failed.
  let retry: "pressed" | "reads" | undefined
  let chosen: string | undefined
  const failure = createMemo<string | undefined>((last) => {
    const choice = props.choice ?? (props.of.kind === "idle" ? undefined : props.of.scope)
    if (choice !== chosen) {
      chosen = choice
      retry = undefined
    }
    if (isUnanswered(props.of)) {
      if (retry !== undefined) retry = "reads"
      return retry && last
    }
    if (props.of.kind !== "failed" || retry === "reads") retry = undefined
    return props.of.kind === "failed" ? describeFailure(props.of.cause) : undefined
  })
  return <>
    <Show when={failure()}>{(reason) => (
      <div class={props.remark ?? "sheet-empty"} role="alert">Could not read {props.what}: {reason()} <button class="ghost-text" aria-busy={isUnanswered(props.of) || undefined} onClick={() => { retry = "pressed"; props.onRetry() }}>Retry</button></div>
    )}</Show>
    <Show when={isUnanswered(props.of) && failure() === undefined}><SheetLoading class={props.remark} doing={props.doing} /></Show>
    <Show when={props.of.kind === "idle"}>{props.idle}</Show>
    <Show when={ready()}>{(held) => <ReadingTakesAway.Provider value={() => takesAway || outer?.() === true}>{untrack(() => props.children(() => held().value))}</ReadingTakesAway.Provider>}</Show>
    <Show when={addMark === undefined}><SheetNotUpdated marks={[mark]} /></Show>
  </>
}

/** What a settings row or a sheet of settings applies to, after its name
 *  (PI-INTERACTION-199): the project's name, or a profile's. One that applies
 *  to every project has none. */
export function ScopeMark(props: { readonly mark: string | undefined }) {
  const topic = useContext(ResultTopic)
  return <>
    <Show when={props.mark}>{(mark) => <span class="sheet-row-mark">{mark()}</span>}</Show>
    {topic?.()}
  </>
}
