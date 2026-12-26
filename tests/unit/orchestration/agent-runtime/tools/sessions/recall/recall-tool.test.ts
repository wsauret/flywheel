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
  if (input.expand?.includes(1) && input.scope === "all") {
    expect(input.limit).toBe(8000);
    return { hits: [{ index: 1, entryId: "fork", role: "user", text: "off lineage secret", offset: 0, totalLength: 18 }] };
  }
  throw new Error("Unexpected recall request");
};

describe("createRecallTool", () => {
  const tool = createRecallTool(capability);

  it("reports empty history without a query", async () => {
    const recent = createRecallTool(async () => ({ hits: [] }));
    expect(await recent.execute({}, ctx)).toEqual({ outcome: "ok", content: "No entries in session history.", scriptValue: { hits: [] } });
  });

  it("ends with its call's signal while the search still runs", async () => {
    const stop = new AbortController();
    const slow = createRecallTool(() => new Promise(() => {})).execute({ query: "secret" }, makeContext({ signal: stop.signal }));
    stop.abort(new Error("the call reached its limit"));
    await expect(slow).rejects.toThrow("the call reached its limit");
  });

  it("returns No matches under default lineage scope", async () => {
    const r = await tool.execute({ query: "secret" }, ctx);
    expect(r.content).toContain("No matches");
    expect(r.outcome).toBe("ok");
  });

  it("surfaces off-lineage results under scope all", async () => {
    const r = await tool.execute({ query: "secret", scope: "all" }, ctx);
    const text = r.content;
    expect(text).toContain('1 matches (scope: all) for "secret":');
    expect(text).toContain("off lineage [secret]");
    expect(r.scriptValue).toEqual({ hits: [{ index: 1, entryId: "fork", role: "user", summary: "off lineage secret", snippet: "off lineage [secret]" }], totalMatches: 1 });
  });

  it("rejects expand of indices outside the active lineage", async () => {
    const r = await tool.execute({ expand: [1] }, ctx);
    expect(r.content).toContain("Cannot expand references outside active lineage: 1");
  });

  it("expands off-lineage indices under scope all at the maximum limit", async () => {
    const r = await tool.execute({ expand: [1], scope: "all", limit: 8000 }, ctx);
    const text = r.content;
    expect(text).toContain("Scope: all");
    expect(text).toContain("#1 id:fork [user] offset:0-18/18\noff lineage secret");
  });

  it("reads a bounded entry by ID and shows its continuation offset", async () => {
    const capturingTool = createRecallTool(async (input) => {
      expect(input).toEqual({ scope: "lineage", expand: ["entry-1"], page: 1, offset: 12, limit: 13 });
      return { hits: [{ index: 2, entryId: "entry-1", role: "assistant", text: "selected text", offset: 12, totalLength: 40, nextOffset: 25 }] };
    });
    const result = await capturingTool.execute({ expand: ["entry-1"], offset: 12, limit: 13 }, ctx);
    expect(result.content).toContain("#2 id:entry-1 [assistant] offset:12-25/40 nextOffset:25\nselected text");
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

  it("renders pagination header and footer when results span pages", async () => {
    const many = createRecallTool(async () => ({
      hits: [{ index: 0, entryId: "hit-id", role: "user", summary: "hit", snippet: "[hit]" }],
      totalMatches: 52,
    }));
    const text = (await many.execute({ query: "many" }, ctx)).content;
    expect(text).toContain("Page 1/6 (52 total matches)");
    expect(text).toContain("--- Use page:2 for more results ---");
    // The next page starts after this one only under the same limit, so the footer names it, capped as the search caps it.
    const five = (await many.execute({ query: "many", limit: 5, page: 2, scope: "all" }, ctx)).content;
    expect(five).toContain("Page 2/11 (52 total matches (scope: all))");
    expect(five).toContain("--- Use page:3 with limit:5 with scope:'all' for more results ---");
    const capped = (await many.execute({ query: "many", limit: 500 }, ctx)).content;
    expect(capped).toContain("Page 1/3 (52 total matches)");
    expect(capped).toContain("--- Use page:2 with limit:25 for more results ---");
  });

  it("rejects invalid scope, references, ranges and filters before calling the owner", async () => {
    for (const [input, message] of [
      [{ expand: ["ok", true] }, "expand must contain only"],
      [{ expand: [1, 2, 3, 4, 5, 6] }, "at most 5"],
      [{ expand: ["ok"], offset: -1 }, "offset must be"],
      [{ expand: ["ok"], limit: 8001 }, "limit must be"],
      [{ scope: "everything" }, "scope must be"],
      [{ action: "browse" }, "action must be"],
      [{ from: -1 }, "from must be"],
      [{ from: 0, count: 21 }, "count must be an integer from 1 through 20"],
      [{ query: "x", since: "Dec 4 2026" }, "since must be an ISO date"],
      [{ query: "x", until: "2026-02-30" }, "until must be an ISO date"],
      [{ query: "x", until: "2026-12-04T10:00" }, "until must be an ISO date"],
      [{ query: "x", roles: ["system"] }, "roles must list some of user, assistant, tool, summary"],
      [{ query: "x", match: "most" }, "match must be"],
      [{ conversation: "session:" }, "conversation must be a session id"],
    ] as const) {
      const r = await tool.execute(input, ctx);
      expect(r.outcome).toBe("error");
      expect(r.content).toContain(message);
    }
  });

  it("renders a refusal as an error", async () => {
    const r = await createRecallTool(async () => ({ hits: [], refusal: "s-gone is not a session that recall lists in this project. Use action list to find one." })).execute({ scope: "project", conversation: "s-gone", query: "kafka" }, ctx);
    expect(r.outcome).toBe("error");
    expect(r.content).toContain("s-gone is not a session");
  });

  it("renders project hits with their chat, date, and coordinate, and a next page without a total", async () => {
    const request = { scope: "project", query: "kafka", since: "2026-11-01", until: "2026-12-01T10:00:00Z", roles: ["user", "tool"], match: "any", page: 2, limit: 20 } as const;
    const r = await createRecallTool(async (input) => {
      expect(input).toEqual({ ...request, expand: [], offset: 0 });
      return {
        hits: [
          { index: 4, entryId: "e-1", role: "user", snippet: "[kafka] rollout", sessionId: "s-other", sessionTitle: "Kafka rollout", timestamp: "2026-12-01T10:00:00.000Z" },
          { index: 7, entryId: "e-2", role: "assistant", snippet: "untitled [kafka]", sessionId: "s-new" },
        ],
        hasMore: true,
      };
    }).execute(request, ctx);
    const text = r.content;
    expect(text).toContain('Page 2 (scope: project) for "kafka":');
    expect(text).toContain('session:s-other "Kafka rollout" 2026-12-01T10:00:00.000Z #4 id:e-1 [user] [kafka] rollout');
    expect(text).toContain("session:s-new #7 id:e-2 [assistant] untitled [kafka]");
    expect(text).toContain("--- Use page:3 with limit:20 for more results ---");
  });

  it("renders a maximum range read of another chat with the coordinate that continues it", async () => {
    const r = await createRecallTool(async (input) => {
      expect(input).toEqual({ scope: "lineage", action: "read", conversation: "s-other", from: "e-3", count: 20, expand: [], page: 1, offset: 0 });
      return {
        hits: Array.from({ length: 20 }, (_, i) => ({ index: 3 + i, entryId: `e-${3 + i}`, role: "user" as const, text: "hello", offset: 0, totalLength: 5 })),
        conversation: { sessionId: "s-other", title: "Kafka rollout" },
        nextIndex: 23,
      };
    }).execute({ action: "read", conversation: "session:s-other", from: "e-3", count: 20 }, ctx);
    const text = r.content;
    expect(text).toStartWith('From session:s-other "Kafka rollout"');
    expect(text).toContain("#3 id:e-3 [user] offset:0-5/5\nhello");
    expect(text).toContain("#22 id:e-22 [user] offset:0-5/5\nhello");
    expect(text).toContain("--- More follows: use from:23 with the same conversation ---");
  });

  it("renders the chat list with times and excerpt, and its next page", async () => {
    const r = await createRecallTool(async () => ({
      hits: [],
      chats: [{ sessionId: "s-other", title: "Kafka rollout", createdAt: "2026-11-20T00:00:00.000Z", lastActivityAt: "2026-12-02T00:00:00.000Z", excerpt: "rollout finished" }],
      totalChats: 11,
    })).execute({ action: "list" }, ctx);
    const text = r.content;
    expect(text).toContain("Sessions 1-1 of 11, newest first:");
    expect(text).toContain('session:s-other "Kafka rollout" created 2026-11-20T00:00:00.000Z last active 2026-12-02T00:00:00.000Z\n  rollout finished');
    expect(text).toContain("--- Use page:2 for more sessions ---");
  });
});

