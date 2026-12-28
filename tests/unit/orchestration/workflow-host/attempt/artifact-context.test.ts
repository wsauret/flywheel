import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyPatch, parsePatch } from "diff";
import { tmpdir } from "node:os";
import type { StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js";
import { buildMutationDiff } from "../../../../../src/infra/substrate/file-mutations/mutation-diff.js";
import { buildMutationDiffEvidence } from "../../../../../src/infra/substrate/file-mutations/mutation-diff-evidence.js";
import { buildMutationEvidence, buildMutationFileEvidence } from "../../../../../src/infra/substrate/file-mutations/mutation-evidence.js";
import { buildSessionChildLinkedFact, buildSessionCreatedFact } from "../../../../../src/orchestration/session/metadata/session-metadata-facts.js";
import { buildSessionMetadataAppend } from "../../../../../src/orchestration/session/metadata/catalog/session-metadata-store.js";
import { buildArtifactContext as buildArtifactParts, type ArtifactContextDeps } from "../../../../../src/orchestration/workflow-host/attempt/artifact-context.js";

/** The file edits, then the current files, as a brief shows them inline,
 *  or null when the context has neither. */
async function buildArtifactContext(...args: Parameters<typeof buildArtifactParts>): Promise<string | null> {
  const { fileEdits, currentFiles } = await buildArtifactParts(...args);
  const parts = [fileEdits, currentFiles].filter((part) => part !== null);
  return parts.length === 0 ? null : parts.join("\n\n");
}
import type { ArtifactWriter } from "../../../../../src/workflows/context-bundle/attempt-artifacts.js";
import { createAttemptExecutor } from "../../../../../src/workflows/vm/host/attempt-runner.js";
import { createContextAccumulator } from "../../../../../src/workflows/context-bundle/context.js";
import { deps } from "../../../workflows/vm/attempt-runner-test-support.js";
import { createMemoryStore, initialFacts, quietHostDeps, testHost } from "../../../workflows/vm/host-test-support.js";
import { digest, fixture, row, timestamp } from "../../session/_session-change-fixtures.js";
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js";

function observeFileAcquisition() {
  const acquired = new Map<string, number>();
  const originalFile = Bun.file;
  const fileSpy = spyOn(Bun, "file").mockImplementation((path, options) => {
    const file = typeof path === "number" ? originalFile(path, options)
      : typeof path === "string" || path instanceof URL ? originalFile(path, options)
      : originalFile(path, options);
    const text = file.text.bind(file);
    const slice = file.slice.bind(file);
    const record = (bytes: number) => acquired.set(String(path), (acquired.get(String(path)) ?? 0) + bytes);
    file.text = async () => {
      const result = await text();
      record(Buffer.byteLength(result));
      return result;
    };
    file.slice = (start?: number | string, end?: number | string, type?: string) => {
      const window = typeof start === "string" ? slice(start)
        : typeof end === "string" ? slice(start, end) : slice(start, end, type);
      record(window.size);
      return window;
    };
    return file;
  });
  return { acquired, fileSpy };
}

/** A writer with no recorded conversation: only its handoff's files show. */
const named = (handoff: ArtifactWriter["handoffs"][number]): ArtifactWriter => ({ agentName: "Previous", conversationIds: [], handoffs: [handoff] });

describe("buildArtifactContext", () => {
  let root: string;
  let store: ReturnType<typeof fixture>;
  let position: number;
  const callOwners = new Map<string, string>();
  let currentMember = "s";

  const contextDeps = (): ArtifactContextDeps => ({ executionCwd: root, stateDir: projectStateDir(root), reader: store.projectionReader, workflowId: "s" });
  const append = (fact: Omit<StoredFact, "position" | "id" | "seq">): void => {
    position += 1;
    store.rows.push({ ...fact, position, id: `fact-${position}`, seq: position });
  };
  const at = (type: string, payload: StoredFact["payload"], version = 1, aggregateId = `session:${currentMember}`) => {
    const { position: _position, id: _id, seq: _seq, ...fact } = row(0, type, payload, version, aggregateId);
    append({ ...fact, sessionId: aggregateId.startsWith("session:") ? aggregateId.slice("session:".length) : fact.sessionId });
  };
  const metadata = (sessionId: string, fact: Parameters<typeof buildSessionMetadataAppend>[1]): void => {
    append({ ...buildSessionMetadataAppend(sessionId, fact, 0), actor: "flywheel" });
  };

  /** A subagent session that one call of its parent launched, linked to the
   *  parent as the session manager publishes it. */
  function subagent(sessionId: string, parentSessionId: string, toolUseId: string, label: string): void {
    const parent = callOwners.get(toolUseId) ?? parentSessionId;
    metadata(sessionId, buildSessionCreatedFact({
      kind: "subagent", command: "subagent", conversationId: `c-${sessionId}`, label,
      lifecycleState: "inactive", lastUpdated: timestamp, executionCwd: root,
      launchedFrom: { parentSessionId: parent, toolUseId },
    }));
    metadata(parent, buildSessionChildLinkedFact(sessionId, timestamp));
  }

  /** One step conversation whose assistant turn made these tool calls. */
  function conversation(conversationId: string, toolUseIds: readonly string[]): void {
    currentMember = `member-${conversationId}`;
    for (const toolUseId of toolUseIds) callOwners.set(toolUseId, currentMember);
    metadata(currentMember, buildSessionCreatedFact({
      kind: "workflow-agent", command: "workflow-agent", conversationId, label: conversationId,
      lifecycleState: "inactive", lastUpdated: timestamp,
      launchedFrom: { parentSessionId: "chat", toolUseId: "launch" },
      workflowMembership: { kind: "attempt", workflowId: "s", attemptId: `attempt-${conversationId}` },
    }));
    at("chat.tree.created", { conversationId, createdAt: timestamp }, 1, `conversation:${conversationId}`);
    at("chat.entries.appended", {
      conversationId,
      entries: [{
        kind: "message", id: `assistant-${conversationId}`, parentId: null, timestamp,
        message: { kind: "assistant", content: toolUseIds.map((id) => ({ type: "tool_use", id, name: "edit", input: {} })) },
      }],
    }, 3, `conversation:${conversationId}`);
  }

  /** One recorded file mutation of a tool call. Its diff holds only this
   *  call's own change, as the shared file edit publisher records it. `diff`
   *  places the call's diff in its result, in a settled command's output
   *  record, or nowhere. */
  async function edit(toolUseId: string, path: string, before: string | null, after: string | null, options: {
    readonly diff?: "result" | "execution_output" | "none";
    readonly parentToolUseId?: string;
    /** The session that recorded the edit: a child session for a subagent's edit. */
    readonly sessionId?: string;
  } = {}): Promise<void> {
    const aggregateId = `session:${options.sessionId ?? callOwners.get(toolUseId) ?? currentMember}`;
    const mutation = buildMutationDiff([{
      path,
      before: before === null ? { kind: "absent" } : { kind: "text", text: before },
      after: after === null ? { kind: "absent" } : { kind: "text", text: after },
    }]);
    at("file.changed", {
      mutationId: `m-${position + 1}`, operationId: toolUseId,
      origin: { kind: "tool_call", toolUseId, ...(options.parentToolUseId ? { parentToolUseId: options.parentToolUseId } : {}) },
      path: join(root, path), displayPath: path,
      changeKind: before === null ? "created" : after === null ? "deleted" : "modified",
      before: before === null ? null : digest(before), after: after === null ? null : digest(after),
      beforeAccess: before === null ? null : { kind: "posix", mode: 0o644 }, afterAccess: after === null ? null : { kind: "posix", mode: 0o644 },
    }, 4, aggregateId);
    const diff = options.diff ?? "result";
    if (diff === "none") return;
    const mutationEvidence = await buildMutationDiffEvidence(mutation, toolUseId, store.stage);
    if (diff === "result") at("tool.result.recorded", { toolUseId, outcome: "ok", details: { mutationEvidence } }, 3, aggregateId);
    else at("tool.execution_output.recorded", { toolUseId, output: "landed", mutationEvidence }, 3, aggregateId);
  }

  function edits(context: string | null, agentName: string): string {
    const section = context?.split(`### File Edits by Agent "${agentName}"\n\n`)[1];
    if (section === undefined) throw new Error(`No edits part for ${agentName}`);
    return section.split(/\n\n#{2,3} /)[0]!;
  }

  function current(context: string | null): string {
    const section = context?.split("## Current Files")[1];
    if (section === undefined) throw new Error("No current files part");
    return section;
  }

  beforeEach(() => {
    root = realpathSync(tmpdir());
    root = join(root, `flywheel-artifact-context-${crypto.randomUUID()}`);
    mkdirSync(join(root, "src"), { recursive: true });
    store = fixture([]);
    position = 0;
    callOwners.clear();
    currentMember = "s";
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("keeps each writer's hunks separate in handoff order and a person's prior edit in the single current copy", async () => {
    const lines = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`);
    lines[1] = "export const person = 'PERSON_EDIT';";
    const original = `${lines.join("\n")}\n`;
    const afterA = original.replace("line 1\n", "lane a line\n");
    const afterB = afterA.replace("line 12\n", "lane b line\n");
    conversation("c-a", ["tool-a"]);
    conversation("c-b", ["tool-b"]);
    await edit("tool-a", "src/shared.ts", original, afterA);
    await edit("tool-b", "src/shared.ts", afterA, afterB);
    writeFileSync(join(root, "src", "shared.ts"), afterB);

    const context = await buildArtifactContext([
      { agentName: "Lane b", conversationIds: ["c-b"], handoffs: [{ files_modified: ["src/shared.ts"] }] },
      { agentName: "Lane a", conversationIds: ["c-a"], handoffs: [{ files_modified: ["./src/shared.ts"] }] },
    ], contextDeps(), new AbortController().signal);
    const laneB = edits(context, "Lane b");
    const laneA = edits(context, "Lane a");
    expect(laneB).toContain("+lane b line");
    expect(laneB).toContain("-line 12");
    expect(laneB).not.toContain("+lane a line");
    expect(laneA).toContain("+lane a line");
    expect(laneA).not.toContain("+lane b line");
    expect(laneA).not.toContain("+export const person");
    expect(laneB).not.toContain("+export const person");
    expect(context!.indexOf(laneB)).toBeLessThan(context!.indexOf(laneA));
    expect(current(context)).toContain("Each file below is its current state. Other work can also have changed it since the agents above edited it.");
    expect(current(context)).toContain("#### src/shared.ts\n```ts\nlane a line\nexport const person = 'PERSON_EDIT';");
    expect(current(context)).toContain(afterB);
    expect(current(context).match(/#### src\/shared\.ts/g)).toHaveLength(1);
  });

  test("shows a declared Bash command's landed edits and a nested call's edits as the step's own", async () => {
    conversation("c-step", ["bash-1", "container-1"]);
    await edit("bash-1", "src/generated.ts", null, "export const generated = true;\n", { diff: "execution_output" });
    await edit("nested-1", "src/nested.ts", null, "export const nested = true;\n", { parentToolUseId: "container-1" });
    await edit("other-session-tool", "src/foreign.ts", null, "FOREIGN\n");

    const context = await buildArtifactContext([{ agentName: "Generate", conversationIds: ["c-step"], handoffs: [{ summary: "done" }] }], contextDeps(), new AbortController().signal);
    const part = edits(context, "Generate");
    expect(part).toContain("diff --git a/src/generated.ts b/src/generated.ts\n--- /dev/null\n+++ b/src/generated.ts\n@@ -0,0 +1,1 @@\n+export const generated = true;");
    expect(part).toContain("+export const nested = true;");
    expect(context).not.toContain("FOREIGN");
  });

  test("attributes a step's own and delegated edits in order, even after a child is renamed", async () => {
    conversation("c-step", ["tool-own", "launch-1"]);
    subagent("child-1", "s", "launch-1", "Explorer");
    subagent("grandchild-1", "child-1", "child-launch", "Searcher");
    await edit("tool-own", "src/own.ts", null, "OWN_EDIT\n");
    await edit("child-tool-1", "src/delegated.ts", null, "SUBAGENT_EDIT\n", { sessionId: "child-1" });
    await edit("grandchild-tool", "src/nested.ts", null, "GRANDCHILD_EDIT\n", { sessionId: "grandchild-1" });
    writeFileSync(join(root, "src", "delegated.ts"), "SUBAGENT_EDIT\n");

    const build = () => buildArtifactContext([{ agentName: "Implement", conversationIds: ["c-step"], handoffs: [] }], contextDeps(), new AbortController().signal);
    const context = await build();
    const part = edits(context, "Implement");
    expect(part).toContain("# via subagent child-1\ndiff --git a/src/delegated.ts b/src/delegated.ts\n--- /dev/null\n+++ b/src/delegated.ts\n@@ -0,0 +1,1 @@\n+SUBAGENT_EDIT");
    expect(part).toContain("```diff\ndiff --git a/src/own.ts b/src/own.ts\n");
    expect(part).toContain("+OWN_EDIT");
    expect(part.indexOf("+OWN_EDIT")).toBeLessThan(part.indexOf("+SUBAGENT_EDIT"));
    expect(current(context)).toContain("#### src/delegated.ts\n```ts\nSUBAGENT_EDIT");
    expect(part).toContain("# via subagent grandchild-1\ndiff --git a/src/nested.ts b/src/nested.ts");
    expect(part).toContain("+GRANDCHILD_EDIT");
    // A spilled artifact must keep the same bytes after a rename (ARCH-CONTEXT-047).
    at("session.label.updated", { label: "Renamed", shortLabel: "Renamed", name: "Renamed", lastUpdated: timestamp, userNamed: true }, 1, "session:child-1");
    expect(await build()).toBe(context);
  });

  /** The record of one landing of a cloud machine, with the net change of each file that it published, and the path
   *  below the landing's directory and the reason of each file that it did not. Each landing has a base of its own
   *  unless `base` names one. */
  async function landing(conversationId: string, sessionIds: readonly [string, ...string[]], files: readonly (readonly [path: string, before: string | null, after: string | null])[], options: {
    readonly outcome?: "landed" | "conflict" | "failed";
    readonly base?: string;
    readonly notApplied?: readonly (readonly [path: string, reason: string])[];
  } = {}): Promise<void> {
    const end = (text: string | null) => text === null ? { kind: "absent" as const } : { kind: "text" as const, text };
    const evidence = await Promise.all(files.map(async ([path, before, after]) =>
      ({ kind: "applied" as const, file: (await buildMutationFileEvidence({ mutationId: `landing-${position}-${path}`, path: join(root, path), displayPath: path, before: end(before), after: end(after) }, store.stage))! })));
    at("file.landing.recorded", { landingId: `landing-${position}`, base: options.base ?? `base-${position}`, conversationId, sessionIds, outcome: options.outcome ?? "landed", mutationEvidence: await buildMutationEvidence([...evidence, ...(options.notApplied ?? []).map(([path, reason]) => ({ kind: "not_applied" as const, path, reason }))], store.stage) }, 1, `session:${sessionIds[0]}`);
  }

  test("shows what landed from an agent's cloud machine once, with its shell writes, in place of the edits made there", async () => {
    conversation("c-sibling", ["sibling-tool"]);
    await landing("c-sibling", ["member-c-sibling"], [["src/shared.ts", null, "SIBLING\n"]]);
    conversation("c-step", ["tool-edit", "tool-dispatch"]);
    subagent("shares-machine", "s", "tool-dispatch", "Explorer");
    subagent("own-machine", "s", "tool-dispatch", "Explorer");
    await edit("tool-edit", "src/shared.ts", "SIBLING\n", "SIBLING\nEDIT\n");
    await edit("child-tool", "src/child.ts", null, "CHILD_FIRST\n", { sessionId: "shares-machine" });
    await landing("c-own-machine", ["own-machine"], [["src/child.ts", null, "OTHER_MACHINE\n"]]);
    await landing("c-step", ["member-c-step", "shares-machine"], [
      ["src/shared.ts", "SIBLING\n", "SIBLING\nEDIT\nSHELL\n"], ["src/child.ts", "OTHER_MACHINE\n", "OTHER_MACHINE\nCHILD\n"], ["src/generated.ts", null, "GENERATED\n"],
    ]);
    await edit("tool-edit", "src/shared.ts", "SIBLING\nEDIT\nSHELL\n", "SIBLING\nLATER\nSHELL\n");

    const part = edits(await buildArtifactContext([{ agentName: "Step", conversationIds: ["c-step"], handoffs: [] }], contextDeps(), new AbortController().signal), "Step");
    const added = part.split("\n").filter(line => /^\+[A-Z]/.test(line));
    // Files in the order of their first shown change: the child's own machine landed first.
    expect(added).toEqual(["+OTHER_MACHINE", "+CHILD", "+EDIT", "+SHELL", "+LATER", "+GENERATED"]);
    expect(part.split("# via subagent own-machine")).toHaveLength(2);
    expect(part).not.toContain("# via subagent shares-machine");
  });

  /** The added lines of the step's part, with the line that says why an edit was not applied. */
  async function stepLines(): Promise<string[]> {
    const part = edits(await buildArtifactContext([{ agentName: "Step", conversationIds: ["c-step"], handoffs: [] }], contextDeps(), new AbortController().signal), "Step");
    return part.split("\n").filter(line => /^(\+[A-Z]|# not applied)/.test(line));
  }

  test("a landing replaces the earlier edits of its sessions also in files that it does not name", async () => {
    conversation("c-step", ["edit-temp", "edit-kept", "edit-later", "tool-dispatch"]);
    subagent("shares-machine", "s", "tool-dispatch", "Explorer");
    subagent("at-home", "s", "tool-dispatch", "Explorer");
    await edit("edit-temp", "src/temp.ts", null, "TEMP\n");
    await edit("child-tool", "src/child-temp.ts", null, "CHILD_TEMP\n", { sessionId: "shares-machine" });
    await edit("home-tool", "src/home.ts", null, "HOME\n", { sessionId: "at-home" });
    await edit("edit-kept", "src/kept.ts", null, "KEPT\n");
    await landing("c-step", ["member-c-step", "shares-machine"], [["src/kept.ts", null, "LANDED\n"]]);
    await edit("edit-later", "src/later.ts", null, "LATER\n");
    expect(await stepLines()).toEqual(["+HOME", "+LANDED", "+LATER"]);
  });

  test("an edit that a landing names as not applied stays, with the reason, also after later landings", async () => {
    conversation("c-step", ["edit-nested", "edit-ignored", "edit-temp"]);
    await edit("edit-nested", "src/nested/file.ts", null, "NESTED\n");
    await edit("edit-ignored", "src/ignored.ts", null, "IGNORED\n");
    await edit("edit-temp", "src/temp.ts", null, "TEMP\n");
    await landing("c-step", ["member-c-step"], [], { notApplied: [["src/nested/file.ts", "it is in a nested repository"], ["src/ignored.ts", "the project ignores it"]] });
    await landing("c-step", ["member-c-step"], [["src/kept.ts", null, "LANDED\n"]]);
    expect(await stepLines()).toEqual(["# not applied: it is in a nested repository", "+NESTED", "# not applied: the project ignores it", "+IGNORED", "+LANDED"]);
  });

  test("a landing from the same base as an earlier one states a file again instead of adding to it", async () => {
    conversation("c-step", ["edit-tool"]);
    conversation("c-other", []);
    await landing("c-other", ["member-c-other"], [["src/tool.ts", null, "OTHER\n"]], { base: "shared" });
    currentMember = "member-c-step";
    await edit("edit-tool", "src/tool.ts", null, "TOOL\n");
    const work: Parameters<typeof landing>[2] = [["src/tool.ts", null, "TOOL\n"], ["src/shell.ts", null, "SHELL\n"]];
    await landing("c-step", ["member-c-step"], [work[0]!, ["src/open.ts", null, "OPEN\n"]], { base: "shared", outcome: "failed" });
    await landing("c-step", ["member-c-step"], work, { base: "shared" });
    expect(await stepLines()).toEqual(["+OPEN", "+TOOL", "+SHELL"]);
    await landing("c-step", ["member-c-step"], [["src/tool.ts", "TOOL\n", "TOOL\nNEXT\n"]]);
    expect(await stepLines()).toEqual(["+OPEN", "+TOOL", "+NEXT", "+SHELL"]);
  });

  test.each(["conflict", "failed"] as const)("a landing that ends as %s replaces only the edits of the files that it published", async (outcome) => {
    conversation("c-step", ["edit-published", "edit-open"]);
    await edit("edit-published", "src/published.ts", null, "EDIT\n");
    await edit("edit-open", "src/open.ts", null, "OPEN\n");
    await landing("c-step", ["member-c-step"], [["src/published.ts", null, "LANDED\n"]], { outcome, notApplied: [["src/open.ts", "the project changed it too"]] });
    expect(await stepLines()).toEqual(["+OPEN", "+LANDED"]);
    await landing("c-step", ["member-c-step"], [["src/open.ts", null, "RESOLVED\n"]]);
    expect(await stepLines()).toEqual(["+LANDED", "+RESOLVED"]);
  });

  test("never shows the edits that a sibling lane's subagent made to the same file", async () => {
    const original = `${Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n")}\n`;
    const afterA = original.replace("line 1\n", "lane a line\n");
    const afterB = afterA.replace("line 12\n", "lane b line\n");
    conversation("c-a", ["launch-a"]);
    conversation("c-b", ["launch-b"]);
    subagent("child-a", "s", "launch-a", "Helper a");
    subagent("child-b", "s", "launch-b", "Helper b");
    await edit("child-a-tool", "src/shared.ts", original, afterA, { sessionId: "child-a" });
    await edit("child-b-tool", "src/shared.ts", afterA, afterB, { sessionId: "child-b" });

    const context = await buildArtifactContext([
      { agentName: "Lane b", conversationIds: ["c-b"], handoffs: [] },
      { agentName: "Lane a", conversationIds: ["c-a"], handoffs: [] },
    ], contextDeps(), new AbortController().signal);
    const laneB = edits(context, "Lane b");
    expect(laneB).toContain("# via subagent child-b\n");
    expect(laneB).toContain("+lane b line");
    expect(laneB).not.toContain("lane a line");
    expect(laneB).not.toContain("child-a");

    const laneA = edits(context, "Lane a");
    expect(laneA).toContain("+lane a line");
    expect(laneA).not.toContain("lane b line");
  });

  test("says in one line that a launched session's edits or a linked session could not be read", async () => {
    conversation("c-step", ["launch-1"]);
    subagent("child-1", "s", "launch-1", "Explorer");
    at("file.changed", { unreadable: true }, 4, "session:child-1");
    await edit("child-tool", "src/kept.ts", null, "KEPT\n", { sessionId: "child-1" });
    // A linked child whose own metadata does not read: its launching call is unknown.
    metadata(currentMember, buildSessionChildLinkedFact("unreadable-child", timestamp));

    const context = await buildArtifactContext([{ agentName: "Implement", conversationIds: ["c-step"], handoffs: [] }], contextDeps(), new AbortController().signal);
    const part = edits(context, "Implement");
    expect(part).toContain("+KEPT");
    expect(part).toContain("Partial evidence: 1 recorded file edit of subagent child-1 could not be read.");
    expect(context).toContain("Partial evidence: 1 child sessions of this agent could not be read.");
  });

  test("applies one diff per edit in recorded order across a writer's resumed conversations", async () => {
    const original = `${Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n")}\n`;
    const first = original.replace("line 5\n", "FIRST\n");
    const second = first.replace("line 6\n", "SECOND\n");
    const third = second.replace("line 7\n", "THIRD\n");
    conversation("c-before-overflow", ["tool-1"]);
    conversation("c-after-overflow", ["tool-2", "tool-3"]);
    await edit("tool-1", "src/a.ts", original, first);
    await edit("tool-2", "src/a.ts", first, second);
    await edit("tool-3", "src/a.ts", second, third);

    const part = edits(await buildArtifactContext([{ agentName: "Implement", conversationIds: ["c-before-overflow", "c-after-overflow"], handoffs: [] }], contextDeps(), new AbortController().signal), "Implement");
    expect(part).toContain("Each diff is one recorded edit against the file as that edit found it, in recorded order.");
    const series = part.split("```diff\n")[1]!.split("\n```")[0]!;
    const patches = parsePatch(series);
    expect(patches).toHaveLength(3);
    const applied = patches.reduce<string | false>((text, patch) => text === false ? false : applyPatch(text, patch), original);
    expect(applied).toBe(third);
  });

  test("shows the retained lines of a long diff and says how many lines it omits", async () => {
    conversation("c-step", ["tool-1"]);
    await edit("tool-1", "src/big.ts", null, Array.from({ length: 1_200 }, (_, index) => `line ${index}\n`).join(""));

    const part = edits(await buildArtifactContext([{ agentName: "Implement", conversationIds: ["c-step"], handoffs: [] }], contextDeps(), new AbortController().signal), "Implement");
    expect(part).toContain("+line 0\n");
    expect(part).not.toContain("Not retained");
    expect(part).toContain("Truncated: the diff of 1 recorded edit to src/big.ts omits its last 200 lines.");
  });

  test("says in one line that a recorded edit's diff held a credential", async () => {
    conversation("c-step", ["tool-1"]);
    await edit("tool-1", "src/env.ts", null, "export const key = 'AKIAABCDEFGHIJKLMNOP';\n");

    const part = edits(await buildArtifactContext([{ agentName: "Implement", conversationIds: ["c-step"], handoffs: [] }], contextDeps(), new AbortController().signal), "Implement");
    expect(part).not.toContain("AKIA");
    expect(part.split("\n").filter((line) => line.includes("src/env.ts"))).toEqual(["Omitted: the diff of 1 recorded edit to src/env.ts, because it holds a recognized credential."]);
  });

  test("bounds the notices of many edits whose diff text is not retained", async () => {
    const toolUseIds = Array.from({ length: 3_000 }, (_, index) => `tool-${index}`);
    conversation("c-step", toolUseIds);
    for (const [index, toolUseId] of toolUseIds.entries()) await edit(toolUseId, `src/pruned-${index}.ts`, null, "PRUNED\n", { diff: "none" });

    const context = await buildArtifactContext([{ agentName: "Implement", conversationIds: ["c-step"], handoffs: [] }], contextDeps(), new AbortController().signal);
    expect(Buffer.byteLength(context!)).toBeLessThanOrEqual(120_000);
    expect(edits(context, "Implement")).toMatch(/\nNot shown: \d+ more notices about the diffs of recorded edits\.$/);
  });

  test("says that a conversation batch of a writer could not be read", async () => {
    conversation("c-step", ["tool-1"]);
    at("chat.entries.appended", { conversationId: "c-step", entries: [{ kind: "unreadable" }] }, 3, "conversation:c-step");
    await edit("tool-1", "src/a.ts", null, "KEPT\n");

    const part = edits(await buildArtifactContext([{ agentName: "Implement", conversationIds: ["c-step"], handoffs: [] }], contextDeps(), new AbortController().signal), "Implement");
    expect(part).toContain("+KEPT");
    expect(part).toContain("Partial evidence: 1 recorded batch of this agent's conversations could not be read, so its edits are not shown.");
  });

  test("says in one line that a recorded edit's diff text is not retained", async () => {
    conversation("c-step", ["tool-1", "tool-2"]);
    await edit("tool-1", "src/a.ts", "one\n", "PRUNED\n", { diff: "none" });
    await edit("tool-2", "src/b.ts", "one\n", "KEPT\n");

    const part = edits(await buildArtifactContext([{ agentName: "Implement", conversationIds: ["c-step"], handoffs: [] }], contextDeps(), new AbortController().signal), "Implement");
    expect(part).toContain("+KEPT");
    expect(part).not.toContain("PRUNED");
    expect(part.split("\n").filter((line) => line.includes("src/a.ts"))).toEqual(["Not retained: the diff of 1 recorded edit to src/a.ts."]);
  });

  test("gives a step that recorded no edit no diff part and skips Flywheel's own files", async () => {
    conversation("c-step", ["tool-note"]);
    await edit("tool-note", ".flywheel/sessions/s/scratch/notes/n.md", null, "NOTE\n");
    writeFileSync(join(root, "src", "read.ts"), "READ_ONLY\n");

    const context = await buildArtifactContext([{ agentName: "Plan", conversationIds: ["c-step"], handoffs: [{ files_modified: ["src/read.ts"] }] }], contextDeps(), new AbortController().signal);
    expect(context).not.toContain("## File Edits");
    expect(context).not.toContain("NOTE");
    expect(current(context)).toContain("READ_ONLY");
  });

  test("reads relative, absolute, colon and tilde paths from a handoff envelope but skips a NUL path", async () => {
    writeFileSync(join(root, "src", "safe.ts"), "export const marker = 'SAFE';\n");
    writeFileSync(join(root, "src", "absolute.ts"), "export const marker = 'ABSOLUTE_SAFE';\n");
    // Windows forbids a colon in a file name, so only a POSIX host can hold the colon file.
    const colon = process.platform !== "win32";
    if (colon) writeFileSync(join(root, ":colon.ts"), "COLON\n");
    mkdirSync(join(root, "~"));
    writeFileSync(join(root, "~", "tilde.ts"), "TILDE\n");

    const context = await buildArtifactContext([named({
      summary: "Implemented the phase.",
      commands_run: [{ toolUseId: "toolu_1", exitCode: 0, observation: "3 tests passed", command: "bun test" }],
      phase_id: "p1",
      files_modified: ["src/safe.ts", join(root, "src", "absolute.ts"), ":colon.ts", "~/tilde.ts", "src/\0nul.ts"],
    })], contextDeps(), new AbortController().signal);

    expect(context).toContain("#### src/safe.ts\n```ts\nexport const marker = 'SAFE';");
    expect(context).toContain("#### src/absolute.ts\n```ts\nexport const marker = 'ABSOLUTE_SAFE';");
    if (colon) expect(context).toContain("#### :colon.ts\n```ts\nCOLON");
    expect(context).toContain("#### ~/tilde.ts\n```ts\nTILDE");
    expect(context).not.toContain("nul.ts");
  });

  test("ignores an output whose file list has the wrong shape", async () => {
    writeFileSync(join(root, "src", "safe.ts"), "SAFE");
    const context = await buildArtifactContext([named({ summary: "Done.", files_modified: "src/safe.ts" })], contextDeps(), new AbortController().signal);
    expect(context).toBeNull();
  });

  test("host disposal joins aborted artifact preparation before flushing the conversation", async () => {
    conversation("c-previous", []);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const capture = store.projectionReader.capturePosition.bind(store.projectionReader);
    store.projectionReader.capturePosition = async () => {
      started.resolve();
      await release.promise;
      return capture();
    };
    const context = createContextAccumulator();
    context.seedInput({ workflowDefinitionId: "host-test", userRequest: "review files", timestamp: 1 });
    context.accumulate({
      entryId: "previous", agentName: "Previous", definitionId: "previous",
      workflowDefinitionId: "host-test", recipientAttemptId: null, timestamp: 2,
      writes: [{ id: "files", lifetime: "transient" }],
      handoff: { files_modified: ["src/safe.ts"] },
    });
    const order: string[] = [];
    const memory = createMemoryStore(initialFacts());
    const host = testHost(memory, {
      attemptRunner: createAttemptExecutor(deps({
        context: { getContext: async () => context.getContext() },
        buildArtifactContext: (writers, signal) => buildArtifactParts(writers.map((writer) => ({ ...writer, conversationIds: ["c-previous"] })), contextDeps(), signal),
        recordInvocation: async () => { order.push("invocation"); },
        worker: async () => { throw new Error("worker must not start"); },
      })),
      lifecycle: { ...quietHostDeps(memory).lifecycle, settleBackground: () => { order.push("settled"); } },
    });
    const running = host.run();
    await started.promise;
    expect(await host.abort("stop preparing")).toBe(true);
    expect((await running).kind).toBe("paused");
    const disposing = host.dispose();
    await Promise.resolve();
    expect(order).toEqual([]);
    release.resolve();
    expect(await disposing).toEqual({ kind: "disposed" });
    expect(order).toEqual(["settled"]);
  });

  test("bounds acquisition and UTF-8 output for 24 large edited files", async () => {
    const files = Array.from({ length: 24 }, (_, index) => `src/文件-${index}.ts`);
    conversation("c-step", files.map((_, index) => `tool-${index}`));
    for (const [index, file] of files.entries()) {
      const text = "\u{1f642}".repeat(16_384);
      await edit(`tool-${index}`, file, null, "\u{1f642}\n".repeat(700));
      writeFileSync(join(root, file), text);
    }
    const { acquired, fileSpy } = observeFileAcquisition();
    try {
      const context = await buildArtifactContext([{ agentName: "Implement", conversationIds: ["c-step"], handoffs: [{ files_modified: files }] }], contextDeps(), new AbortController().signal);
      expect(context).not.toBeNull();
      expect(Buffer.byteLength(context!)).toBeLessThanOrEqual(120_000);
      expect(context).not.toContain("�");
      expect(acquired.size).toBeGreaterThan(0);
      expect(acquired.size).toBeLessThan(24);
      expect(context).toMatch(/## Current Files \(\d+\/24 shown\)/);
      expect([...acquired.values()].reduce((sum, bytes) => sum + bytes, 0)).toBeLessThanOrEqual(120_000);
      for (const [path, bytes] of acquired) {
        expect(bytes).toBeLessThanOrEqual(8_000);
        expect(context).toContain(`#### ${path.slice(root.length + 1).replaceAll("\\", "/")}`);
      }
      for (const section of context!.split("```ts\n").slice(1)) {
        const text = section.split("\n```")[0]!;
        expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8_000);
        expect(text).toMatch(/^\u{1f642}+\n\[\.\.\. \d+ bytes omitted \.\.\.\]\n\u{1f642}+$/u);
        const omitted = Number(text.match(/(\d+) bytes omitted/)?.[1]);
        expect(Buffer.byteLength(text.replace(/\n\[\.\.\. \d+ bytes omitted \.\.\.\]\n/, "")) + omitted).toBe(65_536);
      }
      const diff = context!.split("```diff\n")[1]?.split("\n```")[0];
      expect(Buffer.byteLength(diff ?? "")).toBeLessThanOrEqual(60_000);
      expect(diff).toMatch(/\n\[\.\.\. \d+ bytes omitted \.\.\.\]\n/);
    } finally {
      fileSpy.mockRestore();
    }
  });

  test("shares one diff budget across writers and discloses what it omits", async () => {
    conversation("c-first", ["tool-first"]);
    conversation("c-second", ["tool-second"]);
    await edit("tool-first", "src/first.ts", null, `${"a".repeat(45)}\n`.repeat(900));
    await edit("tool-second", "src/second.ts", null, `${"b".repeat(45)}\n`.repeat(900));

    const context = await buildArtifactContext([
      { agentName: "First", conversationIds: ["c-first"], handoffs: [] },
      { agentName: "Second", conversationIds: ["c-second"], handoffs: [] },
    ], contextDeps(), new AbortController().signal);
    const diffs = context!.split("```diff\n").slice(1).map((part) => part.split("\n```")[0]!);
    expect(diffs).toHaveLength(2);
    expect(diffs.reduce((sum, diff) => sum + Buffer.byteLength(diff), 0)).toBeLessThanOrEqual(60_000);
    expect(diffs[0]).not.toContain("bytes omitted");
    expect(diffs[1]).toMatch(/\n\[\.\.\. \d+ bytes omitted \.\.\.\]\n/);
  });

  test("joins an admitted head read after abort without admitting a tail read", async () => {
    writeFileSync(join(root, "src", "safe.ts"), "a".repeat(65_536));
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const originalFile = Bun.file;
    let slices = 0;
    const fileSpy = spyOn(Bun, "file").mockImplementation((path, options) => {
      const file = typeof path === "number" ? originalFile(path, options)
        : typeof path === "string" || path instanceof URL ? originalFile(path, options)
        : originalFile(path, options);
      const slice = file.slice.bind(file);
      file.slice = (start?: number | string, end?: number | string, type?: string) => {
        slices++;
        const window = typeof start === "string" ? slice(start)
          : typeof end === "string" ? slice(start, end) : slice(start, end, type);
        const read = window.arrayBuffer.bind(window);
        window.arrayBuffer = async () => {
          started.resolve();
          await release.promise;
          return read();
        };
        return window;
      };
      return file;
    });
    try {
      const preparing = buildArtifactContext([named({
        files_modified: ["src/safe.ts"],
      })], contextDeps(), controller.signal);
      let settled = false;
      const outcome = preparing.then(() => "completed", () => "aborted").finally(() => { settled = true; });
      await started.promise;
      controller.abort();
      await Promise.resolve();
      expect(settled).toBe(false);
      release.resolve();
      expect(await outcome).toBe("aborted");
      expect(slices).toBe(1);
    } finally {
      release.resolve();
      fileSpy.mockRestore();
    }
  });

  test("charges unreadable files against the aggregate acquisition budget", async () => {
    const files = Array.from({ length: 24 }, (_, index) => `src/invalid-${index}.ts`);
    for (const file of files) writeFileSync(join(root, file), Buffer.alloc(8_000, 0xff));
    const { acquired, fileSpy } = observeFileAcquisition();
    try {
      const context = await buildArtifactContext([named({
        files_modified: files,
      })], contextDeps(), new AbortController().signal);
      expect(context).toBeNull();
      expect(acquired.size).toBeGreaterThan(0);
      expect([...acquired.values()].reduce((sum, bytes) => sum + bytes, 0)).toBeLessThanOrEqual(120_000);
      expect(acquired.size).toBeLessThan(files.length);
      for (const bytes of acquired.values()) expect(bytes).toBeLessThanOrEqual(8_000);
    } finally {
      fileSpy.mockRestore();
    }
  });
});
