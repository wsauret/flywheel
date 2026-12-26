/**
 * The environment that each request of a Claude agent states, on both Claude routes: the production Agent SDK client,
 * the bundled engine, and a local Anthropic host. The engine states its own computer, so an agent whose commands run on
 * another computer reads that computer's facts beside the engine's.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseRuntimeReminder } from "../../../../../src/infra/providers/llm/runtime-reminder-format.js";
import { canonicalShell, environmentFacts } from "../../../../../src/orchestration/agent-runtime/llm/history/runtime-reminders.js";
import { processAgentHosts } from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/agent-host/host-registry.js";
import { engineShell } from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/engine/engine-environment.js";
import { temporaryDirectories } from "../../../../helpers/directories.js";
import { agentLoop, hostScript, isDispatcher, lookupThenAnswer, SYSTEM, textOf, TREE, wireMessages } from "./_agent-host.js";
import { onFakeHost, removeEngineProbes, streamedToolCalls } from "./_claude-sdk-client.js";

const temporary = temporaryDirectories();
removeEngineProbes();

afterEach(async () => { await processAgentHosts.drain(); });

describe("the environment that each request of a Claude agent states", () => {
  const routes = [["a shared agent host", { sharedHost: TREE }], ["the agent's own engine", {}]] as const;
  const environments = [["another computer", { platform: "plan9", shell: "rc", osVersion: "Plan 9 4", remote: true }], ["this computer", {}]] as const;
  for (const [route, options] of routes) for (const [computer, elsewhere] of environments) {
    test(`${route} serves an agent whose commands run on ${computer}, also after a move`, async () => {
      await onFakeHost(temporary, "sharedHost" in options ? hostScript(lookupThenAnswer) : lookupThenAnswer, async ({ host, stage, projectRoot }) => {
        let cwd = projectRoot;
        const agent = agentLoop(await stage(options), projectRoot, "Find the value.", SYSTEM, () => ({ ...environmentFacts(cwd), ...elsewhere }));
        const results = [await agent.request()];
        agent.result(streamedToolCalls(results[0]!)[0]?.id ?? "", "VALUE");
        results.push(await agent.request());
        cwd = join(projectRoot, "moved");
        mkdirSync(cwd);
        agent.history.push({ kind: "user", origin: "human", content: "Say it again." });
        results.push(await agent.request());
        expect(results.map((result) => result.error)).toEqual([undefined, undefined, undefined]);

        const sent = host.requests.filter((request) => !isDispatcher(request))
          .map((request) => wireMessages(request).flatMap((message) => typeof message.content === "string" ? [message.content] : message.content.flatMap((block) => block.text === undefined ? [] : [block.text])));
        expect(sent).toHaveLength(3);
        const remote = "remote" in elsewhere;
        const own = agent.history.map(textOf).find((text) => text !== undefined && parseRuntimeReminder(text)?.kind === "environment");
        const engine = { ...environmentFacts(projectRoot), shell: engineShell({ platform: process.platform, hostEnvironment: process.env }) ?? canonicalShell() };
        for (const texts of sent) {
          // The engine states its own computer once. Flywheel states another computer's facts beside it, in the text that says which facts count.
          const stated = texts.filter((text) => text.includes(" - Platform: ")).map((text) => text.trimEnd());
          expect(stated).toHaveLength(remote ? 2 : 1);
          if (remote) expect(stated[0]).toBe(own ?? "no environment reminder in history");
          for (const line of [`Platform: ${engine.platform}`, `Shell: ${engine.shell}`, `OS Version: ${engine.osVersion}`]) expect(stated.at(-1)).toContain(line);
        }
        // The move reaches the agent as a notice of the directory alone, so the facts of its computer stand.
        const notices = sent[2]!.filter((text) => text.includes(cwd));
        expect(notices).toHaveLength(1);
        expect(notices[0]).not.toMatch(/Platform|Shell|OS Version/u);
        for (const result of results) {
          const additions = result.events.flatMap((event) => event.kind === "transport_context" ? event.context.additions : []);
          expect(additions.filter(({ at, kind }) => at === 0 && kind.endsWith("environment")).map(({ kind }) => kind)).toEqual([remote ? "environment" : "reminder:environment"]);
        }
      });
    }, 120_000);
  }
});
