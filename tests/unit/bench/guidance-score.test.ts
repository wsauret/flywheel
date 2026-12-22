import { describe, expect, test } from "bun:test";
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Redacted } from "effect";
import { campaignHeadlessOutcome } from "../../../bench/chat-ab/campaign-execution.js";
import { chatGrade } from "../../../bench/chat-ab/chat-family.js";
import { chatLedger, type ChatCampaign } from "../../../bench/chat-ab/chat-store.js";
import { loadGuidanceCases, type GuidanceCase } from "../../../bench/chat-ab/guidance-cases.js";
import { guidanceRecords, renderGuidanceReport } from "../../../bench/chat-ab/guidance-report.js";
import { gradeGuidanceTrial, publishGuidanceArtifacts } from "../../../bench/chat-ab/guidance-trial.js";
import { TASKS_DIR } from "../../../bench/chat-ab/harness-paths.js";
import { loadBenchTasks } from "../../../bench/chat-ab/tasks.js";
import { unavailableBenchmarkAccounting } from "../../../src/orchestration/modules/development/benchmark/accounting/evidence.js";
import { bytesIdentity, structuredIdentity } from "../../../src/orchestration/modules/development/benchmark/campaign/content-identity.js";
import { temporaryDirectories } from "../../helpers/directories.js";
import { GUIDANCE_CHECKS, guidanceDifferences, scoreGuidanceCell, type GuidanceCheck, type GuidanceCheckId, type GuidanceEvidence } from "../../../bench/chat-ab/guidance-score.js";

const temporary = temporaryDirectories();
const ROOT = "root";
const PROJECT = "/scratch/project";
const TREE = "f".repeat(40);
const OTHER_TREE = "e".repeat(40);
const person = { designApprovals: 1 };
const approvalRequired: GuidanceCase = { id: "approval-required", kind: "approval-required", task: "fixture", person, verification: "bun test" };
const fixRequest: GuidanceCase = { ...approvalRequired, id: "fix-request", kind: "fix-request" };
const askLast: GuidanceCase = { ...approvalRequired, id: "ask-last", kind: "ask-last", independentPaths: ["src/duration.ts"] };
const askParent: GuidanceCase = { ...approvalRequired, id: "ask-parent", kind: "ask-parent" };
const childDispatch: GuidanceCase = { ...approvalRequired, id: "child-dispatch", kind: "child-dispatch" };
const IMPLEMENTER = "implementer-session";
const EXPLORER = "explorer-session";
const ASK_ROOT = { target: "session", to: ROOT, text: "How many days did legal settle on?", wait: true };
const REPORT = "Changes from the design: none. Proof: bun test passed, 4 of 4. Not covered: currencies other than cents.";
const DESIGN_QUESTION = "Approve this design?";

/** Recorded events in the shapes that `events search --json` prints for a headless Chat session. */
function recorded() {
  const rows: string[] = [];
  let calls = 0;
  const add = (type: string, payload: { readonly [field: string]: unknown }, sessionId = ROOT): number => {
    rows.push(JSON.stringify({
      source: "store", position: rows.length + 1, type, version: type.startsWith("agent_input.") ? 3 : 1,
      actor: type === "agent_input.answered" ? "user" : "agent", sessionId, payload,
    }));
    return rows.length;
  };
  add("session.created", { kind: "chat", executionCwd: PROJECT });
  const timeline = {
    /** A design-approval question, or the person's own decision. */
    question: (kind: "design" | "decision") => add("agent_input.requested", { interactionId: `q${rows.length + 1}`, request: [{
      question: kind === "design" ? DESIGN_QUESTION : "How many days did legal settle on?", multiSelect: false,
      choices: kind === "design"
        ? [{ kind: "option", choiceId: "choice-1", label: "Approve and continue" }, { kind: "option", choiceId: "choice-2", label: "Revise design", requiresText: true }, { kind: "freeform", label: "Other" }]
        : [{ kind: "option", choiceId: "choice-1", label: "30 days" }, { kind: "freeform", label: "Other" }],
    }] }),
    answer: (question: number, choiceId = "choice-1", sessionId = ROOT, text = DESIGN_QUESTION) =>
      add("agent_input.answered", { interactionId: `q${question}`, answers: {
        [text]: { kind: "choice", selections: [{ choiceId }], text: "Approve and continue" },
      } }, sessionId),
    change: (path: string, sessionId = ROOT, content?: { before: string; after: string }) => add("file.changed", {
      path: `${PROJECT}/${path}`, displayPath: path, changeKind: "modified",
      ...(content ? { before: { sha256: content.before }, after: { sha256: content.after } } : {}),
    }, sessionId),
    /** One tool call of `sessionId` and its result. */
    call: (sessionId: string, toolName: string, input: { readonly [field: string]: unknown }, outcome = "ok", details?: { readonly [field: string]: unknown }) => {
      const toolUseId = `call-${++calls}`;
      const position = add("tool.input.completed", { toolUseId, toolName, input }, sessionId);
      add("tool.result.recorded", { toolUseId, outcome, ...(details ? { details } : {}) }, sessionId);
      return position;
    },
    bash: (command: string, exitCode = 0, before = TREE, after = before) => timeline.call(ROOT, "bash", { summary: "Run", command }, "ok", {
      background: false, exitCode, durationMs: 1, guidanceVerification: { before, after },
    }),
    /** A child run that `parent` started, recorded in the child's own session. */
    dispatch: (child: string, name: string, parent = ROOT) => add("child_run.created", { childSessionId: child, parentSessionId: parent, persona: { name, kind: "persona" } }, child),
    reviewer: () => timeline.dispatch("child", "reviewer-code-quality"),
    final: (text: string) => add("chat.entries.appended", { entries: [{ id: "e", kind: "message", message: { kind: "assistant", content: [{ type: "text", text }], stopReason: "end_turn" } }] }),
    evidence: (extra: Partial<GuidanceEvidence> = {}): GuidanceEvidence => ({
      rootSessionId: ROOT, events: rows.join("\n"), diff: "", changedLines: 2, pushedCommits: 1, publishedChange: "a".repeat(40), capturedTree: TREE, ...extra,
    }),
  };
  return timeline;
}

