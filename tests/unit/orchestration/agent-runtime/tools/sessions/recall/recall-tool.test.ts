import { describe, it, expect } from "bun:test";
import { createRecallTool } from "../../../../../../../src/orchestration/agent-runtime/tools/sessions/recall.js";
import type { RecallPort } from "../../../../../../../src/protocol/transcript/conversation-recall.js";
import { makeContext } from "../../_fixtures.js";

const ctx = makeContext();

const capability: RecallPort = async (input) => {
  if (input.scope === "lineage" && input.query === "secret") return { hits: [], totalMatches: 0 };
  if (input.scope === "all" && input.query === "secret") {
    return { hits: [{ index: 1, entryId: "fork", role: "user", summary: "off lineage secret", snippet: "off lineage [secret]" }], totalMatches: 1 };
  }
  if (input.expand?.includes(1) && input.scope === "lineage") return { hits: [], invalidExpand: [1] };
  if (input.expand?.includes(1) && input.scope === "all") return { hits: [{ index: 1, entryId: "fork", role: "user", summary: "off lineage secret", text: "off lineage secret", totalLength: 18 }] };
  return { hits: [] };
};

describe("createRecallTool", () => {
  const tool = createRecallTool(capability);

  it("returns No matches under default lineage scope", async () => {
    const r = await tool.execute({ query: "secret" }, ctx);
    expect(typeof r.content === "string" ? r.content : "").toContain("No matches");
    expect(r.outcome).toBe("ok");
  });

  it("surfaces off-lineage results under scope all", async () => {
    const r = await tool.execute({ query: "secret", scope: "all" }, ctx);
    const text = typeof r.content === "string" ? r.content : "";
    expect(text).toContain("scope: all");
    expect(text).toContain("off lineage [secret]");
  });

  it("rejects expand of indices outside the active lineage", async () => {
    const r = await tool.execute({ expand: [1] }, ctx);
    expect(typeof r.content === "string" ? r.content : "").toContain("Cannot expand references outside active lineage: 1");
  });

  it("expands off-lineage indices under scope all", async () => {
    const r = await tool.execute({ expand: [1], scope: "all" }, ctx);
    const text = typeof r.content === "string" ? r.content : "";
    expect(text).toContain("Scope: all");
    expect(text).toContain("#1 id:fork [user] off lineage secret");
  });

  it("passes exact IDs and bounded range arguments to recall", async () => {
    let captured: Parameters<RecallPort>[0] | undefined;
    const capturingTool = createRecallTool(async (input) => {
      captured = input;
      return { hits: [] };
    });
    await capturingTool.execute({ expand: ["entry-1"], offset: 12, limit: 4000 }, ctx);
    expect(captured).toEqual({ scope: "lineage", expand: ["entry-1"], page: 1, offset: 12, limit: 4000 });
  });

  it("surfaces a recall owner error after one call", async () => {
    let calls = 0;
    const failingTool = createRecallTool(async () => {
      calls += 1;
      throw new Error("Worker recall failed");
    });

    await expect(failingTool.execute({ query: "needle" }, ctx)).rejects.toThrow("Worker recall failed");
    expect(calls).toBe(1);
  });

  it("rejects malformed and excessive expand input clearly", async () => {
    const malformed = await tool.execute({ expand: ["ok", true] }, ctx);
    expect(typeof malformed.content === "string" ? malformed.content : "").toContain("expand must contain only");
    const excessive = await tool.execute({ expand: [1, 2, 3, 4, 5, 6] }, ctx);
    expect(typeof excessive.content === "string" ? excessive.content : "").toContain("at most 5");
    const range = await tool.execute({ expand: ["ok"], offset: -1, limit: 8001 }, ctx);
    expect(typeof range.content === "string" ? range.content : "").toContain("offset must be");
  });

  it("renders pagination header and footer when results span pages", async () => {
    const paged: RecallPort = async (input) => {
      if (input.query === "many") {
        return {
          hits: [{ index: 0, entryId: "hit-id", role: "user", summary: "hit", snippet: "[hit]" }],
          totalMatches: 12,
        };
      }
      return { hits: [] };
    };
    const r = await createRecallTool(paged).execute({ query: "many" }, ctx);
    const text = typeof r.content === "string" ? r.content : "";
    expect(text).toContain("Page 1/3 (12 total matches)");
    expect(text).toContain("--- Use page:2 for more results ---");
  });

  it("passes project, list, range, and filter arguments through unchanged, and accepts a session id as a hit shows it", async () => {
    let captured: Parameters<RecallPort>[0] | undefined;
    const capturingTool = createRecallTool(async (input) => {
      captured = input;
      return { hits: [] };
    });
    await capturingTool.execute({ scope: "project", query: "kafka rollout", since: "2026-11-01", until: "2026-12-01T10:00:00Z", roles: ["user", "tool"], match: "any", page: 2 }, ctx);
    expect(captured).toEqual({ scope: "project", query: "kafka rollout", since: "2026-11-01", until: "2026-12-01T10:00:00Z", roles: ["user", "tool"], match: "any", expand: [], page: 2, offset: 0, limit: 2000 });
    await capturingTool.execute({ action: "read", conversation: "session:s-other", from: "entry-1", count: 15 }, ctx);
    expect(captured).toEqual({ scope: "lineage", action: "read", conversation: "s-other", from: "entry-1", count: 15, expand: [], page: 1, offset: 0, limit: 2000 });
  });

  it("rejects malformed project, range, and filter arguments clearly", async () => {
    for (const [input, message] of [
      [{ scope: "everything" }, "scope must be"],
      [{ action: "browse" }, "action must be"],
      [{ from: -1 }, "from must be"],
      [{ from: 0, count: 21 }, "count must be an integer from 1 through 20"],
      [{ query: "x", since: "last week" }, "since must be an ISO date"],
      [{ query: "x", since: "Dec 4 2026" }, "since must be an ISO date"],
      [{ query: "x", until: "2026-02-30" }, "until must be an ISO date"],
      [{ query: "x", until: "2026-12-04T10:00" }, "until must be an ISO date"],
      [{ query: "x", roles: ["system"] }, "roles must list some of user, assistant, tool, summary"],
      [{ query: "x", match: "most" }, "match must be"],
      [{ conversation: "session:" }, "conversation must be a session id"],
    ] as const) {
      const r = await tool.execute(input, ctx);
      expect(r.outcome).toBe("error");
      expect(typeof r.content === "string" ? r.content : "").toContain(message);
    }
  });

  it("renders a refusal as an error", async () => {
    const r = await createRecallTool(async () => ({ hits: [], refusal: "Only a root chat can search, list, or read the other chats of the project." })).execute({ scope: "project", query: "kafka" }, ctx);
    expect(r.outcome).toBe("error");
    expect(r.content).toContain("Only a root chat");
  });

  it("renders project hits with their chat, date, and coordinate, and a next page without a total", async () => {
    const r = await createRecallTool(async () => ({
      hits: [
        { index: 4, entryId: "e-1", role: "user", snippet: "[kafka] rollout", sessionId: "s-other", sessionTitle: "Kafka rollout", timestamp: "2026-12-01T10:00:00.000Z" },
        { index: 7, entryId: "e-2", role: "assistant", snippet: "untitled [kafka]", sessionId: "s-new" },
      ],
      hasMore: true,
    })).execute({ scope: "project", query: "kafka" }, ctx);
    const text = typeof r.content === "string" ? r.content : "";
    expect(text).toContain('Page 1 (scope: project) for "kafka":');
    expect(text).toContain('session:s-other "Kafka rollout" 2026-12-01T10:00:00.000Z #4 id:e-1 [user] [kafka] rollout');
    expect(text).toContain("session:s-new #7 id:e-2 [assistant] untitled [kafka]");
    expect(text).toContain("--- Use page:2 for more results ---");
  });

  it("renders a range read of another chat with the coordinate that continues it", async () => {
    const r = await createRecallTool(async () => ({
      hits: [{ index: 3, entryId: "e-3", role: "user", text: "hello", offset: 0, totalLength: 5 }],
      conversation: { sessionId: "s-other", title: "Kafka rollout" },
      nextIndex: 4,
    })).execute({ conversation: "s-other", from: 3, count: 1 }, ctx);
    const text = typeof r.content === "string" ? r.content : "";
    expect(text).toStartWith('Chat session:s-other "Kafka rollout"');
    expect(text).toContain("#3 id:e-3 [user] offset:0-5/5\nhello");
    expect(text).toContain("--- More follows: use from:4 with the same conversation ---");
  });

  it("renders the chat list with times, best match, and excerpt, and its next page", async () => {
    const r = await createRecallTool(async () => ({
      hits: [],
      chats: [{ sessionId: "s-other", title: "Kafka rollout", createdAt: "2026-11-20T00:00:00.000Z", lastActivityAt: "2026-12-02T00:00:00.000Z", excerpt: "rollout finished" }],
      totalChats: 11,
    })).execute({ action: "list" }, ctx);
    const text = typeof r.content === "string" ? r.content : "";
    expect(text).toContain("Root chats 1-1 of 11, newest first:");
    expect(text).toContain('session:s-other "Kafka rollout" created 2026-11-20T00:00:00.000Z last active 2026-12-02T00:00:00.000Z\n  rollout finished');
    expect(text).toContain("--- Use page:2 for more chats ---");
  });
});

