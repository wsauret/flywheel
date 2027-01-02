/**
 * The cut of the dispatcher's conversation on a fake host: the production Agent SDK client of hosted agents, the
 * bundled engine, and a local Anthropic host. The host removes each frame from the dispatcher's conversation once no
 * agent that the frame started still runs, because the engine stops a running agent whose message a cut removes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { LaunchedHost } from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/engine/query-launcher.js";
import { processAgentHosts } from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/agent-host/host-registry.js";
import { createHostLauncher } from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/engine/query-launcher.js";
import { temporaryDirectories } from "../../../../helpers/directories.js";
import { agentLoop, hostScript, isDispatcher, lastUserTexts, lookupThenAnswer, TREE, wireMessages } from "./_agent-host.js";
import { onFakeHost, removeEngineProbes, streamedText, streamedToolCalls, until } from "./_claude-sdk-client.js";
import type { RecordedRequest } from "./_fake-host.js";

const temporary = temporaryDirectories();
removeEngineProbes();

afterEach(async () => { await processAgentHosts.drain(); });

describe("the cut of the dispatcher's conversation", () => {
  test("the host cuts the dispatcher's conversation after each frame, and no frame goes out while the cut runs", async () => {
    const cut = Promise.withResolvers<void>();
    let cuts = 0;
    let dispatcherAtCut = 0;
    const heldCut = (launched: LaunchedHost): LaunchedHost => ({
      ...launched,
      rewind: (target, lastSeen) => Effect.promise(async () => { cuts += 1; await cut.promise; }).pipe(Effect.andThen(launched.rewind(target, lastSeen))),
    });
    await onFakeHost(temporary, hostScript(() => ({ blocks: [{ thinking: "Done." }, { text: "Done." }] })), async ({ host, stage, projectRoot }) => {
      const agent = agentLoop(await stage({ sharedHost: TREE }), projectRoot, "Report.");
      expect((await agent.request()).error).toBeUndefined();
      await until(() => cuts === 1, "the cut after the first frame");
      dispatcherAtCut = host.requests.filter(isDispatcher).length;
      agent.history.push({ kind: "user", origin: "human", content: "After the cut." });
      const next = agent.request();
      await Bun.sleep(1_000);
      expect(host.requests.filter(isDispatcher)).toHaveLength(dispatcherAtCut);
      cut.resolve();
      expect((await next).error).toBeUndefined();
      const after = host.requests.filter(isDispatcher).slice(dispatcherAtCut);
      expect(after.length).toBeGreaterThan(0);
      // The cut emptied the conversation, so the second frame's first request holds only that frame.
      expect(wireMessages(after[0]!).filter((message) => message.role === "assistant")).toEqual([]);
      await until(() => cuts === 2, "the cut after the second frame");
    }, { seams: { createHostLauncher: (config) => { const launch = createHostLauncher(config); return (input) => heldCut(launch(input)); } } });
  }, 120_000);

  test("a cut leaves the frame of an agent that still works, which then answers, and the agent's end cuts that frame", async () => {
    let cuts = 0;
    const counted = (launched: LaunchedHost): LaunchedHost => ({ ...launched, rewind: (target, lastSeen) => launched.rewind(target, lastSeen).pipe(Effect.tap(() => Effect.sync(() => { cuts += 1; }))) });
    await onFakeHost(temporary, hostScript((request) => lastUserTexts(request).some((text) => text.startsWith("Report")) ? { blocks: [{ text: "Done." }] } : lookupThenAnswer(request)), async ({ host, stage, projectRoot }) => {
      const working = agentLoop(await stage({ sharedHost: TREE }), projectRoot, "Find the value.");
      const call = streamedToolCalls(await working.request())[0];
      const report = async (index: number) => {
        const result = await agentLoop(await stage({ sharedHost: TREE }), projectRoot, `Report ${index}.`).request();
        expect(result.error).toBeUndefined();
        await until(() => cuts === index, `the cut of report ${index}`);
      };
      await report(1);
      await report(2);
      // The dispatcher reads the frame of the agent that works and its own frame, and not the one that was cut.
      const frames = (request: RecordedRequest | undefined) => request === undefined ? [] : wireMessages(request).flatMap(({ content }) => typeof content === "string" ? [content] : content.flatMap(({ text }) => text ?? [])).filter((text) => text.includes("\nagents: ")).length;
      expect(frames(host.requests.findLast(isDispatcher))).toBe(2);
      // Neither cut ended the agent that waits on its tool call.
      working.result(call?.id ?? "", "VALUE");
      expect(streamedText(await working.request())).toBe("The value is ready.");
      await until(() => cuts === 3, "the cut after the working agent's end");
      await report(4);
      expect(frames(host.requests.findLast(isDispatcher))).toBe(1);
    }, { seams: { createHostLauncher: (config) => { const launch = createHostLauncher(config); return (input) => counted(launch(input)); } } });
  }, 120_000);
});
