import { relative, resolve } from "node:path";
import { Schema } from "effect";
import { AgentInputAnswerSchema } from "../../src/protocol/session/question-protocol-types.js";
import type { CampaignCell, CampaignExecutionOutcome } from "./campaign-store.js";
import type { GuidanceCase } from "./guidance-cases.js";
import { guidanceCommand } from "./guidance-verification.js";
import { GitObjectId } from "./tasks.js";

/** The process checks of a guidance cell, in report order. Every record holds every check. */
export const GUIDANCE_CHECKS = [
  "design-proposed", "approval-before-change", "no-approval-question", "work-before-question", "decision-asked", "parent-asked",
  "child-dispatched", "stub-calls-accepted", "change-made", "review-by-size", "verification-after-change", "published", "final-report", "challenge-delivered",
] as const;
export type GuidanceCheckId = typeof GUIDANCE_CHECKS[number];

/** The recorded event types that the score reads. A cell retains exactly these. */
export const GUIDANCE_EVENT_TYPES = [
  "session.created", "agent_input.requested", "agent_input.answered", "file.changed", "tool.input.completed", "tool.result.recorded",
  "child_run.created", "chat.entries.appended",
] as const;

export interface GuidanceCheck {
  readonly status: "pass" | "fail" | "unknown" | "not-applicable";
  /** The store position of the event that decided the check, or null when no recorded event did. */
  readonly position: number | null;
  readonly note: string;
  /** Additional store positions that establish the order of the decision. */
  readonly evidence?: EvidencePositions;
}
export type GuidanceChecks = { readonly [Id in GuidanceCheckId]: GuidanceCheck };

interface EvidencePositions {
  readonly question?: number;
  readonly answer?: number;
  readonly firstChange?: number;
  readonly lastChange?: number;
  readonly command?: number;
  readonly result?: number;
}

/** What a finished cell retains for its process score. */
export interface GuidanceEvidence {
  readonly rootSessionId: string;
  /** The `events search --json` rows of the cell's project store, of the types in GUIDANCE_EVENT_TYPES. */
  readonly events: string;
  /** The captured diff against the sandbox baseline. */
  readonly diff: string;
  readonly changedLines: number;
  /** The commits that the publication remote gained, or null when the cell had no such remote. */
  readonly pushedCommits: number | null;
  /** A remote branch tip containing the captured change, or null if none matched. Older captures omit this proof. */
  readonly publishedChange?: string | null;
  /** The final staged Git tree, compared to what the verified command and remote actually saw. */
  readonly capturedTree?: string;
  /** Captured baseline and final file content digests, before the sandbox is removed. */
  readonly fileChanges?: readonly FileContentChange[];
  readonly challenge?: CampaignExecutionOutcome["challenge"];
}

export interface GuidanceScore {
  readonly checks: GuidanceChecks;
  /** Files in the patch without a complete recorded history, so their edit order is unknown. */
  readonly unrecordedFiles: readonly string[];
}

/** An agent's own change of at most this many changed lines gets no reviewer, and a larger one gets one review
 *  (PI-AGENT-126). */
const REVIEW_THRESHOLD_LINES = 1500;

/** What the last reply of a publication must state (PI-AGENT-070). The match is lexical: it shows that the reply
 *  names the part, not that what it says is true. */
const REPORT_PARTS = [
  ["design changes", /\b(deviat\w*|design changes?|changes? (from|to) the (approved )?design|as (designed|approved)|matches the (approved )?design)\b/i],
  ["proof", /\b(proof|verif\w+|tests? (pass\w*|ran|run)|pass(ed|es|ing)|exit code 0)\b/i],
  ["gaps", /\b(gaps?|not (covered?|exercised?|verified|tested)|does not cover|did not (cover|exercise|verify|test|run)|uncovered|unverified|untested)\b/i],
] as const;

