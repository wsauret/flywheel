import { scoreAcceptance } from "./acceptance.js";
import { readCampaignArtifact } from "./campaign-artifacts.js";
import { campaignCellKey, type CampaignCell } from "./campaign-store.js";
import { renderChatReport } from "./chat-report.js";
import { chatLedger, type ChatCampaign, type ChatOutcome } from "./chat-store.js";
import { loadGuidanceCases, type GuidanceCase } from "./guidance-cases.js";
import { GUIDANCE_CHECKS, guidanceDifferences, scoreGuidanceCell, type GuidanceCheck, type GuidanceChecks } from "./guidance-score.js";
import { errorMessage } from "../../src/infra/diagnostics/error-message.js";

/** One completed cell: its process checks with the position of their evidence, and the measures of the Chat report. */
export interface GuidanceRecord {
  readonly cell: CampaignCell;
  readonly case: GuidanceCase["kind"];
  /** Null when the cell retained no readable process evidence; `unavailable` then says why. */
  readonly checks: GuidanceChecks | null;
  readonly unavailable?: string;
  readonly unrecordedFiles: readonly string[];
  readonly outcome: string;
  readonly acceptance: { readonly score: number; readonly resolved: boolean } | null;
  readonly requests: { readonly total: number; readonly parent: number } | null;
  readonly childSessions: number | null;
  readonly approvals: number;
  readonly tokens: number | null;
  readonly estimatedUsd: number | null;
  readonly billedUsd: number | null;
  readonly wallSeconds: number;
}

const observed = (amount: ChatOutcome["accounting"]["estimatedUsd"]): number | null => amount.kind === "observed" ? amount.value : null;

/** Score every completed cell of a guidance campaign from its retained artifacts. It makes no model call and writes
 *  nothing, so a changed rubric scores the same evidence again; `rubricChanged` names the cases that it did so for. */
export async function guidanceRecords(directory: string): Promise<{ readonly manifest: ChatCampaign; readonly records: readonly GuidanceRecord[]; readonly rubricChanged: readonly string[] }> {
  const store = await chatLedger.open(directory);
  const { manifest } = store;
  if (manifest.answers !== "scripted-person") throw new Error("Not a guidance campaign: its answers are not a scripted person's");
  const cases = await loadGuidanceCases(manifest.tasks.map(({ id }) => id));
  const rubricChanged = cases.filter((task) => manifest.tasks.find(({ id }) => id === task.id)?.contentIdentity !== task.contentIdentity).map(({ id }) => id);
  const { completed } = chatLedger.validate(manifest, await store.load());
  const records: GuidanceRecord[] = [];
  for (const outcome of completed.values()) {
    records.push(await guidanceRecord(directory, outcome, cases.find(({ id }) => id === outcome.cell.task)!.guidance));
  }
  return { manifest, records, rubricChanged };
}

/** Score one native outcome from its campaign-relative evidence, without running the subject or its tests. */
export async function guidanceRecord(directory: string, outcome: ChatOutcome, rubric: GuidanceCase): Promise<GuidanceRecord> {
  const last = outcome.runs.at(-1);
  const acceptance = outcome.grade ? scoreAcceptance(outcome.grade.acceptance) : null;
  const measures = {
    cell: outcome.cell, case: rubric.kind, outcome: last?.outcome ?? "interrupted",
    acceptance: acceptance && { score: acceptance.score, resolved: acceptance.resolved },
    requests: last?.evidence.kind === "observed" ? { total: last.evidence.requestCount, parent: last.evidence.parentRequestCount } : null,
    childSessions: last?.evidence.kind === "observed" ? last.evidence.childSessionCount : null,
    approvals: outcome.approvals, tokens: observed(outcome.accounting.tokens),
    estimatedUsd: observed(outcome.accounting.estimatedUsd), billedUsd: observed(outcome.accounting.billedUsd),
    wallSeconds: outcome.runs.reduce((total, run) => total + run.wallMs, 0) / 1000,
  };
  const rootSessionId = outcome.runs[0]?.sessionId;
  const missing = !outcome.guidance ? "the cell retained no recorded events" : !outcome.diff || !outcome.grade ? "the cell retained no diff" : !rootSessionId ? "the cell has no session" : undefined;
  if (missing !== undefined) return { ...measures, checks: null, unavailable: missing, unrecordedFiles: [] };
  try {
    const { linesAdded, linesRemoved } = outcome.grade!.diffStats;
    return { ...measures, ...scoreGuidanceCell(rubric, {
      ...outcome.guidance!,
      rootSessionId: rootSessionId!, events: await readCampaignArtifact(directory, outcome.guidance!.events),
      diff: await readCampaignArtifact(directory, outcome.diff!), changedLines: linesAdded + linesRemoved,
      ...(outcome.challenge ? { challenge: outcome.challenge } : {}),
    }) };
  } catch (error) {
    return { ...measures, checks: null, unavailable: errorMessage(error), unrecordedFiles: [] };
  }
}

const shown = (check: GuidanceCheck): string => `${check.status}${check.position === null ? "" : ` @${check.position}`}${check.note ? ` (${check.note})` : ""}`;
const amount = (value: number | null): string => value === null ? "unavailable" : `$${value.toFixed(4)}`;

