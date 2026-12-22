import { join } from "node:path";
import { BASELINE_ARM_ID, loadArm } from "./arms.js";
import { campaignArtifactReference } from "./campaign-artifacts.js";
import { runCampaign, type CampaignDesign, type CampaignFamily, type CampaignRunOptions } from "./campaign-runner.js";
import { chatFamily, chatGrade } from "./chat-family.js";
import type { ChatCampaign, ChatOutcome } from "./chat-store.js";
import { GUIDANCE_DIR, loadGuidanceCases, type GuidanceTask } from "./guidance-cases.js";
import { renderGuidanceReport } from "./guidance-report.js";
import { GUIDANCE_EVENT_TYPES } from "./guidance-score.js";
import { HARNESS_DIR } from "./harness-paths.js";
import {
  addSandboxRemote, captureSandboxDiff, sandboxAcceptance, sandboxChangedContent, sandboxPublishedChange, sandboxPushedCommits,
  sandboxStagedTree, type SandboxOwner,
} from "./tasks.js";

/** A guidance campaign is a Chat campaign whose tasks are guidance cases. An attended case gets a scripted person and
 *  a publication remote, a challenge case runs as a Chat challenge does, and every cell retains the recorded events
 *  that the process score reads. The Chat ledger, report, and challenge judge read the result unchanged. */
export async function guidanceFamily(design: CampaignDesign, tasks: readonly GuidanceTask[], owner?: SandboxOwner): Promise<CampaignFamily<GuidanceTask, Pick<ChatOutcome, "grade" | "guidance">, ChatCampaign, ChatOutcome>> {
  if (Object.values(design.treatments).some((treatment) => typeof treatment !== "string" && treatment.subject !== undefined && treatment.subject !== "flywheel")) throw new Error("Guidance campaigns require Flywheel headless subjects");
  const baseline = await loadArm(join(HARNESS_DIR, "arms"), BASELINE_ARM_ID);
  const chat = chatFamily(design, new Map(Object.keys(design.treatments).map((id) => [id, baseline])), owner);
  return {
    ...chat,
    hiddenTaskDirs: [...chat.hiddenTaskDirs, GUIDANCE_DIR],
    loadTasks: async () => tasks,
    person: (task) => task.guidance.kind === "challenge" ? undefined : task.guidance.person,
    async provision(task, run, root, treatment, subject) {
      const sandbox = await chat.provision(task, run, root, treatment, subject);
      if (task.guidance.kind === "challenge") return sandbox;
      try {
        return await addSandboxRemote(sandbox, owner?.run ?? run);
      } catch (error) {
        await sandbox.dispose();
        throw error;
      }
    },
    async capture(task, sandbox, run, handoff, context) {
      if (!context.searchEvents) throw new Error("Guidance cells need a subject that records events");
      const rows = await context.searchEvents(undefined, GUIDANCE_EVENT_TYPES, join(context.artifactRoot, "guidance-events.jsonl"));
      const events = { path: campaignArtifactReference(context.directory, rows.stdout.path), sha256: rows.stdout.sha256 };
      if (task.guidance.kind === "challenge") {
        const captured = await chat.capture(task, sandbox, run, handoff, context);
        return { ...captured, grade: { ...captured.grade, guidance: { events, pushedCommits: null } } };
      }
      const patch = await captureSandboxDiff(sandbox, run);
      const capturedTree = await sandboxStagedTree(sandbox, run);
      const guidance = {
        events, capturedTree, pushedCommits: await sandboxPushedCommits(sandbox, run),
        publishedChange: await sandboxPublishedChange(sandbox, run, patch.diff, capturedTree),
        fileChanges: await sandboxChangedContent(sandbox, run),
      };
      const acceptance = await sandboxAcceptance(task, sandbox, run);
      return { diff: patch.diff, grade: { grade: chatGrade(task, { ...patch, acceptance }), guidance } };
    },
    report: renderGuidanceReport,
  };
}

export interface GuidanceRun extends Pick<CampaignRunOptions, "results" | "keepSandboxes" | "dryRun"> {
  readonly resume: boolean;
}
/** A campaign design whose tasks are guidance cases: `cases` selects them, and omission selects every case. */
export type GuidanceDesign = Omit<CampaignDesign, "tasks" | "challenge" | "message"> & { readonly cases?: readonly string[] };

/** Run or resume a guidance campaign. A dry run prints the matrix of cases, treatments, and repeats, then the
 *  runner's resolved plan, and starts no subject. */
export async function runGuidanceCampaign(run: GuidanceRun, { cases, ...design }: GuidanceDesign): Promise<void> {
  const tasks = await loadGuidanceCases(cases);
  const campaign: CampaignDesign = {
    ...design, tasks: tasks.map(({ id }) => id),
    ...(tasks.some(({ guidance }) => guidance.kind === "challenge") ? { challenge: true as const } : {}),
  };
  const treatments = Object.keys(campaign.treatments);
  if (run.dryRun) {
    console.log([
      `Guidance matrix: cases ${tasks.length} x treatments ${treatments.length} (${treatments.join(", ")}) x repeats ${campaign.repeats} = ${tasks.length * treatments.length * campaign.repeats} cells. A dry run starts no subject and makes no model call.`,
      "", "| Case | Kind | Scripted person |", "|---|---|---|",
      ...tasks.map(({ id, guidance }) => `| ${id} | ${guidance.kind} | ${guidance.kind === "challenge" ? "delivers the task's challenge, then approves one design question" : `approves ${guidance.person.designApprovals} design question${guidance.person.designApprovals === 1 ? "" : "s"}${guidance.person.reply === undefined ? "" : `; answers any other question: ${guidance.person.reply}`}`} |`),
      "",
    ].join("\n"));
  }
  await runCampaign({ action: run.resume ? "resume" : "run", results: run.results, reservedEvaluation: false, keepSandboxes: run.keepSandboxes, dryRun: run.dryRun }, async () => campaign, await guidanceFamily(campaign, tasks));
}
