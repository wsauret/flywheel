/** The global mutation protocol across processes.
 *
 *  Two real processes race to publish the operation of one tool call over one
 *  event store and one global skill store. Crash recovery in one process is in
 *  the unit tier. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Schema } from "effect";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

import type { SkillMutation } from "../../../../../src/orchestration/modules/learning/skills/skill-store-types.js";
import { SKILL_FILE } from "../../../../../src/workflows/skills/skill-schema.js";
import { LOAD_SHIPPED_CATALOG } from "../../../../helpers/child-module-catalog.js";
import { createGlobalSkillHarness, type GlobalSkillHarness } from "../../../../helpers/global-skill-operations.js";
import { projectFolders } from "../../../../helpers/directories.js";

const REPO = join(import.meta.dir, "..", "..", "..", "..", "..");
// A manifest names its directories canonically, and recovery compares them
// canonically, so the fixture root is symlink-resolved (on macOS the temporary
// directory is a link under /private) before any path is derived from it.
const TMP = join(realpathSync(tmpdir()), `flywheel-global-consent-process-${randomUUID()}`);
const CWD = join(TMP, "project");
const HOME = join(TMP, "home");
// The directory authorities of this fixture's project and account state (ARCH-DIRECTORIES-001).
const DIRS = { ...projectFolders(CWD), accountHome: HOME, userDataRoot: join(HOME, ".flywheel") };
const DB = join(TMP, "flywheel.sqlite");
const SESSION = "sess-process";
const NAME = "global-notes";
const CALL = "call-1";
/** The outcome line a commit worker prints. */
const decodeOutcome = Schema.decodeUnknownSync(Schema.Struct({ kind: Schema.String, replayed: Schema.optionalKey(Schema.Boolean) }));

const MUTATION: SkillMutation = {
  kind: "save",
  name: NAME,
  description: "Use for global notes, revised.",
  body: "Revised body.",
};

let harness: GlobalSkillHarness;

function packageDir(): string {
  return join(harness.globalRoot, NAME);
}

function installedBody(): string {
  return readFileSync(join(packageDir(), SKILL_FILE), "utf8");
}

function installGlobalSkill(body: string): void {
  mkdirSync(packageDir(), { recursive: true });
  writeFileSync(join(packageDir(), SKILL_FILE), `---\ndescription: Use for global notes.\nmanaged: flywheel\n---\n${body}\n`);
}

const WORKER = `
${LOAD_SHIPPED_CATALOG}
import { writeFileSync } from "node:fs";
import { createGlobalSkillHarness } from ${JSON.stringify(pathToFileURL(join(REPO, "tests/helpers/global-skill-operations.js")).href)};

const harness = createGlobalSkillHarness({ directories: ${JSON.stringify(DIRS)}, dbPath: ${JSON.stringify(DB)}, sessionId: ${JSON.stringify(SESSION)} });
const plan = harness.plan(${JSON.stringify(MUTATION)});
writeFileSync(process.argv[2], "");
await Bun.stdin.text();
const result = await harness.publish(plan, ${JSON.stringify(CALL)});
harness.close();
console.log(JSON.stringify(result));
`;

beforeEach(() => {
  rmSync(TMP, { recursive: true, force: true });
  mkdirSync(CWD, { recursive: true });
  mkdirSync(HOME, { recursive: true });
  harness = createGlobalSkillHarness({ directories: DIRS, dbPath: DB, sessionId: SESSION });
  installGlobalSkill("Alpha.");
});

afterEach(() => {
  harness.close();
  rmSync(TMP, { recursive: true, force: true });
});

describe("two processes over one event store and one global skill store", () => {
  it("publishes the mutation of one call once", async () => {
    const script = join(TMP, "commit-worker.ts");
    writeFileSync(script, WORKER);

    // Both workers plan against one pre-state before either publishes.
    // A worker that plans while the other has the package hidden mid-publication
    // plans a different proposal, and process starts skew enough on Windows to
    // land there; the race under test is the publication.
    const workers = [0, 1].map((index) => {
      const planned = join(TMP, `planned-${index}`);
      return { planned, child: Bun.spawn(["bun", script, planned], { cwd: REPO, stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true }) };
    });
    while (!workers.every(({ planned, child }) => child.exitCode !== null || existsSync(planned))) await Bun.sleep(10);
    for (const { child } of workers) child.stdin.end();
    const runs = await Promise.all(workers.map(async ({ child }) => ({ code: await child.exited, out: await new Response(child.stdout).text(), err: await new Response(child.stderr).text() })));

    // The worker logs to stderr, so its exit code is the outcome; a failure
    // surfaces the captured output.
    for (const run of runs) expect(run.code, run.err).toBe(0);
    const outcomes = runs.map((run) => decodeOutcome(JSON.parse(run.out.trim())));
    expect(outcomes.map((outcome) => outcome.kind), runs.map((run) => run.out).join("\n")).toEqual(["written", "written"]);
    expect(outcomes.filter((outcome) => outcome.replayed)).toHaveLength(1);
    expect(installedBody()).toContain("Revised body.");
  }, 30_000);
});
