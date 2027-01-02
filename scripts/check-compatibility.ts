/** Fails a release while the source still holds compatibility code whose month is over (ARCH-BOUNDARIES-005), and fails
 *  lint when a comment states a removal date of its own.
 *
 *  Code that reads an old shape carries the comment `Compatibility: last written by v0.1.7.`, which names the last
 *  release that wrote that shape. The first release after it is the first that no longer writes the shape, and the
 *  code is removed one calendar month after that release. The extension had its own tags up to `vscode-v0.0.4`, which
 *  was built from the v0.1.7 source, and its releases are Flywheel releases since. A marker that names `vscode-v0.0.3`
 *  therefore starts its month at `vscode-v0.0.4`. Every later marker names a `v` tag, also for an extension shape.
 *
 *  `bun run release` and `bun run readiness` check the months. `bun run lint` runs only `--removal-dates`, which reads
 *  the words and never the day, because the passing of a day must never break ordinary work. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { compareSemanticVersions, parseSemanticVersion, type SemanticVersion } from "./release-version.js";

const ROOT = join(import.meta.dir, "..");
const MARKER = "Compatibility: last written by";
const MARKERS = new RegExp(`${MARKER}(?: ((?:vscode-)?v\\d+\\.\\d+\\.\\d+)\\.)?`, "g");

/** Production source. This file only describes the marker. */
const SOURCES = ["src", "webview", "vscode", "relay", "scripts", ":(exclude,glob)**/*.test.*", ":(exclude,glob)**/test/**", ":(exclude)scripts/check-compatibility.ts"];

/** The words that make a date the end of something, also when a comment breaks the line before the date. */
const REMOVAL_DATE = /\b(?:after|until|earlier than)[\s*/]+(\d{4}-\d{2}(?:-\d{2})?)\b/gi;
/** The living document that describes production code. All of it counts as a comment. */
const ARCHITECTURE = "docs/architecture.md";

interface SourceFile {
  readonly path: string;
  readonly text: string;
}

interface Release {
  readonly prefix: string;
  readonly version: SemanticVersion;
  readonly released: Temporal.PlainDate;
}

/** CLI and extension releases in version order, from lines of a tag and its day. */
export function parseReleases(tags: string): readonly Release[] {
  return tags.trim().split("\n").flatMap((line) => {
    const [tag = "", day = ""] = line.split(" ");
    const prefix = tag.startsWith("vscode-v") ? "vscode-" : "";
    const version = parseSemanticVersion(tag.slice(prefix.length));
    return version === undefined ? [] : [{ prefix, version, released: Temporal.PlainDate.from(day) }];
  }).sort((a, b) => compareSemanticVersions(a.version, b.version));
}

/** One line for each marker in `files` whose month is over on `today`, or that names no release. */
export function compatibilityProblems(files: readonly SourceFile[], releases: readonly Release[], today: Temporal.PlainDate): readonly string[] {
  const problem = (tag: string | undefined): string | undefined => {
    if (tag === undefined) return "the marker names no release";
    const last = releases.find(({ prefix, version }) => `${prefix}v${version.canonical}` === tag);
    if (last === undefined) return `${tag} is not a release`;
    const next = releases.find(({ prefix, version }) => prefix === last.prefix && compareSemanticVersions(version, last.version) > 0);
    if (next === undefined) return undefined;
    const end = next.released.add({ months: 1 });
    return Temporal.PlainDate.compare(today, end) < 0 ? undefined : `${next.prefix}v${next.version.canonical} started its month on ${next.released}, and the month ended on ${end}`;
  };
  return files.flatMap(({ path, text }) => text.split("\n").flatMap((line, index) => [...line.matchAll(MARKERS)].flatMap(([, tag]) => {
    const found = problem(tag);
    return found === undefined ? [] : [`${path}:${index + 1}: ${found}`];
  })));
}

/** One line for each removal date that a comment in `files` states. */
export function removalDateProblems(files: readonly SourceFile[]): readonly string[] {
  return files.flatMap(({ path, text }) => [...text.matchAll(REMOVAL_DATE)].flatMap(({ index, 1: date }) =>
    path === ARCHITECTURE || inComment(text, index)
      ? [`${path}:${text.slice(0, index).split("\n").length}: the comment states the removal date ${date}. Name the last release that wrote the old form instead, as in \`${MARKER} v0.1.7.\` A date that is only history follows \`before\` or \`since\`.`]
      : []));
}

function inComment(text: string, index: number): boolean {
  return text.lastIndexOf("/*", index) > text.lastIndexOf("*/", index)
    || /\/\/|<!--|^\s*#/.test(text.slice(text.lastIndexOf("\n", index) + 1, index));
}

function git(...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], { cwd: ROOT, stdout: "pipe", stderr: "pipe", windowsHide: true });
  // `git grep` exits 1 when no file matches.
  if (result.exitCode !== 0 && !(args[0] === "grep" && result.exitCode === 1)) throw new Error(`git ${args[0]} failed: ${result.stderr.toString().trim()}`);
  return result.stdout.toString();
}

function sourceFiles(...search: string[]): readonly SourceFile[] {
  return git("grep", "-z", "-l", "-I", ...search).split("\0").filter((path) => path !== "").map((path) => ({ path, text: readFileSync(join(ROOT, path), "utf8") }));
}

function report(problems: readonly string[], success: string): void {
  for (const problem of problems) console.error(`compatibility: ${problem}`);
  if (problems.length > 0) process.exit(1);
  console.log(`compatibility: ${success}`);
}

if (import.meta.main && process.argv.includes("--removal-dates")) {
  report(removalDateProblems(sourceFiles("-E", "[0-9]{4}-[0-9]{2}", "--", ...SOURCES, ARCHITECTURE)), "no comment states a removal date");
} else if (import.meta.main) {
  // Every tag up to v0.1.3 points to one later commit, so its day is wrong. No marker names a release before v0.1.3,
  // and only the day of the release after the named one counts.
  const releases = parseReleases(git("for-each-ref", "--format=%(refname:short) %(creatordate:short)", "refs/tags/v*"));
  const files = sourceFiles("-F", MARKER, "--", ...SOURCES);
  report(compatibilityProblems(files, releases, Temporal.Now.plainDateISO()), `no month is over in ${files.length} files with a marker`);
}
