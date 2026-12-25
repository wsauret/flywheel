import type { EventStoreWriteItem } from "../../../infra/substrate/store/event-store-types.js"
import { readSessionContentTextSync, stageSessionContentBatches, type SessionContentNodeRow, type SessionContentReference } from "../../../infra/substrate/session-content.js"
import { isRecord } from "../../../infra/guards/record.js"

/** What staging asks of the state Worker: which of a session's nodes it
 *  stores, and staging of the rest. */
export interface SessionContentStagingPort {
  /** The named nodes of the session that the store holds for good. A held node
   *  is not one of them: staging it again renews its hold (ARCH-SUBSTRATE-056). */
  provenNodes(sessionId: string, sha256s: readonly string[]): Promise<ReadonlySet<string>>
  stage(sessionId: string, nodes: readonly SessionContentNodeRow[]): Promise<void>
}

/** True when an append of `item` carries content nodes beside its facts. */
export function carriesSessionContent(item: EventStoreWriteItem): boolean {
  return item.events.some((event) => (event.sessionContentNodes?.length ?? 0) > 0)
}

/** Stores the trees of `nodes` in the session in bounded staging requests,
 *  in order. A tree whose root is proven is complete, because the writer
 *  admits an index only after its children, so it costs one batched probe and
 *  no transfer. */
export async function stageMissingSessionContent(sessionId: string, nodes: readonly SessionContentNodeRow[], port: SessionContentStagingPort): Promise<void> {
  if (nodes.length === 0) return
  const rows = new Map(nodes.map((row) => [row.sha256, row]))
  const children = new Set([...rows.values()].flatMap((row) => row.node.kind === "index" ? row.node.children.map((child) => child.sha256) : []))
  const roots = [...rows.keys()].filter((sha256) => !children.has(sha256))
  const proven = await port.provenNodes(sessionId, roots)
  const stored = new Set<string>()
  const markStored = (sha256: string): void => {
    if (stored.has(sha256)) return
    stored.add(sha256)
    const row = rows.get(sha256)
    if (row?.node.kind === "index") for (const child of row.node.children) markStored(child.sha256)
  }
  for (const root of roots) if (proven.has(root)) markStored(root)
  await stageSessionContentBatches([...rows.values()].filter((row) => !stored.has(row.sha256)), (batch) => port.stage(sessionId, batch))
}

/** The item without the content-node sidecars of its appends, after their
 *  trees are stored. One request frame cannot carry the trees of an
 *  image-heavy append, so they cross as bounded staging requests first, and
 *  the append then proves its references against the staged nodes
 *  (ARCH-SUBSTRATE-023). */
export async function hoistSessionContent(item: EventStoreWriteItem, port: SessionContentStagingPort): Promise<EventStoreWriteItem> {
  const bySession = new Map<string, SessionContentNodeRow[]>()
  for (const event of item.events) {
    if (!event.sessionContentNodes?.length) continue
    bySession.set(event.sessionId, [...bySession.get(event.sessionId) ?? [], ...event.sessionContentNodes])
  }
  for (const [sessionId, nodes] of bySession) await stageMissingSessionContent(sessionId, nodes, port)
  return { ...item, events: item.events.map(({ sessionContentNodes: _nodes, ...event }) => event) }
}

/** The nodes of one session, by hash: each node, null for a missing one, or
 *  the unavailable value of a corrupt one. */
type ReadSessionContentNodes = (sessionId: string, sha256s: readonly string[]) => Promise<ReadonlyMap<string, unknown>>

const nodeKey = (sessionId: string, sha256: string): string => `${sessionId}\0${sha256}`

/** The nodes of every tree that `references` name, read a level at a time
 *  through `read`, keyed by session and hash. A missing or corrupt node stays
 *  in the map as such, so it fails where its tree is used, not here. */
export async function readSessionContentTrees(
  references: readonly { readonly sessionId: string; readonly reference: SessionContentReference }[],
  read: ReadSessionContentNodes,
): Promise<ReadonlyMap<string, unknown>> {
  const nodes = new Map<string, unknown>()
  let level = references.map(({ sessionId, reference }) => ({ sessionId, sha256: reference.root }))
  while (level.length > 0) {
    const wanted = new Map<string, Set<string>>()
    for (const { sessionId, sha256 } of level) {
      if (nodes.has(nodeKey(sessionId, sha256))) continue
      wanted.set(sessionId, (wanted.get(sessionId) ?? new Set()).add(sha256))
    }
    const next: { sessionId: string; sha256: string }[] = []
    for (const [sessionId, sha256s] of wanted) {
      for (const [sha256, value] of await read(sessionId, [...sha256s])) {
        nodes.set(nodeKey(sessionId, sha256), value)
        if (isRecord(value) && value.kind === "index" && Array.isArray(value.children)) {
          for (const child of value.children) if (isRecord(child) && typeof child.sha256 === "string") next.push({ sessionId, sha256: child.sha256 })
        }
      }
    }
    level = next
  }
  return nodes
}

/** The proven text of `reference` from the nodes that
 *  `readSessionContentTrees` read, or null when a node is missing.
 *  @throws {Error} When a node is corrupt or the text does not match. */
export function sessionContentTextIn(nodes: ReadonlyMap<string, unknown>, sessionId: string, reference: SessionContentReference): string | null {
  return readSessionContentTextSync(reference, (sha256) => nodes.get(nodeKey(sessionId, sha256)) ?? null)
}
