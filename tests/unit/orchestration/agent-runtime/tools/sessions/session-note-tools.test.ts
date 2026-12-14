import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NO_MODULE_RUNTIMES } from "../../../../../../src/infra/definitions/modules/module-runtime.js";
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../../../../../src/infra/substrate/store/event-store-types.js";
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js";
import { createSessionFactWriter } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js";
import { createConversationCheckpointOwner, emptyConversationCheckpoint, readConversationCheckpoint, readInheritedCheckpointIntent, renderConversationCheckpoint } from "../../../../../../src/orchestration/session/conversation-records/conversation-checkpoint.js";
import { importLegacyCheckpointNotes } from "../../../../../../src/orchestration/session/conversation-records/checkpoint-note-conversion.js";
import { planToolExposure } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.js";
import { testKernelToolDeps, admitEveryTool } from "../../../../../helpers/request-tool-surface.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";
import { prepareToolCall, executePreparedTool } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-dispatch.js";
import { makeContext } from "../_fixtures.js";
import { promptCapabilities } from "../../../../../helpers/prompt-capabilities.js";
import { resolveConversationResources } from "../../../../../../src/orchestration/session/conversation-records/conversation-resources.js";
import { ConversationTreeStorage } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-storage.js";
import { ConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree.js";

describe("conversation checkpoint tools", () => {
  const temporaryDirectory = temporaryDirectories();
  const stores: LocalSqliteEventStore[] = [];
  afterEach(() => { for (const store of stores.splice(0)) store.close(); });
  /** A successful write reports the rendered size of both parts against their limits (PI-AGENT-161). */
  const SAVED = /Checkpoint saved\. Working state [\d,]+ of 16,384 bytes; intent and decisions [\d,]+ of 16,384 bytes\.$/;
  function fixture() {
    const root = temporaryDirectory("checkpoint-tools-");
    const store = createSqliteEventStore(join(root, "events.sqlite"));
    stores.push(store);
    const reader = asAsyncEventReadSurface(store);
    const writer = createSessionFactWriter({ sessionId: "session", writer: asAsyncEventWriter(store) });
    const owner = createConversationCheckpointOwner(reader, writer, { kind: "session", sessionId: "session" }, "conversation");
    const plan = () => planToolExposure({ kernel: testKernelToolDeps({ userDataRoot: root, checkpoint: owner }), modules: NO_MODULE_RUNTIMES, selected: new Set<string>() });
    return { root, store, reader, writer, owner, plan };
  }
  it("exposes only own-conversation checkpoint tools independently of file selection", async () => {
    const { plan } = fixture();
    const tools = (await plan()).tools;
    expect([...tools.keys()].filter((name) => name.startsWith("checkpoint_"))).toEqual(["checkpoint_read", "checkpoint_replace", "checkpoint_decide"]);
    expect([...tools.keys()].some((name) => name.startsWith("note_"))).toBe(false);
    const absent = await planToolExposure({ kernel: testKernelToolDeps(), modules: NO_MODULE_RUNTIMES });
    expect(absent.tools.has("checkpoint_replace")).toBe(false);
  });
  it("replaces one typed section, records exact decisions, and isolates another conversation", async () => {
    const { root, owner, reader, plan } = fixture();
    const tools = (await plan()).tools;
    const context = makeContext({ executionCwd: root, capabilities: promptCapabilities([{ name: "skill" }]) });
    const run = (name: string, input: { [key: string]: unknown }) => executePreparedTool(prepareToolCall({ id: name, name, input }, tools, admitEveryTool), context);
    expect((await run("checkpoint_replace", { section: "designIntent", value: { text: "Keep all decisions.", approved: true } })).outcome).toBe("ok");
    expect((await run("checkpoint_decide", { date: "2026-10-21", words: "Use the exact words.", replaces: "Summarize the decision." })).outcome).toBe("ok");
    expect((await run("checkpoint_replace", { section: "nextStep", value: "Run the focused check." })).outcome).toBe("ok");
    const saved = await owner.read();
    expect(saved).toEqual({ ...emptyConversationCheckpoint(), designIntent: { text: "Keep all decisions.", approved: true }, decisions: [{ date: "2026-10-21", words: "Use the exact words.", replaces: "Summarize the decision." }], nextStep: "Run the focused check." });
    expect(await readConversationCheckpoint(reader, { kind: "session", sessionId: "session" }, "other")).toBeUndefined();
    const read = await run("checkpoint_read", {});
    expect(read.content).toContain("# Design intent (approved)\n\nKeep all decisions.");
    expect(read.content).toContain("# Relevant skills");
    expect(read.content).toContain("# Working notes");
    // An agent that cannot load skills reads no empty Relevant skills section; every other section stays.
    const unskilled = await executePreparedTool(prepareToolCall({ id: "read", name: "checkpoint_read", input: {} }, tools, admitEveryTool), makeContext({ executionCwd: root, capabilities: promptCapabilities([]) }));
    expect(unskilled.content).not.toContain("# Relevant skills");
    expect(unskilled.content).toContain("# References");
    expect(await run("checkpoint_read", { section: "nextStep" })).toMatchObject({ outcome: "ok", content: JSON.stringify("Run the focused check.") });
    expect(await run("checkpoint_read", { section: "designIntent" })).toMatchObject({ outcome: "ok", content: JSON.stringify({ text: "Keep all decisions.", approved: true }) });
    expect((await run("checkpoint_read", { section: "nextStep", offset: 0 })).outcome).toBe("error");
    expect((await run("checkpoint_replace", { section: "designIntent", value: { approved: true } })).outcome).toBe("error");
    expect((await run("checkpoint_replace", { section: "designIntent", value: { text: "Changed.", approved: true, by: "agent" } })).outcome).toBe("error");
    expect((await run("checkpoint_replace", { section: "nextStep", value: "changed", conversationId: "other" })).outcome).toBe("error");
    expect(await owner.read()).toEqual(saved);
    expect(await readInheritedCheckpointIntent(reader, "session", "conversation")).toContain("Use the exact words.");
  });
  it("saves a design intent without an approval as a draft that no child inherits", async () => {
    const { root, owner, reader, plan } = fixture();
    const tools = (await plan()).tools;
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: model-written tool input, in several shapes on purpose
    const run = (value: unknown) => executePreparedTool(prepareToolCall({ id: "replace", name: "checkpoint_replace", input: { section: "designIntent", value } }, tools, admitEveryTool), makeContext({ executionCwd: root }));
    // A design intent sent as JSON text is read as its object, not saved as that text.
    for (const value of [{ text: "Draft the plan." }, "Draft the plan.", JSON.stringify({ text: "Draft the plan." })]) {
      await owner.replace("designIntent", { text: "Approved earlier.", approved: true });
      expect(await run(value)).toMatchObject({ outcome: "ok", content: expect.stringMatching(SAVED) });
      const saved = await owner.read();
      expect(saved?.designIntent).toEqual({ text: "Draft the plan.", approved: false });
      expect(await readInheritedCheckpointIntent(reader, "session", "conversation")).toBeUndefined();
    }
  });
  it("reads a structured section sent as JSON text and keeps JSON-looking text sections as written", async () => {
    const { root, owner, plan } = fixture();
    const tools = (await plan()).tools;
    const run = (input: { [key: string]: unknown }) => executePreparedTool(prepareToolCall({ id: "replace", name: "checkpoint_replace", input }, tools, admitEveryTool), makeContext({ executionCwd: root }));
    expect(await run({ section: "designIntent", value: JSON.stringify({ text: "Keep all decisions.", approved: "false" }) })).toMatchObject({ outcome: "ok", content: expect.stringMatching(/^Note: the text value of `value` was read as an object\.\nNote: the text value of `value\.approved` was read as a boolean\.\nCheckpoint saved\. /) });
    expect((await run({ section: "references", value: "[\"entry-1\"]" })).content).toStartWith("Note: the text value of `value` was read as a list.\nCheckpoint saved. ");
    expect(await run({ section: "workingNotes", value: "{\"raw\": true}" })).toMatchObject({ outcome: "ok", content: expect.stringMatching(/^Checkpoint saved\. /) });
    expect(await owner.read()).toMatchObject({ designIntent: { text: "Keep all decisions.", approved: false }, references: ["entry-1"], workingNotes: "{\"raw\": true}" });
  });
  it("measures the working state in the rendered UTF-8 text the agent reads and refuses a write above 16 KiB without changing history", async () => {
    const { root, owner, store, plan } = fixture();
    const tools = (await plan()).tools;
    const run = (input: { [key: string]: unknown }) => executePreparedTool(prepareToolCall({ id: "replace", name: "checkpoint_replace", input }, tools, admitEveryTool), makeContext({ executionCwd: root }));
    // The Relevant skills heading counts whether or not the writer can load skills.
    const emptyWorkingState = "# Current state\n\n\n\n# Open questions\n\n\n\n# Next step\n\n\n\n# Relevant skills\n\n\n\n# References\n\n\n\n# Working notes\n\n";
    const room = 16_384 - Buffer.byteLength(emptyWorkingState);
    // A quote and a line break cost two bytes each in JSON but one in the rendered text.
    const text = "\"\né".repeat(Math.floor(room / 4)) + "a".repeat(room % 4);
    expect(await run({ section: "workingNotes", value: text })).toEqual({ outcome: "ok", content: "Checkpoint saved. Working state 16,384 of 16,384 bytes; intent and decisions 40 of 16,384 bytes." });
    expect(await run({ section: "workingNotes", value: `${text}xy` })).toEqual({ outcome: "error", content: `Working state would be 16,386 bytes, 2 bytes over the limit of 16,384 bytes. This write adds 2 bytes. Cut at least 2 bytes from this write. Sections of the working state, largest first: workingNotes ${(16_386 - Buffer.byteLength(emptyWorkingState) + 17).toLocaleString("en-US")}, relevantSkills 19, openQuestions 18, currentState 17, references 14, nextStep 13. Shorten the largest sections with checkpoint_replace, then try again. Nothing was changed.` });
    expect((await owner.read())?.workingNotes).toBe(text);
    expect(store.read({ aggregateId: "session:session", types: ["conversation.checkpoint.updated"] })).toHaveLength(1);
    // When the write crosses the limit, the smallest cut is the excess over the limit, not the whole growth.
    expect((await run({ section: "workingNotes", value: "a".repeat(10_000) })).outcome).toBe("ok");
    const crossing = await run({ section: "workingNotes", value: "a".repeat(17_000) });
    expect(crossing.content).toContain(`This write adds 7,000 bytes. Cut at least ${(Buffer.byteLength(emptyWorkingState) + 17_000 - 16_384).toLocaleString("en-US")} bytes from this write.`);
  });
  it("fits the overview within the output cap by replacing the largest working sections with read pointers", async () => {
    const { root, owner, plan } = fixture();
    const tools = (await plan()).tools;
    const overview = async () => {
      const result = await executePreparedTool(prepareToolCall({ id: "read", name: "checkpoint_read", input: {} }, tools, admitEveryTool), makeContext({ executionCwd: root, capabilities: promptCapabilities([{ name: "skill" }]) }));
      if (typeof result.content !== "string") throw new Error("expected a text checkpoint overview");
      expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(30_000);
      return result.content;
    };
    // Both parts near their limits do not fit one overview: the largest working section becomes a read pointer.
    await owner.replace("designIntent", "a".repeat(15_500));
    await owner.replace("currentState", "c".repeat(15_500));
    const pointed = await overview();
    expect(pointed).toContain(`# Design intent (draft)\n\n${"a".repeat(15_500)}\n\n`);
    expect(pointed).toContain('# Current state\n\nCurrent state is too large to include (15500 bytes). Read it with `checkpoint_read({ "section": "currentState" })`.');
    expect(pointed).not.toContain("Working notes is too large");
    // A short decision is smaller than the line that would count it, so it stays whole, and the notes that fit stay inline.
    await owner.replace("currentState", "");
    await owner.replace("designIntent", "a".repeat(14_720));
    await owner.decide({ date: "2026-12-12", words: "Short.", replaces: null });
    await owner.replace("workingNotes", "n".repeat(14_900));
    const inline = await overview();
    expect(inline).toContain("# Decisions\n\n## 2026-12-12\n\nShort.\n\nReplaces: None");
    expect(inline).toContain(`# Working notes\n\n${"n".repeat(14_900)}`);
    expect(inline).not.toContain("too large to include");
  });
  it("removes exact decisions by id across writes and rejects stale or mixed edits atomically", async () => {
    const { root, owner, store, plan } = fixture();
    const tools = (await plan()).tools;
    const run = (name: string, input: { [key: string]: unknown }) => executePreparedTool(prepareToolCall({ id: name, name, input }, tools, admitEveryTool), makeContext({ executionCwd: root, capabilities: promptCapabilities([]) }));
    const first = { date: "2026-12-12", words: "Use blue.", replaces: null };
    const second = { ...first, date: "2026-12-13" };
    const current = { ...second, replaces: "Use red." };
    for (const decision of [first, second, current, first]) await owner.decide(decision);
    const overview = await run("checkpoint_read", {});
    const ids = Array.from(String(overview.content).matchAll(/^Decision ID: ([a-f0-9]+)$/gm), match => match[1]);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(3);
    expect(ids[0]).toBe(ids[3]);
    await owner.decide({ ...first, words: "Use green." });
    const replace = (value: { [key: string]: unknown } | readonly unknown[] | string) => run("checkpoint_replace", { section: "decisions", value });
    expect((await replace({ remove: [ids[0]] })).outcome).toBe("ok");
    const stale = await replace({ remove: [ids[1], ids[0]] });
    expect(stale.outcome).toBe("error");
    expect(stale.content).toContain("Unknown decision ID");
    for (const value of [[first], { remove: [] }, { remove: [ids[1]], add: first }, { remove: [ids[1]], words: "Changed." }]) {
      expect((await replace(value)).outcome).toBe("error");
    }
    expect(store.read({ aggregateId: "session:session", types: ["conversation.checkpoint.updated"] })).toHaveLength(6);
    expect((await replace(JSON.stringify({ remove: [ids[1]] }))).outcome).toBe("ok");
    expect((await owner.read())?.decisions).toEqual([current, { ...first, words: "Use green." }]);
  });
  it("appends above the intent limit, shows the newest decisions, and pages every one for removal", async () => {
    const { root, owner, reader, plan } = fixture();
    const tools = (await plan()).tools;
    const run = (name: string, input: { [key: string]: unknown }) => executePreparedTool(prepareToolCall({ id: name, name, input }, tools, admitEveryTool), makeContext({ executionCwd: root, capabilities: promptCapabilities([{ name: "skill" }]) }));
    await owner.replace("designIntent", { text: "Keep every decision.", approved: true });
    const decisions = Array.from({ length: 110 }, (_, index) => ({ date: "2026-12-12", words: `[d${index}] ${"Keep the exact words of the user. ".repeat(6)}`, replaces: index === 0 ? null : `[d${index - 1}]` }));
    const last = { date: "2026-12-13", words: "[last] Page every decision.", replaces: null };
    for (const decision of decisions) expect(await run("checkpoint_decide", decision)).toMatchObject({ outcome: "ok", content: expect.stringMatching(SAVED) });
    const intentBytes = Number(/intent and decisions ([\d,]+) of/.exec(String((await run("checkpoint_decide", last)).content))?.[1]?.replaceAll(",", ""));
    expect(intentBytes).toBeGreaterThan(16_384);
    // A working-state write succeeds while the other part is over its limit.
    expect(await run("checkpoint_replace", { section: "workingNotes", value: "n".repeat(15_000) })).toMatchObject({ outcome: "ok", content: expect.stringMatching(SAVED) });
    const longer = await run("checkpoint_replace", { section: "designIntent", value: { text: "Keep every decision, and more.", approved: true } });
    expect(longer.outcome).toBe("error");
    expect(longer.content).toStartWith(`Intent and decisions would be ${(intentBytes + 10).toLocaleString("en-US")} bytes, ${(intentBytes + 10 - 16_384).toLocaleString("en-US")} bytes over the limit of 16,384 bytes. This write adds 10 bytes. The saved total is already over the limit, so it cannot grow. Cut at least 10 bytes from this write. Sections of the design intent and decisions, largest first: decisions `);
    expect(longer.content).toContain("Remove decisions that no longer apply with checkpoint_replace or shorten the design intent");
    expect(await run("checkpoint_replace", { section: "designIntent", value: { text: "Keep decisions.", approved: true } })).toMatchObject({ outcome: "ok", content: expect.stringContaining(`intent and decisions ${(intentBytes - 5).toLocaleString("en-US")} of 16,384 bytes.`) });
    expect((await run("checkpoint_replace", { section: "decisions", value: [] })).outcome).toBe("error");
    expect((await owner.read())?.decisions).toEqual([...decisions, last]);
    const overview = await run("checkpoint_read", {});
    if (typeof overview.content !== "string") throw new Error("expected a text checkpoint overview");
    expect(Buffer.byteLength(overview.content, "utf8")).toBeLessThan(30_000);
    expect(overview.content).toContain("n".repeat(15_000));
    expect(overview.content).toMatch(/\nSize: Working state [\d,]+ of 16,384 bytes; intent and decisions [\d,]+ of 16,384 bytes\.$/);
    const older = Number(/(\d+) older decisions are not shown\. Read them with `checkpoint_read\(\{ "section": "decisions", "offset": 0 \}\)`/.exec(overview.content)?.[1]);
    expect(older).toBeGreaterThan(0);
    expect(overview.content).not.toContain(`[d${older - 1}] `);
    expect(overview.content).toContain(`[d${older}] `);
    expect(overview.content).toContain("[d109] ");
    expect(overview.content).toContain(last.words);
    expect(overview.content.indexOf(last.words)).toBeLessThan(overview.content.indexOf("[d109] "));
    // The opening after a reset has no output cap, and it still shows only the newest decisions within the intent limit.
    const stored = await owner.read();
    if (!stored) throw new Error("expected a saved checkpoint");
    const opening = renderConversationCheckpoint(stored, () => true);
    expect(Buffer.byteLength(opening.slice(0, opening.indexOf("\n\n# Current state")), "utf8")).toBeLessThanOrEqual(16_384);
    expect(opening).toMatch(/\d+ older decisions are not shown\./);
    // Every page fits the route's output cap, also one smaller than a decision, and the pages join to every decision.
    const allDecisions = [...decisions, last].map((decision) => `## ${decision.date}\n\n${decision.words}\n\nReplaces: ${decision.replaces ?? "None"}`).join("\n\n");
    let ids: string[] = [];
    for (const toolResultWireBytes of [9_922, 200]) {
      const context = makeContext({ executionCwd: root, toolResultWireBytes });
      let paged = "";
      let pages = 0;
      let offset: number | null = 0;
      while (offset !== null) {
        const result = await executePreparedTool(prepareToolCall({ id: "page", name: "checkpoint_read", input: { section: "decisions", offset } }, tools, admitEveryTool), context);
        if (typeof result.content !== "string") throw new Error("expected a text decisions page");
        expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(toolResultWireBytes);
        const page = JSON.parse(result.content);
        paged += page.content;
        pages += 1;
        expect(page.nextOffset === null || page.nextOffset > offset).toBe(true);
        offset = page.nextOffset;
      }
      expect(pages).toBeGreaterThan(1);
      ids = Array.from(paged.matchAll(/^Decision ID: ([a-f0-9]+)$/gm), match => match[1]!);
      expect(ids).toHaveLength(decisions.length + 1);
      expect(paged.replace(/\n\nDecision ID: [a-f0-9]+/g, "")).toBe(allDecisions);
    }
    // A subagent cannot page its parent's checkpoint, so it inherits every decision.
    const inherited = await readInheritedCheckpointIntent(reader, "session", "conversation");
    for (const decision of decisions) expect(inherited).toContain(decision.words);
    expect(inherited).toContain("# Design intent (approved)\n\nKeep decisions.");
    expect((await run("checkpoint_replace", { section: "decisions", value: { remove: ids.slice(0, -1) } })).outcome).toBe("ok");
    expect((await run("checkpoint_replace", { section: "designIntent", value: "Keep every decision, and more." })).outcome).toBe("ok");
    expect((await owner.read())?.decisions).toEqual([last]);
  });
  it("keeps every version inspectable and the latest checkpoint current across rewind", async () => {
    const { owner, store, reader } = fixture();
    const storage = await ConversationTreeStorage.create({ store: reader, writer: asAsyncEventWriter(store), sessionId: "session", conversationId: "conversation" });
    const tree = new ConversationTree(storage);
    const first = await tree.appendMessage({ kind: "user", content: "first" });
    await owner.replace("currentState", "before");
    await tree.appendMessage({ kind: "assistant", content: "after" });
    await owner.replace("currentState", "after");
    await tree.moveTo(first);
    expect((await owner.read())?.currentState).toBe("after");
    const versions = store.read({ aggregateId: "session:session", types: ["conversation.checkpoint.updated"] });
    expect(versions.map((event) => event.payload.checkpoint)).toEqual([
      { ...emptyConversationCheckpoint(), currentState: "before" }, { ...emptyConversationCheckpoint(), currentState: "after" },
    ]);
    storage.dispose();
  });
  it("imports every legacy Markdown file verbatim once, even above the write limit", async () => {
    const { root, reader, writer, owner, plan } = fixture();
    const notes = resolveConversationResources(join(root, "session"), "conversation").notesDirectory!;
    mkdirSync(join(notes, "nested"), { recursive: true });
    const first = "\uFEFF# Original\n\nDo not change  spaces.\r\n";
    const second = `${"\0é\u{1D11E}".repeat(6_000)}unique middle${"x".repeat(30_000)}`;
    writeFileSync(join(notes, "one.md"), first);
    writeFileSync(join(notes, "nested", "two.md"), second);
    await importLegacyCheckpointNotes(reader, writer, { kind: "session", sessionId: "session" }, "conversation", notes);
    const imported = `## nested/two.md\n\n${second}\n\n## one.md\n\n${first}`;
    expect((await owner.read())?.workingNotes).toBe(imported);
    const tools = (await plan()).tools;
    const context = makeContext({ executionCwd: root, capabilities: promptCapabilities([]) });
    const read = (input: { [key: string]: unknown }) => executePreparedTool(prepareToolCall({ id: "read", name: "checkpoint_read", input }, tools, admitEveryTool), context);
    const overview = await read({});
    expect(overview.outcome).toBe("ok");
    if (typeof overview.content !== "string") throw new Error("expected a text checkpoint overview");
    expect(overview.content).toContain('checkpoint_read({ "section": "workingNotes", "offset": 0 })');
    expect(overview.content).toContain(`${Buffer.byteLength(imported, "utf8")} bytes`);
    expect(overview.content).not.toContain("unique middle");
    expect(Buffer.byteLength(overview.content, "utf8")).toBeLessThan(30_000);
    let recovered = "";
    let offset: number | null = 0;
    while (offset !== null) {
      const result = await read({ section: "workingNotes", offset });
      expect(result.outcome).toBe("ok");
      if (typeof result.content !== "string") throw new Error("expected a text checkpoint page");
      expect(Buffer.byteLength(result.content, "utf8")).toBeLessThanOrEqual(30_000);
      const page = JSON.parse(result.content);
      expect(typeof page.content).toBe("string");
      expect(page.nextOffset === null || page.nextOffset > offset).toBe(true);
      recovered += page.content;
      offset = page.nextOffset;
    }
    expect(recovered).toBe(imported);
    expect(recovered).toContain("unique middle");
    expect((await read({ section: "workingNotes", offset: -1 })).outcome).toBe("error");
    expect(readFileSync(join(notes, "one.md"), "utf8")).toBe(first);
    writeFileSync(join(notes, "one.md"), "changed old file");
    await importLegacyCheckpointNotes(reader, writer, { kind: "session", sessionId: "session" }, "conversation", notes);
    expect((await owner.read())?.workingNotes).toContain(first);
    // A write that grows the oversized part is refused, one that shrinks it succeeds, and the other part stays writable.
    await expect(owner.replace("nextStep", "too large until curated")).rejects.toThrow(/Cut at least 23 bytes from this write\. Sections of the working state, largest first: workingNotes [\d,]+, nextStep 36, /);
    await owner.replace("workingNotes", imported.replace("unique middle", ""));
    await owner.replace("designIntent", "Writable while the working state is over its limit.");
    await owner.replace("workingNotes", first);
    expect((await owner.read())?.workingNotes).toBe(first);
  });
});
