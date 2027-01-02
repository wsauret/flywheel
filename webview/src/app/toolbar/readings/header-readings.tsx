import { Key } from "@solid-primitives/keyed"
import { createEffect, createMemo, createSignal, Index, on, onCleanup, onMount, Show, untrack, type Accessor, type JSX, type Signal } from "solid-js"

import { contextGaugeCopy } from "../../../../../src/protocol/client/chat/context-compaction.js"
import { contextContentsCommand, countThatFit, type HeaderRow } from "../../../../../src/protocol/client/session/header/header-composition.js"
import { branchUpdating } from "../../../../../src/protocol/git/held-git-directories.js"
import { totalValueCopy } from "../../../../../src/protocol/client/session/header/session-readings.js"
import type { sessionLocationOf } from "../../../client/session/view-state.js"
import { keptWithPlace, type HeaderPlace } from "../header-place.js"
import { actionKey } from "../../../client/action-key.js"
import { useClient } from "../../client-context.js"
import { ModulesBesideLocation } from "../../screens/module-strips.js"
import { keyedRows } from "../../controls/keyed-rows.js"
import { ContextExplanation, ContextRing, contextRingClass } from "./context-reading.js"
import { createReorder } from "./reorder.js"
import { TotalValueBreakdown } from "./total-value-reading.js"

/** What hangs under the header, one at a time. An explanation has the id of the reading that it explains. */
type Popover = "context" | "total-value" | "more"

const holds = (element: HTMLElement | undefined, { clientX, clientY }: PointerEvent) => {
  const box = element?.getBoundingClientRect()
  return box !== undefined && clientX >= box.left && clientX < box.right && clientY >= box.top && clientY < box.bottom
}

/** The part of the chat header that shares its room: the chat's name in
 *  `children`, what modules say beside its project and branch, then the
 *  readings that the person chose.
 *
 *  The readings leave room for the full project in a two-line header or
 *  the title's minimum width in a single line. The first that does not fit goes behind
 *  one control with every reading after it (PI-INTERACTION-233). A reading left
 *  out stays mounted and hidden, so it keeps its node and can be measured.
 *
 *  `twoLines` takes whether the pane is so narrow that the styles draw two
 *  lines. The More menu of a `place` starts with that place's own rows. */
