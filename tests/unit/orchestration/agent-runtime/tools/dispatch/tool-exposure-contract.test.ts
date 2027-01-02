import { describe, expect, it } from "bun:test";
import { composeModuleRuntimes, NO_MODULE_RUNTIMES } from "../../../../../../src/infra/definitions/modules/module-runtime.js";
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js";
import { createToolRegistry } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-catalog.js";
import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js";
import type { KernelToolDeps } from "../../../../../../src/orchestration/agent-runtime/tools/kernel-tool-deps.js";
import { planToolExposure, type ToolExposureInput } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.js";
import { learningReviewToolNames, toolRegistryFromComposition } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-registry.js";
import type { RegisteredTool } from "../../../../../../src/orchestration/module-contract/module-seams.js";
import { mcpPortsOver, mcpRuntimeOver } from "../../../../../helpers/mcp.js";
import { codeModeRuntimeOver } from "../../../../../helpers/code-mode-worker.js";
import { testDirectories } from "../../../../../helpers/directories.js";
import { testKernelToolDeps } from "../../../../../helpers/request-tool-surface.js";
import { unusedSessionMessaging } from "../../../../../helpers/child-session-control.js";
import type { ToolAction } from "../../../../../../src/infra/definitions/workflow/workflow-types.js";
import { bashExecution } from "../bash/_bash-fixtures.js";
import { asRecord } from "../../../../../../src/infra/guards/record.js";
import { createWorkflowTool } from "../../../../../../src/orchestration/agent-runtime/tools/definitions/workflow.js";
import { createAskUserTool } from "../../../../../../src/orchestration/agent-runtime/tools/sessions/ask-user.js";
import { createRecallTool } from "../../../../../../src/orchestration/agent-runtime/tools/sessions/recall.js";
import type { AdvertisedTool, RuntimeTool, RuntimeToolInput } from "../../../../../../src/orchestration/agent-runtime/tools/types.js";
import { DEVELOPMENT_MODULES } from "../../../../../../src/orchestration/development-modules.js";
import { installedModules } from "../../../../../../src/orchestration/module-contract/module-catalog.js";
import { createBenchmarkTool } from "../../../../../../src/orchestration/modules/development/benchmark-tool.js";
import { createIosSimulatorTool } from "../../../../../../src/orchestration/modules/development/ios-simulator-tool.js";
import { createInitExperimentTool } from "../../../../../../src/orchestration/modules/experiments/tools/init-experiment.js";
import { createLogExperimentTool } from "../../../../../../src/orchestration/modules/experiments/tools/log-experiment.js";
import { createRunExperimentTool } from "../../../../../../src/orchestration/modules/experiments/tools/run-experiment.js";
import { createMemoryTool } from "../../../../../../src/orchestration/modules/learning/tools/memory.js";
import { createTriggerTool } from "../../../../../../src/orchestration/modules/triggers/tool.js";
import { createSkillManageTool } from "../../../../../../src/orchestration/modules/learning/tools/skill-manage.js";
import { createArtifactTool } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/artifact/artifact-tool.js";
import { isWaitCall } from "../../../../../../src/orchestration/session/conversation/turn-end-record.js";
const toolRegistrations = Object.fromEntries(createToolRegistry());

function getRegistration(name: string): RegisteredTool {
  const value = toolRegistrations[name];
  if (value === undefined) throw new Error(`Missing tool registration: ${name}`);
  return value;
}

/** The dependencies of a tool that this file builds to read its definition and never runs. */
function unusedDeps<Deps>(): Deps {
  return JSON.parse("{}");
}

function reasonOf(tool: AdvertisedTool, input: RuntimeToolInput): string | undefined {
  return typeof tool.directOnly === "function" ? tool.directOnly(input) : tool.directOnly;
}

/** One input for each action of a tool, and for each flag that it turns on, alone or with an action. A flag is listed
 *  only where the action alone is not already refused. */
