import { describe, expect, test } from "bun:test";
import { compatibilityProblems, parseReleases } from "../../../scripts/check-compatibility.js";

// Text order puts v0.1.10 before v0.1.9, and only version order finds the release after v0.1.9.
const RELEASES = parseReleases("v0.1.10 2027-01-31\nv0.1.3 2026-11-02\nv0.1.4 2026-11-23\nv0.1.9 2027-01-05\nvscode-v0.0.3 2026-11-02\n");

describe("compatibility code whose month is over", () => {
  test("only an extension release starts the month for an extension message", () => {
    const files = [{ path: "host.ts", text: "// Compatibility: last written by vscode-v0.0.3." }];
    const today = Temporal.PlainDate.from("2027-01-25");
    expect(compatibilityProblems(files, RELEASES, today)).toEqual([]);
    const releases = parseReleases("vscode-v0.0.3 2026-11-02\nv0.1.7 2026-12-15\nvscode-v0.0.4 2026-12-25\n");
    expect(compatibilityProblems(files, releases, today)).toEqual([
      "host.ts:1: vscode-v0.0.4 started its month on 2026-12-25, and the month ended on 2027-01-25",
    ]);
    expect(compatibilityProblems([{ path: "cli.ts", text: "// Compatibility: last written by v0.1.7." }], releases, today)).toEqual([]);
  });

  test.each([
    { name: "no later release: the month has not started", comment: "// Compatibility: last written by v0.1.10.", today: "2030-01-01", problems: [] },
    { name: "the last day of the month", comment: "// Compatibility: last written by v0.1.3.", today: "2026-12-22", problems: [] },
    { name: "one month after the next release", comment: " * Old rows. Compatibility: last written by v0.1.3. */", today: "2026-12-23", problems: ["src/reader.ts:2: v0.1.4 started its month on 2026-11-23, and the month ended on 2026-12-23"] },
    { name: "a month that ends in a shorter month", comment: "<!-- Compatibility: last written by v0.1.9. -->", today: "2027-02-28", problems: ["src/reader.ts:2: v0.1.10 started its month on 2027-01-31, and the month ended on 2027-02-28"] },
    { name: "a version that is not a release", comment: "// Compatibility: last written by v0.1.5.", today: "2026-12-22", problems: ["src/reader.ts:2: v0.1.5 is not a release"] },
    { name: "a marker that names no version", comment: "// Compatibility: last written by the old build.", today: "2026-12-22", problems: ["src/reader.ts:2: the marker names no release"] },
    { name: "text without a marker", comment: "// Compatibility with v0.1.3 is gone.", today: "2030-01-01", problems: [] },
  ])("$name", ({ comment, today, problems }) => {
    expect(compatibilityProblems([{ path: "src/reader.ts", text: `const a = 1;\n${comment}\nconst b = 2;\n` }], RELEASES, Temporal.PlainDate.from(today))).toEqual(problems);
  });
});
