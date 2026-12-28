import { expect, spyOn, test } from "bun:test";
import { closeSync, ftruncateSync, mkdirSync, openSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";

import { Log } from "../../../../../src/infra/diagnostics/log.js";
import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js";
import { createScratchReminder } from "../../../../../src/orchestration/agent-runtime/loop/nudges/scratch-reminder.js";
import type { RuntimeTool } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { RequestToolMap, testBaseTools } from "../../../../helpers/request-tool-surface.js";
import { temporaryDirectories, projectFolders } from "../../../../helpers/directories.js";
import { makeCaptureClient } from "./_loop-fixtures.js";

const temporary = temporaryDirectories();
/** The sweep's limit, which the reminder shares: an entry over 100 MiB is large. */
const LIMIT = 100 * 1024 * 1024;
const loopIdentity = { userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"), providerSessionKey: "scratch-reminder", promptCacheKey: "scratch-reminder", artifactScopeId: "scratch-reminder", retrievalSessionId: "scratch-reminder" };

/** A sparse file: its size counts toward the limit without writing the bytes. */
function plant(file: string, bytes: number): void {
  mkdirSync(dirname(file), { recursive: true });
  const fd = openSync(file, "w");
  try {
    ftruncateSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

async function named(reminder: ReturnType<typeof createScratchReminder>): Promise<string | undefined> {
  await reminder.refresh();
  return reminder.take();
}

test("names each entry that the turn wrote over the limit once, and never a smaller one or one that the runtime manages", async () => {
  const scratch = temporary("scratch-reminder-");
  const reminder = createScratchReminder(scratch, "scratch-reminder");
  plant(join(scratch, "clone", "objects", "pack.bin"), LIMIT + 1);
  plant(join(scratch, "at-limit.tar"), LIMIT);
  for (const managed of ["mutations/copy/tree.bin", "mutation-git/shim/git", "search-shims/abc/rg", "bin/bun", "workflows/x.workflow.yaml", "flywheel-agent-bg-1234.log"]) plant(join(scratch, managed), LIMIT + 1);

  const text = await named(reminder);
  expect(text).toBe(`[scratch reminder] These entries in your scratch folder hold more than 100 MB:\n- ${join(scratch, "clone")}\nDelete each one that you no longer need before you hand off or report, or say in your report why it stays.`);

  plant(join(scratch, "clone", "objects", "second.bin"), LIMIT);
  expect(await named(reminder)).toBeUndefined();
});

test("names no entry that only an earlier turn wrote", async () => {
  const scratch = temporary("scratch-reminder-");
  const reminder = createScratchReminder(scratch, "scratch-reminder");
  plant(join(scratch, "earlier", "pack.bin"), LIMIT + 1);
  await Bun.sleep(20);
  reminder.turnEnded(Date.now());
  plant(join(scratch, "later.bin"), LIMIT + 1);

  const text = await named(reminder);
  expect(text).toContain(`- ${join(scratch, "later.bin")}`);
  expect(text).not.toContain("earlier");
});

test("a refresh walks only an entry that is new or whose top-level signature changed", async () => {
  const scratch = temporary("scratch-reminder-");
  const walks: string[] = [];
  const reminder = createScratchReminder(scratch, "scratch-reminder", async (root) => { walks.push(root); return false; });
  const entries = ["a", "b", "c", "d"];
  for (const name of entries) plant(join(scratch, name, "file.bin"), 1);

  for (let refresh = 0; refresh < 5; refresh++) await reminder.refresh();
  expect(walks.toSorted()).toEqual(entries.map((name) => join(scratch, name)));

  walks.length = 0;
  const later = Date.now() / 1000 + 10;
  utimesSync(join(scratch, "b"), later, later);
  await reminder.refresh();
  expect(walks).toEqual([join(scratch, "b")]);
});

const end = { events: [{ kind: "text_delta" as const, text: "Done.", blockKey: "text" }, { kind: "done" as const, stopReason: "end_turn" as const }] };

/** A tool that writes a large scratch entry, as a clone or a copy would. */
function largeWrite(scratch: string): RuntimeTool {
  return { name: "clone", action: "shell_exec", description: "writes a large entry", inputSchema: { type: "object" }, isConcurrencySafe: true, execute: async () => {
    plant(join(scratch, "clone", "pack.bin"), LIMIT + 1);
    return { content: "cloned", outcome: "ok" };
  } };
}

function reminders(messages: ReturnType<typeof makeCaptureClient>["capturedMessages"]): string[] {
  const texts = messages.flat().flatMap((message) => {
    if (typeof message.content === "string") return [message.content];
    return message.content.flatMap((part) => "text" in part && typeof part.text === "string" ? [part.text] : []);
  });
  return [...new Set(texts.filter((text) => text.includes("[scratch reminder]")))];
}

test("a turn that ends over a large entry it wrote gets one reminder inside that turn", async () => {
  const scratch = temporary("scratch-reminder-");
  const tool = largeWrite(scratch);
  const { client, capturedMessages } = makeCaptureClient([
    { events: [{ kind: "tool_use", toolCall: { id: "tc_1", name: "clone", input: {} } }, { kind: "done", stopReason: "tool_use" }] },
    end, end, end,
  ]);
  let turnEnds = 0;
  const result = await runAgentLoop({
    client, tools: new RequestToolMap([[tool.name, tool]]), systemPrompt: stableSystemPrompt("test"), instruction: "clone it",
    executionCwd: "/scratch", scratchDir: scratch, ...loopIdentity, completeOnIdle: {}, persistence: { history: { append: () => {} } }, seed: { kind: "fresh" },
    inputSource: { drainPending: () => null }, onEvent: () => {}, lifecycle: { onTurnEnded: () => { turnEnds++; } },
  });
  expect(result.kind).toBe("completed");
  expect(capturedMessages.length).toBe(3);
  expect(turnEnds).toBe(1);
  expect(reminders(capturedMessages)).toHaveLength(1);
  expect(reminders(capturedMessages)[0]).toContain(`- ${join(scratch, "clone")}`);
});

test("an agent that hands off over a large entry it wrote has its first handoff refused with the reminder", async () => {
  const scratch = temporary("scratch-reminder-");
  const tool = largeWrite(scratch);
  const handoffCall = (id: string) => ({ events: [
    { kind: "tool_input_start" as const, toolUseId: id, name: "handoff" },
    { kind: "tool_use" as const, toolCall: { id, name: "handoff", input: { summary: "done" } } },
    { kind: "done" as const, stopReason: "tool_use" as const },
  ] });
  // The model answers each request only after the measurement that the request started in the background completes.
  let measured = Promise.withResolvers<void>();
  using _debug = spyOn(Log.create({ service: "agent-loop" }), "debug").mockImplementation((message) => {
    if (message === "cleanup reminder measurement done") measured.resolve();
  });
  const { client, capturedMessages } = makeCaptureClient([
    { events: [{ kind: "tool_use", toolCall: { id: "tc_1", name: "clone", input: {} } }, { kind: "done", stopReason: "tool_use" }] },
    handoffCall("first"), handoffCall("second"),
  ], { onRequest: async () => {
    await measured.promise;
    measured = Promise.withResolvers<void>();
  } });
  const handedOff: unknown[] = [];
  const result = await runAgentLoop({
    client, tools: new RequestToolMap([[tool.name, tool], ["handoff", testBaseTools().get("handoff")!]]), systemPrompt: stableSystemPrompt("test"), instruction: "clone it",
    executionCwd: "/scratch", scratchDir: scratch, ...loopIdentity, persistence: { history: { append: () => {} } }, seed: { kind: "fresh" },
    handoff: { onContent: (content) => { handedOff.push(content); } }, onEvent: () => {}, flushCanonicalMessages: async () => {},
  });
  expect(result.kind).toBe("completed");
  expect(capturedMessages.length).toBe(3);
  expect(handedOff).toHaveLength(1);
  expect(reminders(capturedMessages)).toHaveLength(1);
  expect(reminders(capturedMessages)[0]).toContain(`- ${join(scratch, "clone")}`);
});
