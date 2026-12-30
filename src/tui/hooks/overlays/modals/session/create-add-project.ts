import { resolve, sep } from "node:path"
import { batch, createMemo, createSignal, onCleanup, type Accessor } from "solid-js"

import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { ADD_PROJECT_COPY, addProjectSections, offersInSearch, startsPath, type AddProjectRow, type ProjectOffer, type ProjectOffers, type TypedFolders } from "../../../../../protocol/client/projects/add-project.js"
import { newestAttempt, readingWords, shownOf, standsIn, type Held } from "../../../../../protocol/runtime/reading.js"
import type { FeedProjectChats } from "../../../../../protocol/client/session/account-feed-reader.js"
import type { PickerOfferRow, PickerRow, PickerStatus } from "../../../../modals/session-picker/picker-types.js"
import { createReading } from "../../../state/domains/create-reading.js"
import type { SessionModalDeps } from "./use-session-modal-types.js"

const note = (id: string, text: string, failed = false): PickerRow => ({ kind: "note", id, text, failed, whole: true })
/** What the first read of the offers reads, as `ReadingView` names it. */
const OFFERS = "the project list"
const PATH_HINT = "Tab completes the path. Enter checks the folder."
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
  /** Counts the reads of the offers in this visit, or undefined before the first. */
  const [reads, setReads] = createSignal<number>()
  /** The lookup that Tab or Enter started for the typed path. An edit drops it, and the folders of the last one stay. */
  const [lookup, setLookup] = createSignal<{ readonly id: number; readonly read: () => Promise<TypedFolders> }>()
  const [opening, setOpening] = createSignal<string>()
  const [problem, setProblem] = createSignal<{ key: string; reason: string }>()
  const path = () => page() && offers.folders && startsPath(query()) ? query().trim() : undefined
  /** Whether the offers have to be read again before they show next. */
  let expired = true
  let request = 0

  // The account service has no lane whose opening reads again.
  const service = { query: offers.read, onLane: () => () => {} }
  const catalog = createReading<readonly ProjectOffer[]>(service, () => {
    const revision = reads()
    return revision === undefined ? undefined : { key: "offers", revision, read: () => offers.read().catch(ownFailure) }
  })
  const typed = createReading<TypedFolders>(service, () => {
    const key = path()
    return key === undefined ? undefined : { key, revision: lookup()?.id, read: lookup()?.read }
  })
  const looksUp = () => lookup() !== undefined && isRead(typed.held())
  /** Whether what the page or the search offers has to wait for a read before a person can choose from it. */
  const waits = () => path() === undefined ? isRead(catalog.held()) : standsIn(typed.held()) || looksUp()

  /** Whether Tab and Enter look up the typed path now. */
  const takesPath = () => path() !== undefined && !looksUp() && !opening()

  function readOffers(): void {
    expired = false
    setReads((count = 0) => count + 1)
  }

  /** Reads the offers when they show and nothing current holds them. */
  function needOffers(): void {
    if (expired && (page() || query().trim())) readOffers()
  }

  function reset(reason: "edit" | "navigate"): void {
    // An edit supersedes a path lookup, not the project already opening.
    if (reason === "navigate" || !opening()) {
      request++
      setOpening(undefined)
    }
    setLookup(undefined)
    setProblem(undefined)
  }

  function close(): void {
    batch(() => {
      reset("navigate")
      expired = true
      setReads(undefined)
      setPage(false)
    })
  }
  onCleanup(close)

  function offerRow(row: AddProjectRow, more: Pick<PickerOfferRow, "named"> = {}): PickerOfferRow {
    const id = offerKey(row)
    const failed = problem()
    return {
      kind: "offer", id, row, ...more,
      ...(waits() ? { waits: true } : {}),
      ...(waits() && takesPath() ? { checks: true } : {}),
      ...(opening() === id ? { opening: true } : {}),
      ...(failed?.key === id ? { problem: failed.reason } : {}),
    }
  }

  const inSearch = createMemo((): readonly PickerRow[] => {
    const held = catalog.held()
    if (page() || !query().trim()) return []
    const found = offersInSearch(shownOf(held) ?? [], query()).map((row) => offerRow(row, { named: true }))
    const rows = [...found, ...retryRows(held)]
    return rows.length > 0 ? [heading("not-listed", ADD_PROJECT_COPY.notListed), ...rows] : []
  })

  /** Below the offers, so a repeat read that fails moves none of them. */
  function retryRows(held: Held<unknown>): PickerRow[] {
    const newest = newestAttempt(held)
    return newest?.kind === "failed" ? [{ kind: "retry", id: "read", of: { ...newest, scope: "offers" }, what: OFFERS }] : []
  }

  function sectionRows(sections: ReturnType<typeof addProjectSections>): PickerRow[] {
    return sections.flatMap((section) => [heading(section.key, section.heading), ...section.rows.map((row) => offerRow(row)), heading(`space:${section.key}`, "")])
  }

  const rows = createMemo((): readonly PickerRow[] => {
    if (!page()) return []
    if (path() !== undefined) return folderRows()
    const held = catalog.held()
    if (held.kind === "failed") return retryRows(held)
    if (held.kind !== "ready") return [{ kind: "reading", id: "read", of: held, what: OFFERS }]
    const result = sectionRows(addProjectSections(held.value, query()))
    if (!result.length && query().trim()) result.push(note("none", ADD_PROJECT_COPY.noMatch(query())))
    return [...result, note("elsewhere", ADD_PROJECT_COPY.elsewhere(offers.folders !== undefined)), ...retryRows(held)]
  })

  function folderRows(): readonly PickerRow[] {
    const held = typed.held()
    if (held.kind === "failed") return [note("path", errorMessage(held.cause), true)]
    if (held.kind !== "ready") return [looksUp() ? { kind: "reading", id: "read", of: held, what: "folders" } : note("path", PATH_HINT)]
    const result = sectionRows(addProjectSections([], "", held.value))
    return result.length > 0 ? result : [note("none", ADD_PROJECT_COPY.noMatch(held.scope))]
  }

  /** What the list says beside the offers or the folders that it keeps. Without any, the rows say it. */
  const status = createMemo((): PickerStatus | undefined => {
    if (path() === undefined) return shownOf(catalog.held()) !== undefined && (page() || inSearch().length > 0) ? saysReading(catalog.held()) : undefined
    const held = typed.held()
    if (held.kind !== "ready") return undefined
    if (looksUp()) return saysReading(held)
    if (held.newer?.kind === "failed") return { text: errorMessage(held.newer.cause), failed: true }
    return standsIn(held) ? { text: PATH_HINT } : undefined
  })

  function completeFolder({ folder }: ProjectOffer): void {
    if (folder) complete(folder.endsWith(sep) ? folder : folder + sep)
  }

  async function open(row: AddProjectRow): Promise<void> {
    const key = offerKey(row)
    const current = ++request
    batch(() => { setProblem(undefined); setOpening(key) })
    try {
      const answer = await offers.add(row.choice)
      if (current !== request) return
      if (answer.kind === "added") await start(answer.project)
      else setProblem({ key, reason: answer.reason })
    } catch (cause) {
      if (current === request) setProblem({ key, reason: errorMessage(cause) })
    } finally {
      if (current === request) setOpening(undefined)
    }
  }

  /** The list calls it for no row that waits. */
  async function choose(row: AddProjectRow): Promise<void> {
    if (opening()) return
    if (row.offer.completion) return completeFolder(row.offer)
    await open(row)
  }

  async function resolvePath(tab: boolean, selected?: PickerRow): Promise<void> {
    const text = path()
    if (!text || !offers.folders || !takesPath()) return
    if (tab && text === "~") return complete("~" + sep)
    if (tab && selected?.kind === "offer" && !selected.waits && selected.row.offer.completion) return completeFolder(selected.row.offer)
    const current = ++request
    const answer = lookUp(offers.folders, text, tab)
    setLookup({ id: current, read: () => answer })
    let folders: readonly ProjectOffer[]
    try {
      folders = (await answer).folders
    } catch {
      return // The rows or the status say why.
    }
    const [first] = folders
    if (current !== request || !first) return
    // An open choice may name an ancestor, not the folder being typed.
    if (tab && !first.completion && !endsInSeparator(text)) return complete(text + sep)
    if (folders.length !== 1) return
    if (first.completion) return completeFolder(first)
    const [choice] = addProjectSections([], "", { heading: "", folders }).flatMap((section) => section.rows)
    if (!tab && choice) await open(choice)
  }

  return {
    page, path, takesPath, rows, inSearch, status, choose, resolvePath, close,
    invalidate(): void {
      expired = true
      needOffers()
    },
    retry: readOffers,
    change(): void {
      reset("edit")
      needOffers()
    },
    show(): void {
      // A refused offer can have expired.
      if (problem()) expired = true
      reset("navigate")
      setPage(true)
      needOffers()
    },
    leave(): void {
      if (problem() || opening()) expired = true
      reset("navigate")
      setPage(false)
    },
  }
}

