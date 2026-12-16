import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { TOOL_OUTCOME_ANALYZER_CONTRACT_VERSION, TOOL_OUTCOME_ANALYZER_RESULT_VERSION } from "../../../bench/harbor/analyze-tool-outcomes.js";
import { createHarborComparisonManifest } from "../../../bench/harbor/run-harbor.js";
import { temporaryDirectories } from "../../helpers/directories.js";

const CONFIG_TEXT = 'allow_persistent_processes = true\n[profiles.benchmark.roles.chat]\nmodel = "gpt-6-luna"\neffort = "max"\n';
const CONFIG_SHA256 = createHash("sha256").update(CONFIG_TEXT).digest("hex");

describe("Harbor Flywheel config evidence", () => {
  const temporaryDirectory = temporaryDirectories();

  test("a paired comparison shows the control digest and a missing candidate digest", async () => {
    const root = temporaryDirectory("tb-config-comparison-");
    const rows = Array.from({ length: 5 }, (_, index) => ({ id: `trial-${index + 1}`, task: "terminal-bench/one", expected: true, discovered: true, storeValid: true, adapterSettled: true, verifierValid: true, requestAuditValid: true, toolSettlement: { inputs: 1, results: 1, missing: 0, orphan: 0, duplicateInputs: 0, duplicateResults: 0, identityConflicts: 0 }, commandExpected: true, commandObserved: true, reward: 1, failure: null }));
    const analysis = { version: TOOL_OUTCOME_ANALYZER_RESULT_VERSION, denominator: rows.length, rows, infrastructureValid: true, comparisonAvailable: true };
    const analyzer = { analysis, summary: { version: 1, contract_version: TOOL_OUTCOME_ANALYZER_CONTRACT_VERSION, result_version: TOOL_OUTCOME_ANALYZER_RESULT_VERSION, sha256: createHash("sha256").update(`${JSON.stringify(analysis, undefined, 2)}\n`).digest("hex"), infrastructure_valid: true, denominator: rows.length, failure_counts: {} } };
    const source = { mode: "git_commit", requested_sha: "a".repeat(40), resolved_sha: "a".repeat(40) };
    const arm = { model: "gpt-6-luna", dataset: "terminal-bench/terminal-bench-2-1", task_names: ["terminal-bench/one"], attempts: 5, concurrency: 2, timeout_multipliers: {}, resource_overrides: {}, state: "finalized", outcome: "completed", expected_trials: 5, source_archive_sha256: "d".repeat(64), analyzer_result: analyzer, runtime_source: source };
    const controlPath = join(root, "control.json");
    const candidatePath = join(root, "candidate.json");
    await writeFile(controlPath, JSON.stringify({ ...arm, profile_sha256: "b".repeat(64), flywheel_config: { path: "control.toml", sha256: CONFIG_SHA256, chat_effort: "max" } }));
    await writeFile(candidatePath, JSON.stringify({ ...arm, profile_sha256: "c".repeat(64), flywheel_config: null }));
    const comparison = await createHarborComparisonManifest(controlPath, candidatePath);
    expect(comparison.controlFlywheelConfigSha256).toBe(CONFIG_SHA256);
    expect(comparison.candidateFlywheelConfigSha256).toBeNull();
  });
});
