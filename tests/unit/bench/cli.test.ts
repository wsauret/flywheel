import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { createEventRenderer, main as personaMain, parseArgs as parsePersonaArgs } from "../../../bench/ab-persona/bench.js";
import { createStatusLine } from "../../../scripts/status-line.js";
import { sanitizeTerminalOutput } from "../../../src/infra/substrate/output/control-characters.js";
import { repoDefinitions } from "../../helpers/project-definitions.js";
import { testCapabilityModules } from "../../helpers/provider-authority.js";

const RESULTS_DIR = resolve("/scratch/results/explorer-run");

describe("persona benchmark CLI", () => {
  it("parses campaign options and keeps resume and rescore mutually exclusive", () => {
    expect(parsePersonaArgs(["--resume", RESULTS_DIR, "--concurrency", "1"])).toMatchObject({ operation: "resume", resultsDir: RESULTS_DIR, concurrency: 1 });
    expect(parsePersonaArgs(["--rescore", RESULTS_DIR])).toMatchObject({ operation: "rescore", resultsDir: RESULTS_DIR });
    expect(() => parsePersonaArgs(["--resume", "/scratch/a", "--rescore", "/scratch/b"])).toThrow("cannot be used together");
    expect(parsePersonaArgs(["--auth-profile", "Personal", "--tasks", "native-a,native-b", "--persona-dir", "/scratch/personas", "--results-root", "/scratch/results"]))
      .toMatchObject({ profile: "Personal", taskIds: ["native-a", "native-b"], personaDir: resolve("/scratch/personas"), resultsRoot: resolve("/scratch/results") });
    expect(() => parsePersonaArgs(["--profile", "Personal"])).toThrow("--auth-profile");
    expect(() => parsePersonaArgs(["--task", "native-a"])).toThrow("--tasks");
    for (const value of ["0", "1.5", "two"]) expect(() => parsePersonaArgs(["--concurrency", value])).toThrow(`--concurrency must be a positive integer, got ${value}`);
  });
  it("checks judge and campaign options for rejudge, calibration and regrade", () => {
    expect(parsePersonaArgs(["--rejudge", "reviewer-mechanism", "--judge", "claude-opus-5.5:xhigh", "--dry-run"]))
      .toMatchObject({ rejudge: "reviewer-mechanism", judge: { model: "claude-opus-5.5", effort: "xhigh" }, dryRun: true });
    expect(() => parsePersonaArgs(["--rejudge", "reviewer-mechanism"])).toThrow("--rejudge requires --judge model:effort");
    expect(() => parsePersonaArgs(["--rejudge", "explorer", "--judge", "j:high", "--rescore", RESULTS_DIR, "--variant", "m:low", "--tasks", "a"]))
      .toThrow("cannot be used with --rescore, --variant, --tasks");
    expect(parsePersonaArgs(["--calibrate", "--judge", "j:high"])).toMatchObject({ calibrate: true, judge: { model: "j", effort: "high" } });
    expect(() => parsePersonaArgs(["--calibrate", "--judge", "j:high", "--dry-run"])).toThrow("--calibrate judges the calibration controls and cannot be used with --dry-run");
    expect(parsePersonaArgs(["--regrade"])).toMatchObject({ regrade: true });
    expect(() => parsePersonaArgs(["--regrade", "--persona", "implementer"])).toThrow("--regrade takes no other option");
  });
  it("keeps a line per result and shows the cells that run in one status", () => {
    let written = "";
    const render = createEventRenderer(createStatusLine((text) => { written += text; }, () => undefined));
    const first = { variant: "m:low", task: "a", repeat: 0 };
    const second = { variant: "m:low", task: "b", repeat: 0 };
    render({ kind: "benchmark.started", resultsDir: "/scratch/r", pendingCells: 2 });
    render({ kind: "cell.started", cell: first });
    render({ kind: "cell.started", cell: second });
    render({ kind: "cell.failed", cell: first, message: "no answer" });
    const afterFirst = "Results: /scratch/r (2 cells to run)\n  m:low/a/0 failed: no answer\n";
    expect(sanitizeTerminalOutput(written)).toBe(`${afterFirst}1/2 cells done, running m:low/b/0`);
    render({ kind: "cell.failed", cell: second, message: "no answer" });
    expect(sanitizeTerminalOutput(written)).toBe(`${afterFirst}  m:low/b/0 failed: no answer\n`);
  });
  it("disposes the dry-run runtime when provider preflight fails", async () => {
    let created = 0;
    let disposed = 0;
    await expect(personaMain(
      ["--persona", "explorer", "--variant", "gpt-6-astra:medium", "--variant", "gpt-6-luna:xhigh", "--auth-profile", "Personal", "--dry-run"],
      async (_root, _stored, profile) => {
        expect(profile).toBe("Personal");
        created++;
        return Object.assign(Object.create(null), {
          deps: { definitions: repoDefinitions(), moduleSelection: testCapabilityModules, captureProviderConnection: async () => { throw new Error("provider preflight reached"); } },
          profileId: "profile-1", usageAuthority: { profileId: "profile-1", authorityIncarnation: "incarnation-1" }, background: {},
          [Symbol.asyncDispose]: async () => { disposed++; },
        });
      },
    )).rejects.toThrow("provider preflight reached");
    expect(created).toBe(1);
    expect(disposed).toBe(1);
  });
  it("refuses unknown tasks for implementation and research before runtime creation", async () => {
    let created = 0;
    const runtime = async () => { created++; throw new Error("must not create runtime"); };
    await expect(personaMain(["--persona", "implementer", "--tasks", "not-a-registered-task", "--dry-run"], runtime)).rejects.toThrow("Unknown task ID");
    await expect(personaMain(["--persona", "explorer", "--tasks", "anything", "--dry-run"], runtime)).rejects.toThrow("Unknown task ID");
    expect(created).toBe(0);
  });
});
