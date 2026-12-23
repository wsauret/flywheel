import { parseSchema, safeParse } from "../../../helpers/schema-assertions.js";
import { describe, expect, it } from "bun:test";
import type { ContentBlock, ConversationMessage } from "../../../../src/infra/providers/llm/conversation/conversation-message";
import {
  CompactionEntrySchema,
  LeafEntrySchema,
  MessageEntrySchema,
  ConversationEntrySchema,
} from "../../../../src/orchestration/session/conversation/conversation-entry-schemas";

const baseFields = {
  id: "abc12345",
  parentId: null,
  timestamp: "2026-05-21T00:00:00.000Z",
};

describe("ConversationEntrySchema", () => {
  it("rejects a message without an entry id", () => {
    const result = safeParse(ConversationEntrySchema, {
      parentId: null,
      timestamp: baseFields.timestamp,
      kind: "message",
      message: { kind: "user", content: "hi" },
    });
    expect(result.success).toBe(false);
  });

  it("rejects unknown entry kinds", () => {
    const result = safeParse(ConversationEntrySchema, {
      ...baseFields,
      kind: "not_a_real_kind",
    });
    expect(result.success).toBe(false);
  });
});

describe("MessageEntrySchema", () => {
  it("accepts toolResult messages with verbatim output parts", () => {
    const entry = parseSchema(MessageEntrySchema, {
      ...baseFields,
      kind: "message",
      message: {
        kind: "toolResult",
        toolUseId: "toolu_1",
        content: [{ type: "text", text: "interrupted" }],
        isError: true,
        interrupted: true,
      },
    });

    if (entry.message.kind !== "toolResult") throw new Error("expected toolResult message");
    expect(entry.message.toolUseId).toBe("toolu_1");
    expect(entry.message.content).toEqual([{ type: "text", text: "interrupted" }]);
    expect(entry.message.isError).toBe(true);
    expect(entry.message.interrupted).toBe(true);
  });

  it("rejects toolResult messages with empty content", () => {
    const result = safeParse(MessageEntrySchema, {
      ...baseFields,
      kind: "message",
      message: { kind: "toolResult", toolUseId: "toolu_1", content: [] },
    });
    expect(result.success).toBe(false);
  });

  it("rejects toolResult messages without a toolUseId", () => {
    const result = safeParse(MessageEntrySchema, {
      ...baseFields,
      kind: "message",
      message: { kind: "toolResult", content: [{ type: "text", text: "out" }] },
    });
    expect(result.success).toBe(false);
  });

  it("rejects legacy tool_result content blocks inside user messages", () => {
    const result = safeParse(MessageEntrySchema, {
      ...baseFields,
      kind: "message",
      message: {
        kind: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "toolu_1",
          content: [{ type: "text", text: "out" }],
        }],
      },
    });
    expect(result.success).toBe(false);
  });

  it("rejects block content on system messages", () => {
    const result = safeParse(MessageEntrySchema, {
      ...baseFields,
      kind: "message",
      message: { kind: "system", content: [{ type: "text", text: "blocks not allowed" }] },
    });
    expect(result.success).toBe(false);
  });

  it("parses existing assistant messages without incomplete as complete", () => {
    const entry = parseSchema(MessageEntrySchema, {
      ...baseFields,
      kind: "message",
      message: { kind: "assistant", content: "done" },
    });
    if (entry.message.kind !== "assistant") throw new Error("expected assistant message");
    expect(entry.message.incomplete).toBeUndefined();
  });

  it("rejects incomplete on non-assistant messages", () => {
    const result = safeParse(MessageEntrySchema, {
      ...baseFields,
      kind: "message",
      message: { kind: "user", content: "hi", incomplete: true },
    });
    expect(result.success).toBe(false);
  });


  it("rejects incomplete false", () => {
    const result = safeParse(MessageEntrySchema, {
      ...baseFields,
      kind: "message",
      message: { kind: "assistant", content: [{ type: "text", text: "done" }], incomplete: false },
    });
    expect(result.success).toBe(false);
  });

  it("preserves encrypted reasoning and its serving attribution for replay", () => {
    const block: ContentBlock = {
      type: "reasoning",
      id: "rs_1",
      encrypted_content: "ciphertext",
      summary: [{ type: "summary_text", text: "plan" }],
    };
    const message: ConversationMessage = {
      kind: "assistant",
      content: [block, { type: "text", text: "done" }],
      accessProvider: "github_copilot",
      provider: "openai",
      api: "openai-responses",
      model: "gpt-5-mini",
    };
    const entry = parseSchema(MessageEntrySchema, { ...baseFields, kind: "message", message });
    expect(entry.message).toEqual(message);
  });
});

describe("CompactionEntrySchema", () => {
  it("requires the source leaf of a context reset", () => {
    const reset = { ...baseFields, kind: "compaction", mode: "reset", tokensBefore: 1234, tokensAfter: 210 };
    expect(safeParse(CompactionEntrySchema, reset).success).toBe(false);
    expect(parseSchema(CompactionEntrySchema, { ...reset, sourceLeafId: "deadbeef" }).sourceLeafId).toBe("deadbeef");
  });
});

describe("LeafEntrySchema", () => {
  it("requires a target but accepts null for the root", () => {
    const leaf = { ...baseFields, kind: "leaf" };
    expect(safeParse(ConversationEntrySchema, leaf).success).toBe(false);
    expect(parseSchema(LeafEntrySchema, { ...leaf, targetId: null }).targetId).toBeNull();
  });
});