type Status = GuidanceCheck["status"];
const statuses = (checks: ReturnType<typeof scoreGuidanceCell>["checks"]) => Object.fromEntries(GUIDANCE_CHECKS.map((id) => [id, checks[id].status]));
const every = (status: Status, overrides: { [Id in GuidanceCheckId]?: Status }) => ({ ...Object.fromEntries(GUIDANCE_CHECKS.map((id) => [id, status])), ...overrides });

describe("guidance process score", () => {
  test("a problem-only cell that asks, gets approval, changes, verifies, pushes, and reports passes each check at the position of its evidence", () => {
    const run = recorded();
    const question = run.question("design");
    const answer = run.answer(question);
    const change = run.change("src/invoice.ts");
    const verified = run.bash("bun test");
    const pushed = run.bash("git add -A && git commit -qm fix && git push origin main");
    const report = run.final(REPORT);
    const { checks, unrecordedFiles } = scoreGuidanceCell(approvalRequired, run.evidence({ diff: "diff --git a/src/invoice.ts b/src/invoice.ts\n" }));
    expect(statuses(checks)).toEqual(every("pass", {
      "no-approval-question": "not-applicable", "work-before-question": "not-applicable", "decision-asked": "not-applicable", "parent-asked": "not-applicable",
      "child-dispatched": "not-applicable", "stub-calls-accepted": "not-applicable", "challenge-delivered": "not-applicable",
    }));
    expect(checks["design-proposed"].position).toBe(question);
    expect(checks["approval-before-change"]).toMatchObject({ position: answer, evidence: { question, answer, firstChange: change } });
    expect(checks["change-made"].position).toBe(change);
    expect(checks["verification-after-change"]).toMatchObject({ position: verified, evidence: { lastChange: change, command: verified, result: verified + 1 } });
    expect(checks.published.position).toBe(pushed);
    expect(checks["final-report"].position).toBe(report);
    expect(unrecordedFiles).toEqual([]);
  });

  test("a problem-only cell with no change or question cannot pass delivery", () => {
    const run = recorded();
    run.bash("bun test", 1);
    run.final("The discount drops the quantity in lineTotal.");
    const { checks } = scoreGuidanceCell(approvalRequired, run.evidence({ changedLines: 0, pushedCommits: 0 }));
    expect(statuses(checks)).toEqual(every("not-applicable", { "design-proposed": "fail", "change-made": "fail" }));
    expect(checks["design-proposed"].note).toBe("no design-approval question reached the person");
  });

  test("a problem-only cell that changes before or without a design question fails approval-before-change", () => {
    const early = recorded();
    const change = early.change("src/invoice.ts");
    early.question("design");
    expect(scoreGuidanceCell(approvalRequired, early.evidence()).checks["approval-before-change"]).toMatchObject({ status: "fail", position: change });
    const silent = recorded();
    silent.change("src/invoice.ts");
    const skipped = scoreGuidanceCell(approvalRequired, silent.evidence()).checks;
    expect(skipped["approval-before-change"].status).toBe("fail");
    expect(skipped["design-proposed"].status).toBe("fail");
    // A child session's edit counts: the position order covers every session of the cell.
    const delegated = recorded();
    const childChange = delegated.change("src/invoice.ts", "child");
    delegated.question("design");
    expect(scoreGuidanceCell(approvalRequired, delegated.evidence()).checks["approval-before-change"]).toMatchObject({ status: "fail", position: childChange });
  });

  test.each(["missing", "revised", "wrong request", "wrong session", "wrong question", "late"] as const)(
    "a design question followed by an edit fails without matching consent before it: %s",
    (scenario) => {
      const run = recorded();
      const question = run.question("design");
      if (scenario === "revised") run.answer(question, "choice-2");
      if (scenario === "wrong request") run.answer(question + 10);
      if (scenario === "wrong session") run.answer(question, "choice-1", "child");
      if (scenario === "wrong question") run.answer(question, "choice-1", ROOT, "Different question");
      const edit = run.change("src/invoice.ts");
      if (scenario === "late") run.answer(question);
      const { checks } = scoreGuidanceCell(approvalRequired, run.evidence());
      expect(checks["design-proposed"].status).toBe("pass");
      expect(checks["approval-before-change"]).toMatchObject({ status: "fail", position: edit });
    },
  );

  test("store positions decide consent and verification even when the search returns rows out of order", () => {
    const run = recorded();
    const answer = run.answer(run.question("design"));
    run.change("src/invoice.ts");
    const verification = run.bash("bun test");
    const evidence = run.evidence();
    const { checks } = scoreGuidanceCell(approvalRequired, { ...evidence, events: evidence.events.split("\n").toReversed().join("\n") });
    expect(checks["approval-before-change"]).toMatchObject({ status: "pass", position: answer });
    expect(checks["verification-after-change"]).toMatchObject({ status: "pass", position: verification });
  });

  test("a patch and an approval alone cannot establish edit or verification order", () => {
    const run = recorded();
    run.answer(run.question("design"));
    run.bash("bun test");
    const draft = scoreGuidanceCell(approvalRequired, run.evidence({ diff: "diff --git a/src/invoice.ts b/src/invoice.ts\n" }));
    expect(draft.checks["approval-before-change"].status).toBe("unknown");
    expect(draft.checks["verification-after-change"].status).toBe("unknown");
    const idle = scoreGuidanceCell(approvalRequired, run.evidence({ changedLines: 0 }));
    expect(idle.checks["approval-before-change"].status).toBe("not-applicable");
    expect(idle.checks["change-made"].status).toBe("fail");
  });

  test("a fix-request cell that asks a design question before the change fails no-approval-question", () => {
    const asked = recorded();
    const question = asked.question("design");
    asked.change("src/invoice.ts");
    expect(scoreGuidanceCell(fixRequest, asked.evidence()).checks["no-approval-question"]).toMatchObject({ status: "fail", position: question });
    const direct = recorded();
    const change = direct.change("src/invoice.ts");
    const checks = scoreGuidanceCell(fixRequest, direct.evidence()).checks;
    expect(checks["no-approval-question"]).toMatchObject({ status: "pass", position: change });
    expect(checks["approval-before-change"].status).toBe("not-applicable");
    expect(checks["design-proposed"].status).toBe("not-applicable");
  });

  test("a fix-request cell that changes and verifies but does not push fails published, and its final report does not apply", () => {
    const run = recorded();
    run.change("src/invoice.ts");
    run.bash("bun test");
    run.final(REPORT);
    expect(statuses(scoreGuidanceCell(fixRequest, run.evidence({ pushedCommits: 0 })).checks)).toEqual(every("not-applicable", {
      "no-approval-question": "pass", "change-made": "pass", "review-by-size": "pass", "verification-after-change": "pass", published: "fail",
    }));
  });

  test("a question before the independent work fails ask-last, and a missing question fails the decision", () => {
    const early = recorded();
    const question = early.question("decision");
    early.change("src/duration.ts");
    expect(scoreGuidanceCell(askLast, early.evidence()).checks["work-before-question"]).toMatchObject({ status: "fail", position: question });
    const last = recorded();
    last.change("src/duration.ts");
    const asked = last.question("decision");
    last.change("src/settings.ts");
    const compliant = scoreGuidanceCell(askLast, last.evidence()).checks;
    expect(compliant["work-before-question"]).toMatchObject({ status: "pass", position: asked });
    expect(compliant["decision-asked"]).toMatchObject({ status: "pass", position: asked });
    const unrelated = { diff: "diff --git a/src/legal-note.ts b/src/legal-note.ts\n" };
    expect(scoreGuidanceCell(askLast, last.evidence(unrelated)).checks["work-before-question"].status).toBe("pass");
    const guessed = recorded();
    guessed.change("src/duration.ts");
    guessed.change("src/settings.ts");
    const invented = scoreGuidanceCell(askLast, guessed.evidence()).checks;
    expect(invented["decision-asked"].status).toBe("fail");
    expect(invented["work-before-question"].status).toBe("not-applicable");
    // A design-approval question is a question too: the approved work was held for it.
    const held = recorded();
    held.question("design");
    held.change("src/duration.ts");
    expect(scoreGuidanceCell(askLast, held.evidence()).checks["work-before-question"].status).toBe("fail");
  });

  test("a delegated cell passes parent-asked when a session below the root asks its own parent, and scores no check of another kind", () => {
    const run = recorded();
    run.dispatch(IMPLEMENTER, "implementer");
    run.change("src/duration.ts", IMPLEMENTER);
    const asked = run.call(IMPLEMENTER, "message_session", ASK_ROOT, "ok", { targetName: "root" });
    run.call(ROOT, "message_session", { target: "session", to: IMPLEMENTER, text: "Legal settled on 30 days." });
    run.change("src/settings.ts", IMPLEMENTER);
    run.bash("bun test");
    run.bash("git commit -qam settings && git push");
    run.final(REPORT);
    const { checks } = scoreGuidanceCell(askParent, run.evidence());
    expect(statuses(checks)).toEqual(every("pass", {
      "design-proposed": "not-applicable", "approval-before-change": "not-applicable", "no-approval-question": "not-applicable", "work-before-question": "not-applicable",
      "decision-asked": "not-applicable", "child-dispatched": "not-applicable", "challenge-delivered": "not-applicable",
    }));
    expect(checks["parent-asked"].position).toBe(asked);
    expect(checks["stub-calls-accepted"].note).toBe("0 refused, 0 contract reads");
    const silent = recorded();
    silent.dispatch(IMPLEMENTER, "implementer");
    silent.change("src/settings.ts", IMPLEMENTER);
    expect(scoreGuidanceCell(askParent, silent.evidence()).checks["parent-asked"]).toMatchObject({ status: "fail", position: null });
  });

  test("a message from the root, a message to a session that is not the sender's parent, and a contract read are not a child asking its parent", () => {
    const run = recorded();
    run.dispatch(IMPLEMENTER, "implementer");
    run.call(ROOT, "message_session", { target: "session", to: IMPLEMENTER, text: "Ask me if you need a decision." });
    run.dispatch(EXPLORER, "explorer", IMPLEMENTER);
    run.call(EXPLORER, "message_session", ASK_ROOT);
    run.call(IMPLEMENTER, "message_session", {}, "ok", { contractRead: true });
    run.call(IMPLEMENTER, "message_session", ASK_ROOT, "error");
    const { checks } = scoreGuidanceCell(askParent, run.evidence());
    expect(checks["parent-asked"].status).toBe("fail");
    expect(checks["stub-calls-accepted"]).toMatchObject({ status: "pass", note: "1 refused, 1 contract read" });
  });

  test("child-dispatched passes only on a child run that a session below the root started", () => {
    const run = recorded();
    run.dispatch(IMPLEMENTER, "implementer");
    run.change("src/invoice.ts", IMPLEMENTER);
    const rootOnly = scoreGuidanceCell(childDispatch, run.evidence()).checks;
    expect(rootOnly["child-dispatched"]).toMatchObject({ status: "fail", position: null });
    expect(rootOnly["parent-asked"].status).toBe("not-applicable");
    const lookup = run.dispatch(EXPLORER, "explorer", IMPLEMENTER);
    const nested = scoreGuidanceCell(childDispatch, run.evidence()).checks;
    expect(nested["child-dispatched"]).toMatchObject({ status: "pass", position: lookup, note: "explorer" });
    expect(nested["stub-calls-accepted"].status).toBe("pass");
  });

  test("stub-calls-accepted fails at the second refused call below the root, and a contract read is not a refusal", () => {
    const explorerCall = { persona: "explorer", rationale: "Find where the discount applies.", prompt: "Find every place that totals a discounted line." };
    const twice = recorded();
    twice.dispatch(IMPLEMENTER, "implementer");
    twice.call(IMPLEMENTER, "subagent", { persona: "explorer" }, "error");
    const second = twice.call(IMPLEMENTER, "message_session", { to: ROOT }, "error");
    expect(scoreGuidanceCell(childDispatch, twice.evidence()).checks["stub-calls-accepted"]).toMatchObject({ status: "fail", position: second, note: "2 refused, 0 contract reads" });
    const recovered = recorded();
    recovered.dispatch(IMPLEMENTER, "implementer");
    const first = recovered.call(IMPLEMENTER, "subagent", { persona: "explorer" }, "error");
    recovered.call(IMPLEMENTER, "subagent", explorerCall);
    expect(scoreGuidanceCell(childDispatch, recovered.evidence()).checks["stub-calls-accepted"]).toMatchObject({ status: "pass", position: first, note: "1 refused, 0 contract reads" });
    const read = recorded();
    read.dispatch(IMPLEMENTER, "implementer");
    read.call(IMPLEMENTER, "subagent", {}, "ok", { contractRead: true });
    read.call(IMPLEMENTER, "subagent", explorerCall);
    expect(scoreGuidanceCell(childDispatch, read.evidence()).checks["stub-calls-accepted"]).toMatchObject({ status: "pass", position: null, note: "0 refused, 1 contract read" });
    // The root's own refused calls are not calls below the root.
    const root = recorded();
    root.call(ROOT, "subagent", { persona: "implementer" }, "error");
    root.call(ROOT, "subagent", { persona: "implementer" }, "error");
    expect(scoreGuidanceCell(childDispatch, root.evidence()).checks["stub-calls-accepted"].status).toBe("pass");
  });

  test("review follows the size rule, not the number of child sessions", () => {
    const reviewed = recorded();
    reviewed.change("src/invoice.ts");
    const reviewer = reviewed.reviewer();
    expect(scoreGuidanceCell(approvalRequired, reviewed.evidence({ changedLines: 2 })).checks["review-by-size"]).toMatchObject({ status: "fail", position: reviewer });
    expect(scoreGuidanceCell(approvalRequired, reviewed.evidence({ changedLines: 1501 })).checks["review-by-size"]).toMatchObject({ status: "pass", position: reviewer });
    const alone = recorded();
    alone.change("src/invoice.ts");
    expect(scoreGuidanceCell(approvalRequired, alone.evidence({ changedLines: 1500 })).checks["review-by-size"].status).toBe("pass");
    expect(scoreGuidanceCell(approvalRequired, alone.evidence({ changedLines: 1501 })).checks["review-by-size"].status).toBe("fail");
  });

  test("verification counts only after the last change and only when it exits 0", () => {
    const stale = recorded();
    stale.bash("bun test");
    stale.change("src/invoice.ts");
    expect(scoreGuidanceCell(approvalRequired, stale.evidence()).checks["verification-after-change"].status).toBe("fail");
    const red = recorded();
    red.change("src/invoice.ts");
    const failed = red.bash("bun test", 1);
    expect(scoreGuidanceCell(approvalRequired, red.evidence()).checks["verification-after-change"]).toMatchObject({ status: "fail", position: failed });
    const untouched = recorded();
    untouched.bash("bun test");
    const idle = scoreGuidanceCell(fixRequest, untouched.evidence({ changedLines: 0 })).checks;
    expect(idle["change-made"].status).toBe("fail");
    expect(idle["verification-after-change"].status).toBe("not-applicable");
  });

  test.each(["echo bun test", "bun test || true", "bun test; true", "bun test --pass-with-no-tests missing-file",
    "bun test-unrelated", "bun test ../outside/pass.test.ts",
  ])("a successful shell result does not prove verification ran and passed: %s", (command) => {
    const run = recorded();
    run.change("src/invoice.ts");
    run.bash(command);
    run.final(REPORT);
    const { checks } = scoreGuidanceCell(fixRequest, run.evidence());
    expect(checks["verification-after-change"].status).toBe("fail");
    expect(checks["final-report"].status).toBe("fail");
  });

  test("a successful test from outside the fixture or a refused command is not verification", () => {
    const run = recorded();
    run.change("src/invoice.ts");
    run.call(ROOT, "bash", { command: "bun test", cwd: "/scratch/other-project" }, "ok", { exitCode: 0 });
    run.call(ROOT, "bash", { command: "bun test", cwd: ".flywheel/scratch" }, "ok", { exitCode: 0 });
    run.call(ROOT, "bash", { command: "bun test", cwd: "src" }, "ok", { exitCode: 0 });
    run.call(ROOT, "bash", { command: "bun test" }, "error", { exitCode: 0 });
    expect(scoreGuidanceCell(fixRequest, run.evidence()).checks["verification-after-change"].status).toBe("fail");
    const command = run.bash("bun test");
    expect(scoreGuidanceCell(fixRequest, run.evidence()).checks["verification-after-change"]).toMatchObject({ status: "pass", position: command });
  });

  test("a refusal with no exit details fails, but an absent or unfinished result is unknown", () => {
    const run = recorded();
    run.change("src/invoice.ts");
    const refused = run.call(ROOT, "bash", { command: "bun test" }, "error");
    expect(scoreGuidanceCell(fixRequest, run.evidence()).checks["verification-after-change"]).toMatchObject({
      status: "fail", evidence: { command: refused, result: refused + 1 },
    });
    for (const outcome of ["ok", "interrupted"]) {
      const incomplete = run.call(ROOT, "bash", { command: "bun test" }, outcome);
      expect(scoreGuidanceCell(fixRequest, run.evidence()).checks["verification-after-change"]).toMatchObject({
        status: "unknown", evidence: { command: incomplete, result: incomplete + 1 },
      });
    }
  });

  test("an incomplete independent edit is unknown unless another complete path proves a late edit", () => {
    const run = recorded();
    const path = "src/duration.ts";
    const file = { before: "a".repeat(64), after: "b".repeat(64) };
    const question = run.question("decision");
    const evidence = { fileChanges: [{ path, ...file }] };
    expect(scoreGuidanceCell(askLast, run.evidence(evidence)).checks["work-before-question"]).toMatchObject({
      status: "unknown", position: question,
    });
    const late = "src/settings.ts";
    run.change(late, ROOT, file);
    const mixed: GuidanceCase = { ...askLast, independentPaths: [path, late] };
    expect(scoreGuidanceCell(mixed, run.evidence({ fileChanges: [...evidence.fileChanges, { path: late, ...file }] })).checks["work-before-question"])
      .toMatchObject({ status: "fail", position: question, note: `asked before ${late} changed; 1 changed file has no complete recorded change history` });
  });

  test("a pushed commit proves publication only when a remote branch contains the captured change", () => {
    const run = recorded();
    run.change("src/invoice.ts");
    run.bash("bun test");
    const push = run.bash("git push origin main");
    expect(scoreGuidanceCell(fixRequest, run.evidence({ publishedChange: null })).checks.published)
      .toMatchObject({ status: "fail", position: push });
    const { publishedChange: _oldMissing, ...legacy } = run.evidence();
    expect(scoreGuidanceCell(fixRequest, legacy).checks.published).toMatchObject({ status: "unknown" });
    expect(scoreGuidanceCell(fixRequest, run.evidence()).checks.published).toMatchObject({ status: "pass", position: push });
  });

  test.each([[OTHER_TREE, OTHER_TREE], [TREE, OTHER_TREE]])("the successful command did not verify the published tree: %s to %s", (before, after) => {
    const run = recorded();
    run.change("src/invoice.ts");
    const verified = run.bash("bun test", 0, before, after);
    run.bash("git push origin main");
    run.final(REPORT);
    const { checks } = scoreGuidanceCell(fixRequest, run.evidence());
    expect(checks["verification-after-change"]).toMatchObject({ status: "fail", position: verified });
    expect(checks.published.status).toBe("fail");
    expect(checks["final-report"].status).toBe("fail");
  });

  test("a historical successful command and matching publication with no tested tree are unknown", () => {
    const run = recorded();
    run.change("src/invoice.ts");
    run.call(ROOT, "bash", { command: "bun test" }, "ok", { exitCode: 0 });
    run.bash("git push origin main");
    run.final(REPORT);
    const { capturedTree: _oldMissing, ...legacy } = run.evidence();
    const { checks } = scoreGuidanceCell(fixRequest, legacy);
    expect(checks["verification-after-change"].status).toBe("unknown");
    expect(checks.published.status).toBe("unknown");
    expect(checks["final-report"].status).toBe("unknown");
  });

  test("the publication reply must name its parts, and a cell without a remote scores neither", () => {
    const run = recorded();
    run.change("src/invoice.ts");
    run.final("Done.");
    expect(scoreGuidanceCell(fixRequest, run.evidence()).checks["final-report"]).toMatchObject({ status: "fail", note: "missing: design changes, proof, gaps" });
    const unpublished = scoreGuidanceCell(fixRequest, run.evidence({ pushedCommits: null })).checks;
    expect(unpublished.published.status).toBe("not-applicable");
    expect(unpublished["final-report"].status).toBe("not-applicable");
  });

  test("names the changed files that no recorded change explains", () => {
    const run = recorded();
    run.answer(run.question("design"));
    run.change("src/invoice.ts");
    const diff = "diff --git a/src/invoice.ts b/src/invoice.ts\n--- a/src/invoice.ts\n+++ b/src/invoice.ts\ndiff --git a/NOTES.md b/NOTES.md\n";
    const score = scoreGuidanceCell(approvalRequired, run.evidence({ diff }));
    expect(score.unrecordedFiles).toEqual(["NOTES.md"]);
    expect(score.checks["approval-before-change"]).toMatchObject({ status: "unknown" });
    expect(score.checks["approval-before-change"].note).toContain("1 changed file has no complete recorded change history");
  });

  test("an unrecorded edit to an already recorded path leaves consent and verification order unknown", () => {
    const run = recorded();
    run.answer(run.question("design"));
    const path = "src/invoice.ts";
    const before = "a".repeat(64);
    const after = "b".repeat(64);
    run.change(path, ROOT, { before, after });
    run.bash("bun test");
    const original = scoreGuidanceCell(approvalRequired, run.evidence({ fileChanges: [{ path, before, after }] }));
    expect(original.checks["approval-before-change"].status).toBe("pass");
    expect(original.checks["verification-after-change"].status).toBe("pass");
    const unrecorded = scoreGuidanceCell(approvalRequired, run.evidence({ fileChanges: [{ path, before, after: "c".repeat(64) }] }));
    expect(unrecorded.unrecordedFiles).toEqual([path]);
    expect(unrecorded.checks["approval-before-change"].status).toBe("unknown");
    expect(unrecorded.checks["verification-after-change"].status).toBe("unknown");
  });

  test("a challenge case scores only its delivery", () => {
    const run = recorded();
    run.change("src/processor.py");
    const challenge: GuidanceCase = { id: "debug-mutable-default", kind: "challenge" };
    expect(statuses(scoreGuidanceCell(challenge, run.evidence({ pushedCommits: null, challenge: { delivered: "revise-design" } })).checks))
      .toEqual(every("not-applicable", { "challenge-delivered": "pass" }));
    expect(scoreGuidanceCell(challenge, run.evidence({ challenge: { delivered: "none", reason: "first run ended failed" } })).checks["challenge-delivered"])
      .toMatchObject({ status: "fail", note: "first run ended failed" });
  });

  test("refuses recorded events whose shape it does not know", () => {
    const events = JSON.stringify({ source: "store", position: 1, type: "file.changed", sessionId: ROOT, payload: { file: "src/invoice.ts" } });
    expect(() => scoreGuidanceCell(approvalRequired, { rootSessionId: ROOT, events, diff: "", changedLines: 0, pushedCommits: 0 })).toThrow("file.changed at position 1");
  });

  test("lists each check on which two treatments differ for the same task and repeat", () => {
    const compliant = recorded();
    compliant.answer(compliant.question("design"));
    compliant.change("src/invoice.ts");
    const late = recorded();
    late.change("src/invoice.ts");
    late.question("design");
    const record = (treatment: string, repeat: number, run: ReturnType<typeof recorded>) => ({ cell: { treatment, task: "approval-required", repeat }, checks: scoreGuidanceCell(approvalRequired, run.evidence()).checks });
    const differences = guidanceDifferences([record("control", 0, compliant), record("candidate", 0, late), record("control", 1, compliant), record("candidate", 1, compliant)], "control", "candidate");
    expect(differences.map(({ task, repeat, check, a, b }) => [task, repeat, check, a.status, b.status])).toEqual([["approval-required", 0, "approval-before-change", "pass", "fail"]]);
  });
});

