import { describe, expect, test } from "bun:test";
import { assertCoverageSources, coverageDecision, coverageReportSchema, coverageSummary, compareLines, mergeLcov } from "../../../scripts/coverage-lines.js";

const root = "/repo";

function report(covered = 100) {
  return coverageReportSchema.parse({
    version: 1, kind: "baseline", bunVersion: "1.4", lane: "unit",
    sources: { "src/one.ts": "hash" },
    lines: { "src/one.ts": Object.fromEntries(Array.from({ length: 100 }, (_, i) => [i + 1, i < covered])) },
    unmeasured: [], incompleteScopes: [], tests: { passed: 1, failed: 0 }, failed: false,
  });
}

describe("measured production lines", () => {
  test("unions shard hits by path and line, retaining runner tooling but excluding tests and fixtures", () => {
    const lines = mergeLcov([
      "SF:/repo/src/one.ts\nDA:3,0\nDA:4,1\nend_of_record\nSF:/repo/src/one.test.ts\nDA:3,1\nend_of_record",
      "SF:/repo/src/one.ts\nDA:3,2\nDA:4,0\nend_of_record",
      "SF:scripts/test-temp-guard.ts\nDA:1,1\nend_of_record\nSF:scripts/test-parallel.ts\nDA:1,1\nend_of_record",
      "SF:webview/src/app/toolbar/composer-status-fixture.ts\nDA:1,1\nend_of_record\nSF:/repo/tests/unit/a.ts\nDA:1,1\nend_of_record",
    ], root);
    expect(lines).toEqual({ "src/one.ts": { 3: true, 4: true }, "scripts/test-parallel.ts": { 1: true } });
  });

  test("keeps frozen baseline lines when a candidate no longer loads a file", () => {
    const baseline = { "src/one.ts": { 3: true, 4: false }, "src/two.ts": { 2: true } };
    const result = compareLines(baseline, { "src/one.ts": { 3: true } });
    expect(result.baselinePercent).toBeCloseTo(66.6667, 3);
    expect(result.candidatePercent).toBeCloseTo(33.3333, 3);
    expect(result.lossPoints).toBeCloseTo(33.3333, 3);
    expect(result.missing).toEqual({ "src/one.ts": [4], "src/two.ts": [2] });
  });

  test("allows exactly two points but fails greater loss in the report decision", () => {
    const baseline = report();
    expect(coverageDecision({ ...report(98), kind: "candidate" }, baseline).failed).toBe(false);
    expect(coverageDecision({ ...report(97), kind: "candidate" }, baseline).failed).toBe(true);
  });

  test("never passes failed baseline, candidate, tests, or incomplete scopes", () => {
    const baseline = report();
    const candidate = { ...baseline, kind: "candidate" } as const;
    expect(coverageDecision(candidate, { ...baseline, failed: true }).failed).toBe(true);
    expect(coverageDecision({ ...candidate, failed: true }, baseline).failed).toBe(true);
    expect(coverageDecision({ ...candidate, tests: { passed: 1, failed: 1 } }, baseline).failed).toBe(true);
    expect(coverageDecision({ ...candidate, incompleteScopes: ["unit"] }, baseline).failed).toBe(true);
  });

  test("rejects candidate baselines and mismatched source, lane, or Bun", () => {
    const baseline = report();
    const candidate = { ...baseline, kind: "candidate" } as const;
    expect(() => coverageDecision(candidate, candidate)).toThrow("baseline report");
    expect(() => coverageDecision({ ...candidate, sources: { "src/one.ts": "changed" } }, baseline)).toThrow("source");
    expect(() => coverageDecision({ ...candidate, lane: "integration" }, baseline)).toThrow("lane");
    expect(() => coverageDecision({ ...candidate, bunVersion: "other" }, baseline)).toThrow("Bun");
  });

  test("rejects source edits, additions, and removals at settlement without depending on key order", () => {
    expect(() => assertCoverageSources({ a: "1" }, { a: "2" })).toThrow("manifest changed");
    expect(() => assertCoverageSources({ a: "1" }, { a: "1", b: "2" })).toThrow("manifest changed");
    expect(() => assertCoverageSources({ a: "1" }, {})).toThrow("manifest changed");
    expect(() => assertCoverageSources({ a: "1", b: "2" }, { b: "2", a: "1" })).not.toThrow();
  });

  test("streams chunked summaries using the lane's aggregation and ignores long diagnostic lines", () => {
    const unit = coverageSummary("unit");
    unit.push("2 pass\n1 fail\n" + "x".repeat(300));
    // oxlint-disable-next-line unicorn/prefer-single-call -- the summary takes one stream chunk per call, so each call is one chunk boundary
    unit.push("12 pass\n123 pa");
    // oxlint-disable-next-line unicorn/prefer-single-call -- the summary takes one stream chunk per call, so each call is one chunk boundary
    unit.push("ss\n0 fail");
    expect(unit.finish()).toEqual({ passed: 123, failed: 0 });
    const integration = coverageSummary("integration");
    integration.push("1200 pass\n1 fail\n");
    // oxlint-disable-next-line unicorn/prefer-single-call -- the summary takes one stream chunk per call, so each call is one chunk boundary
    integration.push("25 pass\n0 fail\n");
    expect(integration.finish()).toEqual({ passed: 1225, failed: 1 });
  });
});