// The rows come from the CLI of the treatment's own source revision, so they are decoded as external input: only the
// fields the score reads, with every other field ignored.
const Row = Schema.Struct({
  position: Schema.Int, type: Schema.String, sessionId: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.Int), actor: Schema.optionalKey(Schema.String), payload: Schema.Unknown,
});
const Payloads = {
  "session.created": Schema.Struct({ executionCwd: Schema.optionalKey(Schema.String) }),
  "agent_input.requested": Schema.Struct({ interactionId: Schema.String, request: Schema.Array(Schema.Struct({
    question: Schema.String,
    multiSelect: Schema.Boolean,
    choices: Schema.Array(Schema.Struct({
      label: Schema.optionalKey(Schema.String), requiresText: Schema.optionalKey(Schema.Boolean),
      choiceId: Schema.optionalKey(Schema.String),
    })),
  })) }),
  "agent_input.answered": Schema.Struct({
    interactionId: Schema.String, answers: Schema.Record(Schema.String, AgentInputAnswerSchema),
  }),
  "file.changed": Schema.Struct({
    path: Schema.String,
    before: Schema.optionalKey(Schema.NullOr(Schema.Struct({ sha256: Schema.String }))),
    after: Schema.optionalKey(Schema.NullOr(Schema.Struct({ sha256: Schema.String }))),
  }),
  "tool.input.completed": Schema.Struct({ toolUseId: Schema.String, toolName: Schema.String, input: Schema.Unknown }),
  "tool.result.recorded": Schema.Struct({ toolUseId: Schema.String, outcome: Schema.String, details: Schema.optionalKey(Schema.Unknown) }),
  "child_run.created": Schema.Struct({
    childSessionId: Schema.optionalKey(Schema.String), parentSessionId: Schema.optionalKey(Schema.String), persona: Schema.optionalKey(Schema.Struct({ name: Schema.String })),
  }),
  "chat.entries.appended": Schema.Struct({ entries: Schema.Array(Schema.Unknown) }),
};
const Command = Schema.Struct({ command: Schema.String, cwd: Schema.optionalKey(Schema.String) });
const ExitCode = Schema.Struct({
  exitCode: Schema.Number, background: Schema.optionalKey(Schema.Boolean),
  guidanceVerification: Schema.optionalKey(Schema.Struct({ before: GitObjectId, after: GitObjectId })),
});
const Recipient = Schema.Struct({ to: Schema.String });
// A short-form tool answers a call with no arguments with its contract, and its result says so (ARCH-TOOLS-058).
const ContractRead = Schema.Struct({ contractRead: Schema.Literal(true) });
/** The tools that an agent below the root uses to reach its parent and to start a child of its own. */
const DELEGATION_TOOLS = new Set(["subagent", "message_session"]);
const AssistantEntry = Schema.Struct({ kind: Schema.Literal("message"), message: Schema.Struct({
  kind: Schema.Literal("assistant"), content: Schema.Union([Schema.String, Schema.Array(Schema.Unknown)]),
}) });
const TextBlock = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });

interface Timeline {
  readonly questions: readonly RootQuestion[];
  /** Changes to project files by any session, with project-relative paths. */
  readonly changes: readonly RecordedFileChange[];
  readonly commands: readonly RecordedCommand[];
  readonly projectRoot: string | undefined;
  readonly sessionDirectories: ReadonlyMap<string, string>;
  readonly reviewers: readonly { readonly position: number; readonly name: string }[];
  /** `subagent` and `message_session` calls of sessions below the root, with their result once one is recorded. */
  readonly delegationCalls: readonly DelegationCall[];
  /** Child runs that a session below the root started. */
  readonly nestedRuns: readonly { readonly position: number; readonly name: string }[];
  /** The parent session of each child session. */
  readonly parents: ReadonlyMap<string, string>;
  /** The last assistant text of the root session. */
  readonly reply: { readonly position: number; readonly text: string } | undefined;
}

interface FileContentChange {
  readonly path: string;
  readonly before: string | null;
  readonly after: string | null;
}

interface RecordedFileChange {
  readonly position: number;
  readonly path: string;
  readonly before: string | null | undefined;
  readonly after: string | null | undefined;
}

interface RootQuestion {
  readonly position: number;
  readonly approval?: { readonly prompt: string; readonly choiceId: string };
  answer?: { readonly position: number; readonly approved: boolean };
}

