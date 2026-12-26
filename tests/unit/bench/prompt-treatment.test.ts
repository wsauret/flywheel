import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { selectCampaignEventLines } from "../../../bench/chat-ab/campaign-subject.js";
import { summarizeWorkerPrompt } from "../../../bench/chat-ab/worker-prompt.js";
import type { HeadlessBenchmarkExecution } from "../../../src/orchestration/modules/development/benchmark/execution/headless-execution-contract.js";

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const before = "Use the synthetic former process.";
const after = "Use the synthetic revised process.";
const request = {
  revision: "a".repeat(40), arm: "candidate", model: "claude-sonnet-5-5", provider: "claude_agent_sdk", effort: "high",
  prompt: { version: 1, sha256: sha("private delta"), target: "chat-body", direction: "edit", mode: "paired", allowedLoss: null,
    beforeSha256: sha(before), afterSha256: sha(after) },
} as const;
const selection = { before, after, selected: "candidate", nativeProject: undefined } as const;

function execution(model: string): Pick<HeadlessBenchmarkExecution, "evidence"> {
  return { evidence: { kind: "observed", requestCount: 1, parentRequestCount: 1, childSessionCount: 0, value: {
    version: 2, projectRoot: "/app", rootSessionId: "root", descendantDiscovery: "current-metadata", metadataGaps: [],
    accounting: { usage: "available", price: "estimate", providerInvoicedCost: "unavailable" },
    sessions: [{ sessionId: "root", kind: "chat", usageEntries: [], requests: [{
      requestId: "request-1", identity: { providerSessionKey: "provider-session", conversationId: "conversation" }, turn: 1,
      dispatchState: "dispatched", completionState: "terminal", purpose: "normal", model,
      accessProvider: "claude_agent_sdk", reasoningEffort: "high", measurement: "available",
    }] }],
  } } };
}

function fact(type: string, payload: { readonly [field: string]: unknown }, position = 1, sessionId = "root"): string {
  return JSON.stringify({ source: "store", type, sessionId, position, aggregateId: `session:${sessionId}`, payload });
}

const audit = [
  fact("conversation.prompt.fixed", { conversationId: "conversation", parts: [{ label: "chat body", tier: "stable", text: after }] }),
  fact("prompt.assembled", { requestId: "request-1", systemPromptHash: sha(after), toolSurfaceHash: sha("tools") }),
];

test("accepts a canonical model alias and a listed provider but refuses another served model or provider", () => {
  const evidence = summarizeWorkerPrompt(request, selection, [execution("claude-sonnet-5.5")], audit.join("\n"));
  expect(evidence).toMatchObject({ verified: true, gaps: [], requests: [{
    root: true, model: "claude-sonnet-5-5", servedModel: "claude-sonnet-5.5",
    beforeOccurrences: 0, afterOccurrences: 1,
  }] });
  expect(() => summarizeWorkerPrompt(request, selection, [execution("claude-opus-5.5")], audit.join("\n")))
    .toThrow("Serving identity changed");
  const served = (provider: string) => summarizeWorkerPrompt({ ...request, provider }, selection, [execution("claude-sonnet-5.5")], audit.join("\n"));
  expect(served("chatgpt,claude_agent_sdk")).toMatchObject({ verified: true, requests: [{ provider: "claude_agent_sdk" }] });
  expect(() => served("chatgpt,opencode_go")).toThrow("Serving identity changed");
});

test("distinguishes a readable original project file from a second observed copy", () => {
  const proof = summarizeWorkerPrompt(
    { ...request, prompt: { ...request.prompt, target: "project-instructions" } },
    { ...selection, nativeProject: true },
    [execution("claude-sonnet-5.5")],
    audit.join("\n").replace("chat body", "AGENTS.md instructions"),
  );
  expect(proof).toMatchObject({ verified: true, originalProjectRuleAvailable: true, requests: [{ beforeOccurrences: 0 }] });
  expect(JSON.stringify(proof)).not.toContain(before);
});

test("finds both versions in a loaded skill without writing its text to proof", () => {
  const body = `${before}\n${after}`;
  const withSkill = [...audit,
    fact("tool.input.completed", { toolUseId: "load", toolName: "skill", input: { action: "load", skill_id: "sample" } }),
    fact("skill.loaded", { name: "sample" }),
    fact("chat.entries.appended", { conversationId: "conversation", entries: [{ id: "result", kind: "message", message: { kind: "toolResult", toolUseId: "load",
      content: [{ type: "text", text: body }] } }] }),
  ];
  const evidence = summarizeWorkerPrompt(request, selection, [execution("claude-sonnet-5.5")], withSkill.join("\n"));
  expect(evidence.verified).toBe(false);
  expect(evidence.gaps).toEqual(["rule-present-in-loaded-skill"]);
  expect(evidence.skills).toEqual([{ name: "sample", count: 1, rendered: [{ action: "load", sha256: sha(body), beforeOccurrences: 1, afterOccurrences: 1 }] }]);
  expect(JSON.stringify(evidence)).not.toContain(before);
  expect(summarizeWorkerPrompt(request, selection, [execution("claude-sonnet-5.5")], withSkill.slice(0, -1).join("\n")).gaps)
    .toEqual(["skill-content-unavailable"]);
});

test("audits an out-of-order resource and uses the last durable correction", () => {
  const resource = (type: string, text: string, position: number, displayOnly = false, session = "root") =>
    fact(type, { conversationId: "conversation", entries: [{
      id: "result", kind: "message", displayOnly, message: { kind: "toolResult", toolUseId: "read", content: [{ type: "text", text }] },
    }] }, position, session);
  const rows = [...audit,
    resource("chat.entries.corrected", before, 9),
    resource("chat.entries.appended", "An unrelated resource.", 8),
    fact("tool.input.completed", { toolUseId: "read", toolName: "skill", input: { action: "resource", skill_id: "rules" } }, 7),
  ];
  const proof = (events: string[]) => summarizeWorkerPrompt(request, selection, [execution("claude-sonnet-5.5")], events.join("\n"));
  expect(proof(rows)).toMatchObject({
    version: 2,
    verified: false,
    gaps: ["rule-present-in-loaded-skill"],
    skills: [{ name: "rules", count: 1, rendered: [{ action: "resource", sha256: sha(before), beforeOccurrences: 1, afterOccurrences: 0 }] }],
  });
  const clean = "Project conventions without the removed rule.";
  expect(proof([resource("chat.entries.corrected", clean, 10), ...rows])).toMatchObject({
    verified: true, skills: [{ name: "rules", count: 1, rendered: [{ sha256: sha(clean), beforeOccurrences: 0 }] }],
  });
  expect(proof([...audit, rows[rows.length - 1]!, resource("chat.entries.appended", before, 8, true, "child")]).gaps)
    .toEqual(["skill-content-unavailable"]);
});

test("filters private audit lines without changing the retained UTF-8 bytes", async () => {
  const retained = '{"type":"file.changed","payload":{"path":"café.ts"}}\n';
  const privateRow = '{"type":"prompt.assembled","payload":{}}\n';
  const bytes = new TextEncoder().encode(privateRow + retained);
  const split = bytes.indexOf(0xc3) + 1;
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.subarray(0, split));
      controller.enqueue(bytes.subarray(split));
      controller.close();
    },
  });
  const events = await new Response(selectCampaignEventLines(input, line => JSON.parse(line).type === "file.changed")).text();
  expect(events).toBe(retained);
});
