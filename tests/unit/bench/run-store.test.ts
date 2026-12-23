import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  implementCandidate,
  type AttemptRecord,
  type ImplementRunRecord,
  type ResearchRunRecord,
  type RunConfig,
} from "../../../src/orchestration/modules/development/benchmark/scoring/run-store.js";
import { buildImplementRawResults } from "../../../src/orchestration/modules/development/benchmark/scoring/implement-scoring.js";
import { createPersonaStore } from "../../../src/orchestration/modules/development/benchmark/persona/persona-store.js";

const ACCOUNTING = {
  estimatedUsd: { kind: "observed", value: 0.01 },
  billedUsd: { kind: "observed", value: 0.01 },
  tokens: { kind: "observed", value: 100 },
  providers: { kind: "observed", value: ["openai_api"] },
  pricedEntryCount: 1,
  unpricedEntryCount: 0,
} as const;

const CONFIG: RunConfig = {
  kind: "benchmark-config",
  persona: "explorer",
  mode: "research",
  variants: [{ id: "gpt-6-astra@medium", model: "gpt-6-astra", effort: "medium" }],
  repeats: 1,
  stamp: "2026-07-31T00-00-00-000Z",
  identity: { profileId: "test", authorityIncarnation: "test-incarnation", contentIdentity: "0".repeat(64) },
  taskIdentity: "tasks",
  personaGuidanceIdentity: "guidance",
  judgeIdentity: "judge",
  scoringVersion: "persona-v3",
};

const RUN: ResearchRunRecord = {
  kind: "agent-run",
  mode: "research",
  persona: "explorer",
  variant: "gpt-6-astra@medium",
  model: "gpt-6-astra",
  effort: "medium",
  task: "session-disposal",
  repeat: 0,
  accounting: ACCOUNTING,
  durationMs: 1000,
  summary: "answer",
};

let root: string | undefined;

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

/** One results directory inside its own results root, the way the catalog hands
 *  the pair to the store. */
async function storeLocation(): Promise<{ resultsRoot: string; directory: string }> {
  root = await mkdtemp(join(tmpdir(), "ab-persona-results-"));
  return { resultsRoot: root, directory: join(root, "explorer-2026-07-31T00-00-00-000Z") };
}

const ATTEMPT: AttemptRecord = {
  kind: "agent-run-attempt",
  attemptId: "1f0f9c2e-0000-4000-8000-000000000001",
  mode: "research",
  persona: "explorer",
  variant: "gpt-6-astra@medium",
  model: "gpt-6-astra",
  effort: "medium",
  task: "session-disposal",
  repeat: 0,
  at: "2026-07-31T00-00-05-000Z",
  durationMs: 20,
  terminal: { kind: "timed-out", timeoutMs: 20 },
  accounting: ACCOUNTING,
};

describe("persona benchmark run store", () => {
  it("retains one versioned ledger, accepts changed profiles, and discloses changed inherited roles", async () => {
    const location = await storeLocation();
    const store = await createPersonaStore(location, CONFIG, [RUN.task]);
    await store.appendRun(RUN);
    const role = {
      kind: "cell-roles" as const, variant: RUN.variant, task: RUN.task, repeat: RUN.repeat,
      directory: "cell-a", profileId: "first", authorityIncarnation: "first-incarnation",
      roles: { advisor: { model: "model-a", effort: "medium" } },
    };
    await store.appendRoles(role);
    const resumed = await createPersonaStore(location, { ...CONFIG, identity: { ...CONFIG.identity, profileId: "second", authorityIncarnation: "second-incarnation" } }, [RUN.task]);
    await resumed.appendRoles({ ...role, directory: "cell-b", profileId: "second", roles: { advisor: { model: "model-b", effort: "high" } } });
    expect(await resumed.loadRuns()).toEqual([RUN]);
    const report = await resumed.roleReport();
    expect(report).toContain("normal advisor: model-a / medium");
    expect(report).toContain("model-b / high");
    const files = await readdir(location.directory);
    expect(files.sort()).toEqual(["campaign.json", "events.jsonl"]);
    const bytes = await Bun.file(join(location.directory, "events.jsonl")).text();
    await Bun.write(join(location.directory, "events.jsonl"), `${bytes}{"kind":`);
    await expect(createPersonaStore(location)).rejects.toThrow("not valid JSON");
    expect(await Bun.file(join(location.directory, "events.jsonl")).text()).toBe(`${bytes}{"kind":`);
  });

  it("rejects an invalid typed write before appending bytes", async () => {
    const store = await createPersonaStore(await storeLocation(), CONFIG, [RUN.task]);
    await expect(store.appendRun({ ...RUN, accounting: { ...RUN.accounting, tokens: { kind: "observed", value: 1.5 } } })).rejects.toThrow(/tokens/);
    expect(await store.loadRuns()).toEqual([]);
  });
});

