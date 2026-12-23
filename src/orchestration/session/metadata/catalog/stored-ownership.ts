import { CorruptEventRowError, type AsyncEventReadSurface, type StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { isRecord } from "../../../../infra/guards/record.js"
import { workflowRunOwner } from "../../../module-contract/module-catalog.js"

/** What one stored session or workflow is, and what it belongs to now.
 *
 *  It is read from the kind and the parent ids alone, which every version of
 *  these rows keeps in the same places. So the owner of a session in a
 *  retired version stays known after the reader of that version is gone
 *  (ARCH-SUBSTRATE-052). */
export interface StoredOwnership {
  /** The kind that the creation states, or `workflow-run` for a run registration. */
  readonly kind: string
  /** The id of the owning session or workflow, or null for one that stands alone. */
  readonly owner: string | null
}

type OwnershipRow = Pick<StoredFact, "type" | "aggregateId" | "payload">

/** The facts that name what a session or a workflow belongs to. */
export function ownershipFactTypes(): readonly string[] {
  return ["session.created", "session.ownership.adopted", ...workflowRunOwner().accounting.factTypes]
}

/** Folds the ownership rows of one id in position order. Undefined says that
 *  no row so far states an owner that can be read. */
export function foldOwnership(known: StoredOwnership | undefined, row: OwnershipRow): StoredOwnership | undefined {
  if (row.type === "session.created") return createdOwnership(row.payload)
  if (row.type === "session.ownership.adopted") {
    // A chat stands alone, and a workflow's agent follows its workflow, because membership is immutable.
    if (!known || known.kind === "chat" || known.kind === "workflow-agent") return known
    const owner = idAt(row.payload, "parentSessionId")
    return owner === undefined ? undefined : { ...known, owner }
  }
  const owner = workflowRunOwner().accounting.ancestry(row)?.parent
  return owner === undefined ? undefined : { kind: "workflow-run", owner }
}

/** Advances the summary reader's exclusion over new marks only. A child
 *  deleted alone still contributes to its living chat. Once its owner also
 *  settles, release the waiting subtree without reading those rows again.
 *  `betweenPages` runs after each page, so its caller can let other work run. */
export function createSettledDeletions(source: AsyncEventReadSurface, types: readonly string[], betweenPages: () => Promise<void>): (upper: number) => Promise<ReadonlySet<string>> {
  const settled = new Set<string>()
  const waiting = new Map<string, Set<string>>()
  let through = 0
  return async (upper) => {
    while (through < upper) {
      const page = await source.readPage({ types }, upper, through, true, "deferred")
      const ids = new Set(page.facts.map((event) => event.sessionId))
      const owners = await markedOwners(source, ids, upper)
      const ready: string[] = []
      for (const id of ids) {
        const owner = owners.get(id)?.owner
        // Erasure removes the binding last, after proving settlement.
        if (!owners.has(id) || owner === null || (owner && settled.has(owner))) ready.push(id)
        else if (owner) {
          const children = waiting.get(owner) ?? new Set<string>()
          children.add(id)
          waiting.set(owner, children)
        }
      }
      for (const id of ready) {
        settled.add(id)
        for (const child of waiting.get(id) ?? []) ready.push(child)
        waiting.delete(id)
      }
      through = page.continuationPosition ?? upper
      if (through < upper) await betweenPages()
    }
    return settled
  }
}

/** Only marked ids need ownership evidence. No historical schema is needed. */
async function markedOwners(source: AsyncEventReadSurface, ids: ReadonlySet<string>, upper: number) {
  const owners = new Map<string, StoredOwnership | undefined>()
  const aggregateIds = [...ids].flatMap((id) => [`session:${id}`, `workflow:${id}`])
  let after = 0
  while (after < upper && aggregateIds.length) {
    const page = await source.readPage({ aggregateIds, types: ownershipFactTypes() }, upper, after, true, "deferred")
    for (const event of page.facts) {
      owners.set(event.sessionId, event instanceof CorruptEventRowError ? undefined : foldOwnership(owners.get(event.sessionId), event))
    }
    after = page.continuationPosition ?? upper
  }
  return owners
}

function createdOwnership(payload: StoredFact["payload"]): StoredOwnership | undefined {
  const { kind } = payload
  if (typeof kind !== "string") return undefined
  // The source that a chat was forked from is not its owner.
  if (kind === "chat") return { kind, owner: null }
  const owner = kind === "workflow-agent"
    ? idAt(payload.workflowMembership, "workflowId")
    : idAt(payload.launchedFrom, "parentSessionId") ?? idAt(payload, "parentSessionId")
  if (owner !== undefined) return { kind, owner }
  // A workflow of a release before run registration could start without a chat.
  return kind === "workflow" ? { kind, owner: null } : undefined
}

function idAt(value: unknown, field: string): string | undefined {
  const id = isRecord(value) ? value[field] : undefined
  return typeof id === "string" && id !== "" ? id : undefined
}
