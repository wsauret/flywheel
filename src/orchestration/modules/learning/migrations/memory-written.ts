import { Schema } from "effect"
import { memoryWriteActor } from "../../../../workflows/learning/memory/memory-fact-writers.js"
import type { MemoryWrittenFact } from "../../../../workflows/learning/memory/memory-facts.js"
import { LearningScopeSchema } from "../../../../infra/definitions/learning/learning-scope.js"
import { migrateFactVersions, type FactMigrationResult } from "../../../workspace-state/migrations/engine.js"

/** The pass id names the newest version it produces, so a pass that learned a
 *  new upgrade scans every fact again instead of trusting an older watermark. */
const MEMORY_WRITTEN_MIGRATION_ID = "memory-written-v4"

/** Version 3 recorded no change. */
const MemoryWrittenV3PayloadSchema = Schema.Struct({
  target: LearningScopeSchema,
  action: Schema.Literals(["add", "replace", "remove", "batch"]),
  origin: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("review"), reviewRunId: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("agent"), sessionId: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("user") }),
  ]),
  identity: Schema.Struct({ kind: Schema.Literal("recorded"), mutationId: Schema.String }),
  contentHash: Schema.String,
})

/** Adopt the explicit change record in version 3 `memory.written` facts before
 *  any strict reader opens the store. A version 3 write recorded neither its
 *  pre-state nor its entries, so it states that its changes are unrecorded.
 *  Compatibility: last written by v0.1.5. */
export function migrateMemoryWrittenFacts(dbFile: string): FactMigrationResult {
  return migrateFactVersions(dbFile, MEMORY_WRITTEN_MIGRATION_ID, [{
    type: "memory.written",
    fromVersion: 3,
    rebuild: (payload) => {
      const legacy = Schema.decodeUnknownSync(MemoryWrittenV3PayloadSchema, { onExcessProperty: "error" })(payload)
      const migrated: MemoryWrittenFact["payload"] = { ...legacy, changes: { kind: "unrecorded" } }
      return { version: 4, actor: memoryWriteActor(legacy.origin), payload: migrated }
    },
  }])
}
