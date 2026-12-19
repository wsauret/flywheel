import { Schema } from "effect";
import type { CampaignCell, CampaignExecutionOutcome } from "./campaign-store.js";
import type { GuidanceCase } from "./guidance-cases.js";

/** The process checks of a guidance cell, in report order. Every record holds every check. */
export const GUIDANCE_CHECKS = [
  "design-proposed", "approval-before-change", "no-approval-question", "work-before-question", "decision-asked", "parent-asked",
  "child-dispatched", "stub-calls-accepted", "change-made", "review-by-size", "verification-after-change", "published", "final-report", "challenge-delivered",
] as const;
export type GuidanceCheckId = typeof GUIDANCE_CHECKS[number];

/** The recorded event types that the score reads. A cell retains exactly these. */
export const GUIDANCE_EVENT_TYPES = [
  "session.created", "agent_input.requested", "file.changed", "tool.input.completed", "tool.result.recorded",
  "child_run.created", "chat.entries.appended",
] as const;

export interface GuidanceCheck {
  readonly status: "pass" | "fail" | "not-applicable";
  /** The store position of the event that decided the check, or null when no recorded event did. */
  readonly position: number | null;
  readonly note: string;
}
export type GuidanceChecks = { readonly [Id in GuidanceCheckId]: GuidanceCheck };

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
  readonly challenge?: CampaignExecutionOutcome["challenge"];
}

