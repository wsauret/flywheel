import { SESSION_LIST_PREVIEWS } from "../../../protocol/settings/setting-catalog.js"
import type { FeedProjectChats } from "../../../protocol/client/session/account-feed-reader.js"
import type { AccountListedChat, AccountSessionList, SessionListGroup } from "../../../protocol/client/session/session-list-groups.js"
import { sessionTitleMatcher } from "../../../protocol/client/session/session-search.js"
import { FLYWHEEL_ON_ANOTHER_SYSTEM } from "../../../protocol/client/runtime/copy/runtime-fault-copy.js"
import { holderName, waitingChatsLabel } from "../../../protocol/client/projects/project-data-copy.js"
import type { KnownProjectState } from "../../../protocol/rpc/account-feed.js"
import type { ProjectHolder } from "../../../protocol/runtime/project-holder.js"
import type { SessionCatalogError, SessionCatalogRow } from "../../../protocol/runtime/app-service-types.js"
import { firstSelectableRow, MAX_RENDERED_ROWS } from "../../components/modal/select/modal-select-helpers.js"
import { parseSessionIdQuery } from "./picker-helpers.js"
import type { PickerCorruptRow, PickerRow, PickerSessionRow, SelectablePickerRow } from "./picker-types.js"
import { firstReadWords } from "../../../protocol/runtime/reading.js"

/** What a connected project adds to its chats from its own catalog. */
export interface ConnectedCatalog {
  readonly rows: ReadonlyMap<string, SessionCatalogRow>
  readonly errors: readonly SessionCatalogError[]
}

export interface PickerRowsInput {
  readonly list: AccountSessionList
  readonly catalogOf: (project: string) => ConnectedCatalog | undefined
  readonly colorFor?: (project: FeedProjectChats) => (() => void) | undefined
  readonly removalFor?: (project: FeedProjectChats) => (() => void) | undefined
  readonly query: string
  /** Whether `query` is an earlier one than the person typed, so its rows wait. */
  readonly waits?: boolean
  /** The minimum number of Recent sessions per project, when available. */
  readonly previewSize?: typeof SESSION_LIST_PREVIEWS[number] | undefined
  /** A project view lists every title match, even past the global search limit. */
  readonly scoped?: boolean
  /** The identities of the chats that have a tab, which their group always shows. */
  readonly tabRows: ReadonlySet<string>
}

export interface PickerRows {
  /** Every row in order, with the chats past the limit of their project. */
  readonly rows: readonly PickerRow[]
  /** The identities of those chats, which show only while one is selected. */
  readonly beyond: ReadonlySet<string>
  readonly totalMatches: number
  readonly capped: boolean
  readonly effectiveHighlightQuery: string
}

const NONE_BEYOND: ReadonlySet<string> = new Set()

/** The identity of a chat's row. It names the project too, because
 *  two projects can hold one chat id, as after a copy of a project folder. */
export function chatRowId(project: string, sessionId: string): string {
  return `chat:${project}\0${sessionId}`
}

/** The rows of the list. One project shows Needs you, Working, and Recent.
 *  Several show Needs you and Working over all of them and then one group for
 *  each (PI-INTERACTION-184). A filter keeps the headings of its matches. */
export function pickerRowsFor(input: PickerRowsInput): PickerRows {
  const { list, catalogOf } = input
  const several = list.projects.length > 1
  const catalogs = new Map(list.projects.map(({ project }) => [project.id, catalogOf(project.id)]))
  const names = new Map(list.projects.map(({ project, path }) => [project.id, path ?? project.label]))
  const nameOf = ({ project }: AccountListedChat): Pick<PickerSessionRow, "projectName"> => ({ projectName: names.get(project.id) ?? project.label })
  const held = input.waits ? { waits: true } : {}
  const rowOf = (entry: AccountListedChat, shown: Pick<PickerSessionRow, "projectName"> = {}): PickerSessionRow => {
    const { row: chat, project, group, lastActiveAt, stopped } = entry
    const catalog = catalogs.get(project.id)?.rows.get(chat.id)
    return { kind: "session", id: chatRowId(project.id, chat.id), chat, project, group, lastActiveAt, pinned: entry.pinned ?? false, ...held, ...(stopped ? { stopped } : {}), ...(catalog ? { catalog } : {}), ...shown }
  }
  const corruptOf = (project: FeedProjectChats): PickerCorruptRow[] => (catalogs.get(project.id)?.errors ?? [])
    .filter((error) => error.scope === "metadata")
    .map(({ sessionId, reason }) => ({ kind: "corrupt", id: chatRowId(project.id, sessionId), project, sessionId, reason, ...held }))

  const query = input.query.trim()
  if (query) {
    const named = (entry: AccountListedChat) => rowOf(entry, several ? nameOf(entry) : {})
    const chats = [...list.needsYou, ...list.working, ...list.recent].map(named)
    return matchingRows([...chats, ...list.projects.flatMap(({ project }) => corruptOf(project))], query, !input.scoped)
  }
  const { rows, beyond } = several ? projectRows(input, rowOf, nameOf, corruptOf) : { rows: oneProjectRows(list, rowOf, corruptOf), beyond: NONE_BEYOND }
  return { rows, beyond, totalMatches: rows.filter(isSelectablePickerRow).length, capped: false, effectiveHighlightQuery: "" }
}