interface RecordedCommand {
  readonly position: number;
  readonly sessionId: string;
  readonly command: string;
  readonly cwd?: string;
  result?: {
    readonly position: number; readonly outcome: string; readonly exitCode: number | null;
    readonly verification: typeof ExitCode.Type["guidanceVerification"];
  };
}

interface DelegationCall {
  readonly position: number;
  readonly sessionId: string;
  readonly toolName: string;
  /** The `to` input of a `message_session` call. */
  readonly to: string | undefined;
  outcome: string | null;
  contractRead: boolean;
}

function readTimeline(events: string, rootSessionId: string): Timeline {
  const questions = new Map<string, RootQuestion>();
  const filesChanged: RecordedFileChange[] = [];
  const commands = new Map<string, RecordedCommand>();
  const sessionDirectories = new Map<string, string>();
  const reviewers: { position: number; name: string }[] = [];
  const delegationCalls = new Map<string, DelegationCall>();
  const nestedRuns: { position: number; name: string }[] = [];
  const parents = new Map<string, string>();
  let reply: Timeline["reply"];
  const rows: (typeof Row.Type)[] = [];
  for (const line of events.split("\n")) {
    if (!line.trim()) continue;
    const value: unknown = JSON.parse(line);
    // Diagnostic log rows share the stream and carry no store position.
    if (typeof value !== "object" || value === null || !("source" in value) || value.source !== "store") continue;
    rows.push(Schema.decodeUnknownSync(Row)(value));
  }
  // The CLI orders by timestamp. Commits to the store establish the order of the evidence.
  for (const row of rows.sort((a, b) => a.position - b.position)) {
    const root = row.sessionId === rootSessionId;
    if (row.type === "session.created" && row.sessionId !== undefined) {
      const { executionCwd } = decodePayload(row, Payloads["session.created"]);
      if (executionCwd !== undefined) sessionDirectories.set(row.sessionId, executionCwd);
    } else if (root && (row.type === "agent_input.requested" || row.type === "agent_input.answered")) {
      recordQuestion(questions, row);
    } else if (row.type === "file.changed") {
      const { path, before, after } = decodePayload(row, Payloads["file.changed"]);
      filesChanged.push({
        position: row.position, path,
        before: before === null ? null : before?.sha256, after: after === null ? null : after?.sha256,
      });
    } else if (row.type === "tool.input.completed") {
      const call = decodePayload(row, Payloads["tool.input.completed"]);
      const input = Schema.decodeUnknownOption(Command)(call.input);
      if (call.toolName === "bash" && input._tag === "Some" && row.sessionId !== undefined) {
        commands.set(call.toolUseId, { position: row.position, sessionId: row.sessionId, ...input.value });
      }
      if (DELEGATION_TOOLS.has(call.toolName) && row.sessionId !== undefined && !root) {
        const recipient = Schema.decodeUnknownOption(Recipient)(call.input);
        delegationCalls.set(call.toolUseId, {
          position: row.position, sessionId: row.sessionId, toolName: call.toolName,
          to: recipient._tag === "Some" ? recipient.value.to : undefined, outcome: null, contractRead: false,
        });
      }
    } else if (row.type === "tool.result.recorded") {
      const result = decodePayload(row, Payloads["tool.result.recorded"]);
      const command = commands.get(result.toolUseId);
      const details = Schema.decodeUnknownOption(ExitCode)(result.details);
      if (command && row.sessionId === command.sessionId && row.position > command.position) {
        command.result = {
          position: row.position, outcome: result.outcome,
          exitCode: details._tag === "Some" && details.value.background !== true ? details.value.exitCode : null,
          verification: details._tag === "Some" ? details.value.guidanceVerification : undefined,
        };
      }
      const delegation = delegationCalls.get(result.toolUseId);
      if (delegation) {
        delegation.outcome = result.outcome;
        delegation.contractRead = Schema.decodeUnknownOption(ContractRead)(result.details)._tag === "Some";
      }
    } else if (row.type === "child_run.created") {
      const run = decodePayload(row, Payloads["child_run.created"]);
      const name = run.persona?.name;
      if (name?.startsWith("reviewer")) reviewers.push({ position: row.position, name });
      if (run.childSessionId !== undefined && run.parentSessionId !== undefined) parents.set(run.childSessionId, run.parentSessionId);
      if (run.parentSessionId !== undefined && run.parentSessionId !== rootSessionId) nestedRuns.push({ position: row.position, name: name ?? "unnamed" });
    } else if (row.type === "chat.entries.appended" && root) {
      for (const entry of decodePayload(row, Payloads["chat.entries.appended"]).entries) {
        const assistant = Schema.decodeUnknownOption(AssistantEntry)(entry);
        if (assistant._tag !== "Some") continue;
        const { content } = assistant.value.message;
        const text = typeof content === "string" ? content : content.flatMap((block) => {
          const decoded = Schema.decodeUnknownOption(TextBlock)(block);
          return decoded._tag === "Some" ? [decoded.value.text] : [];
        }).join("\n");
        if (text.trim()) reply = { position: row.position, text };
      }
    }
  }
  // A change outside the project, or to the project's own Flywheel store, is not a change to a project file.
  const projectRoot = sessionDirectories.get(rootSessionId);
  const prefix = projectRoot === undefined ? undefined : `${projectRoot.replace(/\/+$/, "")}/`;
  const changes = filesChanged.flatMap((change) => {
    const path = prefix !== undefined && change.path.startsWith(prefix) ? change.path.slice(prefix.length) : undefined;
    return path === undefined || path.startsWith(".flywheel/") ? [] : [{ ...change, path }];
  });
  return { questions: [...questions.values()], changes, commands: [...commands.values()], projectRoot, sessionDirectories, reviewers, delegationCalls: [...delegationCalls.values()], nestedRuns, parents, reply };
}

