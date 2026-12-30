import { createMemo, onCleanup } from "solid-js"

import { isSessionId } from "../../../../../infra/substrate/session-id.js"
import { firstReadWords, hold, IDLE, READING, shownOf, standsIn, type Held } from "../../../../../protocol/runtime/reading.js"
import type { AccountSessionList } from "../../../../../protocol/client/session/session-list-groups.js"
import { contentSearchable } from "../../../../../protocol/client/session/session-search.js"
import type { AttachedRuntimeClient } from "../../../../../protocol/runtime/app-service-types.js"
import { chatRowId, type ConnectedCatalog, type PickerRows } from "../../../../modals/session-picker/picker-rows.js"
import type { PickerFoundRow, PickerRow, PickerStatus } from "../../../../modals/session-picker/picker-types.js"
import { createMessageSearch } from "./create-message-search.js"

interface SessionSearchDeps {
  /** The text of the search field. */
  readonly query: () => string
  /** The listed projects, which one project's own view narrows to that project. */
  readonly list: () => AccountSessionList
  readonly scoped: () => boolean
  /** The rows whose titles match `query`. `waits` marks them as rows of an earlier query. */
  readonly rowsFor: (query: string, waits: boolean) => PickerRows
  readonly catalogs: () => ReadonlyMap<string, ConnectedCatalog>
  readonly pinned: (project: string, sessionId: string) => boolean
  readonly client: (project: string) => Pick<AttachedRuntimeClient, "query">
  readonly delayMs?: number | undefined
}

/** The rows of the session list for the typed query: the title matches, the chats found by their messages, and the
 *  offer to search more projects. The rows of an earlier query stay, marked, until the messages answer the typed one
 *  (PI-INTERACTION-298). */
export function createSessionSearch(deps: SessionSearchDeps) {
  const typedQuery = () => deps.query().trim()
  const projects = () => deps.list().projects
  const several = () => projects().length > 1
  const typedRows = createMemo(() => deps.rowsFor(deps.query(), false))
  const titleMatches = createMemo<ReadonlyMap<string, readonly string[]>>(() => {
    const matches = new Map<string, string[]>()
    for (const row of typedRows().rows) {
      if (row.kind !== "session") continue
      const { id } = row.project
      const found = matches.get(id)
      if (found) found.push(row.chat.id)
      else matches.set(id, [row.chat.id])
    }
    return matches
  })

  // Chats found by their messages go below every title match, so an answer
  // never moves a row above it (PI-INTERACTION-178).
  const search = () => createMessageSearch({
    client: deps.client,
    query: deps.query,
    projects: () => projects().map(({ project }) => project),
    titleMatches: (id) => titleMatches().get(id) ?? [],
    ...(deps.delayMs === undefined ? {} : { delayMs: deps.delayMs }),
  })
  // A scoped search can use a project with no tab. It must not add that project to global searches.
  const inAll = search()
  const inProject = search()
  const active = () => deps.scoped() ? inProject : inAll
  const results = () => active().results()
  const searching = () => results().some((result) => result.searching)
  /** Whether a message answer leaves rows that the typed query may not match. Each word matches as a prefix, so what
   *  a longer query found also answers a shorter one. */
  const isEarlier = (answers: string | undefined): answers is string => answers !== undefined && !answers.startsWith(typedQuery())

  /** The query whose title matches show. A longer query with no title match keeps those of the query before it until
   *  the messages answer, also while its last word is too short for that search. The rows come from the live chats, so
   *  a chat that is deleted meanwhile leaves them. */
  const titleQuery = createMemo<Held<string>>((previous) => {
    const query = typedQuery()
    const before = shownOf(previous)
    const unanswered = query !== "" && typedRows().rows.length === 0 && results().length > 0 && (searching() || !contentSearchable(query))
    return hold(before && query.startsWith(before) ? previous : IDLE, query, unanswered ? READING : { kind: "ready", value: query })
  }, IDLE)
  const titleRows = createMemo<PickerRows>(() => {
    const held = titleQuery()
    return standsIn(held) ? deps.rowsFor(shownOf(held) ?? "", true) : typedRows()
  })

  const foundRows = createMemo((): readonly PickerRow[] => {
    const rows: PickerRow[] = []
    // One chat has one row, and a title match that waits keeps it until every project answered.
    const titled = new Set(titleRows().rows.map((row) => row.id))
    const paths = new Map(projects().map(({ project, path }) => [project.id, path]))
    for (const { project, chats, answers, issue } of results()) {
      if (issue) {
        const id = `messages:${project.id}` as const
        const what = several() ? `messages in ${project.label}` : "messages"
        const scope = typedQuery()
        rows.push(issue.kind === "failed"
          ? { kind: "retry", id, what, of: { ...issue, scope }, retry: () => active().update(project.id) }
          : { kind: "reading", id, what, of: { ...issue, scope } })
      }
      if (chats.length === 0) continue
      const byId = new Map(project.listed.map((chat) => [chat.id, chat]))
      const found = chats.flatMap((hit): readonly PickerFoundRow[] => {
        const chat = byId.get(hit.sessionId)
        const id = chatRowId(project.id, hit.sessionId)
        if (chat === undefined || titled.has(id)) return []
        const catalog = deps.catalogs().get(project.id)?.rows.get(chat.id)
        return [{ kind: "found", id, waits: isEarlier(answers), chat, project, pinned: deps.pinned(project.id, chat.id), found: hit, lastActiveAt: hit.lastActivityAt ?? chat.lastActiveAt, ...(catalog ? { catalog } : {}) }]
      })
      if (found.length === 0) continue
      if (rows.length > 0 || titled.size > 0) rows.push({ kind: "header", id: `spacer:messages:${project.id}`, label: "" })
      const path = paths.get(project.id)
      const label = several() ? `In messages · ${project.label}` : "In messages"
      rows.push({ kind: "header", id: `header:messages:${project.id}`, label, ...(several() ? { messageProject: project } : {}), ...(path === undefined ? {} : { path }) }, ...found)
    }
    return rows
  })

  // The end of a list of several projects offers to search the projects that
  // the search left out, also while it runs, so no row below it moves. A
  // session id is opened, not searched for, when no row shows it.
  const moreRows = createMemo((): readonly PickerRow[] => {
    const query = typedQuery()
    if (!several() || !contentSearchable(query) || isSessionId(query.toLowerCase())) return []
    const others = projects().flatMap(({ project }) => project.listed.length > 0 && !inAll.searches(project.id) ? [project] : [])
    return others.length === 0 ? [] : [{ kind: "search", id: "search", projects: others }]
  })

  /** Which query the muted rows answer, and that the messages are searched. */
  const status = createMemo((): PickerStatus | undefined => {
    const earlier = standsIn(titleQuery()) && titleRows().rows.length > 0 ? shownOf(titleQuery())
      : results().find(({ chats, answers }) => chats.length > 0 && isEarlier(answers))?.answers
    const words = [...(earlier === undefined ? [] : [`Matches for "${earlier}"`]), ...(searching() ? [firstReadWords("Searching messages")] : [])]
    return words.length === 0 ? undefined : { text: words.join(" · ") }
  })

  function stop(): void {
    inAll.stop()
    inProject.stop()
  }
  onCleanup(stop)
  return {
    titleRows, foundRows, moreRows, searching, status, inAll, inProject, stop,
    /** Searches the messages for the typed query. */
    update: (): void => { active().update() },
  }
}
