import { beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

import { createBashDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/bash/bash.js";
import { loadBashParser } from "../../../../../../src/orchestration/agent-runtime/tools/bash/policy/bash-parser.js";
import * as mutationGuard from "../../../../../../src/orchestration/agent-runtime/tools/bash/private-copy/bash-mutation-guard.js";
import { harnessShellRestriction, SHELL_RESTRICTED_HARNESS_ID } from "../../../../../../src/orchestration/agent-runtime/tools/bash/shell-restriction.js";
import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js";
import { createForegroundBashHoldController } from "../../../../../../src/orchestration/session/control/background-work/foreground-bash-hold.js";
import type { PersistentProcessRecord } from "../../../../../../src/infra/supervision/persistent/persistent-process-manager.js";
import { temporaryDirectories, projectFolders } from "../../../../../helpers/directories.js";
import { bashExecution, commandOutputOps, makeMockOps, mutationSpawnProbe, ownedSpawnProbe } from "./_bash-fixtures.js";
import { capabilityAccessHolding, makeContext } from "../_fixtures.js";
import { bashMutationHarness } from "./private-copy/_bash-mutations-harness.js";

const createDirectory = temporaryDirectories();
const restriction = { rules: '(deny process-exec (literal "/synthetic/tool"))' };
const restrictedProfile = `(version 1)\n(allow default)\n${restriction.rules}`;

beforeAll(async () => {
  await loadBashParser();
});

describe("bash tool: acceptance harness shell restriction", () => {
  const { caseShell } = bashMutationHarness(createDirectory);

  it.each(["foreground", "background"] as const)("runs a %s command under the restriction", async (mode) => {
    const spawn = ownedSpawnProbe();
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification() {} });
    try {
      const result = await createBashDefinition({ ...bashExecution(registry), platform: "darwin", operations: commandOutputOps("mock output\n"), shellRestriction: () => restriction })
        .execute({ command: "cat a.txt", background: mode === "background" }, makeContext({ executionCwd: "/mock/cwd", scratchDir: createDirectory("agent-bash-restricted-scratch-"), spawnOwned: spawn.spawnOwned, capabilityAccess: capabilityAccessHolding(["background-commands"]) }));
      expect(result.outcome).toBe("ok");
      expect(spawn.launches.map((launch) => launch.cmd.slice(0, 4))).toEqual([["/usr/bin/sandbox-exec", "-p", restrictedProfile, "bash"]]);
    } finally {
      await registry.terminateAll();
    }
  });

  it("launches a persistent command under the restriction", async () => {
    const launched: (readonly string[])[] = [];
    const record: PersistentProcessRecord = {
      id: "persistent:test", pid: 4321, command: [], startedAtMs: 0, status: "running", stdoutBytes: 0, stderrBytes: 0,
      spool: { directory: "/spool", stdoutPath: "/spool/stdout", stderrPath: "/spool/stderr" },
    };
    const result = await createBashDefinition({ ...bashExecution(), platform: "darwin", operations: makeMockOps(), persistentProcesses: true, shellRestriction: () => restriction })
      .execute({ command: "server", background: true, persist_after_exit: true }, makeContext({
        admitPersistentProcess: () => true,
        persistentProcesses: {
          launch: async (command) => { launched.push(command); return record; },
          list: async () => [],
          read: async () => ({ data: new Uint8Array(), nextOffset: 0, eof: true }),
          async stop() { return "terminated"; },
          async release() {},
          close() {},
        },
      }));
    expect(result.content).toContain("persistent:test");
    expect(launched.map((command) => command.slice(0, 3))).toEqual([["/usr/bin/sandbox-exec", "-p", restrictedProfile]]);
  });

  it.skipIf(process.platform === "win32")("joins the restriction to a private copy's guard in one sandbox", async () => {
    const root = fs.realpathSync(createDirectory("agent-bash-restricted-copy-"));
    fs.writeFileSync(path.join(root, "a.txt"), "a\n");
    const spawn = mutationSpawnProbe((cwd) => fs.writeFileSync(path.join(cwd, "a.txt"), "mine\n"));
    using guard = spyOn(mutationGuard, "hostMutationGuard").mockResolvedValue({ kind: "seatbelt", pidNamespace: false });
    const result = await createBashDefinition({ shell: caseShell(), foregroundBashHold: createForegroundBashHoldController(() => {}), operations: commandOutputOps("mock output\n", { ensureDir: (dir) => { fs.mkdirSync(dir, { recursive: true }); } }), shellRestriction: () => restriction })
      .execute({ command: "reshape", mutates: true }, makeContext({ ...projectFolders(root), executionCwd: root, scratchDir: path.join(root, ".flywheel", "scratch"), spawnOwned: spawn.spawnOwned }));

    expect(guard).toHaveBeenCalled();
    expect(result.content).not.toContain("could not take a private copy");
    const [launch, ...others] = spawn.launches.filter((entry) => entry.cwd !== undefined);
    expect(others).toEqual([]);
    expect(launch?.cwd).not.toBe(root);
    expect(launch?.cmd.filter((argument) => argument === "/usr/bin/sandbox-exec")).toEqual(["/usr/bin/sandbox-exec"]);
    const profile = launch?.cmd[2] ?? "";
    expect(profile).toContain(`(deny file-write* (subpath ${JSON.stringify(root)}))`);
    expect(profile).toEndWith(`\n${restriction.rules}`);
    expect(fs.readFileSync(path.join(root, "a.txt"), "utf8")).toBe("mine\n");
  });

  it.skipIf(process.platform === "win32")("keeps the restriction on a mutating command that runs uncaptured in the project", async () => {
    const root = fs.realpathSync(createDirectory("agent-bash-restricted-uncaptured-"));
    const spawn = mutationSpawnProbe(() => {});
    using guard = spyOn(mutationGuard, "hostMutationGuard").mockResolvedValue({ kind: "none", pidNamespace: false });
    const result = await createBashDefinition({ shell: caseShell(), foregroundBashHold: createForegroundBashHoldController(() => {}), operations: commandOutputOps("mock output\n", { ensureDir: (dir) => { fs.mkdirSync(dir, { recursive: true }); } }), shellRestriction: () => restriction })
      .execute({ command: "reshape", mutates: true }, makeContext({ ...projectFolders(root), executionCwd: root, scratchDir: path.join(root, ".flywheel", "scratch"), spawnOwned: spawn.spawnOwned }));

    expect(guard).toHaveBeenCalled();
    expect(result.content).toContain("could not take a private copy");
    expect(spawn.launches.filter((entry) => entry.cwd !== undefined).map((entry) => entry.cmd.slice(0, 4))).toEqual([["/usr/bin/sandbox-exec", "-p", restrictedProfile, "bash"]]);
  });

  it.each(["foreground", "persistent"] as const)("refuses a %s command before any effect when the harness states no restriction", async (mode) => {
    const effects: string[] = [];
    const spawn = ownedSpawnProbe();
    const result = await createBashDefinition({
      ...bashExecution(),
      persistentProcesses: true,
      operations: makeMockOps({ ensureDir: () => { effects.push("scratch"); }, writeScript: async () => { effects.push("script"); return 0; } }),
      shellRestriction: () => harnessShellRestriction({ FLYWHEEL_INTERNAL_RELEASE_HARNESS: SHELL_RESTRICTED_HARNESS_ID }),
    }).execute({ command: "server", ...(mode === "persistent" ? { background: true, persist_after_exit: true } : {}) }, makeContext({
      spawnOwned: spawn.spawnOwned,
      admitPersistentProcess: () => { effects.push("admit"); return true; },
    }));
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("without its shell restriction");
    expect(effects).toEqual([]);
    expect(spawn.launches).toEqual([]);
  });
});
