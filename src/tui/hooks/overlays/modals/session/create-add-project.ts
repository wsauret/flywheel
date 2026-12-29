import { resolve, sep } from "node:path"
import { batch, createMemo, createSignal, onCleanup, type Accessor } from "solid-js"

import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { ADD_PROJECT_COPY, addProjectSections, offersInSearch, startsPath, type AddProjectRow, type ProjectOffer, type ProjectOffers, type TypedFolders } from "../../../../../protocol/client/projects/add-project.js"
import type { FeedProjectChats } from "../../../../../protocol/client/session/account-feed-reader.js"
import type { PickerOfferRow, PickerRow } from "../../../../modals/session-picker/picker-types.js"
import type { SessionModalDeps } from "./use-session-modal-types.js"

const note = (id: string, text: string, failed = false): PickerRow => ({ kind: "note", id, text, failed, whole: true })
const heading = (id: string, label: string): PickerRow => ({ kind: "header", id: `header:${id}`, label })

/** Remove a project from the list and refresh its offer unless it stayed in use. */
export async function removeProject(
  { id, label }: FeedProjectChats,
  forget: NonNullable<SessionModalDeps["chats"]["forget"]>,
  showToast: SessionModalDeps["showToast"],
  invalidate: (() => void) | undefined,
): Promise<void> {
  try {
    if (await forget(id) === "in-use") {
      showToast({ message: `${label} is in use, so it stays in the list`, variant: "warning" })
      return
    }
    invalidate?.()
    showToast({ message: `Removed ${label} from the list. ${ADD_PROJECT_COPY.removed}`, variant: "info" })
  } catch (error) {
    showToast({ message: `Could not remove ${label}: ${errorMessage(error)}`, variant: "error" })
  }
}

/** One read serves both the session search and Add project until removal,
 *  a failed choice or drawer close. Only Tab and Enter send a path to the account service. */
