import { createMemo, createSignal } from "solid-js"

import type { FeedProjectChats } from "../../../../../protocol/client/session/account-feed-reader.js"
import { contentResults, createContentSearch, type ContentAnswer, type ContentResults, type ContentSearch } from "../../../../../protocol/client/session/session-search.js"
import { READING, type Unanswered } from "../../../../../protocol/runtime/reading.js"
import type { AttachedRuntimeClient } from "../../../../../protocol/runtime/app-service-types.js"

interface MessageSearchDeps {
  readonly client: (id: string) => Pick<AttachedRuntimeClient, "query">
  readonly query: () => string
  /** The listed projects. */
  readonly projects: () => readonly FeedProjectChats[]
  /** The chats of a project that the list shows for the query by their titles. */
  readonly titleMatches: (id: string) => readonly string[]
  readonly delayMs?: number
}

interface ProjectAnswer extends Omit<ContentAnswer, "failure"> {
  readonly issue?: Unanswered
}

interface ProjectResults extends ContentResults {
  readonly project: FeedProjectChats
  /** The query that the chats answer. */
  readonly answers: string | undefined
  readonly issue: ProjectAnswer["issue"]
}

/** The search of the messages of several projects, each through its own
 *  connection, for as long as the list is open (PI-INTERACTION-178). */
export function createMessageSearch(deps: MessageSearchDeps) {
  const [searches, setSearches] = createSignal<ReadonlyMap<string, ContentSearch>>(new Map())
  const [answers, setAnswers] = createSignal<ReadonlyMap<string, ProjectAnswer>>(new Map())

  function publish(id: string, answer: ProjectAnswer | undefined): void {
    setAnswers((held) => {
      const next = new Map(held)
      if (answer === undefined) next.delete(id)
      else next.set(id, answer)
      return next
    })
  }

  function add(id: string): ContentSearch {
    const search = createContentSearch({
      search: (request, signal) => deps.client(id).query({ type: "chatSearch", request }, { signal }),
      publish: (answer) => publish(id, answer?.failure
        ? { query: answer.query, chats: answer.chats, issue: { kind: "failed", cause: answer.failure.cause } }
        : answer),
      ...(deps.delayMs === undefined ? {} : { delayMs: deps.delayMs }),
    })
    setSearches((held) => new Map(held).set(id, search))
    return search
  }

  // The projects show in the order in which they were added, so a project
  // that joins the search never goes in above rows. While projects still show
  // rows of an older query, every project down to the last of them waits, and
  // they switch to the new query together. A project below them shows its
  // answer once every project above it answered. So a late answer never moves
  // the rows of another project.
  const shown = createMemo<ReadonlyMap<string, ProjectAnswer | undefined>>((before) => {
    const query = deps.query()
    const answered = (answer: ContentAnswer | undefined): boolean => !contentResults(answer, query, new Set()).searching
    const ids = [...searches().keys()]
    const lastOlder = ids.findLastIndex((id) => {
      const held = before.get(id)
      return held !== undefined && held.chats.length > 0 && !answered(held)
    })
    const switching = ids.slice(0, lastOlder + 1).every((id) => answered(answers().get(id)))
    let waits = false
    return new Map(ids.map((id, index) => {
      const latest = answers().get(id)
      waits ||= !answered(latest)
      const previous = before.get(id)
      return [id, (index <= lastOlder ? switching : !waits) ? latest : previous]
    }))
  }, new Map())

  const results = createMemo<readonly ProjectResults[]>(() => {
    const projects = new Map(deps.projects().map((project) => [project.id, project]))
    return [...shown()].flatMap(([id, answer]) => {
      const project = projects.get(id)
      return project ? [{ project, answers: answer?.query, issue: answer?.query === deps.query().trim() ? answer.issue : undefined, ...contentResults(answer, deps.query(), new Set(deps.titleMatches(id))) }] : []
    })
  })

  return {
    /** What each searched project found, in the order in which they were added. */
    results,
    searches: (id: string): boolean => searches().has(id),
    /** Searches these projects from now on, in this order, and brings their message index current first. */
    start(ids: readonly string[]): void {
      for (const id of ids) add(id).prepare()
    },
    /** Adds projects, in this order below the others, to the search of the query that stands. */
    extend(ids: readonly string[]): void {
      for (const id of ids) add(id).update(deps.query(), deps.titleMatches(id))
    },
    update(only?: string): void {
      for (const [id, search] of searches()) {
        if (only !== undefined && id !== only) continue
        const answer = answers().get(id)
        if (answer?.issue?.kind === "failed" && answer.query === deps.query().trim()) publish(id, { ...answer, issue: READING })
        search.update(deps.query(), deps.titleMatches(id))
      }
    },
    stop(): void {
      for (const search of searches().values()) search.dispose()
      setSearches(new Map())
      setAnswers(new Map())
    },
  }
}