/** The process report of a guidance campaign, followed by the Chat report of the same cells. */
export async function renderGuidanceReport(directory: string): Promise<string> {
  const { manifest, records, rubricChanged } = await guidanceRecords(directory);
  const treatments = manifest.treatments.map(({ id }) => id);
  const scored = records.flatMap((record) => record.checks ? [{ ...record, checks: record.checks }] : []);
  const cases = manifest.tasks.map(({ id }) => id);
  const lines = [
    `# Guidance process: ${manifest.name}`, "",
    `Model: ${manifest.model}; effort: ${manifest.effort}; repeats: ${manifest.repeats}. A scripted person answers each cell. Every process check comes from the recorded order of events; no model judges it.`, "",
    "## Checks passed of checks that apply", "",
    `| Case | Check | ${treatments.join(" | ")} |`, `|---|---|${treatments.map(() => "---|").join("")}`,
  ];
  for (const task of cases) {
    for (const check of GUIDANCE_CHECKS) {
      const tallies = treatments.map((treatment) => {
        const applicable = scored.filter(({ cell, checks }) => cell.task === task && cell.treatment === treatment && checks[check].status !== "not-applicable");
        if (applicable.length === 0) return null;
        const unknown = applicable.filter(({ checks }) => checks[check].status === "unknown").length;
        return `${applicable.filter(({ checks }) => checks[check].status === "pass").length}/${applicable.length}${unknown ? ` (${unknown} unknown)` : ""}`;
      });
      if (tallies.some((tally) => tally !== null)) lines.push(`| ${task} | ${check} | ${tallies.map((tally) => tally ?? "none apply").join(" | ")} |`);
    }
  }
  const [a, b] = treatments;
  if (treatments.length === 2 && a !== undefined && b !== undefined) {
    const differences = guidanceDifferences(scored, a, b);
    lines.push("", `## Cells where ${a} and ${b} differ`, "");
    if (differences.length === 0) lines.push("No check differs between the two treatments in a cell that both completed.");
    else lines.push(`| Case | Repeat | Check | ${a} | ${b} |`, "|---|---|---|---|---|", ...differences.map((row) => `| ${row.task} | ${row.repeat} | ${row.check} | ${shown(row.a)} | ${shown(row.b)} |`));
  }
  lines.push("", "## Cells", "", "| Cell | Case kind | Outcome | Acceptance score | Requests total / parent | Child sessions | Tokens | Value / billed | Wall (s) | Failed or unknown checks |", "|---|---|---|---|---|---|---|---|---|---|");
  for (const record of records) {
    const failed = record.checks === null ? `unavailable: ${record.unavailable}` : GUIDANCE_CHECKS.filter((check) => {
      const { status } = record.checks![check];
      return status === "fail" || status === "unknown";
    }).map((check) => `${check} ${shown(record.checks![check])}`).join("; ") || "none";
    lines.push(`| ${campaignCellKey(record.cell)} | ${record.case} | ${record.outcome} | ${record.acceptance?.score ?? "unavailable"} | ${record.requests ? `${record.requests.total}/${record.requests.parent}` : "unavailable"} | ${record.childSessions ?? "unavailable"} | ${record.tokens ?? "unavailable"} | ${amount(record.estimatedUsd)} / ${amount(record.billedUsd)} | ${record.wallSeconds.toFixed(1)} | ${failed} |`);
  }
  lines.push("", "## Limits of this evidence", "",
    "- An unrecorded change cannot earn a pass on order. The cells below name the files involved.",
    "- Only a recorded affirmative answer to the matching design question can establish approval. A question in plain reply text does not count.",
    "- Verification requires the case's exact command at the project root after the last recorded edit. The Git tree at both command boundaries must match the captured tree. Frozen acceptance is separate.",
    "- Publication requires a branch tip on the disposable remote to match the tested tree. A commit count or a historical command exit alone is not proof.",
    "- The final-report check matches words. It shows that the reply names design changes, proof, and gaps, not that what it says is true.",
    "- A reviewer is a child session whose persona name starts with `reviewer`. A review that runs inside a workflow under another name is not seen.",
    "- `parent-asked` counts a `message_session` call below the root that names the parent of its session and was not refused. `stub-calls-accepted` counts every error result of a `subagent` or `message_session` call below the root, also a message that was not delivered; its note counts the calls that only read a contract, which are no refusal.",
    "- A challenge case scores only delivery here. `challenge-score.ts --campaign <dir>` judges the decision with a model, and it lists every attended cell as undelivered.",
  );
  for (const record of records) {
    if (record.unrecordedFiles.length > 0) lines.push(`- ${campaignCellKey(record.cell)}: incomplete change history for ${record.unrecordedFiles.join(", ")}.`);
  }
  if (rubricChanged.length > 0) lines.push(`- The rubric or fixture of ${rubricChanged.join(", ")} changed after this campaign ran. Their scores use the current rubric and are exploratory.`);
  return [...lines, "", "---", "", await renderChatReport(directory)].join("\n");
}
