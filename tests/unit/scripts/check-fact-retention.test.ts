import { describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { findFactRetentionViolations, type FactRetentionRegistry } from "../../../scripts/check-fact-retention.js"
import { temporaryDirectories } from "../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()
const registry: FactRetentionRegistry = {
  retention: (type) => {
    if (type === "cache.retired") return { policy: "retired" }
    if (type === "cache.active") return { policy: "history" }
    return undefined
  },
  owner: () => "kernel",
  declaredTypes: () => ["cache.retired", "cache.active"],
  retiredTypes: () => ["cache.retired"],
  prunable: ["cache.retired"],
  prefixes: () => undefined,
}

describe("fact retention schema requirements", () => {
  test("only a retired prunable declaration may lack a schema", () => {
    const root = temporaryDirectory("fact-retention-")
    mkdirSync(join(root, "src"))
    expect(findFactRetentionViolations(root, registry).failures).toEqual([
      'stale declaration: "cache.active" is classified in src/infra/substrate/store/fact-retention-registry.ts but no defineFact/defineRuntimeFact schema defines it',
    ])
  })

  test("checks every schema's retention policy and prunes only declared retired families", () => {
    const root = temporaryDirectory("fact-retention-")
    mkdirSync(join(root, "src"))
    writeFileSync(join(root, "src", "facts.ts"), 'defineFact({ type: "cache.retired" })\ndefineFact({ type: "cache.active" })\ndefineFact({ type: "cache.undeclared" })')
    expect(findFactRetentionViolations(root, { ...registry, prunable: ["cache.active", "cache.unknown"] }).failures).toEqual([
      'undeclared fact family: "cache.undeclared" (src/facts.ts) has no retention policy in src/infra/substrate/store/fact-retention-registry.ts',
      '"cache.retired" is declared retired but is missing from RETIRED_FACT_TYPES (src/orchestration/session/persistence/storage/event-store-maintenance.ts)',
      '"cache.active" is in RETIRED_FACT_TYPES but the registry declares it "history"',
      '"cache.unknown" is in RETIRED_FACT_TYPES but has no retention declaration',
    ])
  })
})
