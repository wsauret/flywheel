import { expect, test } from "bun:test";
import { SHIPPED_MODULES } from "../../../../../scripts/shipped-modules.js";
import { NO_MODULE_RUNTIMES } from "../../../../../src/infra/definitions/modules/module-runtime.js";
import { toolRegistryFromComposition } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-registry.js";
import type { ModuleId } from "../../../../../src/orchestration/module-contract/module-catalog.js";
import { composeFirstPartyModules } from "../../../../../src/orchestration/module-contract/module-composition.js";
import { HEADLESS_MODULE_CEILING } from "../../../../../src/orchestration/app-service/headless/host-registration.js";
import { fileTemporaryDirectory, projectFolders } from "../../../../helpers/directories.js";
import { testKernelToolDeps } from "../../../../helpers/request-tool-surface.js";
import { capabilityAccessHolding, makeContext } from "../../agent-runtime/tools/_fixtures.js";
import { bashExecution, makeMockOwnedProcess, ownedSpawnProbe } from "../../agent-runtime/tools/bash/_bash-fixtures.js";
import { backgroundLogPath } from "../../../../helpers/background-log-path.js";

const root = fileTemporaryDirectory("spotlight-module-");
const RANKING: readonly ModuleId[] = ["bash", "provider-omp-pass", "spotlight"];

/** How often one long command of the planned bash tool reads the connection that holds the pass. */
async function connectionReads(disabled: readonly ModuleId[], held: readonly ModuleId[]): Promise<number> {
  let reads = 0;
  const moduleSnapshot = composeFirstPartyModules(SHIPPED_MODULES, disabled);
  const kernel = testKernelToolDeps({
    ...bashExecution(), moduleSnapshot, capabilities: capabilityAccessHolding(held),
    captureProviderConnection: async () => { reads += 1; throw new Error("this account holds no pass"); },
  });
  const { tool } = toolRegistryFromComposition(moduleSnapshot).get("bash")!.create({ kernel, modules: NO_MODULE_RUNTIMES });
  const spawn = ownedSpawnProbe(() => makeMockOwnedProcess());
  const context = makeContext({
    executionCwd: root, ...projectFolders(root), scratchDir: root,
    // The launcher reads the script that the tool wrote, and its log then holds the output, as a real run leaves it.
    spawnOwned: async (command, options) => {
      const script = await Bun.file(command.at(-1)!).text();
      await Bun.write(backgroundLogPath(script)!, `${"x".repeat(99)}\n`.repeat(600));
      return spawn.spawnOwned(command, options);
    },
  });
  const result = await tool!.execute({ command: "make" }, context);
  expect(result.content).toContain("lines omitted");
  return reads;
}

test("bash ranks long output only while the module and the OMP Pass module are on for its tree and its agent", async () => {
  expect(await connectionReads([], RANKING)).toBe(1);
  expect(await connectionReads(["spotlight"], RANKING)).toBe(0);
  expect(await connectionReads(["provider-omp-pass"], RANKING)).toBe(0);
  expect(await connectionReads([], ["bash", "provider-omp-pass"])).toBe(0);
});

test("bash ranks long output in a direct headless task", async () => {
  expect(await connectionReads([], HEADLESS_MODULE_CEILING)).toBe(1);
});