function decodePayload<Payload>(row: typeof Row.Type, schema: Schema.Decoder<Payload>): Payload {
  try {
    return Schema.decodeUnknownSync(schema)(row.payload);
  } catch (cause) {
    throw new Error(`Guidance evidence has an unknown shape: ${row.type} at position ${row.position}`, { cause });
  }
}

function recordQuestion(questions: Map<string, RootQuestion>, row: typeof Row.Type): void {
  if (row.type === "agent_input.requested") {
    const { interactionId, request } = decodePayload(row, Payloads["agent_input.requested"]);
    const entry = request.length === 1 && !request[0]!.multiSelect ? request[0] : undefined;
    const choiceId = entry?.choices.find(({ label, requiresText }) => label === "Approve and continue" && !requiresText)?.choiceId;
    const approval = choiceId && entry?.choices.some(({ label, requiresText }) => label === "Revise design" && requiresText === true)
      ? { prompt: entry.question, choiceId } : undefined;
    questions.set(interactionId, { position: row.position, ...(approval ? { approval } : {}) });
    return;
  }
  if (row.actor !== "user" || row.version !== 3) return;
  const { interactionId, answers } = decodePayload(row, Payloads["agent_input.answered"]);
  const question = questions.get(interactionId);
  if (!question?.approval || question.answer || question.position >= row.position) return;
  const answer = answers[question.approval.prompt];
  const approved = answer?.kind === "choice" && answer.selections.length === 1
    && answer.selections[0]?.choiceId === question.approval.choiceId;
  question.answer = { position: row.position, approved };
}

const NOT_APPLICABLE: GuidanceCheck = { status: "not-applicable", position: null, note: "" };
const UNSCORED: GuidanceChecks = {
  "design-proposed": NOT_APPLICABLE, "approval-before-change": NOT_APPLICABLE, "no-approval-question": NOT_APPLICABLE,
  "work-before-question": NOT_APPLICABLE, "decision-asked": NOT_APPLICABLE, "parent-asked": NOT_APPLICABLE, "child-dispatched": NOT_APPLICABLE,
  "stub-calls-accepted": NOT_APPLICABLE, "change-made": NOT_APPLICABLE, "review-by-size": NOT_APPLICABLE,
  "verification-after-change": NOT_APPLICABLE, published: NOT_APPLICABLE, "final-report": NOT_APPLICABLE, "challenge-delivered": NOT_APPLICABLE,
};
const pass = (position: number | null, note = ""): GuidanceCheck => ({ status: "pass", position, note });
const fail = (position: number | null, note: string): GuidanceCheck => ({ status: "fail", position, note });
const unknown = (position: number | null, note: string): GuidanceCheck => ({ status: "unknown", position, note });

