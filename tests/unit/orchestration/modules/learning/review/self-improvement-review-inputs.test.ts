import { describe, expect, it } from "bun:test";
import type { ConversationMessage } from "../../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import type { ResolvedRole, ResolvedRoles } from "../../../../../../src/orchestration/config/roles.js";
import {
  resolveReviewRoute,
  reviewReplay,
} from "../../../../../../src/orchestration/modules/learning/review/learning-review.js";
import { resolveSessionRoles } from "../../../../../../src/orchestration/agent-runtime/request/roles/session-roles.js";
import { roleCapture } from "../../../../../helpers/role-capture.js";

describe("review route resolution", () => {
  function roles(entries: ResolvedRole[]): ResolvedRoles {
    return new Map(entries.map((role) => [role.roleId, role]));
  }
  const parent: ResolvedRole = { roleId: "chat", model: "main-model", effort: "medium" };
  const orchestrator: ResolvedRole = { roleId: "workflow-agent", model: "orchestrator-model", effort: "high" };

  it("resolves Learning Review from policy when an old session has no review setting", async () => {
    const current = await resolveSessionRoles({ defaults: {}, overrides: { "workflow-agent": { model: "gpt-6-astra", effort: "high" } } }, roleCapture(["gpt-6.2-sol", "gpt-6-astra"]), "/scratch");
    const route = resolveReviewRoute(current, parent);
    expect(route.role).toMatchObject({ model: "gpt-6.2-sol", effort: "high" });
    expect(route.routed).toBe(true);
  });

  it("replays the identical full history on the parent model and the digest with its recent tail on a routed model", async () => {
    const history: ConversationMessage[] = Array.from({ length: 30 }, (_, index) =>
      index % 2 === 0 ? { kind: "user", content: `question-${index}` } : { kind: "assistant", content: `answer-${index}` });
    const aux: ResolvedRole = { roleId: "learning-review", model: "main-model", effort: "low" };
    const sameModel = resolveReviewRoute(roles([parent, orchestrator, aux]), parent);
    const alternateModel = resolveReviewRoute(roles([parent, orchestrator, { roleId: "learning-review", model: "review-model", effort: "medium" }]), parent);

    expect(sameModel.role).toBe(aux);
    expect(sameModel.routed).toBe(false);
    expect(await reviewReplay(sameModel, history)).toBe(history);
    const routed = await reviewReplay(alternateModel, history);
    expect(routed[0]).toMatchObject({ kind: "user", content: expect.stringContaining("USER: question-0") });
    expect(routed.slice(1)).toEqual(history.slice(-24));
  });
});

describe("the digest a routed review replays", () => {
  const routedReplay = (messages: ReadonlyArray<ConversationMessage>) => reviewReplay({ routed: true }, messages);
  function user(text: string): ConversationMessage {
    return { kind: "user", content: text };
  }
  function assistant(text: string, toolNames: string[] = []): ConversationMessage {
    return {
      kind: "assistant",
      content: [
        { type: "text" as const, text },
        ...toolNames.map((name) => ({ type: "tool_use" as const, id: `use-${name}`, name, input: { secret: "argument" } })),
      ],
    };
  }
  function toolResult(text: string, tool = "bash"): ConversationMessage {
    return { kind: "toolResult", toolUseId: `use-${tool}`, content: [{ type: "text", text }] };
  }

  it("returns short conversations verbatim", async () => {
    const messages = [user("hello"), assistant("hi")];
    expect(await routedReplay(messages)).toEqual(messages);
  });

  it("keeps the tail verbatim and bounds older text without leaking tool arguments or results", async () => {
    const older = [user("u".repeat(500)), assistant("a".repeat(500), ["bash"]), toolResult("old tool output")];
    const tail: ConversationMessage[] = [];
    for (let i = 0; i < 24; i++) tail.push(i % 2 === 0 ? user(`recent-${i}`) : assistant(`reply-${i}`));

    const digest = await routedReplay([...older, ...tail]);

    expect(digest).toHaveLength(25);
    expect(digest.slice(1)).toEqual(tail);
    const head = digest[0];
    if (head?.kind !== "user" || typeof head.content !== "string") throw new Error("expected synthetic user digest");
    expect(head.content).toContain("ASSISTANT[tools: bash]");
    expect(head.content).toContain(`USER: ${"u".repeat(300)}\n`);
    expect(head.content).not.toContain("u".repeat(301));
    expect(head.content).toContain(`ASSISTANT: ${"a".repeat(200)}`);
    expect(head.content).not.toContain("a".repeat(201));
    // Tool arguments and old tool results never enter the digest.
    expect(head.content).not.toContain("argument");
    expect(head.content).not.toContain("old tool output");
  });

  it("extends the tail past leading tool results so the replay never opens mid-tool-exchange", async () => {
    const older = [user("ancient")];
    const boundary = [assistant("calling", ["bash", "read"]), toolResult("tool output"), toolResult("more output", "read")];
    const tail: ConversationMessage[] = [];
    for (let i = 0; i < 22; i++) tail.push(i % 2 === 0 ? user(`recent-${i}`) : assistant(`reply-${i}`));

    // A 24-message tail would open on the toolResult pair; the tail must
    // stretch to include their assistant tool_use message.
    const digest = await routedReplay([...older, ...boundary, ...tail]);

    expect(digest[0]).toMatchObject({ kind: "user", content: expect.stringContaining("USER: ancient") });
    expect(digest.slice(1)).toEqual([...boundary, ...tail]);
  });

  it("returns everything verbatim when tail extension reaches the start of the conversation", async () => {
    const tools = Array.from({ length: 24 }, (_, index) => `tool-${index}`);
    const messages = [assistant("calling", tools), ...tools.map(name => toolResult("output", name))];
    expect(await routedReplay(messages)).toEqual(messages);
  });
});