function sampleInputs(tool: AdvertisedTool): { readonly label: string; readonly input: RuntimeToolInput }[] {
  const properties = Object.entries(asRecord(tool.inputSchema.properties) ?? {}).map(([name, schema]) => [name, asRecord(schema) ?? {}] as const);
  const actions = properties.flatMap(([name, schema]) => name === "action" && Array.isArray(schema.enum) ? schema.enum.map(String) : []);
  const bases = actions.length > 0 ? actions.map((action) => ({ label: action, input: { action } })) : [{ label: "", input: {} }];
  const flags = properties.flatMap(([name, schema]) => schema.type === "boolean" ? [name] : []);
  return bases.flatMap((base) => [
    ...base.label === "" ? [] : [base],
    ...reasonOf(tool, base.input) === undefined ? flags.map((flag) => ({ label: `${base.label} ${flag}: true`.trim(), input: { ...base.input, [flag]: true } })) : [],
  ]);
}

type RuntimeEntries = readonly (readonly [string, unknown])[];
function plan(kernel: Partial<KernelToolDeps> = {}, runtimes: RuntimeEntries = [], rest: Omit<ToolExposureInput, "kernel" | "modules"> = {}) {
  return planToolExposure({ kernel: testKernelToolDeps({ userDataRoot, ...kernel }), modules: composeModuleRuntimes(runtimes), ...rest });
}

const expected = {
  core: ["apply_patch", "bash", "edit", "fetch.script", "glob_files", "list", "read", "read_file", "search", "write", "write_file"],
  ambient: ["change_directory", "handoff", "list_sessions", "message_session", "models", "optimize", "init_experiment", "log_experiment", "checkpoint_read", "checkpoint_save", "checkpoint_replace", "checkpoint_decide", "papercut_dispose", "papercut_log", "process.native", "run_experiment", "skill"],
  "opt-in": ["artifact", "computer", "definition_overrides", "generate_image", "memory", "recall", "skill_manage", "ask_user", "code", "code.llm", "subagent", "subagent.script", "trigger", "web", "workflow"],
} as const;
const categories = ["core", "ambient", "opt-in"] as const;
const defaultCore = ["bash", "edit", "list", "read", "search", "write"];
const logicalName = (name: string): string => toolRegistrations[name]?.tool ?? name;
const providerNames = (names: readonly string[]): string[] => [...new Set(names.map(logicalName))];

