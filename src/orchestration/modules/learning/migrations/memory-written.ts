import { Schema } from "effect"
import { memoryWriteActor } from "../../../../workflows/learning/memory/memory-fact-writers.js"
import type { MemoryWrittenFact } from "../../../../workflows/learning/memory/memory-facts.js"
import { LearningScopeSchema } from "../../../../infra/definitions/learning/learning-scope.js"
import { migrateFactVersions, type FactMigrationResult } from "../../../workspace-state/migrations/engine.js"

/** The pass id names the newest version it produces, so a pass that learned a
 *  new upgrade scans every fact again instead of trusting an older watermark. */
const MEMORY_WRITTEN_MIGRATION_ID = "memory-written-v4"

/** The historical target vocabulary: `memory` was the project store and `user`
 *  was the global store. One reach vocabulary (ARCH-LEARNING-005) replaced both. The
 *  version-1 review fact recorded the same words, so its upgrade reads this map
 *  rather than restating it. */
export const LEGACY_MEMORY_TARGET_REACH = { memory: "project", user: "global" } as const

const MemoryActionSchema = Schema.Literals(["add", "replace", "remove", "batch"])

const MemoryOriginSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("review"), reviewRunId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("agent"), sessionId: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("user") }),
])

const MemoryWrittenV1PayloadSchema = Schema.Struct({
  target: Schema.Literals(["memory", "user"]),
  action: MemoryActionSchema,
  origin: MemoryOriginSchema,
  contentHash: Schema.String,
})

/** Version 2 adopted the reach vocabulary. Within its lifetime the audit
 *  journal started preparing write identities without a version bump, so
 *  `mutationId` is present on late version-2 facts and absent on early ones. */
const MemoryWrittenV2PayloadSchema = Schema.Struct({
  target: LearningScopeSchema,
  action: MemoryActionSchema,
  origin: MemoryOriginSchema,
  mutationId: Schema.optionalKey(Schema.String),
  contentHash: Schema.String,
})

/** Version 3 stated the write identity explicitly but recorded no change. */
const MemoryWrittenV3PayloadSchema = Schema.Struct({
  target: LearningScopeSchema,
  action: MemoryActionSchema,
  origin: MemoryOriginSchema,
  identity: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("recorded"), mutationId: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("adopted_v1") }),
  ]),
  contentHash: Schema.String,
})

/** Identity a legacy fact carries into the current version. A prepared
 *  identity is kept as the recorded case; a fact that never carried one states
 *  the adopted case explicitly, so no strict reader has to bridge an absent
 *  field. */
function adoptedIdentity(mutationId: string | undefined): MemoryWrittenFact["payload"]["identity"] {
  return mutationId === undefined ? { kind: "adopted_v1" } : { kind: "recorded", mutationId }
}

/** A write before version 4 recorded neither its pre-state nor its entries,
 *  so it states that its changes are unrecorded. */
const UNRECORDED_CHANGES: MemoryWrittenFact["payload"]["changes"] = { kind: "unrecorded" }

/** Adopt the reach vocabulary, the explicit write-identity union, and the
 *  explicit change record in historical `memory.written` facts before any
 *  strict reader opens the store. Remove the version 1, 2, and 3 upgrades
 *  after 2027-06-05, when no supported store holds a fact below version 4. */
export function migrateMemoryWrittenFacts(dbFile: string): FactMigrationResult {
  return migrateFactVersions(dbFile, MEMORY_WRITTEN_MIGRATION_ID, [
    {
      type: "memory.written",
      fromVersion: 1,
      rebuild: (payload) => {
        const legacy = Schema.decodeUnknownSync(MemoryWrittenV1PayloadSchema, { onExcessProperty: "error" })(payload)
        const migrated: MemoryWrittenFact["payload"] = {
          target: LEGACY_MEMORY_TARGET_REACH[legacy.target],
          action: legacy.action,
          origin: legacy.origin,
          identity: adoptedIdentity(undefined),
          contentHash: legacy.contentHash,
          changes: UNRECORDED_CHANGES,
        }
        return { version: 4, actor: memoryWriteActor(legacy.origin), payload: migrated }
      },
    },
    {
      type: "memory.written",
      fromVersion: 2,
      rebuild: (payload) => {
        const legacy = Schema.decodeUnknownSync(MemoryWrittenV2PayloadSchema, { onExcessProperty: "error" })(payload)
        const { mutationId, ...kept } = legacy
        const migrated: MemoryWrittenFact["payload"] = { ...kept, identity: adoptedIdentity(mutationId), changes: UNRECORDED_CHANGES }
        return { version: 4, actor: memoryWriteActor(legacy.origin), payload: migrated }
      },
    },
    {
      type: "memory.written",
      fromVersion: 3,
      rebuild: (payload) => {
        const legacy = Schema.decodeUnknownSync(MemoryWrittenV3PayloadSchema, { onExcessProperty: "error" })(payload)
        const migrated: MemoryWrittenFact["payload"] = { ...legacy, changes: UNRECORDED_CHANGES }
        return { version: 4, actor: memoryWriteActor(legacy.origin), payload: migrated }
      },
    },
  ])
}
