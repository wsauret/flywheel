import { createEventProjection, parseProjectionFact } from "../../../../infra/substrate/projection/event-projection.js"
import type { AsyncEventReadSurface, StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { isRetiredFactVersion } from "../../../../infra/substrate/store/fact-retention-registry.js"
import { heldProjection } from "../../../../infra/substrate/projection/projection-registry.js"
import { workflowRunOwner } from "../../../module-contract/module-catalog.js"
import { decodeSessionMetadataFactForReplay, parseSessionMetadataFact } from "../session-metadata-facts.js"
import { isLaunchedDescendantKind } from "./summary-index/session-summary-index-sql.js"

/** Where every session of the workspace sits in the launch tree, each
 *  session's kind, and the aggregates of the workflows that each session
 *  launched, which hold the requests that no agent of the workflow made.
 *  Links only grow:
 *  every producer that moves a child appends the new parent's link in the
 *  same batch, so a moved child counts under both parents. */
export interface SessionLineage {
  readonly children: ReadonlyMap<string, readonly string[]>
  readonly kinds: ReadonlyMap<string, string>
  readonly workflows: ReadonlyMap<string, readonly string[]>
}

interface LineageDraft {
  children: Map<string, readonly string[]>
  kinds: Map<string, string>
  workflows: Map<string, readonly string[]>
}

const log = Log.create({ service: "session-lineage" })

/** Facts already reported in this process. A workspace that closes and opens
 *  again folds its lineage again with a new reader, and the bytes have not
 *  changed, so a second report adds nothing. */
const reportedSkips = new Set<string>()

/** The fold moves past an unreadable fact, so it reports the fact by id and
 *  kind, once per process. */
function reportSkipped(row: { sessionId: string; eventId: string; type: string; version: number; position: number }, reason: string): void {
  const key = `${row.sessionId}:${row.eventId}`
  if (reportedSkips.has(key)) return
  reportedSkips.add(key)
  log.warn("session lineage fact skipped", { sessionId: row.sessionId, eventId: row.eventId, eventType: row.type, eventVersion: row.version, position: row.position, reason })
}

function addLink(links: Map<string, readonly string[]>, parentId: string, id: string): void {
  const linked = links.get(parentId) ?? []
  if (!linked.includes(id)) links.set(parentId, [...linked, id])
}

/** An unreadable fact leaves the lineage as it was: a session whose creation
 *  does not read has no kind, so no ancestor counts its work, and no other
 *  session's tree depends on it. The fact throws a schema mismatch, so the
 *  fold reports it through `reduceUnreadableFact`. */
function reduceLineage(state: LineageDraft, event: StoredFact): LineageDraft {
  const run = workflowRunOwner().accounting.ancestry(event)
  if (run) {
    addLink(state.workflows, run.parent, run.owner)
    return state
  }
  if (event.type === "session.child.linked") {
    const fact = parseProjectionFact(event, parseSessionMetadataFact)
    if (fact.type === "session.child.linked") addLink(state.children, event.sessionId, fact.payload.childSessionId)
    return state
  }
  const fact = parseProjectionFact(event, (value) => {
    const decoded = decodeSessionMetadataFactForReplay(value)
    if (!decoded) throw new Error("no registered version reads it")
    return decoded
  })
  if (fact.type === "session.created") {
    state.kinds.set(event.sessionId, fact.payload.kind)
    const parent = fact.payload.launchedFrom?.parentSessionId
    if (parent) addLink(state.children, parent, event.sessionId)
  }
  return state
}

/** The one workspace fold of the launch tree. Folded once per reader, then
 *  advanced by the lineage facts committed after its position. */
export function heldSessionLineage(reader: AsyncEventReadSurface) {
  return heldProjection(reader, "session-lineage", () => createEventProjection<LineageDraft>(reader, {
    name: "session-lineage",
    factTypes: ["session.created", "session.child.linked", ...workflowRunOwner().accounting.factTypes],
    initialState: () => ({ children: new Map(), kinds: new Map(), workflows: new Map() }),
    // One copy per catch-up keeps every published lineage immutable, so a
    // reader that holds one can tell a changed tree by identity.
    draft: (state) => ({ children: new Map(state.children), kinds: new Map(state.kinds), workflows: new Map(state.workflows) }),
    reduce: reduceLineage,
    reduceCorruptRow: (state, corrupt) => {
      reportSkipped(corrupt.row, "corrupt-row")
      return state
    },
    reduceUnreadableFact: (state, event, violation) => {
      // A row in a retired version belongs to a deleted chat and is no damage.
      if (!isRetiredFactVersion(event.type, event.version)) reportSkipped({ ...event, eventId: event.id }, violation.kind)
      return state
    },
  }))
}

/** `sessionId` and every session it launched, at any depth, in visit order
 *  with `sessionId` first. Only launched kinds are descendants or
 *  intermediates, so a fork and its subtree stay apart. */
export function sessionSubtree(lineage: SessionLineage, sessionId: string): string[] {
  const members = [sessionId]
  const visited = new Set(members)
  const visit = (parent: string) => {
    for (const child of lineage.children.get(parent) ?? []) {
      if (visited.has(child) || !isLaunchedDescendantKind(lineage.kinds.get(child))) continue
      visited.add(child)
      members.push(child)
      visit(child)
    }
  }
  visit(sessionId)
  return members
}