export function createAddProject(offers: ProjectOffers, query: Accessor<string>, complete: (path: string) => void, start: (project: string) => Promise<void>) {
  const [page, setPage] = createSignal(false)
  const [catalog, setCatalog] = createSignal<readonly ProjectOffer[] | "reading" | "failed">()
  const [typed, setTyped] = createSignal<TypedFolders | "reading">()
  const [opening, setOpening] = createSignal<string>()
  const [problem, setProblem] = createSignal<{ key: string; reason: string }>()
  const path = () => page() && offers.folders && startsPath(query()) ? query().trim() : undefined
  let visit = 0
  let request = 0

  async function read(): Promise<void> {
    const current = visit
    setCatalog("reading")
    try {
      const rows = await offers.read()
      if (current === visit) setCatalog(rows)
    } catch {
      if (current === visit) setCatalog("failed")
    }
  }

  function reset(reason: "edit" | "navigate"): void {
    // An edit supersedes a path lookup, not the project already opening.
    if (reason === "navigate" || !opening()) {
      request++
      setOpening(undefined)
    }
    setTyped(undefined)
    setProblem(undefined)
  }

  function close(): void {
    visit++
    reset("navigate")
    setCatalog(undefined)
    setPage(false)
  }
  onCleanup(close)

  function offerRow(row: AddProjectRow, named = false): PickerOfferRow {
    const failed = problem()
    return {
      kind: "offer", id: row.key, row,
      ...(named ? { named: true } : {}),
      ...(opening() === row.key ? { opening: true } : {}),
      ...(failed?.key === row.key ? { problem: failed.reason } : {}),
    }
  }

  const inSearch = createMemo((): readonly PickerRow[] => {
    const held = catalog()
    if (page() || !held || held === "reading" || !query().trim()) return []
    const title = heading("not-listed", ADD_PROJECT_COPY.notListed)
    if (held === "failed") return [title, ...retryRows()]
    const found = offersInSearch(held, query())
    return found.length ? [title, ...found.map((row) => offerRow(row, true))] : []
  })

  function retryRows(): PickerRow[] {
    return [note("unreadable", ADD_PROJECT_COPY.unreadable, true), { kind: "retry", id: "retry" }]
  }

  const rows = createMemo((): readonly PickerRow[] => {
    if (!page()) return []
    const held = catalog()
    const folders = typed()
    if (folders === "reading") return [note("reading", ADD_PROJECT_COPY.reading)]
    if (folders?.problem) return [note("path", folders.problem, true)]
    if (path() && !folders) return [note("path", "Tab completes the path. Enter checks the folder.")]
    if (!folders && held === "failed") return retryRows()
    if (!folders && held === "reading") return [note("reading", ADD_PROJECT_COPY.reading)]
    const sections = addProjectSections(typeof held === "object" ? held : [], query(), folders)
    const result: PickerRow[] = []
    for (const section of sections) {
      result.push(heading(section.key, section.heading), ...section.rows.map((row) => offerRow(row)), heading(`space:${section.key}`, ""))
    }
    if (!sections.length && query().trim()) result.push(note("none", ADD_PROJECT_COPY.noMatch(query())))
    if (!folders) result.push(note("elsewhere", ADD_PROJECT_COPY.elsewhere(offers.folders !== undefined)))
    return result
  })

  function completeFolder({ folder }: ProjectOffer): void {
    if (folder) complete(folder.endsWith(sep) ? folder : folder + sep)
  }

  async function choose(row: AddProjectRow): Promise<void> {
    if (opening()) return
    if (row.offer.completion) return completeFolder(row.offer)
    const current = ++request
    batch(() => { setProblem(undefined); setOpening(row.key) })
    try {
      const answer = await offers.add(row.choice)
      if (current !== request) return
      if (answer.kind === "added") await start(answer.project)
      else setProblem({ key: row.key, reason: answer.reason })
    } catch (cause) {
      if (current === request) setProblem({ key: row.key, reason: errorMessage(cause) })
    } finally {
      if (current === request) setOpening(undefined)
    }
  }

  async function resolvePath(tab: boolean, selected?: PickerRow): Promise<void> {
    const text = path()
    if (!text || !offers.folders || typed() === "reading" || opening()) return
    if (tab && text === "~") return complete("~" + sep)
    if (tab && selected?.kind === "offer" && selected.row.offer.completion) return completeFolder(selected.row.offer)
    const current = ++request
    setTyped("reading")
    try {
      const absolute = text.startsWith(".") ? resolve(text) : text
      const into = text.endsWith("/") || text.endsWith(sep)
      const answer = await offers.folders(into && !absolute.endsWith("/") && !absolute.endsWith(sep) ? absolute + sep : absolute)
      if (current !== request) return
      // A trailing separator gives both the project at this path and the
      // folders below it. Enter chooses that project; Tab browses below it.
      const exact = answer.folders.filter((folder) => !folder.completion)
      const children = answer.folders.filter((folder) => folder.completion)
      // An open choice may name an ancestor, not the folder being typed.
      if (tab && !into && exact.length && !children.length) return complete(text + sep)
      const folders = tab && children.length ? children : exact.length ? exact : children
      setTyped({ ...answer, folders })
      const first = folders[0]
      if (!first || answer.problem || folders.length !== 1) return
      if (first.completion) completeFolder(first)
      else if (!tab) {
        const choice = rows().find((item) => item.kind === "offer")
        if (choice?.kind === "offer") await choose(choice.row)
      }
    } catch (cause) {
      if (current === request) setTyped({ heading: "", folders: [], problem: errorMessage(cause) })
    }
  }

  return {
    page, path, rows, inSearch, choose, resolvePath, close,
    invalidate(): void {
      if (catalog() === undefined) return
      visit++
      if (page() || query().trim()) void read()
      else setCatalog(undefined)
    },
    retry: () => { void read() },
    change(): void {
      reset("edit")
      if (catalog() === undefined && (page() || query().trim())) void read()
    },
    show(): void {
      const refresh = problem() !== undefined
      reset("navigate")
      setPage(true)
      if (refresh || catalog() === undefined) void read()
    },
    leave(): void {
      // Failed offers can have expired. Reopening must ask for fresh ones.
      if (problem() || opening()) close()
      else { reset("navigate"); setPage(false) }
    },
  }
}
