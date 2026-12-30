import { codingLedger, type CodingCampaign, type CodingOutcomeRecord } from "./coding-ab-store.js";
import { decodeExecutionEvidence } from "../../src/protocol/session/execution-evidence.js";
import { readAvailableCampaignArtifact } from "./campaign-artifacts.js";
import { cellCost, cellWall } from "./campaign-execution.js";
import { campaignCellKey, campaignSchedule } from "./campaign-store.js";
import { campaignRoleComparisons } from "./campaign-role-evidence.js";
import { renderCampaignRoleChanges } from "../../src/orchestration/modules/development/benchmark/campaign/campaign-role-changes.js";

const average = (values: readonly number[]): string => values.length === 0 ? "unavailable" : (values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(1);
const dollars = (outcomes: readonly CodingOutcomeRecord[], field: "estimatedUsd" | "billedUsd"): string => {
  const observed = outcomes.flatMap((outcome) => outcome.accounting[field].kind === "observed" ? [outcome.accounting[field].value] : []);
  return observed.length === 0 ? "unavailable" : `$${observed.reduce((sum, value) => sum + value, 0).toFixed(4)} (${observed.length}/${outcomes.length} observed)`;
};

type Execution = Extract<CodingOutcomeRecord, { version: 2 }>;

async function delegation(directory: string, outcome: Execution) {
  const run = outcome.runs.at(-1);
  if (run?.evidence.kind !== "observed") return "unknown";
  const artifact = run.artifacts.find(({ path }) => path.endsWith("/evidence.json"));
  const text = artifact && await readAvailableCampaignArtifact(directory, artifact);
  if (!text) return "unknown";
  const evidence = decodeExecutionEvidence(JSON.parse(text));
  if (evidence.descendantDiscovery === "incomplete" || evidence.rootSessionId !== run.sessionId) return "unknown";
  const kinds = new Set(evidence.sessions.map(session => session.kind));
  const workflows = kinds.has("workflow") || kinds.has("workflow-agent");
  if (kinds.has("subagent")) return workflows ? "both" : "subagents";
  return workflows ? "workflows" : "none";
}

async function pairedRows(directory: string, manifest: Extract<CodingCampaign, { version: 2 }>, outcomes: Execution[]) {
  const histories = Map.groupBy(outcomes, outcome => campaignCellKey(outcome.cell));
  const scores = new Map([...histories].flatMap(([key, history]) => {
    const last = history.at(-1)!;
    if (last.status !== "completed") return [];
    const acceptance = last.acceptance;
    const pass = !acceptance || Object.values(acceptance.tests).includes("missing") ? null : Number(acceptance.allPass);
    return [[key, { last, pass, cost: cellCost(history, "estimatedUsd"), seconds: cellWall(history) }] as const];
  }));
  const lines = [
    "", "## Paired outcomes by task and repeat", "",
    "Launches describe the completed attempt. Cost and time include retries. Differences are arm minus solo.",
    "", "| Task | Repeat | Arm | Acceptance | Launches | Estimated USD | Seconds | Pass difference | USD difference | Seconds difference |",
    "|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const cell of campaignSchedule(manifest)) {
    const score = scores.get(campaignCellKey(cell));
    const solo = scores.get(campaignCellKey({ ...cell, treatment: "solo" }));
    const difference = (metric: "pass" | "cost" | "seconds", digits: number) => {
      const value = score?.[metric] ?? null;
      const base = solo?.[metric] ?? null;
      return value === null || base === null ? "unknown" : (value - base).toFixed(digits);
    };
    const launches = score ? await delegation(directory, score.last) : "unknown";
    const pass = !score || score.pass === null ? "unknown" : score.pass ? "pass" : "fail";
    lines.push(`| ${cell.task} | ${cell.repeat} | ${cell.treatment} | ${pass} | ${launches} | ${score?.cost?.toFixed(4) ?? "unknown"} | ${score?.seconds?.toFixed(3) ?? "unknown"} | ${difference("pass", 0)} | ${difference("cost", 4)} | ${difference("seconds", 3)} |`);
  }
  return lines;
}

/** Report only durable candidate evidence. Quality failures remain in the denominator; attempts keep their spend. */
export async function renderCodingReport(directory: string): Promise<string> {
  const store = await codingLedger.open(directory);
  const events = await store.load();
  const { completed, attempts, settled } = codingLedger.validate(store.manifest, events);
  const lines = [
    `# ${store.manifest.name}`,
    "",
    `Model: ${store.manifest.model}; effort: ${store.manifest.effort}; operator: ${store.manifest.authProfile}.`,
    "",
    "| Treatment | Subject identity | Complete / planned | Acceptance all-pass | Mean wall (s) | Failed attempts | Estimated value, all attempts | Billed spend, all attempts |",
    "|---|---|---|---|---|---|---|---|",
  ];
  for (const treatment of store.manifest.treatments) {
    const runs = [...completed.values()].filter((outcome) => outcome.cell.treatment === treatment.id);
    const outcomes = [...settled.values()].filter((outcome) => outcome.cell.treatment === treatment.id);
    const identity = "subject" in treatment && treatment.subject === "claude-code" ? `Claude Code ${treatment.binaryVersion} (${treatment.binarySha256}); ${treatment.model} / ${treatment.effort}${treatment.plugin ? `; Flywheel plugin ${treatment.plugin.revision} (${treatment.plugin.identity})` : ""}` : `Flywheel ${treatment.revision}`;
    lines.push(`| ${treatment.id} | ${identity} | ${runs.length}/${store.manifest.tasks.length * store.manifest.repeats} | ${runs.filter((outcome) => outcome.acceptance?.allPass).length}/${runs.length} | ${average(runs.flatMap((outcome) => "runs" in outcome ? [outcome.runs.reduce((total, run) => total + run.wallMs, 0) / 1000] : outcome.wallMs === null ? [] : [outcome.wallMs / 1000]))} | ${outcomes.filter((outcome) => outcome.status === "failed").length} | ${dollars(outcomes, "estimatedUsd")} | ${dollars(outcomes, "billedUsd")} |`);
  }
  const unresolved = [...attempts.keys()].filter((id) => !settled.has(id));
  lines.push("", `Unsettled attempts: ${unresolved.length}. Their retained artifacts can contain spend not yet included in this table.`, "", "## Execution evidence", "");
  if (store.manifest.version === 1) {
    lines.push("| Treatment | Task | Repeat | Acceptance | Workflow stages | Launches / refused |", "|---|---|---|---|---|---|");
    for (const outcome of completed.values()) {
      if ("runs" in outcome) continue;
      lines.push(`| ${outcome.cell.treatment} | ${outcome.cell.task} | ${outcome.cell.repeat} | ${outcome.acceptance ? `${outcome.acceptance.passed}/${outcome.acceptance.total}` : "unavailable"} | ${outcome.workflow.stages.join(", ")} | ${outcome.workflow.launches}/${outcome.workflow.refusedLaunches} |`);
    }
  } else {
    lines.push("| Treatment | Task | Repeat | Outcome | Acceptance | Requests total / parent | Child sessions | Approvals | Total value / billed | Parent value / billed |", "|---|---|---|---|---|---|---|---|---|---|");
    for (const outcome of settled.values()) {
      if (!("runs" in outcome)) continue;
      const observed = outcome.runs.at(-1)?.evidence;
      const amount = (value: CodingOutcomeRecord["accounting"]["estimatedUsd"]) => value.kind === "observed" ? `$${value.value.toFixed(4)}` : "unavailable";
      lines.push(`| ${outcome.cell.treatment} | ${outcome.cell.task} | ${outcome.cell.repeat} | ${outcome.runs.at(-1)?.outcome ?? "interrupted"} | ${outcome.acceptance ? `${outcome.acceptance.passed}/${outcome.acceptance.total}` : "unavailable"} | ${observed?.kind === "observed" ? `${observed.requestCount}/${observed.parentRequestCount}` : "unavailable"} | ${observed?.kind === "observed" ? observed.childSessionCount : "unavailable"} | ${outcome.approvals} | ${amount(outcome.accounting.estimatedUsd)} / ${amount(outcome.accounting.billedUsd)} | ${amount(outcome.parentAccounting.estimatedUsd)} / ${amount(outcome.parentAccounting.billedUsd)} |`);
    }
    lines.push("");
    for (const outcome of settled.values()) {
      if (!("runs" in outcome)) continue;
      const evidence = outcome.runs.at(-1)?.evidence;
      if (evidence?.kind === "unavailable") lines.push(`Evidence unavailable for ${outcome.cell.treatment}/${outcome.cell.task}/${outcome.cell.repeat}: ${evidence.reason}.`);
    }
    if (store.manifest.tasks.some(task => task.neutralRequest)) {
      lines.push(...await pairedRows(directory, store.manifest, [...settled.values()].filter(outcome => "runs" in outcome)));
    }
  }
  lines.push("", "Acceptance, blinded quality, and workflow expressivity are separate observations. Missing evidence is not a pass. A shorter run is not a speed win if it skipped required work.", "");
  if (store.manifest.version === 2) lines.push(renderCampaignRoleChanges(await campaignRoleComparisons(directory, store.manifest.treatments, [...completed.values()].filter((outcome) => "runs" in outcome))));
  return lines.join("\n");
}