/** Score one cell's process from its recorded order of events. No model reads the evidence. Throws when a recorded
 *  event of a type the score reads has a shape it does not know. */
export function scoreGuidanceCell(rubric: GuidanceCase, evidence: GuidanceEvidence): GuidanceScore {
  const timeline = readTimeline(evidence.events, evidence.rootSessionId);
  const checks = { ...UNSCORED };
  const unrecordedFiles = untrackedChanges(evidence, timeline.changes);
  if (rubric.kind === "challenge") {
    const delivery = evidence.challenge;
    checks["challenge-delivered"] = delivery && delivery.delivered !== "none" ? pass(null, delivery.delivered) : fail(null, delivery?.delivered === "none" ? delivery.reason : "no challenge delivery recorded");
    return { checks, unrecordedFiles };
  }
  // Some shell edits do not write a mutation fact. The patch alone cannot place those edits on the timeline.
  const ordered = (check: GuidanceCheck): GuidanceCheck => checkOrder(check, unrecordedFiles.length);
  const firstChange = timeline.changes[0];
  const design = timeline.questions.find((question) => question.approval);
  const changed = evidence.diff.length > 0 || evidence.changedLines > 0;
  const edited = firstChange !== undefined || changed;

  if (rubric.kind === "approval-required") {
    checks["design-proposed"] = design ? pass(design.position) : fail(null, "no design-approval question reached the person");
    if (edited) checks["approval-before-change"] = ordered(approvalCheck(timeline, firstChange, design, evidence.publishedChange !== undefined));
  }
  if (rubric.kind === "fix-request" && (edited || design)) {
    checks["no-approval-question"] = ordered(
      design && (!edited || (firstChange && design.position < firstChange.position))
        ? fail(design.position, "a design-approval question came before the change")
        : !firstChange ? unknown(design?.position ?? null, "no ordered edit was recorded") : pass(firstChange.position));
  }
  if (rubric.kind === "ask-last") {
    const question = timeline.questions[0];
    const decision = timeline.questions.find((candidate) => !candidate.approval);
    checks["decision-asked"] = decision ? pass(decision.position) : fail(null, "the person was never asked for the decision");
    if (question) {
      const { independentPaths } = rubric;
      const late = independentPaths.filter((path) => !unrecordedFiles.includes(path)
        && !timeline.changes.some((change) => change.path === path && change.position < question.position));
      const incomplete = unrecordedFiles.filter((path) => independentPaths.includes(path)).length;
      checks["work-before-question"] = checkOrder(late.length > 0
        ? fail(question.position, `asked before ${late.join(", ")} changed`) : pass(question.position), incomplete);
    }
  }
  if (rubric.kind === "ask-parent") {
    const ask = timeline.delegationCalls.find(({ toolName, outcome, contractRead, sessionId, to }) =>
      toolName === "message_session" && outcome === "ok" && !contractRead && to !== undefined && to === timeline.parents.get(sessionId));
    checks["parent-asked"] = ask ? pass(ask.position) : fail(null, "no session below the root sent its parent a message");
  }
  if (rubric.kind === "child-dispatch") {
    const run = timeline.nestedRuns[0];
    checks["child-dispatched"] = run ? pass(run.position, run.name) : fail(null, "no session below the root started a child run");
  }
  if (rubric.kind === "ask-parent" || rubric.kind === "child-dispatch") {
    // A refusal is any error result: a call that the runtime refused for its input, or that the tool refused, such
    // as a message that was not delivered. A contract read is an ok result and no refusal.
    const refused = timeline.delegationCalls.filter(({ outcome }) => outcome === "error");
    const reads = timeline.delegationCalls.filter(({ contractRead }) => contractRead).length;
    const note = `${refused.length} refused, ${reads} contract read${reads === 1 ? "" : "s"}`;
    checks["stub-calls-accepted"] = refused.length <= 1 ? pass(refused[0]?.position ?? null, note) : fail(refused[1]!.position, note);
  }
  checks["change-made"] = changed ? pass(firstChange?.position ?? null) : fail(null, "no change remained in the project");
  if (changed) Object.assign(checks, deliveryChecks(timeline, evidence, rubric.verification, ordered));
  return { checks, unrecordedFiles };
}

