import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { workflowAuditAnswer, workflowAuditFamily, loadWorkflowAuditTasks, prepareWorkflowAuditProject, workflowAuditGrade, workflowAuditSites } from "../../../bench/chat-ab/workflow-audit-family.js";
import { TEST1_WORKFLOW, test1Message, authoredTestMessage, answerReference, SHIPPED_SITES } from "../../../bench/chat-ab/workflow-audit-tests.js";
import { structuredIdentity } from "../../../src/orchestration/modules/development/benchmark/campaign/content-identity.js";
import { temporaryDirectories } from "../../helpers/directories.js";

const temporary = temporaryDirectories();
const files = ["json-parse.ts", "openai-completions.ts", "anthropic.ts", "openai-responses.ts", "heal-messages.ts"];
const tasks = await loadWorkflowAuditTasks(["test1", "test2", "test3", "test4", "test5", "test6", "test7", "test8", "test9", "test10", "test11"]);
const [prepared, authored, voted, understand, panel, audit, plainTrace, plainPanel, question, edit, opener] = tasks;

test("audit tasks use the same request with only the subject's project workflow path changed", async () => {
  for (const [subject, treatment] of [["flywheel", "control"], ["claude-code", "candidate"]] as const) {
    const directory = temporary("audit-project-");
    await prepareWorkflowAuditProject(prepared!, directory, subject);
    const path = subject === "flywheel" ? "review.workflow.yaml" : "review.workflow.js";
    const source = subject === "flywheel" ? TEST1_WORKFLOW.flywheel : TEST1_WORKFLOW.claudeCode;
    expect(await readFile(join(directory, path), "utf8")).toBe(await readFile(source, "utf8"));
    expect(workflowAuditFamily.message(prepared!, treatment, subject)).toBe(test1Message(path));
    expect(workflowAuditFamily.message(authored!, treatment, subject)).toBe(authored!.message);
    expect(workflowAuditFamily.message(voted!, "control", subject)).toBe(voted!.message);
  }
  expect(voted!.message).toContain("until a round finds no new bug");
  await expect(loadWorkflowAuditTasks(["test12"])).rejects.toThrow("Unknown workflow audit test");
});

test("answer tests send one read-only request to both subjects and carry their own reference answer", async () => {
  for (const [task, id] of [[understand!, "test4"], [panel!, "test5"]] as const) {
    const message = await authoredTestMessage(id);
    for (const subject of ["flywheel", "claude-code"] as const) expect(workflowAuditFamily.message(task, "control", subject)).toBe(message);
    expect(message).toContain("Do not change any file in the repository.");
    for (const path of files) expect(message).toContain(`src/orchestration/agent-runtime/llm/${path}`);
    expect(task.reference).toBe(await answerReference(id));
  }
  expect(understand!.message).toContain("Read each file in its own parallel lane");
  expect(panel!.message).toContain("three independent judges score every draft on correctness, risk, and size of change");
  expect(understand!.reference).toContain("json-parse.ts:155-162");
  expect(panel!.reference).toContain("What a good design must keep");
});

test("plain tests restate tests 2, 4, and 5 without naming a workflow or a shape, and keep their grading", () => {
  for (const task of [audit!, plainTrace!, plainPanel!]) {
    expect(task.message.toLowerCase()).not.toContain("workflow");
    for (const path of files) expect(task.message).toContain(`src/orchestration/agent-runtime/llm/${path}`);
  }
  expect(audit!.reference).toBeNull();
  expect(plainTrace!.reference).toBe(understand!.reference);
  expect(plainPanel!.reference).toBe(panel!.reference);
  for (const task of [plainTrace!, plainPanel!]) {
    expect(task.message).toContain("Do not change any file in the repository.");
    expect(task.message).not.toContain("parallel lane");
    expect(task.message).not.toContain("judges");
  }
});

test("small tasks that need no workflow carry their own reference answer and name the five files", async () => {
  for (const [task, id] of [[question!, "test9"], [edit!, "test10"], [opener!, "test11"]] as const) {
    expect(task.reference).toBe(await answerReference(id));
    expect(task.message.toLowerCase()).not.toContain("workflow");
    for (const path of files) expect(task.message).toContain(`src/orchestration/agent-runtime/llm/${path}`);
  }
  expect(edit!.message).toContain("Change nothing else.");
});

test("bug audit identities stay fixed for recorded campaigns, and an answer test's identity covers its reference", async () => {
  // Campaigns recorded before the answer tests existed validate against these identities. A change here is a
  // deliberate break of every recorded test 1 to 3 campaign.
  // The 2026-10-23 cut-tool-args Challenge section changed WHY.md, so audit campaigns recorded before it do not validate against the new identities.
  // The 2026-10-29 removal of unpublished scratch-path citations from cut-tool-args WHY.md breaks them again.
  // The 2026-10-29 rewrite of the prepared test 1 workflows in the phase grammar breaks them again.
  // The 2026-11-06 move of the cut-tool-args fixture to a public base commit with a sandbox.patch, and the
  // shipped sites remapped to that fixture, break them again: test 1 to 3 campaigns recorded before it ran
  // on a commit that is not public, and they stay read-only evidence that no longer validates.
  expect(Object.fromEntries(tasks.slice(0, 3).map(({ id, contentIdentity }) => [id, contentIdentity]))).toEqual({
    test1: "0509ac62a17916c2820e76a005c3f8040cd9bcccd928fca418c5d7ccfee02892",
    test2: "9e3c14727b0b14c61dadd793705db578d7506999e667df5a04f963f396b42f3e",
    test3: "82d1d106acde9c2df5adbcbeaded77470a08dda19a49930a569befb130a353be",
  });
  const why = await readFile(join(tasks[0]!.fixture.taskDir, "WHY.md"), "utf8");
  for (const task of [understand!, panel!]) {
    const { id, fixture, message, reference } = task;
    expect(task.contentIdentity).toBe(structuredIdentity({ id, fixture: fixture.contentIdentity, why, message, reference }));
  }
});

test("only bug audits grade shipped ranges across the whole handoff", () => {
  const [parser, completions] = SHIPPED_SITES;
  const key = (site: typeof parser) => `${site!.path}:${site!.lines[0]}-${site!.lines[1]}`;
  expect(workflowAuditGrade({ summary: "json-parse.ts:189 is wrong", detail: "openai-completions.ts:160" })).toEqual({ [key(parser)]: true, [key(completions)]: false });
  const handoff = { summary: "Two bugs.", kept_bugs: [{ site: "json-parse.ts:189" }, { site: "openai-completions.ts:154" }] };
  expect(workflowAuditSites(authored!, handoff)).toEqual({ [key(parser)]: true, [key(completions)]: true });
  expect(Object.values(workflowAuditSites(authored!, undefined) ?? {})).toEqual([false, false]);
  expect(workflowAuditSites(understand!, handoff)).toBeNull();
  expect(workflowAuditSites(panel!, handoff)).toBeNull();
});

test("the judged answer is the summary followed by each filled result field", () => {
  expect(workflowAuditAnswer({ summary: "Kept one bug.", kept: [{ site: "a.ts:1" }], rejected: [], note: "" })).toBe(`Kept one bug.\n\nkept:\n${JSON.stringify([{ site: "a.ts:1" }], null, 2)}`);
  expect(workflowAuditAnswer({ summary: "Only a summary." })).toBe("Only a summary.");
  expect(workflowAuditAnswer(undefined)).toBeNull();
});
