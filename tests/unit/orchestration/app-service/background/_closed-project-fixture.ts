import { resolveSessionSummaryDbFile } from "../../../../../src/infra/platform/files/paths.js"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { acquireSessionSummaryIndex } from "../../../../../src/orchestration/session/metadata/catalog/summary-index/session-summary-index.js"
import type { ProjectionFoldCache } from "../../../../../src/infra/substrate/projection/projection-fold-cache.js"
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js"
import { readEventStoreFile } from "../../../../../src/infra/substrate/store/event-store-snapshot.js"
import { createClosedProjectChats } from "../../../../../src/orchestration/app-service/background/closed-project-chats.js"
import type { AccountFeedChat } from "../../../../../src/protocol/rpc/account-feed.js"
import type { ClosedChatsAnswer, ClosedChatsRequest } from "../../../../../src/protocol/rpc/closed-chats-schemas.js"
import { countStateRequests, type StateRequest } from "../../../../helpers/state-requests.js"
import { chatStore } from "./_chat-store-fixture.js"

export const byId = (rows: Iterable<AccountFeedChat>) => [...rows].toSorted((first, second) => first.id.localeCompare(second.id))

/** A project whose data is in its own folder. */
export const inOwnFolder = (projectRoot: string) => ({ projectRoot, place: () => projectStateDir(projectRoot) })
export const ask = (projectRoot: string): ClosedChatsRequest => ({ id: "app", projectRoot })

/** One project, its writer, and a caller that keeps the list the answers give. */
export function closedProject(projectRoot: string, readStore?: typeof readEventStoreFile, cache?: ProjectionFoldCache) {
  const chats = chatStore(projectRoot)
  const open = () => createClosedProjectChats(inOwnFolder(projectRoot), new AbortController().signal, readStore, cache)
  let reader = open()
  const rows = new Map<string, AccountFeedChat>()
  let request = ask(projectRoot)
  async function news(): Promise<ClosedChatsAnswer["chats"] | undefined> {
    const answer = (await reader(request))?.chats
    if (answer?.kind === "whole") rows.clear()
    if (answer?.kind === "changed") for (const id of answer.removed) rows.delete(id)
    if (answer?.kind === "whole" || answer?.kind === "changed") {
      for (const row of answer.rows) rows.set(row.id, row)
      request = { ...ask(projectRoot), version: answer.version, position: answer.position }
    }
    // The caller asks for the whole list again, which says that the chats are readable.
    if (answer?.kind === "unreadable") request = { ...ask(projectRoot), position: request.position }
    return answer
  }
  return {
    projectRoot, chats, news, rows,
    check: async () => (await news())?.kind,
    answer: () => reader(request),
    titles: () => byId(rows.values()).map((row) => row.title),
    /** What a reader that never read the project says of it, without the stops that only the list's reader saw happen. */
    async fresh() {
      const answer = await createClosedProjectChats(inOwnFolder(projectRoot), new AbortController().signal)(ask(projectRoot))
      if (answer?.chats.kind !== "whole") throw new Error("no whole list")
      return byId(answer.chats.rows)
    },
    held: () => byId(rows.values()).map(({ announcedStop: _announced, ...row }) => row),
    newWorker() { reader = open() },
    /** An answer that never reaches the caller. */
    lostAnswer: () => reader(request),
  }
}

/** One applied edit of a session, as its writer records it. */
export function edit(store: Parameters<Parameters<ReturnType<typeof chatStore>["write"]>[0]>[0], sessionId: string, addedLines: number, removedLines: number): void {
  const mutationId = `mutation-${store.store.currentPosition()}`
  const path = "/repo/file.ts"
  const file = { bytes: 1, sha256: "a".repeat(64) }
  store.store.append({
    aggregateId: `session:${sessionId}`, sessionId, type: "file.artifact.recorded", version: 4, actor: "flywheel", timestamp: 1, payload: {
      mutationId, artifactId: `mutation:${mutationId}`, ownerKind: "tool_call", ownerId: "tool", artifactKind: "mutation_diff", path,
      evidence: { version: 1, mutationId, path, displayPath: "file.ts", change: "modified", before: file, after: file, retainedLines: 0, renderedLines: 0, omittedLines: 0, addedLines, removedLines, patch: { kind: "omitted", reason: "target_over_bound" }, conflictMarkers: false },
    },
  })
}

/** The facts of a page or of a slice that a counted read returned. */
export function storeRows(result: unknown): number {
  return typeof result === "object" && result !== null && "facts" in result && Array.isArray(result.facts) ? result.facts.length : 0
}

/** Reads a store and adds each request of a read, with the facts that it returned, to `taken`. */
export function countedRead(taken: StateRequest[]): typeof readEventStoreFile {
  return (file, read, options) => readEventStoreFile(file, (store) => {
    const counter = countStateRequests(store)
    const result = read(counter.reader)
    taken.push(...counter.take().map((request) => request.method === "read" || request.method === "readTolerant" ? { ...request, facts: storeRows(result) } : request))
    return result
  }, options)
}

/** Brings the summary index to the store, as an open of the project does. */
export async function buildSummary(f: ReturnType<typeof closedProject>): Promise<void> {
  const store = createSqliteEventStore(f.chats.file)
  const summaries = acquireSessionSummaryIndex(resolveSessionSummaryDbFile(projectStateDir(f.projectRoot)), asAsyncEventReadSurface(store))
  try { await summaries.replay() } finally { await summaries.dispose(); store.close() }
}
