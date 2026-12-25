import { describe, expect, test } from "bun:test"
import { hashAgentPrompt, hashToolSurface } from "../../../../../src/orchestration/session/diagnostics/provider-request-audit-hash"
import { createConversationMessageEntries } from "../../../../../src/orchestration/session/conversation/tree/conversation-message-entry"
import { buildSessionContext } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-context"
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js"

function tool(input_schema: { [key: string]: unknown }) {
  return {
    name: "search",
    registrationId: "search.native",
    executableId: "search",
    kind: "function" as const,
    inputFormatSha256: "a".repeat(64),
    description: "Search",
    input_schema,
  }
}

const schema = {
  type: "object",
  properties: {
    query: { type: "string", description: "Search query" },
    options: {
      type: "object",
      properties: {
        limit: { type: "number", minimum: 1 },
        exact: { type: "boolean" },
      },
      required: ["limit"],
    },
  },
  required: ["query", "options"],
}

const reorderedSchema = {
  required: ["query", "options"],
  properties: {
    options: {
      required: ["limit"],
      properties: {
        exact: { type: "boolean" },
        limit: { minimum: 1, type: "number" },
      },
      type: "object",
    },
    query: { description: "Search query", type: "string" },
  },
  type: "object",
}

describe("provider request audit hashes", () => {
  for (const deliveryField of ["dispatchIds", "backgroundNotificationIds"] as const) {
    test(`prompt hash survives persistence of a user message with ${deliveryField}`, async () => {
      const message: ConversationMessage = {
        kind: "user", content: "delivered content", origin: "system",
        submissionIds: ["durable-submission"], [deliveryField]: ["temporary-delivery"],
      }
      const entries = await createConversationMessageEntries([message], null, () => "entry", () => "2026-09-24T00:00:00.000Z")
      const rebuilt = buildSessionContext(entries).messages
      const input = { systemPrompt: "system", messages: [message], tools: [tool(schema)] }
      const original = hashAgentPrompt(input)
      expect(rebuilt[0]).not.toHaveProperty(deliveryField)
      expect(original).toBe(hashAgentPrompt({ ...input, messages: rebuilt }))
      expect(original).not.toBe(hashAgentPrompt({ ...input, messages: [{ ...message, content: "changed content" }] }))
      expect(original).not.toBe(hashAgentPrompt({ ...input, messages: [{ ...message, submissionIds: ["other-submission"] }] }))
      expect(message[deliveryField]).toEqual(["temporary-delivery"])
    })
  }

  test("prompt hash survives persistence of a notice with the evidence of its file edits, which no provider gets", async () => {
    const notice: ConversationMessage = {
      kind: "system", content: "Updated skill: `release-notes`.",
      mutationEvidence: {
        version: 2, manifest: { version: 1, root: "a".repeat(64), bytes: 10, entries: 1 }, applied: 1, retainedFiles: 1, omissions: 0, notApplied: 0,
        added: 0, modified: 1, removed: 0, addedLines: 1, removedLines: 0, conflictMarkers: 0, samples: [],
      },
    }
    const next: ConversationMessage = { kind: "user", content: "next" }
    const ids = ["notice", "next"].values()
    const entries = await createConversationMessageEntries([notice, next], null, () => ids.next().value ?? expect.unreachable("two entries"), () => "2026-12-25T00:00:00.000Z")
    const rebuilt = buildSessionContext(entries).messages
    const input = { systemPrompt: "system", messages: [notice, next], tools: [] }
    expect(rebuilt[0]).toEqual({ kind: "system", content: notice.content })
    expect(hashAgentPrompt({ ...input, messages: rebuilt })).toBe(hashAgentPrompt(input))
    expect(hashAgentPrompt({ ...input, messages: [{ ...notice, content: "changed content" }, next] })).not.toBe(hashAgentPrompt(input))
  })

  test("delivery-named keys inside content remain part of the prompt hash", () => {
    const input = { systemPrompt: "system", tools: [], messages: [{ kind: "user", content: { kind: "user", dispatchIds: ["first"], backgroundNotificationIds: ["first"] } }] }
    expect(hashAgentPrompt(input)).not.toBe(hashAgentPrompt({
      ...input, messages: [{ kind: "user", content: { kind: "user", dispatchIds: ["second"], backgroundNotificationIds: ["first"] } }],
    }))
    expect(hashAgentPrompt(input)).not.toBe(hashAgentPrompt({
      ...input, messages: [{ kind: "user", content: { kind: "user", dispatchIds: ["first"], backgroundNotificationIds: ["second"] } }],
    }))
  })

  test("tool surface hash ignores object property order but preserves array order", () => {
    const original = hashToolSurface([tool(schema)], [])
    expect(hashToolSurface([tool(reorderedSchema)], [])).toBe(original)
    expect(hashToolSurface([tool({ ...schema, required: ["options", "query"] })], [])).not.toBe(original)
  })

  test("tool surface hash includes presentation kind and exact format hash", () => {
    const functionTool = tool(schema);
    const customTool = { ...functionTool, kind: "custom" as const };
    const otherGrammar = { ...customTool, inputFormatSha256: "b".repeat(64) };

    const customHash = hashToolSurface([customTool], []);
    expect(hashToolSurface([functionTool], [])).not.toBe(customHash);
    expect(hashToolSurface([otherGrammar], [])).not.toBe(customHash);
  });

  test("step prompt hash ignores nested property order but preserves numeric values", () => {
    const input = {
      systemPrompt: "system",
      messages: [{ role: "user", content: [{ type: "tool_result", payload: { count: 1, result: "ok" } }] }],
      tools: [tool(schema)],
    }
    const first = hashAgentPrompt(input)
    const reordered = hashAgentPrompt({
      systemPrompt: "system",
      messages: [{ content: [{ payload: { result: "ok", count: 1 }, type: "tool_result" }], role: "user" }],
      tools: [tool(reorderedSchema)],
    })

    expect(first).toBe(reordered)
    expect(hashAgentPrompt({
      ...input,
      messages: [{ role: "user", content: [{ type: "tool_result", payload: { count: 2, result: "ok" } }] }],
    })).not.toBe(first)
  })

  test("rejects values outside JSON", () => {
    expect(() => hashToolSurface([tool({ type: "object", invalid: undefined })], [])).toThrow("unsupported JSON value")
  })
})