type RowOf = (entry: AccountListedChat, shown?: Pick<PickerSessionRow, "projectName">) => PickerSessionRow
type NameOf = (entry: AccountListedChat) => Pick<PickerSessionRow, "projectName">
type CorruptOf = (project: FeedProjectChats) => PickerCorruptRow[]

function oneProjectRows(list: AccountSessionList, rowOf: RowOf, corruptOf: CorruptOf): PickerRow[] {
  const rows: PickerRow[] = []
  let group: SessionListGroup | undefined
  const [only] = list.projects
  for (const entry of [...list.needsYou, ...(only ? [...only.working, ...only.recent] : [])]) {
    if (entry.group !== group) {
      if (group !== undefined) rows.push(spacer(entry.group))
      rows.push({ kind: "header", id: `header:${entry.group}`, label: entry.group })
      group = entry.group
    }
    rows.push(rowOf(entry))
  }
  const waiting = only ? waitingRows(only.project) : []
  if (waiting.length > 0) rows.push(...(rows.length > 0 ? [spacer("waiting")] : []), ...waiting)
  const corrupt = only ? corruptOf(only.project) : []
  if (corrupt.length === 0) return rows
  if (rows.length > 0) rows.push(spacer("unreadable"))
  return [...rows, { kind: "header", id: "header:unreadable", label: "Unreadable" }, ...corrupt]
}

/** The row of the chats that wait to join the project (PI-INTERACTION-258). */
function waitingRows(project: FeedProjectChats): PickerRow[] {
  return waitingChatsLabel(project) === undefined ? [] : [{ kind: "waiting", id: `waiting:${project.id}`, project }]
}

function projectRows({ list, tabRows, removalFor, colorFor, previewSize = SESSION_LIST_PREVIEWS[0] }: PickerRowsInput, rowOf: RowOf, nameOf: NameOf, corruptOf: CorruptOf): Pick<PickerRows, "rows" | "beyond"> {
  const rows: PickerRow[] = []
  const beyond = new Set<string>()
  for (const [label, entries] of [["Needs you", list.needsYou], ["Working", list.working]] as const) {
    if (entries.length === 0) continue
    if (rows.length > 0) rows.push(spacer(label))
    rows.push({ kind: "header", id: `header:${label}`, label }, ...entries.map((entry) => rowOf(entry, nameOf(entry))))
  }
  for (const { project, path, recent } of list.projects) {
    const { id: projectId, state, chats, listed } = project
    if (rows.length > 0) rows.push(spacer(projectId))
    const words = projectStateWords(state)
    const remove = removalFor?.(project)
    const color = colorFor?.(project)
    rows.push({ kind: "new", id: `header:${projectId}`, project, ...(color ? { color } : {}), ...(remove ? { remove } : {}), ...(path === undefined ? {} : { path }), ...(words === undefined ? {} : { state: words }) })
    const failure = projectFailure(project)
    if (failure !== undefined) rows.push({ kind: "note", id: `failure:${projectId}`, text: failure, failed: true })
    else if (chats.kind === "reading" && listed.length === 0) rows.push({ kind: "note", id: `reading:${projectId}`, text: firstReadWords("Reading sessions"), failed: false })
    let hasMore = false
    for (const [index, entry] of recent.entries()) {
      const row = rowOf(entry)
      rows.push(row)
      if (index >= previewSize && !row.pinned && !row.chat.active && !tabRows.has(row.id)) {
        beyond.add(row.id)
        hasMore = true
      }
    }
    if (hasMore) rows.push({ kind: "more", id: `more:${projectId}`, project, count: listed.length })
    rows.push(...waitingRows(project), ...corruptOf(project))
  }
  return { rows, beyond }
}

function spacer(id: string): PickerRow {
  return { kind: "header", id: `spacer:${id}`, label: "" }
}

/** The state of a project in the words of its heading. An open project says nothing. */
export function projectStateWords(state: KnownProjectState): string | undefined {
  if (openFailure(state) !== undefined) return "could not open"
  switch (state.kind) {
    case "open": return undefined
    case "held": return state.by === "another-system" ? "may be open on another system" : `open in ${holderName(state.by)}`
    default: return state.kind
  }
}

/** Why the last open of a project failed. It stands until an open succeeds,
 *  so the list stays the same while a client tries again and again. */
function openFailure(state: KnownProjectState): string | undefined {
  return "error" in state ? state.error : undefined
}

/** Who has a project open, and what to do about it, for an act that needs the
 *  project. A holder on another system can have ended without a word, and only
 *  the notice in the project's own view takes the person's word for it
 *  (PI-INTERACTION-259). */
