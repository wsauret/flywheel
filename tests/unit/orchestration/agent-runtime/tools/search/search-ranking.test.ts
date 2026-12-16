import { describe, expect, it } from "bun:test";

import type { GrepMatch } from "../../../../../../src/orchestration/agent-runtime/tools/files/ripgrep.js";
import {
  isDefinitionLine,
  pathWeight,
  rankMatches,
  tierForMatch,
} from "../../../../../../src/orchestration/agent-runtime/tools/search/search-ranking.js";

function match(path: string, line: string): GrepMatch {
  return { path, lineNumber: 1, line };
}

describe("isDefinitionLine", () => {
  it("matches definition lines across languages", () => {
    expect(isDefinitionLine("pub fn foo() {}")).toBe(true);
    expect(isDefinitionLine("export default class X {}")).toBe(true);
    expect(isDefinitionLine("async function y() {}")).toBe(true);
    expect(isDefinitionLine("pub(crate) struct S {}")).toBe(true);
    expect(isDefinitionLine("interface I {}")).toBe(true);
    expect(isDefinitionLine("def thing():")).toBe(true);
    expect(isDefinitionLine("type T = number")).toBe(true);
    expect(isDefinitionLine("impl Foo {}")).toBe(true);
  });

  it("rejects non-definition lines and respects word boundaries", () => {
    expect(isDefinitionLine("let x = foo()")).toBe(false);
    expect(isDefinitionLine("// fn comment")).toBe(false);
    expect(isDefinitionLine("funcy()")).toBe(false);
    expect(isDefinitionLine("myStruct.field")).toBe(false);
  });
});

describe("tierForMatch", () => {
  const tier = (line: string) => tierForMatch(match("src/a.ts", line));

  it("ranks import and use lines below usages", () => {
    expect(tier("import x")).toBe(2);
    expect(tier('from "y"')).toBe(2);
    expect(tier("use a::b")).toBe(2);
    expect(tier("require('z')")).toBe(2);
    expect(tier("require ('z')")).toBe(2);
    expect(tier("#include <h>")).toBe(2);
    expect(tier("#  include \"h\"")).toBe(2);
  });

  it("ranks import look-alikes as usages", () => {
    expect(tier("important = 1")).toBe(1);
    expect(tier("from = 3")).toBe(1);
    expect(tier("using()")).toBe(1);
  });
});

describe("pathWeight", () => {
  it("weights source before test and test before vendor, by segment", () => {
    const [source, test, vendor] = [0, 1, 2];
    expect(pathWeight("node_modules/x.js", false)).toBe(vendor);
    expect(pathWeight("dist/a.js", false)).toBe(vendor);
    expect(pathWeight("lib/foo.min.js", false)).toBe(vendor);
    expect(pathWeight("tests/foo.test.ts", false)).toBe(test);
    expect(pathWeight("__fixtures__/x.ts", false)).toBe(test);
    expect(pathWeight("src/app.ts", false)).toBe(source);
    // Segment match, not substring: "testing-utils" must not be a test.
    expect(pathWeight("src/testing-utils.ts", false)).toBe(source);
  });
});

describe("rankMatches", () => {
  function fixture(): GrepMatch[] {
    return [
      match("src/a.ts", "import { target } from './x'"),
      match("src/a.ts", "target()"),
      match("src/a.ts", "export function target() {}"),
    ];
  }

  it("orders definition, usage, import and keeps the import visible", () => {
    const input = fixture();
    const snapshot = input.map((m) => ({ ...m }));
    const out = rankMatches(input, { rankingEnabled: true, preferTests: false });
    expect(input).toEqual(snapshot);
    expect(out.map((r) => r.tier)).toEqual([0, 1, 2]);
    expect(out[0]?.match).toBe(input[2]);
    expect(out[1]?.match).toBe(input[1]);
    expect(out[2]?.match).toBe(input[0]);
  });

  it("identity mode keeps input order but reports real isDefinition", () => {
    const input = fixture();
    const out = rankMatches(input, { rankingEnabled: false, preferTests: false });

    expect(out.map((r) => r.match)).toEqual(input);
    expect(out.map((r) => r.tier)).toEqual([1, 1, 1]);
    expect(out.map((r) => r.isDefinition)).toEqual([false, false, true]);
  });

  it("inverts path weight when preferTests is true", () => {
    const input: GrepMatch[] = [
      match("src/x.ts", "callTarget()"),
      match("tests/x.test.ts", "callTarget()"),
    ];
    const normal = rankMatches(input, { rankingEnabled: true, preferTests: false });
    const inverted = rankMatches(input, { rankingEnabled: true, preferTests: true });

    expect(normal[0]?.match.path).toBe("src/x.ts");
    expect(inverted[0]?.match.path).toBe("tests/x.test.ts");
  });
});
