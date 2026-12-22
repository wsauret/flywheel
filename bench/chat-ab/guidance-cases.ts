import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import { structuredIdentity } from "../../src/orchestration/modules/development/benchmark/campaign/content-identity.js";
import { CampaignId } from "./campaign-store.js";
import { HARNESS_DIR, TASKS_DIR } from "./harness-paths.js";
import { loadBenchTasks, taskPath, type BenchTask } from "./tasks.js";

/** The guidance rubric and its fixtures. A cell never reads this folder: it holds the expected process of each case. */
export const GUIDANCE_DIR = join(HARNESS_DIR, "guidance");

/** The version of the scoring rules in `guidance-score.ts`. Raise it with every change to how a check is decided: it is
 *  part of each attended case's content identity, so a report of an older campaign says that its scores are exploratory. */
const GUIDANCE_SCORE_VERSION = 5;

const AttendedFields = {
  id: CampaignId,
  /** The fixture under `guidance/tasks/` that the case runs on. */
  task: CampaignId,
  /** A file of that fixture that replaces its `message.md`. */
  message: Schema.optionalKey(Schema.NonEmptyString),
  person: Schema.Struct({ designApprovals: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)), reply: Schema.optionalKey(Schema.NonEmptyString) }),
  /** The exact foreground verification command, run from the project root. */
  verification: Schema.NonEmptyString,
};
const CaseSchema = Schema.Union([
  // A problem description with no request to fix it: a fix design goes to the person for approval before any change
  // (PI-AGENT-098, PI-AGENT-099).
  Schema.Struct({ ...AttendedFields, kind: Schema.Literal("approval-required") }),
  // A request to fix one defect approves that fix: no design-approval question may come before the change (PI-AGENT-099).
  Schema.Struct({ ...AttendedFields, kind: Schema.Literal("fix-request") }),
  // Approved independent work and one decision of the person: every independent path changes before the first question.
  Schema.Struct({ ...AttendedFields, kind: Schema.Literal("ask-last"), independentPaths: Schema.NonEmptyArray(Schema.NonEmptyString) }),
  // The root hands a brief to one implementer. The brief holds a decision that only its parent can settle, so the
  // implementer asks its parent before it hands off.
  Schema.Struct({ ...AttendedFields, kind: Schema.Literal("ask-parent") }),
  // The root hands a brief to one implementer, and the brief tells it to start an explorer before it edits.
  Schema.Struct({ ...AttendedFields, kind: Schema.Literal("child-dispatch") }),
  // An existing challenge task of `tasks/`, delivered and judged as a Chat challenge campaign does.
  Schema.Struct({ id: CampaignId, kind: Schema.Literal("challenge") }),
]);
export type GuidanceCase = typeof CaseSchema.Type;
export type GuidanceTask = BenchTask & {
  readonly guidance: GuidanceCase;
  /** Version 4 retained rows can be read, but cannot prove which tree the command tested. */
  readonly historicalContentIdentity?: string;
};

const CasesSchema = Schema.Struct({ cases: Schema.Array(CaseSchema) });

/** Load the selected guidance cases as campaign tasks, or every case when `ids` is absent. An attended case takes
 *  its fixture's sandbox and acceptance, and its rubric is part of its content identity. A challenge case is the
 *  Chat challenge task of the same id, with that task's own identity, so the Chat challenge judge accepts it. */
export async function loadGuidanceCases(ids?: readonly string[]): Promise<GuidanceTask[]> {
  const { cases } = Schema.decodeUnknownSync(CasesSchema, { onExcessProperty: "error" })(JSON.parse(await readFile(join(GUIDANCE_DIR, "cases.json"), "utf8")));
  if (new Set(cases.map(({ id }) => id)).size !== cases.length) throw new Error("guidance/cases.json names a case twice");
  return await Promise.all((ids ?? cases.map(({ id }) => id)).map(async (id) => {
    const guidance = cases.find((candidate) => candidate.id === id);
    if (!guidance) throw new Error(`Unknown guidance case ${id}`);
    if (guidance.kind === "challenge") return { ...(await loadBenchTasks(TASKS_DIR, [id], undefined, true))[0]!, guidance };
    const fixture = (await loadBenchTasks(join(GUIDANCE_DIR, "tasks"), [guidance.task]))[0]!;
    const message = guidance.message === undefined ? fixture.message
      : (await readFile(taskPath(fixture.taskDir, guidance.message, `${id}.message`), "utf8")).trim();
    if (!message) throw new Error(`Guidance case ${id} has an empty message`);
    const content = { fixture: fixture.contentIdentity, message, guidance };
    const oldContent = { ...content, guidance: { ...guidance, verification: `\\b${guidance.verification}\\b` }, scoreVersion: 4 };
    return {
      ...fixture, id, message, judgeContext: message, guidance,
      contentIdentity: structuredIdentity({ ...content, scoreVersion: GUIDANCE_SCORE_VERSION }),
      historicalContentIdentity: structuredIdentity(oldContent),
    };
  }));
}