export function heldProjectAdvice(label: string, by: ProjectHolder): string {
  if (by === "another-system") return `${FLYWHEEL_ON_ANOTHER_SYSTEM}, may have ${label} open. Close it there. If it has ended, open a session of ${label} to say so.`
  return `${label} is open in ${holderName(by)}. ${by === "headless" ? "Open it here when that run ends." : "Close it there, or work on it from there."}`
}

/** What Enter does on a chat of a held project: nothing, or it brings up the notice that takes the person's word. */
export function heldProjectEnterFact(label: string, by: ProjectHolder): string {
  return by === "another-system"
    ? `${FLYWHEEL_ON_ANOTHER_SYSTEM}, may have ${label} open. Open this only to say that it has ended.`
    : `Nothing here can open while ${label} is open in ${holderName(by)}.`
}

/** Why a project did not open, or why its chats cannot be read. */
export function projectFailure({ state, chats }: Pick<FeedProjectChats, "state" | "chats">): string | undefined {
  const failure = openFailure(state)
  if (failure !== undefined) return `Could not open: ${failure}`
  return chats.kind === "unreadable" ? `Its sessions cannot be read: ${chats.reason}` : undefined
}

/** The rows whose title, short title, or id has a word that each query word
 *  starts (PI-INTERACTION-178), in list order. Every match counts toward the
 *  total; only global searches have a cap. An exact id matches alone. */
function matchingRows(candidates: readonly (PickerSessionRow | PickerCorruptRow)[], query: string, globalSearch: boolean): PickerRows {
  const idOf = (row: PickerSessionRow | PickerCorruptRow) => row.kind === "corrupt" ? row.sessionId : row.chat.id
  const exactId = parseSessionIdQuery(query, new Set(candidates.map(idOf)))
  const matches = sessionTitleMatcher(query)
  const fieldsOf = (row: PickerSessionRow | PickerCorruptRow) => {
    if (row.kind === "corrupt") return [row.sessionId]
    const { title, shortTitle, id } = row.chat
    return [title, shortTitle, id]
  }
  const rows = candidates.filter((row) => exactId ? idOf(row) === exactId : matches(fieldsOf(row)))
  const capped = globalSearch && rows.filter(isCappedRow).length > MAX_RENDERED_ROWS
  // A capped search adds headings only after it knows which matches stay.
  return { rows: capped ? rows : groupedMatches(rows), beyond: NONE_BEYOND, totalMatches: rows.length, capped, effectiveHighlightQuery: exactId ? "" : query }
}

function groupedMatches(rows: readonly (PickerSessionRow | PickerCorruptRow)[]): PickerRow[] {
  let group: string | undefined
  return rows.flatMap((row): PickerRow[] => {
    const own = row.kind === "session" ? row.group : "Unreadable"
    if (own === group) return [row]
    const first = group === undefined
    group = own
    return [...(first ? [] : [spacer(own)]), { kind: "header", id: `header:${own}`, label: own }, row]
  })
}

/** The rows that the list draws: without the chats past the limit of their
 *  project, and with at most 200 capped rows. The selected chat stays. */
export function shownPickerRows({ rows, beyond, capped }: PickerRows, selected: string | undefined): readonly PickerRow[] {
  if (capped) return capSelectableRows(rows, MAX_RENDERED_ROWS, selected)
  if (beyond.size === 0) return rows
  return rows.filter((row) => row.id === selected || !beyond.has(row.id))
}

/** The first chat under View all that the overview does not already show. */
export function firstHiddenChat({ rows, beyond }: PickerRows, projectId: string): string | undefined {
  return rows.find((row) => row.kind === "session" && row.project.id === projectId && beyond.has(row.id))?.id
}

/** Prefer a chat preview to a heading's New action when a list opens or its filter changes. */
export function firstPreview(rows: readonly PickerRow[]): number {
  const first = rows.findIndex((row) => row.kind === "session" || row.kind === "found")
  return first < 0 ? firstSelectableRow(rows, isSelectablePickerRow) : first
}

export function isSelectablePickerRow(row: PickerRow | undefined): row is SelectablePickerRow {
  return row !== undefined && row.kind !== "header" && row.kind !== "note" && row.kind !== "reading"
}

/** Whether the 200-row cap counts a row. Every chat that waits on the
 *  person stays outside the cap, so each one the count names is reachable
 *  (PI-INTERACTION-184). */
function isCappedRow(row: PickerRow): boolean {
  return isSelectablePickerRow(row) && !(row.kind === "session" && row.group === "Needs you")
}

/** Caps the rows that the cap counts at `maxRows`, keeping the selected row. */
function capSelectableRows(rows: readonly PickerRow[], maxRows: number, selected?: string): PickerRow[] {
  const selectables = rows.filter(isCappedRow)
  const retained = selectables.findIndex((row) => row.id === selected)
  const reserved = retained >= maxRows ? selectables[retained] : undefined
  let remaining = maxRows - (reserved ? 1 : 0)
  const shown = rows.filter((row) => row.kind === "session" || row.kind === "corrupt")
    .filter((row) => !isCappedRow(row) || row === reserved || remaining-- > 0)
  return groupedMatches(shown)
}