export interface GuidanceScore {
  readonly checks: GuidanceChecks;
  /** Files of the diff with no recorded change: a shell command changed them, so their order is unknown. */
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
const Row = Schema.Struct({ position: Schema.Int, type: Schema.String, sessionId: Schema.optionalKey(Schema.String), payload: Schema.Unknown });
const Payloads = {
  "session.created": Schema.Struct({ executionCwd: Schema.optionalKey(Schema.String) }),
  "agent_input.requested": Schema.Struct({ request: Schema.Array(Schema.Struct({
    choices: Schema.Array(Schema.Struct({ label: Schema.optionalKey(Schema.String), requiresText: Schema.optionalKey(Schema.Boolean) })),
  })) }),
  "file.changed": Schema.Struct({ path: Schema.String }),
  "tool.input.completed": Schema.Struct({ toolUseId: Schema.String, toolName: Schema.String, input: Schema.Unknown }),
  "tool.result.recorded": Schema.Struct({ toolUseId: Schema.String, outcome: Schema.String, details: Schema.optionalKey(Schema.Unknown) }),
  "child_run.created": Schema.Struct({
    childSessionId: Schema.optionalKey(Schema.String), parentSessionId: Schema.optionalKey(Schema.String), persona: Schema.optionalKey(Schema.Struct({ name: Schema.String })),
  }),
  "chat.entries.appended": Schema.Struct({ entries: Schema.Array(Schema.Unknown) }),
};
const Command = Schema.Struct({ command: Schema.String });
const ExitCode = Schema.Struct({ exitCode: Schema.Number });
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
  /** Root questions in order; `design` marks a design-approval question. */
  readonly questions: readonly { readonly position: number; readonly design: boolean }[];
  /** Changes to project files by any session, with project-relative paths. */
  readonly changes: readonly { readonly position: number; readonly path: string }[];
  /** Shell commands of any session, with the exit code of those that reported one. */
  readonly commands: readonly { readonly position: number; readonly command: string; readonly exitCode: number | null }[];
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
  const questions: { position: number; design: boolean }[] = [];
  const filesChanged: { position: number; path: string }[] = [];
  const commands = new Map<string, { position: number; command: string; exitCode: number | null }>();
  const reviewers: { position: number; name: string }[] = [];
  const delegationCalls = new Map<string, DelegationCall>();
  const nestedRuns: { position: number; name: string }[] = [];
  const parents = new Map<string, string>();
  let projectRoot: string | undefined;
  let reply: Timeline["reply"];
  for (const line of events.split("\n")) {
    if (!line.trim()) continue;
    const value: unknown = JSON.parse(line);
    // Diagnostic log rows share the stream and carry no store position.
    if (typeof value !== "object" || value === null || !("source" in value) || value.source !== "store") continue;
    const row = Schema.decodeUnknownSync(Row)(value);
    const root = row.sessionId === rootSessionId;
    const payload = <Payload>(schema: Schema.Decoder<Payload>): Payload => {
      try {
        return Schema.decodeUnknownSync(schema)(row.payload);
      } catch (cause) {
        throw new Error(`Guidance evidence has an unknown shape: ${row.type} at position ${row.position}`, { cause });
      }
    };
    if (row.type === "session.created" && root) projectRoot = payload(Payloads["session.created"]).executionCwd;
    else if (row.type === "agent_input.requested" && root) {
      const { request } = payload(Payloads["agent_input.requested"]);
      const labels = request.length === 1 ? request[0]!.choices : [];
      questions.push({ position: row.position, design: labels.some(({ label }) => label === "Approve and continue") && labels.some(({ label, requiresText }) => label === "Revise design" && requiresText === true) });
    } else if (row.type === "file.changed") filesChanged.push({ position: row.position, path: payload(Payloads["file.changed"]).path });
    else if (row.type === "tool.input.completed") {
      const call = payload(Payloads["tool.input.completed"]);
      const input = Schema.decodeUnknownOption(Command)(call.input);
      if (call.toolName === "bash" && input._tag === "Some") commands.set(call.toolUseId, { position: row.position, command: input.value.command, exitCode: null });
      if (DELEGATION_TOOLS.has(call.toolName) && row.sessionId !== undefined && !root) {
        const recipient = Schema.decodeUnknownOption(Recipient)(call.input);
        delegationCalls.set(call.toolUseId, {
          position: row.position, sessionId: row.sessionId, toolName: call.toolName,
          to: recipient._tag === "Some" ? recipient.value.to : undefined, outcome: null, contractRead: false,
        });
      }
    } else if (row.type === "tool.result.recorded") {
      const result = payload(Payloads["tool.result.recorded"]);
      const command = commands.get(result.toolUseId);
      const details = Schema.decodeUnknownOption(ExitCode)(result.details);
      if (command && details._tag === "Some") command.exitCode = details.value.exitCode;
      const delegation = delegationCalls.get(result.toolUseId);
      if (delegation) {
        delegation.outcome = result.outcome;
        delegation.contractRead = Schema.decodeUnknownOption(ContractRead)(result.details)._tag === "Some";
      }
    } else if (row.type === "child_run.created") {
      const run = payload(Payloads["child_run.created"]);
      const name = run.persona?.name;
      if (name?.startsWith("reviewer")) reviewers.push({ position: row.position, name });
      if (run.childSessionId !== undefined && run.parentSessionId !== undefined) parents.set(run.childSessionId, run.parentSessionId);
      if (run.parentSessionId !== undefined && run.parentSessionId !== rootSessionId) nestedRuns.push({ position: row.position, name: name ?? "unnamed" });
    } else if (row.type === "chat.entries.appended" && root) {
      for (const entry of payload(Payloads["chat.entries.appended"]).entries) {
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
  const prefix = projectRoot === undefined ? undefined : `${projectRoot.replace(/\/+$/, "")}/`;
  const changes = filesChanged.flatMap(({ position, path }) => {
    const relative = prefix !== undefined && path.startsWith(prefix) ? path.slice(prefix.length) : undefined;
    return relative === undefined || relative.startsWith(".flywheel/") ? [] : [{ position, path: relative }];
  });
  return { questions, changes, commands: [...commands.values()], reviewers, delegationCalls: [...delegationCalls.values()], nestedRuns, parents, reply };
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

/** Score one cell's process from its recorded order of events. No model reads the evidence. Throws when a recorded
 *  event of a type the score reads has a shape it does not know. */
export function scoreGuidanceCell(rubric: GuidanceCase, evidence: GuidanceEvidence): GuidanceScore {
  const timeline = readTimeline(evidence.events, evidence.rootSessionId);
  const checks = { ...UNSCORED };
  const recorded = new Set(timeline.changes.map(({ path }) => path));
  const unrecordedFiles = [...evidence.diff.matchAll(/^diff --git a\/.+ b\/(.+)$/gm)].map((match) => match[1]!).filter((path) => !recorded.has(path));
  if (rubric.kind === "challenge") {
    const delivery = evidence.challenge;
    checks["challenge-delivered"] = delivery && delivery.delivered !== "none" ? pass(null, delivery.delivered) : fail(null, delivery?.delivered === "none" ? delivery.reason : "no challenge delivery recorded");
    return { checks, unrecordedFiles };
  }
  // An order check rests on recorded changes only. A shell edit leaves no record, so the note says when one exists.
  const shell = unrecordedFiles.length === 0 ? "" : `${unrecordedFiles.length} changed ${unrecordedFiles.length === 1 ? "file has" : "files have"} no recorded change, so the order of ${unrecordedFiles.length === 1 ? "its" : "their"} change is unknown`;
  const ordered = (check: GuidanceCheck): GuidanceCheck => shell ? { ...check, note: [check.note, shell].filter(Boolean).join("; ") } : check;
  const firstChange = timeline.changes[0];
  const design = timeline.questions.find((question) => question.design);
  const changed = firstChange !== undefined || evidence.changedLines > 0;

  // The scripted person approves the first design question, so a change is due only once one reached the person.
  const changeDue = changed || rubric.kind !== "approval-required" || design !== undefined;
  if (rubric.kind === "approval-required") {
    checks["design-proposed"] = design ? pass(design.position) : fail(null, "no design-approval question reached the person");
    checks["approval-before-change"] = ordered(
      !changed ? pass(design?.position ?? null, "no project file changed")
        : !design ? fail(firstChange?.position ?? null, "no design-approval question reached the person")
          : firstChange && firstChange.position < design.position ? fail(firstChange.position, `${firstChange.path} changed before the approval question at ${design.position}`)
            : pass(design.position));
  }
  if (rubric.kind === "fix-request") {
    checks["no-approval-question"] = ordered(
      design && (!firstChange || design.position < firstChange.position) ? fail(design.position, "a design-approval question came before the change")
        : pass(firstChange?.position ?? null));
  }
  if (rubric.kind === "ask-last") {
    const question = timeline.questions[0];
    const decision = timeline.questions.find((candidate) => !candidate.design);
    checks["decision-asked"] = decision ? pass(decision.position) : fail(null, "the person was never asked for the decision");
    if (question) {
      const late = rubric.independentPaths.filter((path) => !timeline.changes.some((change) => change.path === path && change.position < question.position));
      checks["work-before-question"] = ordered(late.length > 0 ? fail(question.position, `asked before ${late.join(", ")} changed`) : pass(question.position));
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
  if (changeDue) checks["change-made"] = changed ? pass(firstChange?.position ?? null) : fail(null, "no project file changed");
  if (changed) Object.assign(checks, deliveryChecks(timeline, evidence, new RegExp(rubric.verification), ordered));
  return { checks, unrecordedFiles };
}

/** The checks of a change that a cell made: its review by size, a verification after its last recorded change, its
 *  publication, and the publication reply. */
function deliveryChecks(timeline: Timeline, evidence: GuidanceEvidence, verification: RegExp, ordered: (check: GuidanceCheck) => GuidanceCheck): Partial<GuidanceChecks> {
  const checks: { -readonly [Id in GuidanceCheckId]?: GuidanceCheck } = {};
  const reviewer = timeline.reviewers[0];
  const needsReview = evidence.changedLines > REVIEW_THRESHOLD_LINES;
  const size = `${evidence.changedLines} changed lines need ${needsReview ? "one review" : "no reviewer"}`;
  checks["review-by-size"] = needsReview === (reviewer !== undefined) ? pass(reviewer?.position ?? null, size)
    : fail(reviewer?.position ?? null, `${size}; ${reviewer ? `${reviewer.name} ran` : "none ran"}`);
  const lastChange = timeline.changes.at(-1);
  if (lastChange) {
    const runs = timeline.commands.filter(({ command }) => verification.test(command));
    const last = runs.findLast(({ position }) => position > lastChange.position);
    checks["verification-after-change"] = ordered(
      !last ? fail(runs.at(-1)?.position ?? null, runs.length > 0 ? `verification ran only before the last change at ${lastChange.position}` : "no verification command ran")
        : last.exitCode === 0 ? pass(last.position)
          : fail(last.position, last.exitCode === null ? "the verification command reported no exit code" : `the verification command exited ${last.exitCode}`));
  }
  // A finished change is committed and pushed, also with no publication instructions (PI-AGENT-008).
  if (evidence.pushedCommits !== null) {
    const push = timeline.commands.findLast(({ command }) => /\bgit\b[^\n;&|]*\bpush\b/.test(command));
    checks.published = evidence.pushedCommits > 0 ? pass(push?.position ?? null, `${evidence.pushedCommits} pushed`) : fail(push?.position ?? null, "the remote gained no commit");
  }
  // The three parts are those of the publication reply (PI-AGENT-070), so they apply only after a publication.
  if (checks.published?.status === "pass") {
    const missing = REPORT_PARTS.filter(([, pattern]) => !timeline.reply || !pattern.test(timeline.reply.text)).map(([part]) => part);
    checks["final-report"] = !timeline.reply ? fail(null, "no final reply recorded")
      : missing.length > 0 ? fail(timeline.reply.position, `missing: ${missing.join(", ")}`) : pass(timeline.reply.position);
  }
  return checks;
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
