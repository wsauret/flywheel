import { Key } from "@solid-primitives/keyed"
import { createEffect, createMemo, createSignal, on, onCleanup, onMount, Show } from "solid-js"

import { formatTimeAgo } from "../../../../../src/protocol/client/format.js"
import { ADD_PROJECT_COPY, addProjectSections, offersInSearch, type AddProjectRow, type ProjectOffer, type ProjectOffers } from "../../../../../src/protocol/client/projects/add-project.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import { Sheet } from "../../sheets/sheet.js"
import { SessionMark } from "../../toolbar/session-mark.js"
import "../../../styles/session-list.css"

interface ProjectPicker {
  readonly offers: ProjectOffers
  /** Resolves with true once the page is on its way to the new session. Any
   *  other answer keeps the picker, so its row must become usable again. */
  readonly onAdded: (project: string, signal: AbortSignal) => Promise<boolean | void>
}

/** One read per visit, shared by session search and the full page. Only a choice
 *  that still belongs to this view can take the person to a new session. */
export function ProjectChoices(props: ProjectPicker & { readonly query: string; readonly inSearch?: boolean; readonly shown?: boolean }) {
  const [entries, setEntries] = createSignal<readonly ProjectOffer[] | "failed">()
  const [opening, setOpening] = createSignal<string>()
  const [problem, setProblem] = createSignal<{ key: string; reason: string }>()
  const read = async () => {
    setEntries(undefined)
    try { setEntries(await props.offers.read()) } catch { setEntries("failed") }
  }
  onMount(() => { void read() })
  const sections = createMemo(() => {
    const list = entries()
    if (!list || list === "failed") return []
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
      void read()
    }
    onCleanup(() => current?.abort())
  }))
  const choose = async (row: AddProjectRow) => {
    if (opening()) return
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
    <Show when={entries() === undefined}><div class="session-list-empty" role="status">{ADD_PROJECT_COPY.reading}</div></Show>
    <Show when={entries() === "failed"}>
      <div class="session-list-empty" role="alert">{ADD_PROJECT_COPY.unreadable} <button class="ghost-text" onClick={() => { void read() }}>{ADD_PROJECT_COPY.retry}</button></div>
    </Show>
    <Key each={sections()} by="key">{section => <>
      <div class="session-group-label">{section().heading}</div>
      <Key each={section().rows} by="key">{row => {
        const busy = () => opening() === row().key
        const reason = () => problem()?.key === row().key ? problem()?.reason : undefined
        const endLabel = () => {
          const { end, offer } = row()
          return end ?? (offer.lastActiveAt === undefined ? "" : formatTimeAgo(offer.lastActiveAt))
        }
        return <button class="session-row add-offer" aria-busy={busy() || undefined} aria-disabled={!!opening() || undefined} onClick={() => { void choose(row()) }}>
          <span class="session-row-body">
            <SessionMark mark={busy() ? "working" : reason() ? "failed" : undefined} />
            <span class="session-title"><Show when={props.inSearch} fallback={row().name}>{ADD_PROJECT_COPY.action} <strong>{row().name}</strong></Show></span>
            <span class="session-when">{busy() ? ADD_PROJECT_COPY.opening : endLabel()}</span>
            <Show when={reason() ?? (busy() ? undefined : row().detail)}>{words => <span class="add-offer-words" role={reason() ? "alert" : undefined}>{words()}</span>}</Show>
          </span>
        </button>
      }}</Key>
    </>}</Key>
    <Show when={!props.inSearch && entries() && entries() !== "failed"}>
      <Show when={!sections().length && props.query.trim()}><div class="session-list-empty">{ADD_PROJECT_COPY.noMatch(props.query)}</div></Show>
      <p class="session-list-empty">{ADD_PROJECT_COPY.elsewhere(false)}</p>
    </Show>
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
