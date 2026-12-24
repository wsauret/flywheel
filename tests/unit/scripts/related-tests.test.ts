import { describe, expect, it } from "bun:test";
import { selectRelatedTests } from "../../../scripts/related-tests.js";

/** `[importer, target]` pairs. A third member marks a type-only import. */
function select(changed: readonly string[], edges: ReadonlyArray<readonly [string, string, "type"?]>, suite: readonly string[]) {
  return selectRelatedTests(
    changed,
    edges.map(([sourcePath, targetPath, kind]) => ({ sourcePath, targetPath, isTypeOnly: kind === "type" })),
    new Set(suite),
  );
}

describe("selectRelatedTests", () => {
  it("selects the closest tests of each changed file and leaves out the tests further up", () => {
    expect(select(
      ["src/tested.ts", "src/helper.ts"],
      [
        ["tests/tested.test.ts", "src/tested.ts"],
        ["src/app.ts", "src/tested.ts"],
        ["tests/app.test.ts", "src/app.ts"],
        // No test imports the helper, so the tests of its importer stand for it.
        ["src/owner.ts", "src/helper.ts"],
        ["tests/owner.test.ts", "src/owner.ts"],
      ],
      ["tests/tested.test.ts", "tests/app.test.ts", "tests/owner.test.ts"],
    )).toEqual({ tests: ["tests/owner.test.ts", "tests/tested.test.ts"], unreached: [] });
  });

  it("selects a changed test itself and the tests that import a changed test helper", () => {
    expect(select(
      ["tests/a.test.ts", "tests/helpers/h.ts"],
      [["tests/b.test.ts", "tests/helpers/h.ts"]],
      ["tests/a.test.ts", "tests/b.test.ts"],
    )).toEqual({ tests: ["tests/a.test.ts", "tests/b.test.ts"], unreached: [] });
  });

  it("reports a changed file that no suite test reaches, through an import cycle too", () => {
    expect(select(
      ["README.md", "src/x.ts"],
      [["src/y.ts", "src/x.ts"], ["src/x.ts", "src/y.ts"], ["tests/integration/x.test.ts", "src/x.ts"]],
      ["tests/unit/other.test.ts"],
    )).toEqual({ tests: [], unreached: ["README.md", "src/x.ts"] });
  });

  it("does not stop at a type-only import, which cannot change what a test observes", () => {
    expect(select(
      ["src/x.ts"],
      [["tests/types.test.ts", "src/x.ts", "type"], ["src/y.ts", "src/x.ts"], ["tests/y.test.ts", "src/y.ts"]],
      ["tests/types.test.ts", "tests/y.test.ts"],
    )).toEqual({ tests: ["tests/y.test.ts"], unreached: [] });
  });
});
