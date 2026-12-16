import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkDoc, checkDocs, checkRequiredStatements } from "../../../scripts/check-doc-coherence.js";
import { temporaryDirectories } from "../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

function tmpRepo(): string {
  const root = temporaryDirectory("flywheel-doc-coherence-");
  mkdirSync(join(root, "src", "orchestration", "session"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "package.json"), "{}\n");
  return root;
}

describe("check-doc-coherence", () => {
  it("reports a wrong-cased entrypoint instead of relying on a case-insensitive filesystem", () => {
    const root = tmpRepo();
    writeFileSync(join(root, "AGENTS.md"), "Current instructions.\n");
    const violations = checkDocs(root, ["agents.md"]);
    expect(violations).toHaveLength(1);
    expect(violations[0]!.reason).toContain("document does not exist with this exact path");
  });

  it("reports a missing required architectural statement", () => {
    const root = tmpRepo();
    writeFileSync(join(root, "AGENTS.md"), "Stale instructions.\n");
    const violations = checkRequiredStatements(root, [
      { doc: "AGENTS.md", statement: "Rendered history is derived." },
    ]);
    expect(violations).toEqual([{
      doc: "AGENTS.md",
      ref: "Rendered history is derived.",
      reason: "required architectural statement is missing",
    }]);
  });

  it("reports a missing path once among root files, shorthand paths and symbol calls", () => {
    const root = tmpRepo();
    writeFileSync(join(root, "src", "orchestration", "session", "pid-lock.ts"), "export const lock = 1\n");
    writeFileSync(join(root, "AGENTS.md"), [
      "See `package.json` and `session/pid-lock.ts`.",
      "Call `invokePooled()` in `workflows/shared/invoke-pooled.ts`.",
      "See `workflows/shared/invoke-pooled.ts` again.",
    ].join("\n"));
    expect(checkDoc(root, "AGENTS.md")).toEqual([{
      doc: "AGENTS.md",
      ref: "workflows/shared/invoke-pooled.ts",
      reason: "no file matches this reference under src/ or docs/",
    }]);
  });

  it("checks single lines and range ends against the last line of the cited file", () => {
    const root = tmpRepo();
    writeFileSync(join(root, "src", "small.ts"), "const x = 1\nconst y = 2");
    writeFileSync(join(root, "AGENTS.md"), "See `small.ts:2`, `small.ts:1-2`, `small.ts:3` and `small.ts:1-3`.\n");
    expect(checkDoc(root, "AGENTS.md").map(({ ref, reason }) => [ref, reason])).toEqual([
      ["`small.ts:3`", expect.stringContaining("cites line 3")],
      ["`small.ts:1-3`", expect.stringContaining("cites line 3")],
    ]);
  });
});