const { userDataRoot } = testDirectories(process.cwd());
const ALL_CAPABILITIES = { available: () => true };
const backgroundTasks = () => createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
/** What a runner's kernel holds for its process and bash tools: one registry, and a shell runtime over it. */
const runnerExecution = () => {
  const tasks = backgroundTasks();
  return { backgroundTasks: tasks, ...bashExecution(tasks) };
};
const mcpHit = { server: "github", name: "issue_get", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
const mcp = ["mcp", mcpRuntimeOver(mcpPortsOver([mcpHit]))] as const;
const webSearch = {
  available: () => true,
  run: async () => { throw new Error("unused in this test"); },
};

const sessions = unusedSessionMessaging();

const missingSurfaceReasons = {
  artifact: "this runner holds no launch authority for the Claude engine",
  computer: "this runner has no desktop launch authority or module policy",
  generate_image: "no image generation runtime available",
  checkpoint_read: "no owning conversation checkpoint available",
  checkpoint_save: "no owning conversation checkpoint available",
  checkpoint_replace: "no owning conversation checkpoint available",
  checkpoint_decide: "no owning conversation checkpoint available",
  models: "no live model access capture available",
  definition_overrides: "no definition override projection available",
  memory: "no memory store available",
  recall: "no conversation history available",
  skill: "no skill registry available",
  skill_manage: "no skill store available",
  ask_user: "no ask-user controller available",
  init_experiment: "no experiment session available",
  run_experiment: "no experiment session available",
  log_experiment: "no experiment session available",
  subagent: "no subagent registry available",
  trigger: "Watches require an interactive chat.",
  workflow: "no workflow starter available",
} as const;
/** Ambient tools a runner without the owning surface still exposes. */
const ambientExposed = expected.ambient.filter((name) => !(name in missingSurfaceReasons));

interface RunnerContract {
  readonly name: string;
  readonly selected?: readonly string[];
  readonly exposed: readonly string[];
  readonly omitted: Readonly<{ [name: string]: string }>;
}

const normalRunnerContracts: readonly RunnerContract[] = [
  {
    name: "chat",
    exposed: providerNames([...defaultCore, ...ambientExposed, "code", "web"]),
    omitted: { ...missingSurfaceReasons },
  },
  {
    name: "persona child",
    selected: ["read", "search", "web", "code", "handoff"],
    exposed: ["read", "search", "change_directory", "handoff", "list_sessions", "message_session", "papercut_dispose", "papercut_log", "process", "code", "web"],
    omitted: {
      bash: "not in selected allowlist",
      optimize: "optimization requires bash",
      edit: "not in selected allowlist",
      list: "not in selected allowlist",
      write: "not in selected allowlist",
      ...missingSurfaceReasons,
      artifact: "not in selected allowlist",
      computer: "not in selected allowlist",
      generate_image: "not in selected allowlist",
      definition_overrides: "not in selected allowlist",
      memory: "not in selected allowlist",
      recall: "not in selected allowlist",
      skill_manage: "not in selected allowlist",
      ask_user: "not in selected allowlist",
      subagent: "not in selected allowlist",
      trigger: "not in selected allowlist",
      workflow: "not in selected allowlist",
    },
  },
  {
    name: "general clone",
    selected: [...defaultCore, "definition_overrides", "memory", "skill", "skill_manage", "code", "web", "handoff"],
    exposed: [...defaultCore, "optimize", "change_directory", "handoff", "list_sessions", "message_session", "papercut_dispose", "papercut_log", "process", "code", "web"],
    omitted: {
      ...missingSurfaceReasons,
      artifact: "not in selected allowlist",
      computer: "not in selected allowlist",
      generate_image: "not in selected allowlist",
      recall: "not in selected allowlist",
      ask_user: "not in selected allowlist",
      subagent: "not in selected allowlist",
      trigger: "not in selected allowlist",
      workflow: "not in selected allowlist",
    },
  },
];

async function assertCanonicalContract(contract: RunnerContract): Promise<void> {
  const planned = await plan({
    capabilities: ALL_CAPABILITIES,
    ...runnerExecution(),
    handoff: {},
    sessions,
  }, [["web", () => webSearch], mcp, ["code-mode", codeModeRuntimeOver()]], contract.selected ? { selected: new Set(contract.selected) } : {});
  const registrationIds = Object.keys(toolRegistrations);
  const canonicalNames = [...new Set(registrationIds.map(logicalName))];
  const omitted = new Map(planned.omitted.filter(({ name }) => canonicalNames.includes(name)).map(({ name, reason }) => [name, reason]));

  expect([...planned.tools.keys()].filter((name) => canonicalNames.includes(name)).sort(), contract.name).toEqual([...contract.exposed].sort());
  expect(Object.fromEntries(omitted), contract.name).toEqual(contract.omitted);
  expect([...contract.exposed, ...omitted.keys()].sort(), contract.name).toEqual(canonicalNames.sort());
  if (contract.name === "persona child" || contract.name === "general clone") {
    expect(planned.eligibleTools.has("github.issue_get"), contract.name).toBe(true);
    expect(planned.tools.has("github.issue_get"), contract.name).toBe(false);
  }
}

describe("runtime tool exposure contract", () => {
  it("classifies every canonical tool in one exact category", () => {
    expect(Object.keys(toolRegistrations).sort()).toEqual(Object.values(expected).flat().sort());
    for (const category of categories) {
      for (const name of expected[category]) expect(getRegistration(name).category).toBe(category);
    }
  });

  it("resolves one logical edit registration to the selected provider contract", async () => {
    expect(getRegistration("edit").action).toBe("file_edit");
    expect(getRegistration("apply_patch")).toMatchObject({ action: "file_edit", tool: "edit" });
    expect(getRegistration("write").action).not.toBe("file_edit");

    for (const fileEditContract of ["edit", "apply_patch"] as const) {
      const planned = await plan({ capabilities: ALL_CAPABILITIES, fileEditContract }, [], { selected: new Set(["edit", "write"]) });
      const expectedTools: Array<"edit" | "apply_patch" | "write"> = [fileEditContract, "write"];
      expect([...planned.tools.keys()].filter((name): name is "edit" | "apply_patch" | "write" => name === "edit" || name === "apply_patch" || name === "write").sort())
        .toEqual(expectedTools.sort());
      expect(planned.registrationIdentities.get(fileEditContract)).toBe("edit");
      const scripted = await plan({ fileEditContract }, [["code-mode", codeModeRuntimeOver()]], { selected: new Set(["code", "edit"]) });
      expect([...scripted.tools.keys()].filter((name) => scripted.registrationIdentities.get(name) === "edit")).toEqual([fileEditContract]);
      expect(scripted.eligibleTools.has("edit")).toBe(true);
      expect(scripted.eligibleTools.has("apply_patch")).toBe(fileEditContract === "apply_patch");
      expect(scripted.registrationIdentities.get("edit")).toBe("edit");
      expect(scripted.registrationIds.get("edit")).toBe("edit");
      expect(planned.eligibleTools.has("edit")).toBe(fileEditContract === "edit");
    }
  });

  it("assigns contributed tools to one module and keeps kernel tools outside module ownership", () => {
    const composition = composeFirstPartyModules();
    const ownership = composition.contributions.filter((entry) => entry.domain === "tools").map((entry) => entry.id);
    const toolNames = new Set(Object.values(toolRegistrations).map((registration) => registration.tool));
    expect(ownership.toSorted()).toEqual([...toolNames].filter((name) => !["change_directory", "handoff", "list_sessions", "message_session", "checkpoint_read", "checkpoint_save", "checkpoint_replace", "checkpoint_decide", "process"].includes(name)).toSorted());
    expect(new Set(ownership).size).toBe(ownership.length);

    const withoutFiles = toolRegistryFromComposition(composeFirstPartyModules(undefined, ["file-tools"]));
    expect([...withoutFiles.keys()]).not.toContainAnyValues(["apply_patch", "edit", "read", "write"]);
    expect(withoutFiles.has("handoff")).toBe(true);
    const withoutDiscovery = toolRegistryFromComposition(composeFirstPartyModules(undefined, ["discovery"]));
    expect([...withoutDiscovery.keys()]).not.toContainAnyValues(["list", "search"]);
    const withoutRuntimeModules = toolRegistryFromComposition(composeFirstPartyModules(undefined, ["ask-user", "recall"]));
    expect([...withoutRuntimeModules.keys()]).not.toContainAnyValues(["ask_user", "recall"]);
    for (const name of ["handoff", "process.native"]) expect(withoutRuntimeModules.has(name)).toBe(true);

    expect(toolRegistryFromComposition(composeFirstPartyModules(undefined, ["code-mode"])).has("code")).toBe(false);
    const withoutWorkflows = toolRegistryFromComposition(composeFirstPartyModules(undefined, ["workflows"]));
    expect([...withoutWorkflows.keys()]).not.toContainAnyValues(["workflow", "models"]);
  });

  it("every registration a bare kernel can build carries the name and action it registers", () => {
    const deps = { kernel: testKernelToolDeps({ userDataRoot, handoff: {} }), modules: NO_MODULE_RUNTIMES };
    // The recall tool shows the `search` action to clients while its policy
    // action is `ui_meta`. The divergence predates its shared definition.
    const displayActions = new Map<string, ToolAction>([["recall", "search"]]);
    const built: string[] = [];
    for (const [name, entry] of Object.entries(toolRegistrations)) {
      const result = entry.create(deps);
      // A web request has a row of its own, not the row of a shell command.
      const recordedName = entry.scriptFunction === undefined ? entry.exposedName ?? name : name === "fetch.script" ? "fetch" : entry.tool;
      if (result.unusable) {
        expect(result.unusable.tool.name, name).toBe(recordedName);
        expect(result.unusable.tool.action, name).toBe(displayActions.get(name) ?? entry.action);
        expect(result.unusable.reason, name).toBeString();
        continue;
      }
      if (!result.tool) {
        expect(result.reason, name).toBeString();
        continue;
      }
      built.push(name);
      expect(result.tool.name).toBe(recordedName);
      expect(result.tool.action).toBe(entry.action);
    }
    expect(built.toSorted()).toEqual(["apply_patch", "change_directory", "edit", "glob_files", "handoff", "list", "papercut_dispose", "papercut_log", "read", "read_file", "search", "write", "write_file"]);
  });

  it("has every tool that ends, parks, moves or outlasts a script's turn say why a script cannot call it", () => {
    /** The calls of each tool that a script cannot make: every call, or the ones with these inputs. A tool whose call
     *  ends, parks, suspends or moves the turn, must be alone in its message, settles or reports to its own call in
     *  the conversation, can outlast a script, or returns text that must arrive whole states `directOnly`: from a
     *  script it would report success and do nothing, or be cut. A new tool fails here until one of these lists names it. */
    const everyCall = ["ask_user", "handoff", "change_directory", "code", "subagent", "workflow", "benchmark", "optimize", "run_experiment", "init_experiment", "generate_image", "trigger", "skill"];
    const someCalls = new Map([["process.native", ["wait", "resume"]], ["message_session", ["wait: true"]], ["artifact", ["watch on: true"]],
      ["computer", ["click", "focus", "check", "uncheck", "clickPoint", "type", "fill", "select", "scroll", "press", "focusWindow"]]]);
    const scriptable = [
      "apply_patch", "bash", "checkpoint_decide", "checkpoint_read", "checkpoint_save", "checkpoint_replace", "checkpoint_save", "definition_overrides", "edit",
      "ios_simulator", "list", "list_sessions", "log_experiment", "memory", "models", "papercut_dispose", "papercut_log", "read",
      "recall", "search", "skill_manage", "web", "write",
    ];
    const registry = createToolRegistry([...installedModules().filter(({ id }) => id !== "development"), ...DEVELOPMENT_MODULES]);
    const deps = { kernel: testKernelToolDeps({ userDataRoot }), modules: composeModuleRuntimes([["code-mode", codeModeRuntimeOver()]]) };
    // Tools whose registration needs a live owner, built from their factories. No case runs one.
    const unused = async () => { throw new Error("unused in this test"); };
    const owned = new Map<string, RuntimeTool>(Object.entries({
      artifact: createArtifactTool({ logins: [], run: unused, owners: new Map() }),
      ask_user: createAskUserTool({ ask: unused, answerQuestion: () => {}, cancelQuestion: () => {}, suspendAll: () => false }, {}),
      benchmark: createBenchmarkTool(unusedDeps()),
      init_experiment: createInitExperimentTool(unusedDeps()),
      ios_simulator: createIosSimulatorTool({ execute: unused }),
      log_experiment: createLogExperimentTool(unusedDeps()),
      memory: createMemoryTool(unusedDeps(), () => false),
      recall: createRecallTool(unused),
      run_experiment: createRunExperimentTool(unusedDeps()),
      skill_manage: createSkillManageTool(unusedDeps()),
      trigger: createTriggerTool(() => false),
      workflow: createWorkflowTool({ ...unusedDeps<Parameters<typeof createWorkflowTool>[0]>(), mode: "on", capabilities: () => false }),
    }));
    // A script-only function states its own rule for a script that ends first, and no direct call reaches it.
    const found = new Map([...registry].filter(([, { scriptFunction }]) => scriptFunction === undefined).map(([id, registration]) => {
      const built = registration.create(deps);
      const tool = owned.get(id) ?? built.tool ?? built.unusable?.tool ?? built.deferred?.(new Map(), []).tool;
      if (!tool) throw new Error(`Build '${id}' in this test, so that its script calls are judged.`);
      const refused = typeof tool.directOnly === "string" ? ["every call"] : sampleInputs(tool).filter(({ input }) => reasonOf(tool, input) !== undefined).map(({ label }) => label);
      for (const { label, input } of [{ label: "a plain call", input: {} }, ...sampleInputs(tool)]) {
        const parks = isWaitCall({ id, name: tool.name, input }, () => false);
        if (parks || tool.execution?.mode === "background") expect(reasonOf(tool, input), `${id}: ${label}`).toBeString();
        // The refusal continues after the reason, so the reason is a sentence.
        const reason = reasonOf(tool, input);
        if (reason !== undefined) expect(reason, id).toMatch(/^[A-Z].*\.$/);
      }
      return [id, refused] as const;
    }));
    expect(Object.fromEntries(found)).toEqual(Object.fromEntries([
      ...everyCall.map((id) => [id, ["every call"]] as const), ...someCalls, ...scriptable.map((id) => [id, []] as const),
    ]));
  });

  it("grants self-improvement review execution to exactly the learning surfaces", () => {
    expect([...learningReviewToolNames(createToolRegistry())].sort()).toEqual(["checkpoint_decide", "checkpoint_read", "checkpoint_replace", "checkpoint_save", "memory", "skill", "skill_manage"]);
  });

  for (const contract of normalRunnerContracts) {
    it(`pins every canonical tool for ${contract.name}`, async () => assertCanonicalContract(contract));
  }

  it("explains why selected web and code tools are unavailable without their runtimes", async () => {
    const planned = await plan({ capabilities: ALL_CAPABILITIES, backgroundTasks: backgroundTasks(), handoff: {} }, [], { selected: new Set(["read", "web", "code", "handoff"]) });
    expect(planned.omitted).toContainEqual({ name: "web", reason: "no web search provider available (connect ChatGPT or Exa in /auth)" });
    expect(planned.omitted).toContainEqual({ name: "code", reason: "code mode is not wired" });
  });

  it("evaluates definition override availability for each plan", async () => {
    let available = true;
    const definitionOverrides = {
      available: () => available,
      list: async () => ({ overrides: [], diagnostics: [] }),
      diff: async () => { throw new Error("unused"); },
      prepare: async () => { throw new Error("unused"); },
      apply: async () => {},
      refresh: async () => {},
      proposal: () => undefined,
      finalizeSkillPublication: async () => {},
    };
    const overrides = async () => plan({ capabilities: ALL_CAPABILITIES }, [["definition-overrides", definitionOverrides]]);

    expect((await overrides()).tools.has("definition_overrides")).toBe(true);
    available = false;
    const resolved = await overrides();
    expect(resolved.tools.has("definition_overrides")).toBe(false);
    expect(resolved.omitted).toContainEqual({ name: "definition_overrides", reason: "no definition override projection available" });
  });

  it("pins every process policy branch", async () => {
    const noOwner = await plan({ capabilities: ALL_CAPABILITIES });
    expect(noOwner.omitted).toContainEqual({ name: "process", reason: "no background execution owner available" });

    const disabled = { available: () => false };
    const owner = backgroundTasks();
    const idle = await plan({ capabilities: disabled, backgroundTasks: owner });
    expect(idle.omitted).toContainEqual({
      name: "process",
      reason: "no background task is running, and background-commands, subagents, workflows are turned off. Turn them on in Settings, or remove them from disabled_modules in flywheel.toml",
    });

    owner.track({ done: new Promise(() => {}), meta: { id: "task-1", type: "background_command", description: "server" } });
    const active = await plan({ capabilities: disabled, backgroundTasks: owner });
    expect(active.tools.has("process")).toBe(true);
  });

});