export function HeaderReadings(props: {
  readonly children: JSX.Element
  readonly location?: ReturnType<typeof sessionLocationOf>
  readonly place?: HeaderPlace | undefined
  readonly twoLines: Signal<boolean>
}) {
  const client = useClient()
  const { move } = client.header
  const updating = createMemo(() => props.place?.updating === true)
  const rows = keptWithPlace(() => props.place, client.header.rows)
  const statistics = keptWithPlace(() => props.place, client.header.statistics)
  const waiting = () => updating() || client.header.waiting()
  const placeId = createMemo(() => props.place?.id)
  const sessionless = createMemo(() => props.place?.sessionless !== undefined)
  const drawn = createMemo(() => sessionless() ? [] : rows().chosen.filter(({ parts }) => parts.length > 0))
  const context = () => { const budget = statistics()?.context; return budget && contextGaugeCopy(budget) }
  const totalValue = createMemo(() => totalValueCopy(statistics()))

  const projectName = createMemo(() => props.location?.project)
  const [twoLines, setTwoLines] = untrack(() => props.twoLines)
  const showLocation = () => twoLines() && projectName() !== undefined
  const moreLabel = () => placeId() === undefined ? "More header readings" : "More"

  let fit: HTMLElement | undefined
  let name: HTMLElement | undefined
  let project: HTMLElement | undefined
  let projectText: HTMLElement | undefined
  let beside: HTMLElement | undefined
  let more: HTMLButtonElement | undefined
  const elements = new Map<string, HTMLButtonElement>()
  const [count, setCount] = createSignal(0)
  const hidden = createMemo(() => drawn().slice(count()))
  const measure = () => {
    if (fit === undefined || name === undefined || more === undefined) return
    const width = (element: HTMLElement | undefined) => element?.getBoundingClientRect().width ?? 0
    // oxlint-disable-next-line unicorn/prefer-number-coercion -- boundary: a computed CSS length carries a unit suffix that only parseFloat skips
    const nameWidth = Number.parseFloat(fit.ownerDocument.defaultView!.getComputedStyle(name).flexBasis) || 0
    const widths = untrack(drawn).map(({ id }) => width(elements.get(id)))
    // Only the two-line layout displays the project's line, whose padding
    // gives it a width even with no project. The right edge of its text
    // includes the title indent and stays measurable past the ellipsis.
    const narrow = width(project) > 0
    const bounds = fit.getBoundingClientRect()
    const room = bounds.width - nameWidth - width(beside) - (narrow && projectText ? projectText.getBoundingClientRect().right - bounds.left : 0)
    const all = !narrow && countThatFit(widths, room) === widths.length
    setTwoLines(narrow)
    setCount(all ? widths.length : countThatFit(widths, room - width(more)))
  }
  // `fit` takes its size from its siblings and never from what it shows, so
  // the count that a measurement sets cannot ask for another measurement.
  let observer: ResizeObserver | undefined
  const observe = (element: HTMLElement) => {
    observer ??= new (element.ownerDocument.defaultView!).ResizeObserver(measure)
    observer.observe(element)
  }
  onMount(() => { if (fit) observe(fit); if (beside) observe(beside) })
  onCleanup(() => observer?.disconnect())
  createEffect(on([() => drawn().map(({ id }) => id).join(" "), projectName], measure))
  createEffect(on(hidden, (left) => client.header.hidden[1](left.map(({ id }) => id))))

  const [open, setOpen] = createSignal<Popover>()
  const available = createMemo(() => ({ context: context() !== undefined, "total-value": totalValue() !== null, more: props.place !== undefined || showLocation() || hidden().length > 0 }))
  createEffect(on(available, (can) => { const shown = untrack(open); if (shown && !can[shown]) setOpen(undefined) }))
  const oldBranch = createMemo(() => branchUpdating(client.state().git, props.location?.directory))
  const chat = createMemo(() => client.state().sessionId)
  // The menu of a place belongs to the place, which can move to another session.
  createEffect(on(chat, () => { if (open() !== "more" || placeId() === undefined) setOpen(undefined) }, { defer: true }))
  createEffect(on(placeId, () => setOpen(undefined), { defer: true }))
  let popoverOwner: HTMLElement | undefined
  createEffect(() => {
    if (open() === undefined) return
    const outside = (event: PointerEvent) => { if (!(event.target instanceof Node && popoverOwner?.contains(event.target))) setOpen(undefined) }
    document.addEventListener("pointerdown", outside)
    onCleanup(() => document.removeEventListener("pointerdown", outside))
  })
  const toggle = (popover: Popover) => setOpen((shown) => (shown === popover ? undefined : popover))

  /** Closes what is open and puts the focus on the control that opened it. */
  const dismiss = (shown: Popover) => {
    const trigger = hidden().some(({ id }) => id === shown) ? more : elements.get(shown) ?? more
    setOpen(undefined)
    trigger?.focus()
  }
  const contentsCommand = createMemo(() => contextContentsCommand({ enabled: client.state().settings?.moduleIds }))
  /** The view gives the focus back to the control that had it, so the control in the header has it first. */
  const showContents = () => {
    const id = contentsCommand()
    return id === undefined ? undefined : () => { dismiss("context"); client.actions.invokeCommand(id) }
  }

  const run = ({ action }: HeaderRow) => {
    if (updating()) return
    switch (action?.kind) {
      case "context":
      case "total-value": toggle(action.kind); return
      case "command": client.actions.invokeCommand(action.id); return
      case "surface": client.openSurface(action.id); return
      case "link": client.actions.openExternal(action.url)
    }
  }
  const busy = ({ action }: HeaderRow) => {
    const { sessionId } = client.state()
    if (action?.kind === "context") return client.actions.working(actionKey("compact", sessionId))
    return action?.kind === "command" && client.actions.commandWorking(sessionId, action.id)
  }
  const onScreen = (id: string) => (hidden().some((row) => row.id === id) ? undefined : elements.get(id))
  const reorder = createReorder({ axis: "x", ids: () => rows().chosen.map(({ id }) => id), element: onScreen, waiting, move })
  const { onPointerMove, onPointerUp, onPointerCancel } = reorder.list
  const [, setBackdrop] = client.header.backdrop
  onMount(() => setBackdrop({
    press: (event) => {
      if (!holds(popoverOwner, event)) return false
      const row = drawn().find(({ id }) => holds(onScreen(id), event))
      if (row && event.pointerType === "mouse") reorder.press(row.id, event)
      return true
    },
    onPointerMove, onPointerUp, onPointerCancel,
    release: reorder.cancel,
  }))
  onCleanup(() => setBackdrop(undefined))

  const Reading = (reading: { readonly row: Accessor<HeaderRow>; readonly index: Accessor<number> }) => {
    const { row } = reading
    const { id } = untrack(row)
    const isContext = id === "context"
    const explained = () => open() === id
    const described = () => {
      if (!isContext || statistics() === undefined) return `${row().label}: ${row().words}`
      const copy = context()
      return copy === undefined ? "Context totals loading" : `Context usage ${copy.percent}${statistics()?.updating ? ", totals updating" : ""}. ${copy.reading} ${copy.detail}`
    }
    const tooltip = () => {
      if (reorder.held(id) || explained()) return undefined
      return described()
    }
    onCleanup(() => {
      const element = elements.get(id)
      elements.delete(id)
      if (element) observer?.unobserve(element)
    })
    return (
      <button
        type="button"
        ref={(element) => { elements.set(id, element); observe(element) }}
        class={`toolbar-reading ${isContext ? contextRingClass(context()) : ""}`}
        classList={{ "reading-out": reading.index() >= count(), "reading-held": reorder.held(id) }}
        style={{ order: reorder.order(id) }}
        title={tooltip()}
        aria-label={described()}
        aria-disabled={row().action === undefined || updating() || undefined}
        tabindex={row().action === undefined ? -1 : 0}
        aria-expanded={explained() ? "true" : undefined}
        aria-busy={busy(row()) || undefined}
        // A sideways swipe of a finger moves between screens, so only a mouse drags here.
        onPointerDown={(event) => { if (event.pointerType === "mouse") reorder.press(id, event) }}
        onClick={(event) => { if (!reorder.endsDrag(event)) run(row()) }}
      >
        <Show when={isContext}><ContextRing copy={context()} empty={statistics() === undefined} /></Show>
        {/* The ring stands for the first part of the context reading, so a remark still follows it. */}
        <Index each={isContext ? row().parts.slice(1) : row().parts}>{(part) => <span class={`reading-${part().tone ?? "plain"}`}>{part().text}</span>}</Index>
      </button>
    )
  }

  return (
    <div class="toolbar-fit" ref={(element) => { fit = element }}>
      <div class="toolbar-name" ref={(element) => { name = element }}>{props.children}</div>
      <span class="toolbar-project" title={props.location?.directory} ref={(element) => { project = element }}><span class="toolbar-project-text" ref={(element) => { projectText = element }}>{projectName()}</span></span>
      {/* A module's own place names another location than the open session's. */}
      <div class="toolbar-beside" ref={(element) => { beside = element }}><Show when={props.place === undefined}><ModulesBesideLocation /></Show></div>
      <div class="toolbar-readings" ref={(element) => { popoverOwner = element }} onKeyDown={(event) => {
        const shown = open()
        if (event.key !== "Escape" || shown === undefined) return
        event.preventDefault()
        event.stopPropagation()
        dismiss(shown)
      }}>
        <div class="toolbar-reading-list" classList={{ "reading-muted": updating() }} {...reorder.list} ref={(parent) => keyedRows(parent, drawn, ({ id }) => id, (row, index) => <Reading row={row} index={index} />)} />
        <button
          type="button"
          ref={(element) => { more = element }}
          class="toolbar-reading toolbar-more"
          classList={{ "reading-out": !available().more }}
          title={open() === "more" ? undefined : moreLabel()}
          aria-label={moreLabel()}
          aria-haspopup="dialog"
          aria-expanded={open() === "more"}
          onClick={() => toggle("more")}
        >⋯</button>
        <Show when={open() === "context" && context()}>
          {(copy) => <ContextExplanation copy={copy()} showContents={showContents()} compact={() => { setOpen(undefined); client.actions.compact() }} />}
        </Show>
        <Show when={open() === "total-value" && totalValue()}>{(copy) => <TotalValueBreakdown copy={copy()} />}</Show>
        <Show when={open() === "more"}>
          <div class="toolbar-popover toolbar-more-list" role="dialog" aria-label={moreLabel()}>
            <Key each={props.place?.actions} by="id">{(action) => {
              const held = () => updating() && !action().relative
              return <button type="button" class="toolbar-more-row" aria-disabled={held() || undefined} onClick={() => {
                if (held()) return
                if (!action().staysOpen) setOpen(undefined)
                action().run()
              }}>
                <span><Show when={action().glyph}>{(glyph) => <span aria-hidden="true">{`${glyph()} `}</span>}</Show>{action().label}</span>
                <Show when={action().value}>{(value) => <span class="toolbar-more-value">{value()}</span>}</Show>
              </button>
            }}</Key>
            <Show when={showLocation() || props.place}>
              <dl class="toolbar-more-facts">
                <Key each={props.place?.facts} by="id">{(fact) => <><dt>{fact().label}</dt><dd classList={{ "reading-muted": updating() }}>{fact().text}</dd></>}</Key>
                <Show when={projectName()}>{(label) => <><dt>Project</dt><dd>{label()}</dd></>}</Show>
                <Show when={props.location?.worktree}>{(directory) => <><dt>Linked directory</dt><dd title={props.location?.directory}>{directory()}</dd></>}</Show>
                <Show when={props.location?.branch}>{(branch) => <><dt>Branch</dt><dd classList={{ "reading-muted": oldBranch() }} title={oldBranch() ? `${branch()}, updating` : undefined}>{branch()}<Show when={oldBranch()}><span class="visually-hidden">, updating</span></Show></dd></>}</Show>
              </dl>
            </Show>
            <Key each={hidden()} by="id">{(row) => (
              <button type="button" class="toolbar-more-row" aria-disabled={row().action === undefined || updating() || undefined} aria-busy={busy(row()) || undefined}
                onClick={() => {
                  if (row().action === undefined || updating()) return
                  setOpen(undefined)
                  run(row())
                }}>
                <span>{row().label}</span><span class="toolbar-more-value">{row().words}</span>
              </button>
            )}</Key>
            <button type="button" class="toolbar-more-row toolbar-more-edit" onClick={() => { setOpen(undefined); client.openSurface("header") }}>Edit header</button>
          </div>
        </Show>
      </div>
    </div>
  )
}