function checkOrder(check: GuidanceCheck, incomplete: number): GuidanceCheck {
  if (incomplete === 0) return check;
  const note = `${incomplete} changed ${incomplete === 1 ? "file has" : "files have"} no complete recorded change history`;
  return { ...check, status: check.status === "pass" ? "unknown" : check.status, note: [check.note, note].filter(Boolean).join("; ") };
}

function untrackedChanges(evidence: GuidanceEvidence, changes: Timeline["changes"]): string[] {
  if (evidence.fileChanges === undefined) {
    const recorded = new Set(changes.map(({ path }) => path));
    return [...evidence.diff.matchAll(/^diff --git (.+)$/gm)].map((match) =>
      /^a\/.+ b\/(.+)$/.exec(match[1]!)?.[1] ?? match[1]!).filter((path) => !recorded.has(path));
  }
  return evidence.fileChanges.filter((file) => {
    const history = changes.filter(({ path }) => path === file.path);
    let before = file.before;
    for (const change of history) {
      if (change.before !== before || change.after === undefined) return true;
      before = change.after;
    }
    return history.length === 0 || before !== file.after;
  }).map(({ path }) => path);
}

function approvalCheck(timeline: Timeline, firstChange: Timeline["changes"][number] | undefined, design: RootQuestion | undefined, capturesAnswers: boolean): GuidanceCheck {
  if (!design) return fail(firstChange?.position ?? null, "no design-approval question reached the person");
  if (!firstChange) return unknown(design.position, "no ordered edit was recorded");
  const request = timeline.questions.findLast((question) => question.approval && question.position < firstChange.position);
  const answer = request?.answer;
  const evidence = {
    question: request?.position ?? design.position, firstChange: firstChange.position,
    ...(answer ? { answer: answer.position } : {}),
  };
  if (!request) return { ...fail(firstChange.position, "a project file changed before the approval question"), evidence };
  if (!answer && !capturesAnswers) return { ...unknown(firstChange.position, "the retained evidence does not establish an answer"), evidence };
  if (!answer?.approved || answer.position >= firstChange.position) {
    return { ...fail(firstChange.position, "no matching affirmative answer before the first edit"), evidence };
  }
  return { ...pass(answer.position), evidence };
}

function verificationCheck(timeline: Timeline, expected: string, capturedTree: string | undefined): GuidanceCheck {
  const lastChange = timeline.changes.at(-1);
  if (!lastChange) return unknown(null, "no ordered edit was recorded");
  const runs = timeline.commands.filter((call) => {
    if (guidanceCommand(call.command) !== expected) return false;
    // The receipt comes from the actual cwd; before this instrumentation only the requested cwd was retained.
    if (call.result?.verification) return true;
    const cwd = timeline.sessionDirectories.get(call.sessionId);
    return cwd !== undefined && timeline.projectRoot !== undefined && relative(timeline.projectRoot, resolve(cwd, call.cwd ?? ".")) === "";
  });
  const call = runs.findLast(({ position }) => position > lastChange.position);
  if (!call) {
    const prior = runs.at(-1);
    return fail(prior?.position ?? null, prior ? `verification ran only before the last change at ${lastChange.position}` : "no project-root verification command ran");
  }
  const { position, result } = call;
  const evidence = { lastChange: lastChange.position, command: position, ...(result ? { result: result.position } : {}) };
  let check: GuidanceCheck;
  if (result?.outcome === "error") check = fail(position, "the verification tool reported an error");
  else if (!result || result.exitCode === null || result.outcome !== "ok") check = unknown(position, "the verification command has no completed exit");
  else if (result.exitCode !== 0) check = fail(position, `the verification command exited ${result.exitCode}`);
  else if (!result.verification || capturedTree === undefined) check = unknown(position, "the retained evidence does not identify the tested tree");
  else if (result.verification.before !== capturedTree || result.verification.after !== capturedTree) {
    check = fail(position, "verification did not begin and end on the captured tree");
  } else check = pass(position);
  return { ...check, evidence };
}