describe("stored persona campaign records", () => {
  it("preserves original native grading, and the counts of a run graded before the check tags, through reload and raw reporting", async () => {
    const location = await storeLocation();
    const fields = { ...RUN, mode: "implement" as const, diff: "", linesAdded: 0, linesRemoved: 0, filesTouched: 0 };
    const nativeGrade = '{"checks":{"original.test_bug":false},"evidence":{"original.test_bug":"FAIL","grade":false}}\n';
    const counted: ImplementRunRecord = { ...fields, acceptancePassed: 0, acceptanceFailed: 1, acceptanceTotal: 1 };
    const graded: ImplementRunRecord = { ...fields, repeat: 1, nativeGrade, grade: { essential: { passed: 0, total: 1 }, broken: 0, edge: { passed: 0, total: 0 } } };
    const store = await createPersonaStore(location, { ...CONFIG, mode: "implement", repeats: 2 }, [RUN.task]);
    await store.appendRun(counted);
    await store.appendRun(graded);
    const rows = await (await createPersonaStore(location)).loadRuns();
    expect(rows).toEqual([counted, graded]);
    const row = rows[1];
    if (row?.mode !== "implement") throw new Error("expected implementation row");
    const candidate = implementCandidate(row);
    expect(candidate.nativeGrade).toBe(nativeGrade);
    expect(buildImplementRawResults([candidate], [], [])[0]?.nativeGrade).toBe(nativeGrade);
  });

  it.each<readonly [string, unknown, RegExp]>([
    ["an undeclared field", { ...RUN, provider: "openai_api" }, /provider/],
    ["a cost that is a bare number rather than an observation", { ...ATTEMPT, accounting: { ...ATTEMPT.accounting, estimatedUsd: 0 } }, /estimatedUsd/],
    ["a terminal reason that is a bare string", { ...ATTEMPT, terminal: "timed-out" }, /terminal/],
    ["a score that holds an error", {
      kind: "pair-score", mode: "research", persona: "explorer", error: "Judge response did not contain JSON",
      verdict: { task: RUN.task, repeat: 0, slotA: "a", slotB: "b", winner: "tie", rationale: "failed" },
    }, /error/],
  ])("rejects a stored record with %s", async (_name, record, message) => {
    const location = await storeLocation();
    const { directory } = await createPersonaStore(location, CONFIG, [RUN.task]);
    await Bun.write(join(directory, "events.jsonl"), `${JSON.stringify(record)}\n`);
    await expect(createPersonaStore(location)).rejects.toThrow(message);
  });
});

describe("persona benchmark results directory creation", () => {
  it("refuses a missing results directory without creating it", async () => {
    const location = await storeLocation();

    await expect(createPersonaStore(location)).rejects.toThrow(/is missing/);
    await expect(readdir(location.directory)).rejects.toThrow(/ENOENT/);
  });

  it("refuses a results directory without a campaign manifest and leaves it unchanged", async () => {
    const location = await storeLocation();
    const config = join(location.directory, "run-config.json");
    const bytes = '{"kind":"benchmark-config"}\n';
    await Bun.write(config, bytes);

    await expect(createPersonaStore(location)).rejects.toThrow(/No campaign at/);
    expect(await Bun.file(config).text()).toBe(bytes);
    expect(await readdir(location.directory)).toEqual(["run-config.json"]);
  });
});

describe("persona benchmark results containment", () => {
  it("refuses to create or read results through a symlink outside the results root", async () => {
    const location = await storeLocation();
    const outside = await mkdtemp(join(tmpdir(), "ab-persona-outside-"));
    try {
      await symlink(outside, location.directory);
      await expect(createPersonaStore(location, CONFIG, [RUN.task])).rejects.toThrow(/resolves through the symlink/);
      expect(await Bun.file(join(outside, "campaign.json")).exists()).toBe(false);
      await expect(createPersonaStore(location)).rejects.toThrow(/resolves through the symlink/);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses to write when the results directory is swapped for a symlink after it was validated", async () => {
    const location = await storeLocation();
    const store = await createPersonaStore(location, CONFIG, [RUN.task]);
    const outside = await mkdtemp(join(tmpdir(), "ab-persona-outside-"));
    await rm(store.directory, { recursive: true, force: true });
    await symlink(outside, location.directory);
    try {
      await expect(store.appendRun(RUN)).rejects.toThrow(/resolves through the symlink/);
      await expect(store.writeArtifact("report.md", "text")).rejects.toThrow(/resolves through the symlink/);
      await expect(store.loadRuns()).rejects.toThrow(/resolves through the symlink/);
      expect(await Bun.file(join(outside, "events.jsonl")).exists()).toBe(false);
      expect(await Bun.file(join(outside, "report.md")).exists()).toBe(false);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("refuses to append through an owned log file that was swapped for a symlink", async () => {
    const location = await storeLocation();
    const store = await createPersonaStore(location, CONFIG, [RUN.task]);
    const outside = await mkdtemp(join(tmpdir(), "ab-persona-outside-"));
    const target = join(outside, "stolen.jsonl");
    await Bun.write(target, "");
    await symlink(target, join(store.directory, "events.jsonl"));
    try {
      await expect(store.appendRun(RUN)).rejects.toThrow(/ELOOP/);
      expect(await Bun.file(target).text()).toBe("");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});
