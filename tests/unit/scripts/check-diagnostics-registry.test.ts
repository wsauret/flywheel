import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { findDiagnosticsRegistryProblems } from "../../../scripts/check-diagnostics-registry.js";
import { temporaryDirectories } from "../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

type Computed = Parameters<typeof findDiagnosticsRegistryProblems>[2];

/** Each problem on one line, so an assertion reads as the sentence a person sees. */
async function problems(files: { readonly [relPath: string]: string }, registered: readonly string[], computed: Computed = new Map()): Promise<string[]> {
  const root = temporaryDirectory("flywheel-diagnostics-registry-");
  for (const [relPath, content] of Object.entries(files)) {
    const file = join(root, relPath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  const report = await findDiagnosticsRegistryProblems(root, registered, computed);
  return report.problems.map((problem) => problem.trim().replace(/\s+/g, " "));
}

describe("check-diagnostics-registry", () => {
  it("finds a literal type in any source file and wherever it stands in the record", async () => {
    const files = {
      "src/infra/a.ts": 'DebugLog.record({ type: "gizmo.first", payload: { type: "not.a.record" } })\n',
      "src/tui/deep/b.tsx": 'const row = <text />\nDebugLog.record({\n  ...(id ? { sessionId: id } : {}),\n  type: "gizmo.second",\n})\n',
      "src/infra/c.ts": '// DebugLog.record({ type: "gizmo.comment" })\nexport const text = "DebugLog.record"\n',
    };
    expect(await problems(files, ["gizmo.first", "gizmo.second"])).toEqual([]);
    expect(await problems(files, ["gizmo.first"])).toEqual([
      "gizmo.second written by src/tui/deep/b.tsx:2 but absent from src/infra/diagnostics/diagnostics-registry.ts, so the sink keeps it at DEBUG.",
    ]);
  });

  it("refuses a registered type that nothing writes", async () => {
    expect(await problems({ "src/infra/a.ts": "" }, ["gizmo.gone"])).toEqual([
      "gizmo.gone declared in src/infra/diagnostics/diagnostics-registry.ts but no producer writes it. Remove the entry so the table stays an account of the real stream.",
    ]);
  });

  it("refuses each record whose type it cannot read in a file that declares none", async () => {
    const found = await problems({
      "src/infra/a.ts": "DebugLog.record({ type })\nDebugLog.record({ type: on ? \"gizmo.on\" : \"gizmo.off\" })\nDebugLog.record(input)\nemit(DebugLog.record)\n",
    }, []);
    expect(found.map((problem) => problem.split(" ")[0])).toEqual(["src/infra/a.ts:1", "src/infra/a.ts:2", "src/infra/a.ts:3", "src/infra/a.ts:4"]);
    expect(found[0]).toContain("state the types that the file writes in COMPUTED_PRODUCERS in scripts/check-diagnostics-registry.ts");
  });

  it("holds a computed producer's stated types to the registry", async () => {
    const files = {
      "src/infra/listed.ts": "DebugLog.record({ type: prefix + kind })\n",
      "src/infra/matched.ts": 'const write = (type: string) => DebugLog.record({ type })\nwrite("gizmo.held")\n',
    };
    const computed: Computed = new Map<string, readonly string[] | RegExp>([
      ["src/infra/listed.ts", ["gizmo.on"]],
      ["src/infra/matched.ts", /"(gizmo\.[a-z]+)"/g],
    ]);
    expect(await problems(files, ["gizmo.on", "gizmo.held"], computed)).toEqual([]);
    expect(await problems(files, ["gizmo.on"], computed)).toEqual([
      "gizmo.held written by src/infra/matched.ts but absent from src/infra/diagnostics/diagnostics-registry.ts, so the sink keeps it at DEBUG.",
    ]);
  });

  it("refuses a declaration whose file no longer computes a type", async () => {
    const files = { "src/infra/a.ts": 'DebugLog.record({ type: "gizmo.first" })\n' };
    expect(await problems(files, ["gizmo.first"], new Map([["src/infra/a.ts", ["gizmo.first"]]]))).toEqual([
      "src/infra/a.ts is declared in COMPUTED_PRODUCERS in scripts/check-diagnostics-registry.ts but computes no record type. Remove the entry.",
    ]);
  });
});
