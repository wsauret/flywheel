import { tmpdir } from "node:os";
import { holdSharedTree } from "../../../../../../src/orchestration/agent-runtime/request/shared-tree.js";
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js";
import type { HostedAgentConfig } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/agent-host/agent-bridge.js";
import { DISPATCH_TEXT } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/agent-host/engine-text.js";
import type { HostRegistry } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/agent-host/host-registry.js";
import type { BridgeRequest } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/cli-view.js";
import { silentVersions } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/engine/stderr-signals.js";

/** The chat tree of every agent of these suites, which stays held while they run. */
export const TREE = holdSharedTree("tree", () => ({ modules: composeFirstPartyModules(), shellWriteGuard: true, allowPersistentProcesses: false, disabledTypes: [], promptSectionsOff: [] })).tree;

export const unused = (): never => { throw new Error("the bridge stops at the host it leased"); };

/** The binding of a request admitted for the standard window, with no lineup. */
export const BINDING = { lineup: [], contextLimit: 200_000, eligibilityRevision: undefined };

export function hostedConfig(registry: HostRegistry): HostedAgentConfig {
  return {
    registry, launchHost: unused, configDir: "/scratch", tree: TREE, login: "login", projectRoot: tmpdir(), wireModelId: "claude-sonnet-5-5", recordModelRefusal: () => {},
    markQuotaExhausted: unused, extraUsage: "refuse", reportsExtraUsage: () => false, accountEmail: () => undefined, engineShell: () => undefined, onExtraUsageStop: () => {}, recordUsage: () => {}, recordOutcome: () => {}, ownEngine: unused, silentVersions: silentVersions(),
  };
}

export function hostedRequest(text: string, maxTokens = 64_000): BridgeRequest {
  return {
    model: "claude-sonnet-5-5", max_tokens: maxTokens, stream: true, thinking: { type: "adaptive" }, output_config: { effort: "low" }, system: [{ type: "text", text: "You review one claim." }],
    messages: [{ role: "user", content: [{ type: "text", text }, { type: "text", text: DISPATCH_TEXT }] }],
  };
}