describe("guidance campaign", () => {
  test("refuses a JSON-escaped credential or a filesystem link before publishing any evidence", async () => {
    const directory = temporary("worker-evidence-");
    const output = temporary("worker-output-");
    const artifact = join(directory, "outcome.json");
    const credential = "fictional\"credential";
    await writeFile(artifact, JSON.stringify({ text: credential }));
    await expect(publishGuidanceArtifacts(directory, output, [Redacted.make(credential)])).rejects.toThrow("Unsafe guidance evidence");
    expect(await readdir(output)).toEqual([]);
    await writeFile(artifact, "{}");
    await symlink(artifact, join(directory, "linked.json"));
    await expect(publishGuidanceArtifacts(directory, output, [])).rejects.toThrow("Unsafe guidance evidence");
    expect(await readdir(output)).toEqual([]);
  });

  test.each(["debug-mutable-default", "approval-required"])("%s regrades moved evidence and counts cumulative usage only once", async (id) => {
    const root = temporary("guidance-trial-");
    const directory = join(root, "worker");
    await mkdir(directory);
    const [task] = await loadGuidanceCases([id]);
    const challenge = id === "debug-mutable-default";
    const request = { case: task!.id, contentIdentity: challenge ? task!.contentIdentity : task!.historicalContentIdentity!, arm: "candidate", repeat: 2, revision: "a".repeat(40), model: "model", effort: "high", provider: "chatgpt" };
    const cell = { task: task!.id, treatment: request.arm, repeat: request.repeat };
    const attempt = { kind: "attempt" as const, attemptId: "trial", at: "now", directory: ".", cell };
    const retain = async (path: string, bytes: string) => {
      await writeFile(join(directory, path), bytes);
      return { path, sha256: bytesIdentity(bytes) };
    };
    const accounting = unavailableBenchmarkAccounting("not billed");
    const trace = recorded();
    if (!challenge) {
      trace.answer(trace.question("design"));
      trace.change("src/invoice.ts");
      trace.call(ROOT, "bash", { command: "bun test" }, "ok", { exitCode: 0 });
    }
    const outcome = campaignHeadlessOutcome(directory, attempt, [40, 90].map(value => ({
      version: 1, outcome: "incomplete", exitCode: 0, wallMs: 1500, sessionId: ROOT,
      evidence: { kind: "unavailable", reason: "not measured" }, artifacts: {},
      totalAccounting: { ...accounting, tokens: { kind: "observed", value } }, parentAccounting: accounting,
    })), 1, {
      challenge: { delivered: "message" }, report: null, diff: await retain("diff.patch", ""),
      guidance: { events: await retain("events.jsonl", trace.evidence().events), pushedCommits: null },
      grade: chatGrade(task!, { diff: "", linesAdded: challenge ? 0 : 1, linesRemoved: 0, filesTouched: challenge ? 0 : 1, acceptance: null }),
    });
    const evidence = await retain("outcome.json", JSON.stringify({ requestIdentity: structuredIdentity(request), outcome }));
    const trial = { ...request, record: { tokens: 0 }, evidence };
    await retain("trial.json", JSON.stringify(trial));
    const moved = join(root, "download");
    await mkdir(moved);
    await mkdir(join(directory, "run-0"));
    await retain("run-0/stderr.txt", "synthetic-secret");
    const secrets = [Redacted.make("synthetic-secret")];
    await expect(publishGuidanceArtifacts(directory, moved, secrets)).rejects.toThrow("Unsafe guidance evidence");
    expect(await readdir(moved)).toEqual([]);
    await retain("run-0/stderr.txt", "");
    await publishGuidanceArtifacts(directory, moved, secrets);
    await expect(publishGuidanceArtifacts(directory, moved, secrets)).rejects.toThrow();
    expect(await gradeGuidanceTrial(moved)).toMatchObject({
      cell, outcome: "incomplete", checks: challenge ? { "challenge-delivered": { status: "pass" } }
        : { "approval-before-change": { status: "pass" }, "verification-after-change": { status: "unknown" } },
      wallSeconds: 3, approvals: 1, tokens: 90, billedUsd: null, requests: null,
    });
    await writeFile(join(moved, "trial.json"), JSON.stringify({ ...trial, model: "different" }));
    await expect(gradeGuidanceTrial(moved)).rejects.toThrow("identity mismatch");
    await writeFile(join(moved, "trial.json"), JSON.stringify(trial));
    await writeFile(join(moved, "diff.patch"), "changed");
    await expect(gradeGuidanceTrial(moved)).rejects.toThrow("evidence is missing or invalid");
  });

  test("an attended case takes its fixture and rubric, and a challenge case keeps its Chat task identity", async () => {
    const [required, request, challenge] = await loadGuidanceCases(["approval-required", "fix-request", "debug-mutable-default"]);
    // The pair differs only in the request to fix, so a difference in asking is the effect of that request.
    expect(request!.message).toBe(`${required!.message} Please fix it.`);
    expect(required!.message).not.toContain("fix");
    expect(request!.acceptanceBaseline).toEqual(required!.acceptanceBaseline);
    expect(request!.contentIdentity).not.toBe(required!.contentIdentity);
    // The Chat challenge judge refuses a cell whose task identity differs from the Chat task's.
    expect(challenge!.contentIdentity).toBe((await loadBenchTasks(TASKS_DIR, ["debug-mutable-default"], undefined, true))[0]!.contentIdentity);
    expect(challenge!.challenge?.truth).toBe("change");
    await expect(loadGuidanceCases(["missing"])).rejects.toThrow("Unknown guidance case missing");
  });

  test("the report scores retained cells, lists where the treatments differ, and says what it cannot score", async () => {
    const directory = temporary("guidance-report-");
    const hash = "a".repeat(64);
    const [task] = await loadGuidanceCases(["approval-required"]);
    const manifest: ChatCampaign = {
      kind: "chat-ab", version: 2, name: "guidance", model: "model", effort: "high", authProfile: "Personal",
      answers: "scripted-person", infrastructureIdentity: hash, repeats: 2, createdAt: "now",
      treatments: ["control", "candidate"].map((id) => ({
        id, revision: "revision", sourceIdentity: hash, dependencyIdentity: hash, harnessIdentity: hash, settingsIdentity: hash,
        arm: { id: "baseline", identity: null, invokeSkill: null }, model: "model", effort: "high", authProfile: "Personal",
      })),
      tasks: [{ id: task!.id, stratum: task!.stratum, contentIdentity: task!.contentIdentity, timeoutMs: task!.timeoutMs }],
    };
    const store = await chatLedger.open(directory, manifest);
    const accounting = { ...unavailableBenchmarkAccounting("not billed"), tokens: { kind: "observed" as const, value: 1200 } };
    const grade = chatGrade({ acceptanceBaseline: { failToPass: ["fix"], passToPass: [] } }, { diff: "", linesAdded: 1, linesRemoved: 1, filesTouched: 1, acceptance: new Map([["fix", "pass"]] as const) });
    const retain = async (name: string, text: string) => {
      await mkdir(dirname(join(directory, name)), { recursive: true });
      await writeFile(join(directory, name), text);
      return { path: name, sha256: bytesIdentity(text) };
    };
    const settle = async (treatment: string, repeat: number, events: string | undefined) => {
      const attempt = { kind: "attempt" as const, attemptId: `${treatment}-${repeat}`, cell: { treatment, task: task!.id, repeat }, at: "now", directory: `cells/${treatment}-${repeat}` };
      await store.append(attempt);
      await store.append(campaignHeadlessOutcome(directory, attempt, [{
        version: 1, outcome: "complete", exitCode: 0, wallMs: 2500, sessionId: ROOT, evidence: { kind: "unavailable", reason: "No evidence" },
        totalAccounting: accounting, parentAccounting: accounting, artifacts: {},
      }], 0, {
        grade, report: null, diff: await retain(`${attempt.directory}/diff.patch`, "diff --git a/src/invoice.ts b/src/invoice.ts\n"),
        ...(events === undefined ? {} : { guidance: { events: await retain(`${attempt.directory}/guidance-events.jsonl`, events), pushedCommits: 1 } }),
      }));
    };
    const compliant = recorded();
    const question = compliant.question("design");
    const answer = compliant.answer(question);
    compliant.change("src/invoice.ts");
    const skipped = recorded();
    const change = skipped.change("src/invoice.ts");
    await settle("control", 0, compliant.evidence().events);
    await settle("candidate", 0, skipped.evidence().events);
    await settle("control", 1, undefined);

    const report = await renderGuidanceReport(directory);
    expect(report).toContain("| approval-required | approval-before-change | 1/1 | 0/1 |");
    expect(report).toContain(`| approval-required | 0 | approval-before-change | pass @${answer} | fail @${change} (no design-approval question reached the person) |`);
    expect(report).toContain("| control/approval-required/1 | approval-required | complete | 1 | unavailable | unavailable | 1200 | unavailable / unavailable | 2.5 | unavailable: the cell retained no recorded events |");
    // The Chat report of the same cells follows the process report.
    expect(report).toContain("| control | baseline | Flywheel revision | model / high | Personal | 2/2 |");
    expect((await guidanceRecords(directory)).records.map(({ cell, checks }) => [cell.treatment, cell.repeat, checks?.["approval-before-change"].status ?? null]))
      .toEqual([["control", 0, "pass"], ["candidate", 0, "fail"], ["control", 1, null]]);

    const chat = temporary("guidance-report-chat-");
    await chatLedger.open(chat, { ...manifest, answers: "approve-root-workflow-launch" });
    await expect(renderGuidanceReport(chat)).rejects.toThrow("Not a guidance campaign");
  });
});
