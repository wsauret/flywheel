import { afterEach, describe, expect, it } from "bun:test";
import { NO_MODULE_SERVICES } from "../../../../../src/infra/definitions/modules/module-service.js";

import * as os from "node:os";
import * as path from "node:path";
import { rmSync } from "node:fs";

import { createSubagentDispatch } from "../../../../../src/orchestration/modules/subagents/execution/tool.js";
import { forkAssignment } from "../../../../../src/orchestration/modules/subagents/execution/prompts.js";
import { loadStandalonePersonaRegistry } from "../../../../../src/workflows/agents/registry.js";
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import type { AgentDefinition } from "../../../../../src/infra/definitions/agent-definition.js";
import type { SubagentDispatchDeps } from "../../../../../src/orchestration/modules/subagents/execution/dispatch/dispatch-deps.js";
import { buildRegistry, grantOf, makeContext, makeDeps, settleDispatchedWork, makeMockRunnerFactory, runnerEffort, TEST_RATIONALE, childTask } from "./_fixtures.js";
import { prepareSubagentTools } from "../../../../../src/orchestration/modules/subagents/execution/dispatch/dispatch-preparation.js";
import type { ContinuationTarget } from "../../../../../src/orchestration/modules/subagents/execution/dispatch/control-actions.js";
import { agentCapabilityCheck } from "../../../../../src/orchestration/agent-runtime/request/prompt/capability-checks.js";
import { noAccountRequests } from "../../../../helpers/account-requests.js";
import { noSkills } from "../../../../helpers/project-definitions.js";
import { refusingLauncher } from "../../../../helpers/launcher-fake.js";

function registryWithGeneral(): Map<string, AgentDefinition> {
  const registry = new Map(buildRegistry());
  registry.set("general", {
    kind: "general",
    name: "general",
    description: "A clone of the dispatching agent.",
    maxTurns: 100,
  });
  return registry;
}

const PARENT_TOOLS: ReadonlySet<string> = new Set(["read", "search", "apply_patch", "write", "bash", "code", "web", "subagent", "process", "handoff", "ask_user", "recall"]);

function generalDeps(overrides?: Partial<SubagentDispatchDeps>): SubagentDispatchDeps {
  return makeDeps({
    agentRegistry: registryWithGeneral(),
    parentEffort: "high",
    parentSpeed: "fast",
    parentProviderOptions: { anthropic: { thinking_display: "omitted" } },
    parentPromptKind: "chat",
    ...overrides,
  });
}