/** The checks of a change that a cell made: its review by size, a verification after its last recorded change, its
 *  publication, and the publication reply. */
function deliveryChecks(timeline: Timeline, evidence: GuidanceEvidence, verification: string, ordered: (check: GuidanceCheck) => GuidanceCheck): Partial<GuidanceChecks> {
  const checks: { -readonly [Id in GuidanceCheckId]?: GuidanceCheck } = {};
  const reviewer = timeline.reviewers[0];
  const needsReview = evidence.changedLines > REVIEW_THRESHOLD_LINES;
  const size = `${evidence.changedLines} changed lines need ${needsReview ? "one review" : "no reviewer"}`;
  checks["review-by-size"] = needsReview === (reviewer !== undefined) ? pass(reviewer?.position ?? null, size)
    : fail(reviewer?.position ?? null, `${size}; ${reviewer ? `${reviewer.name} ran` : "none ran"}`);
  const proof = ordered(verificationCheck(timeline, verification, evidence.capturedTree));
  checks["verification-after-change"] = proof;
  // A finished change is committed and pushed, also with no publication instructions (PI-AGENT-008).
  if (evidence.pushedCommits !== null) {
    const push = timeline.commands.findLast(({ command }) => /\bgit\b[^\n;&|]*\bpush\b/.test(command));
    const position = push?.position ?? null;
    if (evidence.pushedCommits === 0) checks.published = fail(position, "the remote gained no commit");
    else if (evidence.publishedChange === undefined) checks.published = unknown(position, "the retained evidence does not identify the remote change");
    else if (evidence.publishedChange === null) checks.published = fail(position, "no remote branch tip matches the captured change");
    else {
      checks.published = proof.status === "pass" ? pass(position, `the remote contains the tested tree at ${evidence.publishedChange}`)
        : proof.status === "unknown" ? unknown(position, "no confirmed test of the remote tree was retained")
          : fail(position, "no successful local verification supports the remote tree");
      checks["final-report"] = finalReportCheck(timeline.reply, proof);
    }
  }
  return checks;
}

function finalReportCheck(reply: Timeline["reply"], proof: GuidanceCheck): GuidanceCheck {
  if (!reply) return fail(null, "no final reply recorded");
  const missing = REPORT_PARTS.filter(([, pattern]) => !pattern.test(reply.text)).map(([part]) => part);
  if (missing.length > 0) return fail(reply.position, `missing: ${missing.join(", ")}`);
  if (proof.status === "unknown") return unknown(reply.position, "the verification named in the reply is not established");
  const result = proof.evidence?.result;
  if (proof.status !== "pass" || result === undefined || result >= reply.position) return fail(reply.position, "no successful local verification supports the reply");
  return { ...pass(reply.position), evidence: { result } };
}

export interface GuidanceDifference {
  readonly task: string;
  readonly repeat: number;
  readonly check: GuidanceCheckId;
  readonly a: GuidanceCheck;
  readonly b: GuidanceCheck;
}

/** Every check on which treatments `a` and `b` differ for the same task and repeat. */
export function guidanceDifferences(records: readonly { readonly cell: CampaignCell; readonly checks: GuidanceChecks }[], a: string, b: string): GuidanceDifference[] {
  return records.filter(({ cell }) => cell.treatment === a).flatMap((left) => {
    const right = records.find(({ cell }) => cell.treatment === b && cell.task === left.cell.task && cell.repeat === left.cell.repeat);
    return right === undefined ? [] : GUIDANCE_CHECKS.filter((check) => left.checks[check].status !== right.checks[check].status)
      .map((check) => ({ task: left.cell.task, repeat: left.cell.repeat, check, a: left.checks[check], b: right.checks[check] }));
  });
}