const isRead = (held: Held<unknown>): boolean => readingWords(held) !== undefined

const saysReading = (held: Held<unknown>): PickerStatus | undefined => {
  const text = readingWords(held)
  return text === undefined ? undefined : { text }
}
const endsInSeparator = (path: string): boolean => path.endsWith("/") || path.endsWith(sep)

/** Survives a repeat read, for which the service names every offer anew. Its names differ where no folder tells them apart. */
const offerKey = ({ offer }: AddProjectRow): string => `offer:${offer.folder ?? offer.name}`

/** Rejects with the words of `cause` alone. The connection of a project explains none of these failures, so each one waits for the person. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: a rejection can carry any value.
function ownFailure(cause: unknown): never {
  throw new Error(errorMessage(cause))
}

/** What Tab or Enter finds at a typed path. A path that the service cannot use rejects with its reason. */
async function lookUp(folders: NonNullable<ProjectOffers["folders"]>, text: string, tab: boolean): Promise<TypedFolders> {
  const absolute = text.startsWith(".") ? resolve(text) : text
  const answer = await folders(endsInSeparator(text) && !endsInSeparator(absolute) ? absolute + sep : absolute).catch(ownFailure)
  if (answer.problem) throw new Error(answer.problem)
  // A trailing separator gives both the project at this path and the
  // folders below it. Enter chooses that project; Tab browses below it.
  const exact = answer.folders.filter((folder) => !folder.completion)
  const children = answer.folders.filter((folder) => folder.completion)
  return { ...answer, folders: tab && children.length ? children : exact.length ? exact : children }
}