function tempSessionDir(): string {
  return path.join(os.tmpdir(), `subagent-general-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

describe("subagent tool — general agent dispatch", () => {
  afterEach(settleDispatchedWork);

  it("inherits the parent's model, effort, speed, prompt inputs, and tool set", async () => {
    const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
    const sessionDir = tempSessionDir();
    const deps = generalDeps({ sessionDir, createRunner: factory });
    const webSearchCapability = { available: () => true, run: async () => ({ results: [], outcomes: [] }) };
    const webSearch = () => webSearchCapability;
    const moduleServices = NO_MODULE_SERVICES;
    const launcher = refusingLauncher;
    const parentBackground = deps.backgroundTasks;
    deps.inheritableRuntimeSurfaces = { accountRequests: noAccountRequests, webSearch, moduleServices, launcher };
    const tool = createSubagentDispatch(deps);
    const ctx = makeContext({ availableTools: PARENT_TOOLS });

    const result = await tool.execute({ persona: "general", rationale: TEST_RATIONALE, prompt: "carry the subtask", tier: "cheap" }, ctx);
    expect(result.outcome).toBe("ok");

    expect(calls.length).toBe(1);
    const opts = calls[0]!.options;
    expect(opts.model).toBe("claude-opus-4.7");
    expect(await runnerEffort(opts)).toBe("high");
    expect(opts.speed).toBe("fast");
    expect(opts.providerOptions).toEqual({ anthropic: { thinking_display: "omitted" } });
    expect(opts.purpose.kind).toBe("subagent");
    if (opts.purpose.kind !== "subagent") throw new Error("Expected subagent purpose");
    expect(opts.purpose.renderAs).toBe("chat");
    expect(opts.agentsMd).toBeUndefined();
    expect(opts.maxLLMCalls).toBe(100);
    // A general clone works from its assignment alone: its task carries only
    // the subtask contract.
    expect(childTask(opts)).toStartWith("# Delegated Subtask");
    expect(opts.toolGrant).toEqual(["read", "search", "apply_patch", "write", "bash", "code", "web", "handoff", "checkpoint_read", "checkpoint_save", "checkpoint_replace", "checkpoint_decide"]);
    expect(opts.toolNames).toBeUndefined();
    expect(opts.runtimeSurfaces?.webSearch).toBe(webSearch);
    expect(opts.runtimeSurfaces?.moduleServices).toBe(moduleServices);
    expect(opts.runtimeSurfaces?.launcher).toBe(launcher);
    expect(opts.runtimeSurfaces?.handoff).not.toBeUndefined();
    expect(opts.runtimeSurfaces?.background).not.toBeUndefined();
    expect(opts.runtimeSurfaces?.background?.tasks).not.toBe(parentBackground);
    expect(opts.runtimeSurfaces?.askUser).toBeUndefined();
    expect(opts.runtimeSurfaces?.recall).toBeUndefined();
    expect(opts.conversation.kind).toBe("durable-tree");
    if (opts.conversation.kind !== "durable-tree") throw new Error("Expected durable subagent conversation");
    expect(opts.conversation.priorMessages).toEqual([{ kind: "user", content: "carry the subtask" }, { kind: "user", content: childTask(opts), origin: "system" }]);

    rmSync(sessionDir, { recursive: true, force: true });
  });

  it("gives a continuation its recorded tools, task, and turn limit instead of the parent's live surface", async () => {
    const deps = generalDeps();
    const continuation: ContinuationTarget = {
      childSessionId: "child", childConversationId: "child-conversation", childRunId: "child-run",
      attempt: { kind: "same_run", expectedSeq: 1 }, task: "recorded task", toolNames: ["read", "handoff", "checkpoint_read"], personaKind: "general",
      capabilityGrant: grantOf(["subagents"]), admittedModuleIds: [], skillsRevision: 0, maxTurns: 7, statedMaxTurns: 7, maxTokens: 0,
    };
    const prepared = await prepareSubagentTools({ agent: deps.agentRegistry.get("general")!, context: makeContext({ availableTools: PARENT_TOOLS }), deps, childDepth: 1, continuation });
    if (!prepared.ok) throw new Error("the continuation was refused");
    expect(prepared.toolNames).toEqual(["read", "handoff", "checkpoint_read"]);
    expect(prepared.task).toBe("recorded task");
    expect(prepared.maxTurns).toBe(7);
  });

  it("grants a clone the tools that its parent holds but cannot use, so the refusal states the cause, and none that only the clone could use", async () => {
    const deps = generalDeps();
    const prepare = async (runs: (tool: string) => boolean) => {
      const prepared = await prepareSubagentTools({
        agent: deps.agentRegistry.get("general")!, context: makeContext({ availableTools: new Set(["read"]), unavailableTools: new Set(["web"]) }), childDepth: 1,
        deps: { ...deps, planChildCapabilities: async (child) => agentCapabilityCheck(new Set(child.toolGrant?.filter(runs)), deps.definitionAvailability, child.allowedSubagentTypes) },
      });
      if (!prepared.ok) throw new Error("the clone was refused");
      return prepared.toolNames;
    };
    expect(await prepare((tool) => tool !== "web")).toContain("web");
    expect(await prepare(() => true)).not.toContain("web");
  });

  it("a general fork inherits the snapshot and framed assignment but no absent services", async () => {
    const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
    const sessionDir = tempSessionDir();
    const deps = generalDeps({ sessionDir, createRunner: factory, parentEffort: async () => "medium" });
    const tool = createSubagentDispatch(deps);
    const snapshot: ConversationMessage[] = [
      { kind: "user", content: "original user ask" },
      { kind: "assistant", content: [{ type: "text", text: "parent progress so far" }] },
    ];
    const ctx = makeContext({ availableTools: PARENT_TOOLS, snapshotConversation: async () => snapshot });

    const result = await tool.execute({ persona: "general", rationale: TEST_RATIONALE, prompt: "now finish X", fork: true, tier: 42 }, ctx);
    expect(result.outcome).toBe("ok");

    const opts = calls[0]!.options;
    expect(opts.model).toBe("claude-opus-4.7");
    expect(await runnerEffort(opts)).toBe("medium");
    expect(opts.runtimeSurfaces?.webSearch).toBeUndefined();
    expect(opts.runtimeSurfaces?.moduleServices).toBeUndefined();
    if (opts.conversation.kind !== "durable-tree") throw new Error("Expected durable subagent conversation");
    // In-band disclosure at the fork seam, following the compaction convention.
    expect(opts.conversation.priorMessages).toEqual([...snapshot, { kind: "user", content: forkAssignment("now finish X") }, { kind: "user", content: childTask(opts), origin: "system" }]);
    expect(forkAssignment("now finish X")).toContain("copy of your parent agent's conversation");
    expect(forkAssignment("now finish X")).toEndWith("now finish X");

    rmSync(sessionDir, { recursive: true, force: true });
  });

  it("fork without a wired conversation snapshot returns a tool error", async () => {
    const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
    const sessionDir = tempSessionDir();
    const deps = generalDeps({ sessionDir, createRunner: factory });
    const tool = createSubagentDispatch(deps);
    const ctx = makeContext({ availableTools: PARENT_TOOLS });

    const result = await tool.execute({ persona: "general", rationale: TEST_RATIONALE, prompt: "finish X", fork: true }, ctx);
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("fork");
    expect(calls).toHaveLength(0);

    rmSync(sessionDir, { recursive: true, force: true });
  });

  it("general without parent tool exposure returns a tool error", async () => {
    const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
    const sessionDir = tempSessionDir();
    const deps = generalDeps({ sessionDir, createRunner: factory });
    const tool = createSubagentDispatch(deps);
    const ctx = makeContext();

    const result = await tool.execute({ persona: "general", rationale: TEST_RATIONALE, prompt: "carry on" }, ctx);
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("registry-approved tool surface");
    expect(calls).toHaveLength(0);

    rmSync(sessionDir, { recursive: true, force: true });
  });

  it("fork seeds a persona child with the parent snapshot while keeping its own prompt and tools", async () => {
    const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
    const sessionDir = tempSessionDir();
    const webSearchCapability = { available: () => true, run: async () => ({ results: [], outcomes: [] }) };
    const webSearch = () => webSearchCapability;
    const moduleServices = NO_MODULE_SERVICES;
    const deps = generalDeps({ sessionDir, createRunner: factory, inheritableRuntimeSurfaces: { accountRequests: noAccountRequests, webSearch, moduleServices } });
    const tool = createSubagentDispatch(deps);
    const snapshot: ConversationMessage[] = [
      { kind: "user", content: "original user ask" },
      { kind: "assistant", content: [{ type: "text", text: "plan developed so far" }] },
    ];
    const ctx = makeContext({ snapshotConversation: async () => snapshot });

    const result = await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "review the plan", fork: true }, ctx);
    expect(result.outcome).toBe("ok");

    const opts = calls[0]!.options;
    expect(opts.conversation.kind).toBe("durable-tree");
    if (opts.conversation.kind !== "durable-tree") throw new Error("Expected durable subagent conversation");
    expect(opts.conversation.priorMessages.slice(0, -1)).toEqual([...snapshot, { kind: "user", content: forkAssignment("review the plan") }]);
    // Persona identity is unchanged by the fork: its own task after the assignment, its tools, and its role model.
    expect(childTask(opts)).toContain("focused codebase investigator");
    expect(opts.toolGrant).toEqual(["read", "search", "list", "bash", "code", "web", "handoff", "checkpoint_read", "checkpoint_save", "checkpoint_replace", "checkpoint_decide"]);
    expect(opts.model).toBe("claude-sonnet-4-6");
    expect(opts.runtimeSurfaces?.webSearch).toBe(webSearch);
    expect(opts.runtimeSurfaces?.moduleServices).toBe(moduleServices);
    expect(opts.runtimeSurfaces?.askUser).toBeUndefined();
    expect(opts.runtimeSurfaces?.recall).toBeUndefined();

    rmSync(sessionDir, { recursive: true, force: true });
  });

  it("loadStandalonePersonaRegistry always registers the built-in general agent", async () => {
    const registry = await loadStandalonePersonaRegistry(path.join(os.tmpdir(), "flywheel-nonexistent-personas"), noSkills);
    const general = registry.get("general");
    expect(general?.kind).toBe("general");
    expect(general?.description).toContain("A clone of you.");
  });
});
