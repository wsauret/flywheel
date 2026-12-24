// The `lint:oxlint` step. It lints the files that changed against the merge base with origin/main
// and the files that import them directly. A rule that reads a second file, such as the import
// rules, reads a file that the linted file imports, so these are all the files whose findings the
// change can alter. It lints the whole tree when `--all` is given or when a changed file decides
// the result for every file.
//
// Usage: bun run lint:oxlint [--all]

import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { changedFiles } from "./changed-files.js";
import { scanSourceImports, type SourceImport } from "./source-imports.js";

const BASE = "origin/main";

/** Each config with the directories, files, and globs that it lints. */
const PASSES = [
  { config: "oxlint.config.ts", targets: ["src", "scripts", "bench/chat-ab/*.ts", "bench/search-benchmark.ts", "tests/unit", "tests/integration", "tests/release"] },
  { config: "oxlint-partial.jsonc", targets: ["bench", "tests/helpers", "tests/fixtures", "tests/e2e", "tests/preload.ts"] },
] as const;

/** The directories that hold every target above. */
const IMPORT_ROOTS = ["src", "scripts", "bench", "tests"] as const;

/** What decides the result for every file: the configs, the plugin sources that they load from this
 *  repository, the files that pin oxlint and its packages, and the targets above. */
const WHOLE_TREE_INPUTS = [...PASSES.map((pass) => pass.config), "scripts/oxlint-plugin-flywheel.js", "scripts/oxlint-plugin-flywheel", "scripts/oxlint-plugin-anti-slop", "scripts/lint-oxlint.ts", "package.json", "bun.lock"];

/** The extensions that oxlint 1.91 selects, from `oxlint --debug=files` on one file of each kind. */
const LINTED_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx", ".vue", ".svelte", ".astro"]);

/** Windows limits a command line to 32,767 characters, and the paths share it with the command. */
const MAX_PATH_CHARACTERS = 30_000;

export interface OxlintRun {
  readonly config: string;
  readonly paths: readonly string[];
}

export type OxlintChoice =
  | { readonly mode: "whole-tree"; readonly reason: string }
  /** A config that lints none of the files has no run. */
  | { readonly mode: "changed-files"; readonly runs: readonly OxlintRun[] };

/** Whether `path` is the target, is under it, or matches its glob. */
function covers(target: string, path: string): boolean {
  return new Bun.Glob(`${target}{,/**}`).match(path);
}

/** Chooses what to lint from the changed files and the imports of the repository: the changed
 *  files and each file that imports one of them directly. All paths are repository-relative and
 *  `/`-separated. */
export function chooseOxlintRuns(changedPaths: readonly string[], imports: ReadonlyArray<Pick<SourceImport, "sourcePath" | "targetPath">>): OxlintChoice {
  const input = changedPaths.find((path) => WHOLE_TREE_INPUTS.some((target) => covers(target, path)));
  if (input !== undefined) return { mode: "whole-tree", reason: `${input} changed` };
  const changed = new Set(changedPaths);
  const importers = imports.filter(({ targetPath }) => changed.has(targetPath)).map(({ sourcePath }) => sourcePath);
  const lintable = [...new Set([...changedPaths, ...importers])].sort().filter((path) => LINTED_EXTENSIONS.has(extname(path)));
  const runs = PASSES
    .map(({ config, targets }) => ({ config, paths: lintable.filter((path) => targets.some((target) => covers(target, path))) }))
    .filter((run) => run.paths.length > 0);
  if (runs.some((run) => run.paths.join(" ").length > MAX_PATH_CHARACTERS)) return { mode: "whole-tree", reason: "the changed files and their importers do not fit on one command line" };
  return { mode: "changed-files", runs };
}

function chooseFromGit(repoRoot: string): OxlintChoice {
  try {
    return chooseOxlintRuns(changedFiles(repoRoot, BASE).paths, scanSourceImports(repoRoot, IMPORT_ROOTS).imports);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { mode: "whole-tree", reason: `the changed files are unknown: ${message.replaceAll("\n", " ")}` };
  }
}

/** Every target of each config, with its globs expanded, because oxlint takes only paths. */
function wholeTreeRuns(repoRoot: string): OxlintRun[] {
  return PASSES.map(({ config, targets }) => ({
    config,
    paths: targets.flatMap((target) => target.includes("*") ? [...new Bun.Glob(target).scanSync({ cwd: repoRoot })] : [target]),
  }));
}

function main(): void {
  const args = Bun.argv.slice(2);
  const unknown = args.find((arg) => arg !== "--all");
  if (unknown !== undefined) {
    console.error(`lint-oxlint: unknown argument "${unknown}"; the only argument is --all`);
    process.exit(1);
  }
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));
  const choice: OxlintChoice = args.length > 0 ? { mode: "whole-tree", reason: "--all" } : chooseFromGit(repoRoot);
  const runs = choice.mode === "whole-tree" ? wholeTreeRuns(repoRoot) : choice.runs;
  if (choice.mode === "whole-tree") console.log(`lint-oxlint: linting the whole tree (${choice.reason}).`);
  else if (runs.length === 0) console.log(`lint-oxlint: no file to lint changed against ${BASE}.`);
  else console.log(`lint-oxlint: linting the files changed against ${BASE} and their importers: ${runs.map((run) => `${run.paths.length} with ${run.config}`).join(", ")}.`);

  let failed = false;
  for (const { config, paths } of runs) {
    const oxlint = Bun.spawnSync([
      process.execPath,
      join(repoRoot, "node_modules", "oxlint", "bin", "oxlint"),
      "--deny-warnings",
      "--config",
      config,
      // The configs ignore some files under their targets, so every named file can be an ignored one.
      ...(choice.mode === "changed-files" ? ["--no-error-on-unmatched-pattern"] : []),
      ...paths,
    ], {
      cwd: repoRoot,
      stdio: ["ignore", "inherit", "inherit"],
      env: { ...process.env, NAPI_RS_NATIVE_LIBRARY_PATH: "" },
      windowsHide: true,
    });
    if (oxlint.exitCode !== 0) failed = true;
  }
  process.exit(failed ? 1 : 0);
}

if (import.meta.main) main();
