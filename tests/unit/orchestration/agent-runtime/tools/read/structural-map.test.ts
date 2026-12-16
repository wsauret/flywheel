import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { temporaryDirectories } from "../../../../../helpers/directories.js";
import { generateFileMap, formatFileMap, lookupSymbol } from "../../../../../../src/orchestration/agent-runtime/tools/read/structural-map.js";
import type { FileMap } from "../../../../../../src/orchestration/agent-runtime/tools/read/structural-map.js";

describe("structural-map", () => {
  const tempDir = temporaryDirectories();

  const TS_SOURCE = `
function standalone(x: number): number {
  return x * 2;
}

export function greet(name: string): string {
  return \`Hello, \${name}\`;
}

export class Calculator {
  add(a: number, b: number): number {
    return a + b;
  }
  subtract(a: number, b: number): number {
    return a - b;
  }
}

interface Config {
  debug: boolean;
  port: number;
}

type Status = "active" | "inactive";

const DEFAULT_PORT = 3000;

enum Color {
  Red,
  Green,
  Blue,
}
`.trimStart();

  it("parses caller-owned TSX text rather than the disk version", async () => {
    const filePath = join(tempDir("structural-map-"), "test.tsx");
    writeFileSync(filePath, "export function diskValue() {}\n");
    const text = `
export function Greeting(props: { name: string }) {
  return <text>Hello {props.name}</text>;
}

export class ViewModel {
  render() {
    return <box />;
  }
}
`.trimStart();
    const map = await generateFileMap({ path: filePath, text });

    expect(map?.symbols.map((symbol) => symbol.name)).toEqual(["Greeting", "ViewModel"]);
    expect(map?.symbols[1]?.children?.map((symbol) => symbol.name)).toEqual(["render"]);
  });

  it("returns null for unsupported extensions", async () => {
    expect(await generateFileMap({ path: "test.go", text: "package main" })).toBeNull();
  });

  it.each([".py", ".pyi"])("maps Python definitions, decorators, and module assignments in %s", async (extension) => {
    const text = [
      "LIMIT: int = 5",
      "obj.value = 3",
      "left, right = (1, 2)",
      "@decorate('Card')",
      "class Card:",
      "    local = 1",
      "    @staticmethod",
      "    async def _split(value):",
      "        return value",
      "    def _parse_value(self):",
      "        return LIMIT",
      "",
      "@decorate('plain')",
      "def plain():",
      "    hidden = 1",
      "    return hidden",
    ].join("\n");
    const map = await generateFileMap({ path: `card${extension}`, text });
    expect(map?.language).toBe("Python");
    expect(map?.symbols).toEqual([
      { name: "LIMIT", kind: "const", startLine: 1, endLine: 1 },
      {
        name: "Card", kind: "class", startLine: 4, endLine: 11,
        children: [
          { name: "_split", kind: "method", startLine: 7, endLine: 9 },
          { name: "_parse_value", kind: "method", startLine: 10, endLine: 11 },
        ],
      },
      { name: "plain", kind: "function", startLine: 13, endLine: 16 },
    ]);
  });

  it("formats TypeScript symbols with methods indented under their class", async () => {
    const map = await generateFileMap({ path: "test.ts", text: TS_SOURCE });
    const output = formatFileMap(map!, "test.ts");
    expect(output).toContain("--- Structural Map (test.ts,");
    expect(output).toContain("function standalone:");
    expect(output).toContain("function greet:");
    expect(output).toContain("class Calculator:");
    expect(output).toContain("  method add:");
    expect(output).toContain("  method subtract:");
    expect(output).toContain("interface Config:");
    expect(output).toContain("type Status:");
    expect(output).toContain("const DEFAULT_PORT:");
    expect(output).toContain("enum Color:");
  });

  describe("lookupSymbol", () => {
    const map: FileMap = {
      totalLines: 3,
      language: "TypeScript",
      symbols: [
        { name: "createSession", kind: "function", startLine: 1, endLine: 1 },
        { name: "createManager", kind: "function", startLine: 2, endLine: 2 },
        { name: "Config", kind: "interface", startLine: 3, endLine: 3 },
      ],
    };

    it("matches a name without regard to case", () => {
      expect(lookupSymbol(map, "config")).toMatchObject({ type: "found", symbol: { name: "Config" } });
    });

    it("resolves a unique prefix and lists both candidates for a shared prefix", () => {
      expect(lookupSymbol(map, "createS")).toMatchObject({ type: "found", symbol: { name: "createSession" } });
      expect(lookupSymbol(map, "create")).toMatchObject({
        type: "ambiguous", candidates: [{ name: "createSession" }, { name: "createManager" }],
      });
    });
  });
});
