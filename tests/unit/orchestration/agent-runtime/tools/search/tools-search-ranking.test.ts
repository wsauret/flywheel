import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

import type { GrepMatch, GrepResult } from "../../../../../../src/orchestration/agent-runtime/tools/files/ripgrep.js";
import { canonicalMutationPath } from "../../../../../../src/infra/process/locks/file-mutation-queue.js";
import { FileReadLedger } from "../../../../../../src/orchestration/agent-runtime/tools/files/file-read-ledger.js";
import { formatContentOutput, searchDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/search/search.js";
import type { RankOptions } from "../../../../../../src/orchestration/agent-runtime/tools/search/search-ranking.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";
import { makeContext } from "../_fixtures.js";

function asString(content: unknown): string {
  if (typeof content !== "string") throw new TypeError("expected string content");
  return content;
}

function grepResult(matches: GrepMatch[]): GrepResult {
  const files = new Set(matches.map((m) => m.path)).size;
  return {
    matches,
    totalMatches: matches.length,
    filesWithMatches: files,
    filesSearched: files,
    filesSkipped: 0,
    traversalIssues: 0,
  };
}

const RANK_ON: RankOptions = { rankingEnabled: true, preferTests: false };
const RANK_OFF: RankOptions = { rankingEnabled: false, preferTests: false };

describe("search ranking", () => {
  const tempDir = temporaryDirectories();

  it("records the lines that the output shows as seen at the caller's position", async () => {
    const executionCwd = tempDir("search-seen-");
    const bytes = Buffer.from("needle\nneedle\n");
    fs.writeFileSync(path.join(executionCwd, "a.ts"), bytes);
    const matches: GrepMatch[] = [1, 2].map((lineNumber) => ({ path: "a.ts", lineNumber, line: "needle" }));
    const readLedger = new FileReadLedger();
    await formatContentOutput(matches, grepResult(matches), makeContext({ executionCwd, readLedger }), 1, 0, RANK_OFF, 7);
    const canonical = canonicalMutationPath(path.join(executionCwd, "a.ts"));
    expect(readLedger.staleness(canonical, bytes, { start: 1, end: 1 })).toBeUndefined();
    expect(readLedger.staleness(canonical, bytes, { start: 2, end: 2 })).toEqual({ kind: "uncovered", lines: { start: 2, end: 2 } });
  });

  describe("ranking-on content output", () => {
    it("puts source before equal-tier test definitions without suppressing a demoted import", async () => {
      const matches: GrepMatch[] = [
        { path: "tests/x.test.ts", lineNumber: 1, line: "export function target() {}" },
        { path: "src/a.ts", lineNumber: 2, line: "import { target } from \"./x\"" },
        { path: "src/a.ts", lineNumber: 5, line: "export function target() {}" },
      ];
      const out = await formatContentOutput(matches, grepResult(matches), makeContext(), 200, 0, RANK_ON);
      const content = asString(out.content);
      expect(content).toBe('3 match(es) in 2 file(s)\n\n# src/a.ts\n*2|import { target } from "./x"\n*5|export function target() {}\n\n# tests/x.test.ts\n*1|export function target() {}');
    });

    it("trims content to the char budget and keeps trimmed matches in fullContent", async () => {
      const matches: GrepMatch[] = [];
      const big = "z".repeat(400);
      for (let i = 0; i < 9; i++) matches.push({ path: `src/f${i}.ts`, lineNumber: 1, line: `${big}-${i}` });
      const out = await formatContentOutput(matches, grepResult(matches), makeContext(), 200, 0, RANK_ON);
      const content = asString(out.content);
      expect(content).toContain("9 match(es) in 9 file(s); showing 6.");
      expect(content).toEndWith(`*1|${big}-5`);
      expect(content).not.toContain(`${big}-6`);
      expect(out.fullContent).toContain(`*1|${big}-8`);
    });

    it("ranks files before windowing so late source definitions reach page one", async () => {
      const matches: GrepMatch[] = [];
      for (let i = 0; i < 20; i++) {
        matches.push({ path: `src/f${i}.ts`, lineNumber: 1, line: "target()" });
      }
      matches.push({ path: "src/target.ts", lineNumber: 1, line: "export function target() {}" });

      const ranked = asString(
        (await formatContentOutput(matches, grepResult(matches), makeContext(), 200, 0, RANK_ON)).content,
      );
      const unranked = asString(
        (await formatContentOutput(matches, grepResult(matches), makeContext(), 200, 0, RANK_OFF)).content,
      );

      expect(ranked.split("\n\n")[1]).toBe("# src/target.ts\n*1|export function target() {}");
      expect(unranked).not.toContain("# src/target.ts");
    });

    it("ranks tests first only when prefer_tests is set", async () => {
      const executionCwd = tempDir("agent-tools-search-ranking-");
      for (const file of ["tests/x.test.ts", "src/x.ts"]) {
        fs.mkdirSync(path.join(executionCwd, path.dirname(file)));
        fs.writeFileSync(path.join(executionCwd, file), "target()\n");
      }
      const context = makeContext({ executionCwd });
      const normal = await searchDefinition.execute({ pattern: "target" }, context);
      const preferred = await searchDefinition.execute({ pattern: "target", prefer_tests: true }, context);
      expect(asString(normal.content)).toEndWith("\n\nsrc/x.ts\ntests/x.test.ts");
      expect(asString(preferred.content)).toEndWith("\n\ntests/x.test.ts\nsrc/x.ts");
    });
  });

  // The rankingEnabled:false content path (the benchmark-harness off-baseline)
  // must behave exactly as the old window/round-robin code did: no char-budget
  // trim. Searches never turn ranking off in matching_files mode.
  describe("ranking-off (flag) output", () => {
    it("does not char-cap content (no budget trim when ranking is off)", async () => {
      // One file so the whole set sits inside a single file-window group; with
      // ranking on this would trim near the 5000-char single-file budget, but
      // the unranked path must emit every selected match uncapped.
      const matches: GrepMatch[] = [];
      const big = "z".repeat(400);
      for (let i = 0; i < 30; i++) matches.push({ path: "src/f.ts", lineNumber: i + 1, line: `${big}-${i}` });

      const off = asString(
        (await formatContentOutput(matches, grepResult(matches), makeContext(), 200, 0, RANK_OFF)).content,
      );
      const on = asString(
        (await formatContentOutput(matches, grepResult(matches), makeContext(), 200, 0, RANK_ON)).content,
      );

      // The off path is bounded only by limit/round-robin (~30 * 400 chars),
      // far past any char budget; the on path is capped near the budget.
      expect(off.length).toBeGreaterThan(10000);
      expect(on.length).toBeLessThan(6000);
      // Every match survives the unranked path, including the tail the budget drops.
      expect(off).toContain(`*1|${big}-0`);
      expect(on).toContain(`*1|${big}-0`);
      expect(off).toContain(`${big}-29`);
      expect(on).not.toContain(`${big}-29`);
      // No budget drop occurred, so no "; showing" truncation note.
      expect(off).toContain("30 match(es) in 1 file(s)");
      expect(off).not.toContain("; showing");
    });
  });
});
