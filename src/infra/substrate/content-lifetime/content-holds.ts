import type { Database } from "bun:sqlite"
import { Option, Schema } from "effect"

/* A hold says that a content node was stored before a fact proved it
 * (ARCH-SUBSTRATE-056). It is one in-flight cell for each staged node, keyed by
 * the node's hash. A node without a hold is proven, or was stored before holds
 * existed, and only the scan of an exclusive store owner may remove it. */

export const CONTENT_HOLD_IN_FLIGHT_KIND = "session.content.staged"

const ContentHoldStampSchema = Schema.Struct({
  /** The store connection that staged the node. Each open of a store has its own. */
  open: Schema.String,
  /** The executor generation that staged the node through that connection.
   *  Absent when the process that holds the connection staged it itself. */
  generation: Schema.optionalKey(Schema.Int),
})

/** The stored payload of a hold, which says who staged the node. */
export function contentHoldPayload(stamp: typeof ContentHoldStampSchema.Type): string {
  return JSON.stringify(stamp)
}

/** The stagers that can still name what they staged: one open store
 *  connection and the executor generations it serves now. */
export interface LiveContentStagers {
  readonly open: string
  readonly generations: readonly number[]
}

const decodeStamp = Schema.decodeUnknownOption(Schema.fromJsonString(ContentHoldStampSchema))

/** Whether the stager of the hold with the stored payload `raw` can still name
 *  its content. A hold that does not read counts as live, so its node stays. */
export function contentHoldIsLive(raw: string, live: LiveContentStagers): boolean {
  const stamp = Option.getOrUndefined(decodeStamp(raw))
  if (stamp === undefined) return true
  return stamp.open === live.open && (stamp.generation === undefined || live.generations.includes(stamp.generation))
}

/** The index of the in-flight cells of one kind and usage profile. */
const IN_FLIGHT_KIND_INDEX = "in_flight_kind_profile_idx"

/** The name of that index in every release without holds. Such a release
 *  creates it whenever it opens a store to write, and this release never does,
 *  so its presence proves that a build without holds wrote the store.
 *  Compatibility: last written by v0.1.7. */
const INDEX_OF_BUILDS_WITHOUT_HOLDS = "in_flight_entry_profile_idx"

/** Holds that one `releaseUntrustedHolds` drops, which bounds how long it keeps
 *  the store's writer and the caller's sole ownership. */
const UNTRUSTED_HOLDS_PER_RELEASE = 5_000

export function createInFlightKindIndex(db: Database): void {
  db.exec(`create index if not exists ${IN_FLIGHT_KIND_INDEX} on in_flight(kind, json_extract(case when json_valid(payload) then payload else '{}' end, '$.entry.profileId'))`)
}

/** Whether a build without holds opened the store since `releaseUntrustedHolds`
 *  dropped the last hold. Its facts name content and retire no hold, so no hold
 *  proves anything then. */
export function holdsAreUntrusted(db: Database): boolean {
  return db.query("select 1 from sqlite_schema where type = 'index' and name = ?").get(INDEX_OF_BUILDS_WITHOUT_HOLDS) !== null
}

/** Drops one page of the holds of a store whose holds are untrusted and answers
 *  how many it dropped. Their content stays, as content from before holds does.
 *  The holds stay untrusted until a call finds less than a page. The caller
 *  runs it in a transaction and keeps every other process from opening the store
 *  until the commit: a build without holds that opened it before then would not
 *  mark it again. */
export function releaseUntrustedHolds(db: Database): number {
  const released = db.query<unknown, [string, number]>("delete from in_flight where rowid in (select rowid from in_flight where kind = ? limit ?)")
    .run(CONTENT_HOLD_IN_FLIGHT_KIND, UNTRUSTED_HOLDS_PER_RELEASE).changes
  if (released < UNTRUSTED_HOLDS_PER_RELEASE) db.exec(`drop index ${INDEX_OF_BUILDS_WITHOUT_HOLDS}`)
  return released
}
