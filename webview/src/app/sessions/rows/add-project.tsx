import { Key } from "@solid-primitives/keyed"
import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js"

import { formatTimeAgo } from "../../../../../src/protocol/client/format.js"
import { ADD_PROJECT_COPY, addProjectSections, offersInSearch, type AddProjectRow, type ProjectOffers } from "../../../../../src/protocol/client/projects/add-project.js"
import { useClient } from "../../client-context.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import { currentOf } from "../../../../../src/protocol/runtime/reading.js"
import { createReading } from "../../../client/reading/create-reading.js"
import { ReadingView, Sheet } from "../../sheets/sheet.js"
import { SessionMark } from "../../toolbar/session-mark.js"
import "../../../styles/session-list.css"

interface ProjectPicker {
  readonly offers: ProjectOffers
  /** Resolves with true once the page is on its way to the new session. Any
   *  other answer keeps the picker, so its row must become usable again. */
  readonly onAdded: (project: string, signal: AbortSignal) => Promise<boolean | void>
}

/** One read per visit, shared by session search and the full page. A visit after a choice reads again over the rows of
 *  the last read, which open nothing until it answers, because the machine may have spent their offers. Only a choice that
 *  still belongs to this view can take the person to a new session. */
export function ProjectChoices(props: ProjectPicker & { readonly query: string; readonly inSearch?: boolean; readonly shown?: boolean }) {
  const client = useClient()
  const [visits, setVisits] = createSignal(0)
  // The machine answers these reads, not the project's lane.
  const catalog = createReading({ query: props.offers.read, onLane: () => () => {} }, () => ({ key: "offers", revision: visits(), read: props.offers.read }))
  const offered = () => { const current = currentOf(catalog.held()); return current?.newer === undefined ? current?.value : undefined }
  const [opening, setOpening] = createSignal<string>()
  const [problem, setProblem] = createSignal<{ key: string; reason: string }>()
  const sections = createMemo(() => {
    const held = catalog.held()
    if (held.kind !== "ready") return []
    const list = held.value
    if (!props.inSearch) return addProjectSections(list, props.query)
    const rows = offersInSearch(list, props.query)
    return rows.length ? [{ key: "search", heading: ADD_PROJECT_COPY.notListed, rows }] : []
  })
  let current: AbortController | undefined
  createEffect(on(() => props.query, () => setProblem(undefined)))
  const view = createMemo(() => props.shown === false ? "hidden" : props.inSearch ? "search" : "page")
  createEffect(on(view, visible => {
    setOpening(undefined)
    setProblem(undefined)
    // A choice may have expired or been spent even if its reply never arrived.
    if (current && visible !== "hidden") {
      current = undefined
      setVisits(count => count + 1)
    }
    onCleanup(() => current?.abort())
  }))
  const choose = async (row: AddProjectRow) => {
    if (opening() || offered() === undefined) return
    client.account?.stay()
    const request = new AbortController()
    current = request
    setProblem(undefined)
    setOpening(row.key)
    let leaving = false
    try {
      const answer = await props.offers.add(row.choice)
      if (request.signal.aborted) return
      if (answer.kind === "refused") setProblem({ key: row.key, reason: answer.reason })
      else leaving = await props.onAdded(answer.project, request.signal) === true
    } catch (cause) {
      if (!request.signal.aborted) setProblem({ key: row.key, reason: describeFailure(cause) || "Could not open this project. Try again." })
    } finally {
      if (!leaving && !request.signal.aborted) setOpening(undefined)
    }
  }
  return <div class="session-list">
    <ReadingView of={catalog.held()} what="the project list" remark="session-list-empty" onRetry={() => { void catalog.refresh() }}>{() => <>
    <Key each={sections()} by="key">{section => <>
      <div class="session-group-label">{section().heading}</div>
      {/* Each read gives an offer a new id, but one read names each project once. */}
      <Key each={section().rows} by="name">{row => {
        const busy = () => opening() === row().key
        const reason = () => problem()?.key === row().key ? problem()?.reason : undefined
        const endLabel = () => {
          const { end, offer } = row()
          return end ?? (offer.lastActiveAt === undefined ? "" : formatTimeAgo(offer.lastActiveAt))
        }
        return <button class="session-row add-offer" aria-busy={busy() || undefined} aria-disabled={!!opening() || offered() === undefined || undefined} onClick={() => { void choose(row()) }}>
          <span class="session-row-body">
            <SessionMark mark={busy() ? "working" : reason() ? "failed" : undefined} />
            <span class="session-title"><Show when={props.inSearch} fallback={row().name}>{ADD_PROJECT_COPY.action} <strong>{row().name}</strong></Show></span>
            <span class="session-when">{busy() ? ADD_PROJECT_COPY.opening : endLabel()}</span>
            <Show when={reason() ?? (busy() ? undefined : row().detail)}>{words => <span class="add-offer-words" role={reason() ? "alert" : undefined}>{words()}</span>}</Show>
          </span>
        </button>
      }}</Key>
    </>}</Key>
    <Show when={!props.inSearch}>
      <Show when={!sections().length && props.query.trim()}><div class="session-list-empty">{ADD_PROJECT_COPY.noMatch(props.query)}</div></Show>
      <p class="session-list-empty">{ADD_PROJECT_COPY.elsewhere(false)}</p>
    </Show>
    </>}</ReadingView>
  </div>
}

/** The picker before a machine has a session list to host it. */
export function AddProjectSheet(props: ProjectPicker & { readonly onClose: () => void }) {
  const [query, setQuery] = createSignal("")
  const placeholder = ADD_PROJECT_COPY.placeholder(false)
  return <Sheet title={ADD_PROJECT_COPY.action} fill onBack={props.onClose} onClose={props.onClose}
    search={<input class="sheet-search" type="search" placeholder={placeholder} aria-label={placeholder} value={query()} onInput={event => setQuery(event.currentTarget.value)} />}>
    <ProjectChoices offers={props.offers} query={query()} onAdded={props.onAdded} />
  </Sheet>
}
