#!/usr/bin/env bun
// The attended guidance evaluation: guidance cases under a control and a candidate source revision, each answered by
// a scripted person and scored from the recorded order of events.
//   guidance.ts --model <id> --control <rev> --candidate <rev> [--effort <level>] [--cases a,b] [--repeats <n>]
//               [--results <dir>] [--auth-profile <id>] [--keep-sandboxes] [--dry-run]
//   guidance.ts --resume <dir>
//   guidance.ts --report <dir> [--json]
//   guidance.ts --identities
//   guidance.ts --evidence <dir>
import { join, resolve } from "node:path";
import { EFFORT_VALUES } from "../../src/infra/definitions/workflow/workflow-types.js";
import { readFlags, requireAuthProfile } from "./campaign-args.js";
import { campaignCellKey, campaignIdentity } from "./campaign-store.js";
import type { CampaignTreatment } from "./campaign-subject.js";
import { chatLedger } from "./chat-store.js";
import { runGuidanceCampaign } from "./guidance-campaign.js";
import { loadGuidanceCases } from "./guidance-cases.js";
import { guidanceRecords, renderGuidanceReport } from "./guidance-report.js";
import { GUIDANCE_CHECKS } from "./guidance-score.js";
import { RESULTS_ROOT } from "./harness-paths.js";

const SIDES = ["control", "candidate"] as const;

async function main(argv: readonly string[]): Promise<void> {
  const flags = readFlags(argv, ["--model", "--effort", "--control", "--candidate", "--cases", "--repeats", "--auth-profile", "--results", "--resume", "--report", "--evidence"], ["--dry-run", "--keep-sandboxes", "--json", "--identities"]);
  // The two machine-readable views that an outside evaluation framework reads. Both read files only and start nothing:
  // every case with its content identity and the process checks, and a campaign's identity, manifest, and the score
  // of each completed cell.
  if (flags.has("--identities")) {
    const cases = (await loadGuidanceCases()).map(({ id, guidance, contentIdentity, historicalContentIdentity }) => ({
      id, kind: guidance.kind, contentIdentity, historicalContentIdentity,
    }));
    console.log(JSON.stringify({ cases, checks: GUIDANCE_CHECKS, efforts: EFFORT_VALUES }));
    return;
  }
  const evidence = flags.value("--evidence");
  if (evidence !== undefined) {
    const directory = resolve(evidence);
    const { manifest, records, rubricChanged } = await guidanceRecords(directory);
    // Each record names the attempt and the retained artifacts that it was scored from, so a regrade can prove that
    // it reads the same bytes.
    const { completed } = chatLedger.validate(manifest, await (await chatLedger.open(directory)).load());
    const bound = records.map((record) => {
      const outcome = completed.get(campaignCellKey(record.cell))!;
      return { ...record, attemptId: outcome.attemptId, artifacts: { events: outcome.guidance?.events ?? null, diff: outcome.diff } };
    });
    console.log(JSON.stringify({ identity: campaignIdentity(manifest), manifest, records: bound, rubricChanged }));
    return;
  }
  const report = flags.value("--report");
  if (report !== undefined) {
    // One JSON record per completed cell, or the report. Both read retained files only.
    console.log(flags.has("--json") ? (await guidanceRecords(resolve(report))).records.map((record) => JSON.stringify(record)).join("\n") : await renderGuidanceReport(resolve(report)));
    return;
  }
  const resume = flags.value("--resume");
  const stored = resume === undefined ? undefined : (await chatLedger.open(resolve(resume))).manifest;
  if (stored && stored.answers !== "scripted-person") throw new Error("--resume names a campaign that is not a guidance campaign");
  const model = flags.value("--model") ?? stored?.model;
  if (!model) throw new Error("A new guidance campaign requires --model");
  const requested = flags.value("--effort");
  const effort = requested === undefined ? stored?.effort ?? "high" : EFFORT_VALUES.find((value) => value === requested);
  if (effort === undefined) throw new Error("--effort is not a supported effort");
  const repeats = Number(flags.value("--repeats") ?? stored?.repeats ?? 2);
  if (!Number.isInteger(repeats) || repeats < 1) throw new Error("--repeats must be a positive integer");
  const treatments: { [id: string]: CampaignTreatment } = {};
  for (const side of SIDES) {
    const prior = stored?.treatments.find(({ id }) => id === side);
    const revision = flags.value(`--${side}`) ?? (prior === undefined || prior.subject === undefined || prior.subject === "flywheel" ? prior?.revision : undefined);
    if (!revision) throw new Error(`A new guidance campaign requires --${side} <revision>`);
    treatments[side] = prior ? { revision, model: prior.model, effort: prior.effort, authProfile: prior.authProfile } : { revision };
  }
  await runGuidanceCampaign({
    results: resume === undefined ? resolve(flags.value("--results") ?? join(RESULTS_ROOT, `guidance-${new Date().toISOString().replaceAll(":", "-")}`)) : resolve(resume),
    resume: resume !== undefined, keepSandboxes: flags.has("--keep-sandboxes"), dryRun: flags.has("--dry-run"),
  }, {
    name: stored?.name ?? "guidance", model, effort, repeats, treatments,
    authProfile: requireAuthProfile(flags.value("--auth-profile"), stored?.authProfile),
    cases: flags.value("--cases")?.split(",").map((id) => id.trim()).filter(Boolean) ?? stored?.tasks.map(({ id }) => id),
  });
}

if (import.meta.main) main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
