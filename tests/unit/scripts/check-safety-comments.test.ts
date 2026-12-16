import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { findUnsafeCasts } from "../../../scripts/check-safety-comments.js";

const tempFiles: string[] = [];

afterEach(() => {
  for (const file of tempFiles.splice(0)) fs.rmSync(file, { force: true });
});

async function check(source: string, extension = ".ts"): Promise<{ kind: string; line: number }[]> {
  const file = path.join(os.tmpdir(), `flywheel-safety-${crypto.randomUUID()}${extension}`);
  fs.writeFileSync(file, source);
  tempFiles.push(file);
  return (await findUnsafeCasts(file)).map(({ kind, line }) => ({ kind, line }));
}

describe("check-safety-comments", () => {
  it("flags only unguarded assertions, respecting leading and trailing SAFETY comments", async () => {
    expect(await check([
      "const a = value as Value;",
      "const b = value!;",
      "const c = <Value>value;",
      "const allowedA = value as const;",
      "const allowedB = value satisfies Value;",
      "const allowedC = !value;",
      "const allowedD = value != other;",
      "// SAFETY: boundary validation proves the shape.",
      "const guarded = value as Value;",
      "",
      "const checked = value!; // SAFETY: collection length was checked.",
      "",
      "// SAFETY: discriminant narrows the nested expression.",
      "const nested = wrap(value as Value);",
    ].join("\n"))).toEqual([
      { kind: "as", line: 1 },
      { kind: "non-null", line: 2 },
      { kind: "angle-cast", line: 3 },
    ]);
  });

  it("parses assertions inside TSX without confusing JSX", async () => {
    expect(await check([
      "const view = <box>{value as Value}</box>;",
      "// SAFETY: the ref callback receives a TextRenderable.",
      "const safe = <text ref={(node) => use(node as TextRenderable)} />;",
    ].join("\n"), ".tsx")).toEqual([{ kind: "as", line: 1 }]);
  });
});
