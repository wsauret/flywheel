import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHostedAgent } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/agent-host/agent-bridge.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";
import { originsOf } from "../_bridge-harness.js";
import { BINDING, hostedConfig, hostedRequest } from "./_hosted-agent-fixtures.js";

const directory = temporaryDirectories();

describe("the first host of a hosted agent", () => {
  /** An agent that works in a folder of a linked worktree that no model step has read, with each directory in which its
   *  registry launched a host. Every launch fails, so a request ends there. */
  function coldAgent() {
    const projectRoot = directory("hosted-project-");
    mkdirSync(join(projectRoot, "metadata"));
    writeFileSync(join(projectRoot, "metadata", "commondir"), "../main\n");
    writeFileSync(join(projectRoot, ".git"), "gitdir: metadata\n");
    const executionCwd = join(projectRoot, "package");
    mkdirSync(executionCwd);
    const launches: string[] = [];
    const agent = createHostedAgent({
      ...hostedConfig({ lease: (_place, open) => ({ host: open(), opened: true, release: async () => {} }), drain: async () => {} }), configDir: directory("hosted-login-"), projectRoot,
      launchHost: ({ cwd }) => { launches.push(cwd); throw new Error("the test launches no engine"); },
    });
    const request = hostedRequest("Find the value.");
    const options = { origins: originsOf(request), sharedHost: true, executionCwd };
    const caller = new AbortController();
    return {
      agent, projectRoot, launches, caller,
      stream: () => agent.operationsFor(BINDING).createStream(request, { ...options, signal: caller.signal, headers: {} }),
      anticipate: () => agent.operationsFor(BINDING).anticipate?.(request, options),
    };
  }

  test.each(["stream", "anticipate"] as const)("opens for %s in the real project root, whose Git status and path no synchronous file call reads", async (entry) => {
    const cold = coldAgent();
    using stats = spyOn(fs, "statSync");
    using reads = spyOn(fs, "readFileSync");
    using exists = spyOn(fs, "existsSync");
    using realPaths = spyOn(fs, "realpathSync");
    await Promise.resolve(cold[entry]()).catch(() => undefined);
    const calls = [...stats.mock.calls, ...reads.mock.calls, ...exists.mock.calls, ...realPaths.mock.calls].map(([path]) => String(path));
    expect(calls.filter((path) => path.startsWith(cold.projectRoot))).toEqual([]);
    realPaths.mockRestore();
    expect(cold.launches).toEqual([fs.realpathSync(cold.projectRoot)]);
    await cold.agent.close("lifetime-end");
  });

  test("does not open after the caller aborted or the bridge closed while the directories were read", async () => {
    const aborted = coldAgent();
    const left = aborted.stream();
    const stopped = new Error("the person stopped the turn");
    aborted.caller.abort(stopped);
    await expect(left).rejects.toBe(stopped);

    const ended = coldAgent();
    const refused = ended.stream();
    const unclaimed = ended.anticipate();
    await Promise.all([ended.agent.close("lifetime-end"), expect(refused).rejects.toThrow("closed"), unclaimed]);
    expect(await unclaimed).toBeUndefined();
    expect([...aborted.launches, ...ended.launches]).toEqual([]);
    await aborted.agent.close("lifetime-end");
  });
});
