import { canonicalModuleIds, moduleDisabledReason, type ModuleId } from "../../../../protocol/runtime/module-ids.js";
import { backgroundShellModuleRequirements } from "../../../module-contract/module-requirements.js";
import { foregroundHoldMs, type KernelToolDeps } from "../../tools/kernel-tool-deps.js";
import type { LineRanker } from "../../tools/bash/execution/shell-runtime-types.js";

/** What one agent's own request decides about its shell commands, on whichever computer they run. */
interface AgentShell {
  /** The modules that the background input needs and that this agent's selection turns off. */
  readonly backgroundOff: readonly ModuleId[];
  /** Why this agent may not run a command in the background. Absent: it may. */
  readonly backgroundRefusal?: string;
  readonly readOnly: boolean;
  /** How long a foreground call holds its command. */
  readonly totalYieldMs: number;
  readonly rankLines?: LineRanker;
}

/** The line ranker that this agent's own selection holds now, so a module that a person turns off ranks nothing from
 *  the next request, also in a chat tree that keeps the module selection of its start. */
function lineRanker(kernel: KernelToolDeps): LineRanker | undefined {
  return kernel.moduleSnapshot.contributions.flatMap((entry) =>
    entry.domain === "lineRankers" && canonicalModuleIds([entry.module]).every((id) => kernel.capabilities.available(id)) ? [entry.value.create(async () => (await kernel.captureProviderConnection?.())?.connection)] : [])[0];
}

export function agentShell(kernel: KernelToolDeps): AgentShell {
  const backgroundOff = backgroundShellModuleRequirements().filter((id) => !kernel.capabilities.available(id));
  const rankLines = lineRanker(kernel);
  return {
    backgroundOff,
    ...(backgroundOff.length === 0 ? {} : { backgroundRefusal: moduleDisabledReason(backgroundOff) }),
    readOnly: kernel.readOnly === true,
    totalYieldMs: foregroundHoldMs(kernel),
    ...(rankLines ? { rankLines } : {}),
  };
}
