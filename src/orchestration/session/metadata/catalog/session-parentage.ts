import { HashMap, HashSet, Option } from "effect"
import { createEventProjection } from "../../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../../infra/substrate/projection/projection-registry.js"
import type { AsyncEventReadSurface, StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { decodeSessionMetadataFactForReplay } from "../session-metadata-facts.js"

/** The facts that decide a session's launch parent and whether the catalog
 *  can read it: its creation names its kind and parent, an adoption moves it
 *  under another parent, a deletion or retirement ends it, and a creation or
 *  a row of these types that no rule reads removes it. */
export const SESSION_PARENTAGE_FACT_TYPES = [
  "session.created",
  "session.ownership.adopted",
  "session.representation.retired",
  "session.deleted",
] as const

interface ParentageIndex {
  /** Every readable session that is not a chat, with the session that
   *  launched it, or null when nothing launched it. */
  readonly parents: HashMap.HashMap<string, string | null>
  /** The sessions of `parents` by the parent that launched them. */
  readonly children: HashMap.HashMap<string, HashSet.HashSet<string>>
}

/** The launch tree of every session that is not a chat, as the session
 *  catalog's reducer places it, from the placement facts alone. Unlike the
 *  links of `heldSessionLineage`, which only grow, a deletion, retirement,
 *  or adoption moves a session out of its parent's children. The state is
 *  persistent, so a fact changes O(log sessions) entries and a catch-up
 *  copies nothing else. Every build folds these facts the same, so a new
 *  build reuses the saved fold: change `foldVersion` with any change to this
 *  fold or to how `decodeSessionMetadataFactForReplay` decodes its facts. */
export function sessionParentage(reader: AsyncEventReadSurface) {
  const projection = heldProjection(reader, "session-parentage", () => createEventProjection(reader, {
    name: "session-parentage",
    factTypes: SESSION_PARENTAGE_FACT_TYPES,
    foldVersion: 1,
    initialState: (): ParentageIndex => ({ parents: HashMap.empty(), children: HashMap.empty() }),
    reduce: reduceParentage,
    reduceCorruptRow: (state, corrupt) => unplace(state, corrupt.sessionId),
  }))
  return {
    /** `roots` and every session that is not a chat which one of them, or
     *  one of those sessions, launched. It costs the sessions it returns. */
    async descendants(roots: Iterable<string>): Promise<Set<string>> {
      const { children } = await projection.replay()
      const reached = new Set(roots)
      // A Set iterates the entries added during the iteration, so this walks the whole subtree.
      for (const id of reached) for (const child of Option.getOrElse(HashMap.get(children, id), HashSet.empty<string>)) reached.add(child)
      return reached
    },
  }
}

// Mirrors the catalog reducer's rules for these facts: a creation replaces
// the session, an adoption that it can read moves a session that is not a
// chat, and a deletion or retirement that it can read ends the session.
function reduceParentage(state: ParentageIndex, event: StoredFact): ParentageIndex {
  const id = event.sessionId
  const fact = decodeSessionMetadataFactForReplay({ type: event.type, version: event.version, actor: event.actor, payload: event.payload }, event.timestamp)
  if (event.type === "session.created") {
    const session = fact?.type === "session.created" ? fact.payload : undefined
    const removed = unplace(state, id)
    return session && session.kind !== "chat" ? place(removed, id, session.launchedFrom?.parentSessionId ?? null) : removed
  }
  if (!fact) return state
  if (fact.type === "session.ownership.adopted") return HashMap.has(state.parents, id) ? place(unplace(state, id), id, fact.payload.parentSessionId) : state
  return unplace(state, id)
}

function place(state: ParentageIndex, id: string, parent: string | null): ParentageIndex {
  return {
    parents: HashMap.set(state.parents, id, parent),
    children: parent === null ? state.children : HashMap.modifyAt(state.children, parent, (siblings) => Option.some(HashSet.add(Option.getOrElse(siblings, HashSet.empty<string>), id))),
  }
}

function unplace(state: ParentageIndex, id: string): ParentageIndex {
  const parent = HashMap.get(state.parents, id)
  if (Option.isNone(parent)) return state
  return {
    parents: HashMap.remove(state.parents, id),
    children: parent.value === null ? state.children : HashMap.modifyAt(state.children, parent.value, (siblings) => Option.flatMap(siblings, (ids) => {
      const rest = HashSet.remove(ids, id)
      return HashSet.size(rest) === 0 ? Option.none() : Option.some(rest)
    })),
  }
}
