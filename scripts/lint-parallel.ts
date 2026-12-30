import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { offloadGate } from "./offload.js";
import { enterValidationLane, sharedRunWorkers } from "./validation-lane.js";

// A URL keeps its own separators and its leading slash, so `pathname` reads
// `/C:/repo` on Windows and every `join` below it builds the invalid `\C:\repo`.
// `fileURLToPath` returns a native path on all platforms, and it decodes the
// percent-escapes that a directory name with spaces carries.
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
mkdirSync(join(repoRoot, "node_modules/.cache"), { recursive: true });

// `--all` goes to the linter step, which otherwise lints only the changed files.
// `--here` keeps a run on this machine that would go to the compute host.
const here = process.argv.includes("--here");
const args = process.argv.slice(2).filter((arg) => arg !== "--here");
const unknownArg = args.find((arg) => arg !== "--all");
if (unknownArg !== undefined) {
  process.stderr.write(`lint-parallel: unknown argument "${unknownArg}"; the arguments are --all and --here\n`);
  process.exit(1);
}

// Each step is declared as a `lint:*` script in package.json so its commands
// and dependencies stay visible to knip's dependency analysis.
const stepNames = ["tsc", "test-types", "bench-pins", "bench-tables", "model-catalog", "provider-model-literals", "oxlint", "knip", "knip-production", "files", "filenames", "terminal-io", "removal-dates", "safety", "lockfile", "boundaries", "owned-processes", "worker-ownership", "client-readings", "generated-docs", "doc-coherence", "doc-src-paths", "terminology", "intent", "diagnostics", "fact-retention", "module-containment", "projections", "skills", "vscode", "webview", "relay", "licenses"] as const;

// The maintainer's private companion checkout adds its check that the public
// tree names no other coding-agent harness. A checkout without private/ has no
// such step.
const harnessNames = join(repoRoot, "private/scripts/check-harness-names.ts");
const steps = [
  ...stepNames.map((name) => ({ name, command: ["bun", "run", `lint:${name}`, ...(name === "oxlint" ? args : [])] })),
  ...(existsSync(harnessNames) ? [{ name: "harness-names", command: ["bun", "run", harnessNames] }] : []),
];

// Lint is a shared run of the validation lane, so by default it runs as many
// steps at a time as a shared unit test run has workers. A machine with little
// memory sets LINT_CONCURRENCY to run fewer steps at a time.
const concurrencyOverride = process.env.LINT_CONCURRENCY?.trim() ?? "";
if (concurrencyOverride !== "" && !/^[1-9][0-9]*$/.test(concurrencyOverride)) {
  process.stderr.write(`lint-parallel: LINT_CONCURRENCY must be a positive integer, got "${concurrencyOverride}"\n`);
  process.exit(1);
}
const concurrency = concurrencyOverride === "" ? sharedRunWorkers() : Number(concurrencyOverride);

if (!here) await offloadGate(repoRoot, ["bun", "run", "--silent", "lint", ...args]);

const leaveLane = await enterValidationLane("lint", { kind: "shared" });
const start = performance.now();
const pending = [...steps];
const results: { name: string; output: string; exitCode: number; elapsed: number }[] = [];
await Promise.all(Array.from({ length: Math.min(concurrency, steps.length) }, async () => {
  for (let step = pending.shift(); step !== undefined; step = pending.shift()) results.push(await runStep(step));
}));

async function runStep({ name, command }: (typeof steps)[number]) {
  const stepStart = performance.now();
  const proc = Bun.spawn(command, {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return {
    name,
    output: stdout + stderr,
    exitCode,
    elapsed: (performance.now() - stepStart) / 1000,
  };
}

const totalElapsed = (performance.now() - start) / 1000;
leaveLane();

results.sort((a, b) => a.elapsed - b.elapsed);

let anyFailed = false;
for (const r of results) {
  const status = r.exitCode === 0 ? "ok  " : "FAIL";
  process.stdout.write(`[${status}] ${r.name.padEnd(7)} ${r.elapsed.toFixed(2)}s\n`);
  if (r.exitCode !== 0) anyFailed = true;
}

if (anyFailed) {
  for (const r of results) {
    if (r.exitCode === 0) continue;
    process.stdout.write(`\n--- ${r.name} ---\n`);
    process.stdout.write(r.output);
  }
}

process.stdout.write(`\n${anyFailed ? "Lint failed" : "Lint passed"} in ${totalElapsed.toFixed(2)}s\n`);
process.exit(anyFailed ? 1 : 0);
