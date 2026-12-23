import { describe, expect, test } from "bun:test";
import { compatibilityProblems, parseReleases, removalDateProblems } from "../../../scripts/check-compatibility.js";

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

describe("removal dates in comments", () => {
  const found = (text: string, path = "src/reader.ts") => removalDateProblems([{ path, text }]).map((problem) => problem.split(": ")[0]);

  test("names the date and the marker to use instead", () => {
    expect(removalDateProblems([{ path: "src/reader.ts", text: "const a = 1;\n// Remove after 2027-05-29. The old row.\n" }])).toEqual([
      "src/reader.ts:2: the comment states the removal date 2027-05-29. Name the last release that wrote the old form instead, as in `Compatibility: last written by v0.1.7.` A date that is only history follows `before` or `since`.",
    ]);
  });

  test.each([
    { name: "a date that is long over", text: "// Remove after 2020-01-01.", lines: ["src/reader.ts:1"] },
    { name: "a month", text: "// Remove no earlier than 2027-04.", lines: ["src/reader.ts:1"] },
    { name: "a comment that breaks the line before the date", text: "/** Reads the old row.\n *  Remove after\n *  2027-05-25, with its caller. */", lines: ["src/reader.ts:2"] },
    { name: "line comments that break the line before the date", text: "  // The inline form is read until\n  // 2027-06-01.", lines: ["src/reader.ts:1"] },
    { name: "a comment after code", text: "const a = 1; // goes after 2027-05-25", lines: ["src/reader.ts:1"] },
    { name: "a style comment without a star on each line", text: "/* The old size.\n   Remove after 2027-05-25. */", lines: ["src/reader.ts:2"] },
    { name: "two dates in one comment", text: "// Remove the first after 2027-05-25, and the second after 2027-06-25.", lines: ["src/reader.ts:1", "src/reader.ts:1"] },
    { name: "a date that is only history", text: "// Builds before 2026-10-26 wrote it, and none has since 2026-11-01.", lines: [] },
    { name: "a marker", text: "// Compatibility: last written by v0.1.7.", lines: [] },
    { name: "text outside a comment", text: "/* Dates. */ const hint = \"after 2027-05-25\";", lines: [] },
  ])("$name", ({ text, lines }) => {
    expect(found(text)).toEqual([...lines]);
  });

  test("reads the architecture document as one comment", () => {
    expect(found("Remove this conversion after 2027-04-16.", "docs/architecture.md")).toEqual(["docs/architecture.md:1"]);
  });
});
