import { describe, expect, it } from "bun:test";
import { fullAuthority } from "../../../../../helpers/launch-authority.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KernelToolDeps } from "../../../../../../src/orchestration/agent-runtime/tools/kernel-tool-deps.js";
import { callerToolGrant, planToolExposure } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.js";
import { executePreparedTool, prepareToolCall } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-dispatch.js";
import { testCapabilityModules, testRuntimeConfigCapture, plannedRequest, admitEveryTool } from "../../../../../helpers/request-tool-surface.js";
import type { HandoffToolSchema } from "../../../../../../src/orchestration/agent-runtime/tools/sessions/handoff-tool-schema.js";
import { buildSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/request/prompt/system-prompt.js";
import { renderSystemPrompt, stableSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { testSkill } from "../../../../../helpers/skill-fixtures.js";
import { runtimeToolExecution, type RuntimeToolInput } from "../../../../../../src/orchestration/agent-runtime/tools/types.js";
import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js";
import { mcpPortsOver, mcpRuntimeOver } from "../../../../../helpers/mcp.js";
import { codeModeRuntimeOver } from "../../../../../helpers/code-mode-worker.js";
import { publishSkillRevision } from "../../../../../../src/workflows/skills/skill-schema.js";
import type { AskUserController } from "../../../../../../src/orchestration/agent-runtime/tools/sessions/ask-user-controller.js";
import type { SkillManageToolDeps } from "../../../../../../src/orchestration/modules/learning/tools/skill-manage.js";
import type { WorkflowToolDeps } from "../../../../../../src/orchestration/agent-runtime/tools/definitions/workflow-tool.js";
import { learningModule } from "../../../../../../src/orchestration/modules/learning.js";
import { workflowsModule } from "../../../../../../src/orchestration/modules/workflows.js";
import type { WorkflowsMode } from "../../../../../../src/protocol/runtime/module-protocol-types.js";
import type { ModuleId } from "../../../../../../src/protocol/runtime/module-ids.js";
import { createRecordingFileMutationStore, makeContext, testExperimentOperation } from "../_fixtures.js";
import { createInitExperimentTool } from "../../../../../../src/orchestration/modules/experiments/tools/init-experiment.js";
import { createLogExperimentTool } from "../../../../../../src/orchestration/modules/experiments/tools/log-experiment.js";
import { createRunExperimentTool } from "../../../../../../src/orchestration/modules/experiments/tools/run-experiment.js";
import { runExperimentSchema } from "../../../../../../src/orchestration/modules/experiments/tools/experiment-schemas.js";
import { ALL_CAPABILITIES, askUserController, plan, skillRevision, subagentsRuntime, userDataRoot } from "./_planner-fixtures.js";
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js";
import { SHIPPED_MODULES } from "../../../../../../scripts/shipped-modules.js";
import { createToolRegistry } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-catalog.js";
import { DEVELOPMENT_MODULES } from "../../../../../../src/orchestration/development-modules.js";
import { createIosSimulatorTool } from "../../../../../../src/orchestration/modules/development/ios-simulator-tool.js";
import { createRequestToolSurface } from "../../../../../../src/orchestration/agent-runtime/request/request-tool-surface.js";
import { DEFAULT_MODEL_INTERACTION_PROFILE, resolveModelInteractionProfile } from "../../../../../../src/orchestration/agent-runtime/request/prompt/model-interaction-profile.js";
import { unusedSessionMessaging } from "../../../../../helpers/child-session-control.js";
import { asRecord } from "../../../../../../src/infra/guards/record.js";
import { promptOptions } from "../../../../../helpers/prompt-capabilities.js";
import { projectFolders } from "../../../../../helpers/directories.js";

/** The inputs that the short forms of the dispatch and message tools state (ARCH-CONTEXT-038). */
const TEXT = { type: "string" };
const TEXTS = { type: "array", items: TEXT };
const SHORT_SCHEMAS = {
  subagent: { type: "object", properties: { persona: TEXT, description: TEXT, rationale: TEXT, prompt: TEXT, user_messages: { type: "array", items: { type: "integer" } }, fork: { type: "boolean" }, workflow_agent_session_id: TEXT, cwd: TEXT, images: TEXTS, max_llm_calls: { anyOf: [{ type: "integer" }, TEXT] }, needs_this_computer: { type: "boolean" } }, additionalProperties: true },
  message_session: { type: "object", properties: { target: TEXT, to: TEXT, text: TEXT, images: TEXTS, user_messages: { type: "array", items: { type: "integer" } }, targets: TEXTS, wait: { type: "boolean" } }, additionalProperties: true },
};
const STATIC_TOOL_NAMES = ["bash", "read", "write", "edit", "search", "list"];
/** A messaging authority the planner only has to see. */
const sessionMessaging = unusedSessionMessaging();

/** Exposure is the subject here, so the deps only have to exist: every surface
 *  a benchmark would actually use throws. */
function benchmarkDeps() {
  return {
    userDataRoot, accountHome: userDataRoot,
    definitions: { skills: () => skillRevision([]) },
    moduleSelection: composeFirstPartyModules,
    runOwnedCommand: () => { throw new Error("unused in this test"); },
    captureProviderConnection: () => { throw new Error("unused in this test"); },
  };
}

function developmentRuntime() {
  return {
    benchmark: benchmarkDeps(),
    iosSimulator: createIosSimulatorTool({
      execute: () => { throw new Error("unused in this test"); },
    }),
  };
}

/** Workflow deps of one mode. Only the mode and the launch-target resolver are
 *  read by the planner; a launch would fail, which no exposure test performs. */
function workflowDeps(mode: WorkflowsMode): WorkflowToolDeps {
  return {
    startWorkflow: async () => ({ error: "unused in this test" }),
    onRenderEvent: () => {},
    mode,
    resolveLaunchTarget: async () => ({ error: "unused in this test" }), executionCwd: "/project",
  };
}

/** The launch surface the workflows module builds for one runner. */
type WorkflowsRuntime = NonNullable<ReturnType<typeof workflowsModule.runtime.create>>;

function workflowsRuntime(mode: WorkflowsMode): WorkflowsRuntime {
  return { deps: () => workflowDeps(mode), authority: () => fullAuthority() };
}

/** The durable-learning write surfaces the learning module builds for one runner. */
type LearningRuntime = ReturnType<typeof learningModule.runtime.create>;

function learningRuntime(root = userDataRoot): LearningRuntime {
  return { memory: { accountHome: root, sessionId: "sess-1" }, skillManage: skillManageDeps(root) };
}

function skillManageDeps(root = userDataRoot): SkillManageToolDeps {
  return { userDataRoot: root, origin: { kind: "agent", sessionId: "session-1" }, registry: () => skillRevision([]) };
}

/** The loop tools of a chat's experiments runtime with their real definitions. No planner test runs one. */
function experimentsRuntime() {
  const unused = async (): Promise<never> => { throw new Error("unused in this test"); };
  const operation = testExperimentOperation();
  return {
    tools: {
      initExperiment: createInitExperimentTool({ snapshot: unused, readCharter: unused, validateWorktree: unused, filesAreCommitted: unused, measureBaseline: unused, record: unused, operation }),
      runExperiment: createRunExperimentTool({ replay: unused, operation, run: unused, platform: process.platform, scratchDir: "/scratch/unused", prepareScratch: unused, record: unused }),
      logExperiment: createLogExperimentTool({ replay: unused, operation, captureTree: unused, settle: unused }),
    },
    finalizeGrant: () => ({ skillIds: [], run: unused }),
    guard: async () => undefined,
  };
}

/** A definition override surface that the planner only has to see as available. */
function definitionOverridesRuntime() {
  return {
    available: () => true,
    list: async () => ({ overrides: [], diagnostics: [] }),
    diff: async () => ({ version: 1 as const, files: [], omissions: [] }),
    prepare: async () => { throw new Error("unused"); },
    apply: async () => {},
    refresh: async () => {},
    proposal: () => undefined,
    finalizeSkillPublication: async () => {},
  };
}

/** The `decision` properties the planned ask_user advertises, or undefined when
 *  the session has no typed decision surface and advertises no `decision`. */
function decisionProperties(planned: Awaited<ReturnType<typeof planToolExposure>>): RuntimeToolInput | undefined {
  const schema = asRecord(planned.tools.get("ask_user")?.inputSchema);
  const properties = asRecord(schema?.properties);
  const decision = asRecord(properties?.decision);
  return asRecord(decision?.properties);
}

describe("planToolExposure", () => {
  it("refuses optimize after a live shell disable but omits it when the shell was never selected", async () => {
    const kernel = { treeHosted: true, capabilities: ALL_CAPABILITIES, moduleSnapshot: composeFirstPartyModules() };
    const live = composeFirstPartyModules(undefined, ["bash"]);
    const narrowed = await plan(kernel, [], { live });
    expect(narrowed.usable.has("optimize")).toBe(false);
    const call = prepareToolCall({ id: "c", name: "optimize", input: { action: "status" } }, narrowed.tools, admitEveryTool);
    const result = await executePreparedTool(call, makeContext());
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("disabled_modules");
    const selected = await plan(kernel, [], { live, selected: new Set(["read"]) });
    expect(selected.tools.has("optimize")).toBe(false);
  });

  it("binds the handoff validation schema without advertising the private fields", async () => {
    const schema: HandoffToolSchema = {
      input: { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] },
    };
    const { tools } = await plan({ handoff: { schema } });
    expect(tools.get("handoff")?.inputSchema).toEqual({ type: "object", properties: { summary: { type: "string" } }, additionalProperties: true });
    const call = prepareToolCall({ id: "missing-verdict", name: "handoff", input: {} }, tools, admitEveryTool);
    const result = await executePreparedTool(call, makeContext({ handoff: { onContent: () => { throw new Error("unexpected capture"); } } }));
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("Handoff is missing required top-level fields: verdict.");
  });

  it("grants background management after allowlist filtering", async () => {
    const backgroundTasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const background = (await plan({ backgroundTasks, capabilities: ALL_CAPABILITIES }, [], { selected: new Set(["read"]) })).tools.get("process");

    expect(background).toBeDefined();
    expect(await background!.execute({ action: "list" }, makeContext())).toEqual({
      content: "No managed processes and no children. Other sessions of this project are in list_sessions.",
      outcome: "ok",
    });
  });

  // The benchmark tool exists only where the development module is installed,
  // so these two plans compose the catalog the source entry installs.
  const sourceModules = composeFirstPartyModules([...SHIPPED_MODULES, ...DEVELOPMENT_MODULES]);

  it("omits benchmark when no benchmark runtime is wired", async () => {
    const planned = await plan({ moduleSnapshot: sourceModules });
    expect(planned.tools.has("benchmark")).toBe(false);
    expect(planned.omitted).toContainEqual({ name: "benchmark", reason: "no benchmark runtime available" });
    expect(planned.tools.has("ios_simulator")).toBe(false);
    expect(planned.omitted).toContainEqual({ name: "ios_simulator", reason: "no owned command runner available" });
  });

  it("grants benchmark to the turn whose development runtime is wired", async () => {
    // A release never installs the development module, so no build flag is
    // consulted: the runtime instance is the whole grant.
    const granted = await plan({ moduleSnapshot: sourceModules }, [["development", developmentRuntime()]]);
    expect(granted.tools.has("benchmark")).toBe(true);
    expect(granted.tools.has("ios_simulator")).toBe(true);
    // The same map drives the advertisement and dispatch, so a candidate runner
    // whose tool surface is an explicit allowlist cannot launch a benchmark.
    const candidate = await plan({ moduleSnapshot: sourceModules }, [["development", developmentRuntime()]], { selected: new Set(["read", "search", "handoff"]) });
    expect(candidate.tools.has("benchmark")).toBe(false);
    expect(candidate.omitted).toContainEqual({ name: "benchmark", reason: "not in selected allowlist" });
  });

  it("pins the advertised skill roster and execution to the same request revision despite tool selection", async () => {
    const first = testSkill("first", { body: "First procedure." });
    const firstRevision = skillRevision([first, testSkill("private", { modelInvocable: false })]);
    const oldRequest = await plan({ capabilities: ALL_CAPABILITIES, skills: firstRevision }, [], { selected: new Set(["read"]) });
    const second = testSkill("second");
    const current = publishSkillRevision(2, new Map([[second.id, second]]));
    const nextRequest = await plan({ capabilities: ALL_CAPABILITIES, skills: current });
    const oldTool = oldRequest.tools.get("skill");
    expect(oldRequest.skillRegistry).toBe(firstRevision);
    expect(oldTool?.promptCatalog).toContain("- first: ");
    expect(oldTool?.promptCatalog).not.toContain("- private: ");
    const result = await oldTool!.execute({ action: "load", skill_id: "first" }, makeContext({ capabilities: () => true }));
    expect(result.outcome).toBe("ok");
    expect(result.content).toContain("First procedure.");
    expect(result.content).not.toContain("## Direct Execution");
    expect((await oldTool!.execute({ action: "load", skill_id: "second" }, makeContext({ capabilities: () => true }))).outcome).toBe("error");

    expect(nextRequest.tools.get("skill")?.promptCatalog).toContain("- second: ");
    expect(nextRequest.skillRegistry).toBe(current);
    expect((await nextRequest.tools.get("skill")!.execute({ action: "load", skill_id: "second" }, makeContext({ capabilities: () => true }))).outcome).toBe("ok");
  });

  it("keeps the no-tool profile empty despite ambient, handoff, and nested module authority", async () => {
    const hit = { server: "github", name: "issue_get", inputSchema: { type: "object" } };
    const constructed: string[] = [];
    const composition = composeFirstPartyModules();
    const moduleSnapshot = {
      ...composition,
      contributions: composition.contributions.map((contribution) => {
        if (contribution.domain !== "codeTools") return contribution;
        return {
          ...contribution,
          value: {
            ...contribution.value,
            create: (...args: Parameters<typeof contribution.value.create>) => {
              constructed.push("codeTools");
              return contribution.value.create(...args);
            },
          },
        };
      }),
    };
    const registry = new Map([...createToolRegistry()].map(([id, registration]) => [id, {
      ...registration,
      create: (...args: Parameters<typeof registration.create>) => {
        constructed.push(id);
        return registration.create(...args);
      },
    }]));
    const planned = await plan({
      moduleSnapshot,
      capabilities: ALL_CAPABILITIES,
      backgroundTasks: createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }),
      handoff: {},
      skills: skillRevision([testSkill("fixture")]),
    }, [["mcp", mcpRuntimeOver(mcpPortsOver([hit]))], ["code-mode", codeModeRuntimeOver()]], {
      profile: "none",
      selected: new Set(["read", "code", "handoff", "skill"]),
      registry,
      exposureGate: async () => {
        constructed.push("exposureGate");
        return new Map();
      },
    });

    expect([...planned.tools.keys()]).toEqual([]);
    expect([...planned.eligibleTools.keys()]).toEqual([]);
    expect([...planned.registrationIds.keys()]).toEqual([]);
    expect([...planned.registrationIdentities.keys()]).toEqual([]);
    expect(planned.skillRegistry).toBeUndefined();
    expect(constructed).toEqual([]);
    expect(planned.omitted).toContainEqual({ name: "papercut_log", reason: "excluded by the no-tool profile" });
  });

  it("marks subagent and workflow as background runtime tools", async () => {
    const planned = await plan({ capabilities: ALL_CAPABILITIES }, [["subagents", subagentsRuntime()], ["workflows", workflowsRuntime("on")]]);
    expect(runtimeToolExecution(planned.tools.get("subagent"))).toMatchObject({
      mode: "background",
      traceKind: "subagent",
    });
    expect(runtimeToolExecution(planned.tools.get("workflow"))).toMatchObject({
      mode: "background",
      traceKind: "subagent",
      childHasOwnViewport: true,
    });
    expect(runtimeToolExecution(planned.tools.get("read"))).toMatchObject({
      mode: "foreground",
      traceKind: "tool",
    });
  });

  it("advertises workflow_launch only when the workflow needs Ask User approval", async () => {
    const kernel = { capabilities: ALL_CAPABILITIES, askUser: askUserController() };
    const ask = await plan(kernel, [["workflows", workflowsRuntime("ask")]]);
    expect(ask.tools.has("workflow")).toBe(true);
    expect(Object.keys(decisionProperties(ask) ?? {})).toEqual(["workflow_launch"]);

    const on = await plan(kernel, [["workflows", workflowsRuntime("on")]]);
    expect(on.tools.has("workflow")).toBe(true);
    expect(decisionProperties(on)).toBeUndefined();

    const off = await plan(kernel, [["workflows", workflowsRuntime("off")]]);
    expect(off.tools.has("workflow")).toBe(false);
    expect(off.omitted).toContainEqual({ name: "workflow", reason: "workflows is turned off. Turn it on in Settings, or remove it from disabled_modules in flywheel.toml" });
    expect(decisionProperties(off)).toBeUndefined();
  });

  it("withholds Ask-mode workflows without Ask User", async () => {
    const planned = await plan({ capabilities: ALL_CAPABILITIES }, [["workflows", workflowsRuntime("ask")]]);
    expect(planned.tools.has("workflow")).toBe(false);
    expect(planned.omitted).toContainEqual({ name: "workflow", reason: expect.stringContaining("requires the Ask User capability") });
  });

  it("writes a global skill through its learning runtime without Ask User", async () => {
    const root = mkdtempSync(join(tmpdir(), "flywheel-global-skill-decision-"));
    const projectRoot = join(root, "project");
    const runtimeRoot = join(root, "runtime");
    const { writer } = createRecordingFileMutationStore();
    let asked = false;
    const askUser: AskUserController = {
      ask: async () => {
        asked = true;
        return { kind: "cancelled" };
      },
      answerQuestion: () => {},
      cancelQuestion: () => {},
      suspendAll: () => false,
    };

    try {
      const planned = await plan({
        capabilities: ALL_CAPABILITIES,
        askUser,
        userDataRoot: join(root, "request"),
      }, [["learning", learningRuntime(runtimeRoot)]]);
      expect(decisionProperties(planned)).toBeUndefined();
      const context = makeContext({
        ...projectFolders(projectRoot),
        executionCwd: projectRoot,
        sessionEventWriter: writer,
        conversationId: "conversation-1",
        sessionId: "session-1",
      });
      const result = await planned.tools.get("skill_manage")?.execute({
        action: "save",
        name: "global-notes",
        description: "Use for global notes.",
        body: "Body.",
        reach: "global",
      }, { ...context, toolUseId: "prepare" });
      expect(result?.outcome).toBe("ok");
      expect(result?.content).toContain("Reach: global");
      expect(asked).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("derives Ask User decisions from the final allowlisted owner surfaces", async () => {
    const owners = [
      { name: "definition_overrides", runtime: ["definition-overrides", definitionOverridesRuntime()] },
      { name: "workflow", runtime: ["workflows", workflowsRuntime("ask")] },
    ] as const;

    for (const owner of owners) {
      const planned = await plan({ capabilities: ALL_CAPABILITIES, askUser: askUserController() }, [owner.runtime], { selected: new Set(["ask_user"]) });
      expect(planned.tools.has("ask_user")).toBe(true);
      expect(planned.tools.has(owner.name)).toBe(false);
      expect(decisionProperties(planned), owner.name).toBeUndefined();
    }
  });

  // ARCH-CONTEXT-038, ARCH-CONTEXT-039, ARCH-TOOLS-058: an unattended tree offers subagent in short form, with the
  // persona catalog in its contract; an agent that may not call it reads its refusal and no contract.
  it("gives an unattended tree's subagent its catalog in the contract, and an ungranted agent only the refusal", async () => {
    const purpose = { kind: "unattended-chat" } as const;
    const kernel = { capabilities: ALL_CAPABILITIES, sessions: sessionMessaging, purpose, unattendedTree: true } as const;
    const granted = (await plan(kernel, [["subagents", subagentsRuntime()]])).tools.get("subagent");
    expect(granted?.inputSchema).toEqual(SHORT_SCHEMAS.subagent);
    expect(granted?.promptGuidelines).toBeUndefined();
    for (const part of ["# Subagents", '"persona"']) expect(granted?.contract?.()).toContain(part);

    const refused = (await plan(kernel, [["subagents", subagentsRuntime()]], { granted: callerToolGrant(["read"]) })).tools.get("subagent");
    expect([refused?.description, refused?.inputSchema, refused?.contract]).toEqual([granted?.description, granted?.inputSchema, undefined]);
    const result = await executePreparedTool(prepareToolCall({ id: "c", name: "subagent", input: {} }, new Map([["subagent", refused!]]), admitEveryTool), makeContext());
    expect([result.outcome, String(result.content).includes("Contract of the subagent tool.")]).toEqual(["error", false]);
    // The types that the short form states never turn the refusal into a correction of the input.
    const mistyped = await executePreparedTool(prepareToolCall({ id: "c", name: "subagent", input: { images: { a: 1 } } }, new Map([["subagent", refused!]]), admitEveryTool), makeContext());
    expect(mistyped).toEqual(result);
  });

  // ARCH-CONTEXT-038: the tree's attendance and the agent's place fix the form. The root of an attended tree keeps
  // both tools in full form; every agent below it, which the tree's host serves, and every agent of an unattended
  // tree gets the one line that names the required inputs.
  it("offers subagent and message_session in full form only to the root of an attended tree", async () => {
    const lines = {
      subagent: "Launch a subagent for a focused subtask in an isolated context. Required inputs: persona, rationale, prompt, user_messages. Call with {} to read its full contract first.",
      message_session: "Send one message to another session, such as your parent, a child that you started, or an agent of your own workflow run. Required inputs: target, to. Call with {} to read its full contract first.",
    };
    const child = { kind: "subagent", renderAs: "subagent", parentToolUseId: "tool-1" } as const;
    const forms = async (kernel: Partial<KernelToolDeps>) => {
      const { tools } = await plan({ capabilities: ALL_CAPABILITIES, sessions: sessionMessaging, ...kernel }, [["subagents", subagentsRuntime()]]);
      return Object.entries(lines).map(([name, line]) => {
        const tool = tools.get(name);
        if (!tool) throw new Error(`expected the planned tool ${name}`);
        return { name, line, short: tool.shortForm === true, description: tool.description, schema: tool.inputSchema, shortSchema: name === "subagent" ? SHORT_SCHEMAS.subagent : SHORT_SCHEMAS.message_session };
      });
    };

    for (const tool of await forms({ purpose: { kind: "interactive-chat" } })) {
      expect(tool.short, tool.name).toBe(false);
      expect(tool.schema, tool.name).not.toEqual(tool.shortSchema);
    }
    for (const kernel of [
      { purpose: child, treeHosted: true },
      { purpose: { kind: "unattended-chat" }, unattendedTree: true },
      { purpose: child, treeHosted: true, unattendedTree: true },
    ] as const) {
      for (const tool of await forms(kernel)) {
        expect(tool.short, `${kernel.purpose.kind} ${tool.name}`).toBe(true);
        expect(tool.description).toBe(tool.line);
        expect(tool.schema).toEqual(tool.shortSchema);
      }
    }
  });

  it("omits skill when every installed skill is model-disabled", async () => {
    const planned = await plan({ capabilities: ALL_CAPABILITIES, skills: skillRevision([testSkill("private", { modelInvocable: false })]) });
    expect(planned.tools.has("skill")).toBe(false);
    expect(planned.omitted).toEqual(expect.arrayContaining([
      { name: "skill", reason: "no model-invocable skills installed" },
    ]));
  });

  it("advertises a skill only while the tree's modules make it available", async () => {
    const skills = skillRevision([testSkill("pdf-processing"), testSkill("dispatching", { agents: ["advisor"] })]);
    const roster = async (disabled: readonly ModuleId[]) => (await plan({ capabilities: ALL_CAPABILITIES, skills, moduleSnapshot: composeFirstPartyModules(undefined, disabled) }))
      .tools.get("skill")?.promptCatalog ?? "";

    expect(await roster([])).toContain("- dispatching: ");
    const withoutSubagents = await roster(["subagents"]);
    expect(withoutSubagents).toContain("- pdf-processing: ");
    expect(withoutSubagents).not.toContain("- dispatching: ");
  });
});

it("keeps core tools but withholds wired optional tools without a capability policy", async () => {
  const planned = await plan({
    backgroundTasks: createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }),
    askUser: askUserController(),
    skills: skillRevision([testSkill("pdf-processing")]),
  }, [["learning", learningRuntime()], ["workflows", workflowsRuntime("on")], ["subagents", subagentsRuntime()]]);

  for (const name of ["skill", "memory", "skill_manage", "subagent", "workflow", "process"]) {
    expect(planned.tools.has(name)).toBe(false);
  }
  expect(planned.omitted).toEqual(expect.arrayContaining([
    { name: "skill", reason: "skills is turned off. Turn it on in Settings, or remove it from disabled_modules in flywheel.toml" },
    { name: "memory", reason: "learning is turned off. Turn it on in Settings, or remove it from disabled_modules in flywheel.toml" },
    { name: "subagent", reason: "subagents is turned off. Turn it on in Settings, or remove it from disabled_modules in flywheel.toml" },
  ]));
  for (const name of STATIC_TOOL_NAMES) expect(planned.tools.has(name)).toBe(true);
  expect(planned.tools.get("bash")!.description).toContain("Execute a shell command");
});

describe("chat first-draft review guidance gating", () => {
  const skillTool = { name: "skill", action: "ui_meta" as const, description: "Load a skill package." };
  const base = { task: "", tools: [skillTool], promptKind: "chat" as const, chatHost: { communication: true as const } };

  it("names the review skill only when the package and request skill tool are available in chat", () => {
    const loadSkill = "load the `code-review` skill";
    expect(renderSystemPrompt(buildSystemPrompt(promptOptions({ ...base, skills: ["code-review"] })))).toContain(loadSkill);
    for (const opts of [{ ...base, tools: [], skills: ["code-review"] }, { ...base, skills: [] }, { ...base }]) {
      const prompt = renderSystemPrompt(buildSystemPrompt(promptOptions(opts)));
      expect(prompt).toContain("**Every change is a first draft.**");
      expect(prompt).not.toContain(loadSkill);
      expect(prompt).toContain("review it yourself against the intent");
    }
    expect(renderSystemPrompt(buildSystemPrompt(promptOptions({ ...base, chatHost: undefined, promptKind: "subagent", skills: ["code-review"] })))).not.toContain("**Every change is a first draft.**");
  });
});
describe("Learning surfaces under capability policy", () => {
  const capabilities = (held: readonly string[]) => ({ available: (capability: string) => held.includes(capability) });
  const learning = async (held: readonly string[]) => plan({ capabilities: capabilities(held) }, [["learning", learningRuntime()]]);

  it("omits memory and skill_manage while Learning is off and names the policy", async () => {
    const planned = await learning(["skills"]);

    expect(planned.tools.has("memory")).toBe(false);
    expect(planned.tools.has("skill_manage")).toBe(false);
    expect(planned.omitted).toEqual(expect.arrayContaining([
      { name: "memory", reason: "learning is turned off. Turn it on in Settings, or remove it from disabled_modules in flywheel.toml" },
      { name: "skill_manage", reason: "learning is turned off. Turn it on in Settings, or remove it from disabled_modules in flywheel.toml" },
    ]));
  });

  it("exposes memory only when Learning is held without Skills", async () => {
    const planned = await learning(["learning"]);

    expect(planned.tools.has("memory")).toBe(true);
    expect(planned.tools.has("skill_manage")).toBe(false);
    expect(planned.omitted).toEqual(expect.arrayContaining([
      { name: "skill_manage", reason: "skills is turned off. Turn it on in Settings, or remove it from disabled_modules in flywheel.toml" },
    ]));
  });

  it("exposes both managed-learning surfaces when Learning and Skills are held", async () => {
    const planned = await learning(["learning", "skills"]);

    expect(planned.tools.has("memory")).toBe(true);
    expect(planned.tools.has("skill_manage")).toBe(true);
  });
});

describe("Learning capability module composition", () => {
  it("contributes both Learning tools only while the module is enabled", () => {
    expect(composeFirstPartyModules().contributions.filter((entry) => entry.domain === "tools").map((entry) => entry.id)).toEqual(expect.arrayContaining(["memory", "skill_manage"]));
    expect(composeFirstPartyModules(undefined, ["learning"]).contributions.some((entry) => entry.id === "memory" || entry.id === "skill_manage")).toBe(false);
  });
});
describe("native registry planning", () => {
  it("applies ordinary selection and omission evidence to every request", async () => {
    const planned = await plan({
      capabilities: ALL_CAPABILITIES,
      backgroundTasks: createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }),
      persistentProcesses: true,
    }, [], { selected: new Set(["bash", "process", "edit", "list", "read", "search", "write"]) });

    expect([...planned.tools.keys()]).toEqual(["bash", "edit", "list", "read", "search", "write", "process", "change_directory", "papercut_log", "papercut_dispose", "optimize"]);
    expect(planned.omitted).toContainEqual({ name: "ask_user", reason: "not in selected allowlist" });
    expect(planned.tools.get("read")?.description).toContain("Images (PNG, JPG, GIF, WebP)");
    expect(planned.registrationIdentities.get("process")).toBe("process");
    expect(planned.registrationIds.get("process")).toBe("process.native");
  });

  it("serves gpt-6-luna native bash, native process, and apply_patch", async () => {
    const planned = await plan({
      capabilities: ALL_CAPABILITIES,
      backgroundTasks: createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }),
      fileEditContract: resolveModelInteractionProfile("gpt-6-luna", "openai").fileEditContract,
    });
    expect(planned.registrationIds.get("bash")).toBe("bash");
    expect(planned.registrationIds.get("process")).toBe("process.native");
    expect(planned.tools.has("apply_patch")).toBe(true);
    expect(planned.tools.has("exec")).toBe(false);
  });

  it("keeps ambient papercut tools and limits selection to the current request", async () => {
    const registry = createToolRegistry();
    const planned = await plan({}, [], { selected: new Set(["read"]), registry });

    expect([...planned.tools.keys()]).toEqual(["read", "change_directory", "papercut_log", "papercut_dispose"]);
    expect((await plan({}, [], { registry })).tools.has("bash")).toBe(true);
    expect(registry.get("papercut_log")).toMatchObject({ category: "ambient", capabilities: [], cloneInheritance: "inherit" });
    expect(registry.get("papercut_dispose")).toMatchObject({ category: "ambient", capabilities: [], cloneInheritance: "inherit" });
  });
});

describe("every registered tool schema", () => {
  it("materializes with an object root for the provider request", async () => {
    // Providers reject a tool whose input schema root is not one object. A
    // bare oneOf root on ios_simulator blocked every request in the project on
    // 2026-09-21, and the request-time guard only fires after a user has sent
    // a message, so every registration crosses the same guard here first.
    const sourceModules = composeFirstPartyModules([...SHIPPED_MODULES, ...DEVELOPMENT_MODULES]);
    const planned = await plan({
      capabilities: ALL_CAPABILITIES,
      moduleSnapshot: sourceModules,
      backgroundTasks: createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }),
      askUser: askUserController(),
      handoff: {},
      sessions: sessionMessaging,
      skills: skillRevision([testSkill("pdf-processing")]),
    }, [
      ["code-mode", codeModeRuntimeOver()],
      ["learning", learningRuntime()],
      ["workflows", workflowsRuntime("on")],
      ["subagents", subagentsRuntime()],
      ["development", developmentRuntime()],
      ["mcp", mcpRuntimeOver(mcpPortsOver([]))],
      ["experiments", experimentsRuntime()],
      ["definition-overrides", definitionOverridesRuntime()],
    ]);
    // The skill tool advertises loading, resource reading and child scripts only.
    const schema = asRecord(planned.tools.get("skill")?.inputSchema);
    const properties = asRecord(schema?.properties);
    expect(Object.keys(properties ?? {}).sort()).toEqual(["action", "input", "offset", "path", "script", "skill_id"]);
    expect(properties?.action).toMatchObject({ enum: ["load", "resource", "child-run"] });

    const owner = await createRequestToolSurface(() => plannedRequest(planned), () => sourceModules, testRuntimeConfigCapture);
    const surface = await owner.resolve();
    const prompt = await surface.prepareStablePrompt(() => stableSystemPrompt("prompt"), DEFAULT_MODEL_INTERACTION_PROFILE);

    const names = prompt.definitions.map((definition) => definition.name);
    expect(names).toEqual(expect.arrayContaining([...STATIC_TOOL_NAMES, "ios_simulator", "subagent", "workflow", "skill", "memory", "process", "code", "message_session", "list_sessions", "definition_overrides", "init_experiment", "run_experiment", "log_experiment"]));
    for (const definition of prompt.definitions) expect(definition.input_schema).toMatchObject({ type: "object" });
  });

  // ARCH-CONTEXT-038, ARCH-TOOLS-058: every tree offers these rarely called tools in short form. A model that calls
  // one without reading its contract guesses its inputs, so each one line names the inputs that the tool requires.
  // run_experiment keeps its full form: its call with no arguments is a real measurement, and a short-form tool
  // answers such a call with its contract.
  it("names the required inputs in the one line of the short-form override and experiment tools, and runs an empty run_experiment call", async () => {
    const { tools } = await plan({ capabilities: ALL_CAPABILITIES }, [["experiments", experimentsRuntime()], ["definition-overrides", definitionOverridesRuntime()]]);
    const requiredInputs = {
      definition_overrides: "action",
      optimize: "action",
      init_experiment: "name, metric_name, measure_command, work_dir",
      log_experiment: "metric, status, theme, description",
    };
    const emptyCall = (name: string) => prepareToolCall({ id: name, name, input: {} }, tools, admitEveryTool).validationResult;
    for (const [name, inputs] of Object.entries(requiredInputs)) {
      expect(tools.get(name)?.description, name).toEndWith(` Required inputs: ${inputs}. Call with {} to read its full contract first.`);
      expect(tools.get(name)?.inputSchema, name).toMatchObject({ type: "object", additionalProperties: true });
      expect(tools.get(name)?.inputSchema, name).not.toHaveProperty("required");
      expect(emptyCall(name), name).toMatchObject({ outcome: "ok", details: { contractRead: true } });
    }
    expect(tools.get("run_experiment")?.inputSchema).toBe(runExperimentSchema);
    expect(emptyCall("run_experiment")).toBeUndefined();
  });

  // The message tools are the only channel from a child to its parent, so no
  // session kind, persona allowlist, or step binding scope removes them.
  const sessionKinds: readonly (readonly [string, KernelToolDeps["purpose"], ReadonlySet<string>])[] = [
    ["a subagent with a narrow persona allowlist", { kind: "subagent", renderAs: "subagent", parentToolUseId: "tool-1" }, new Set(["read"])],
    ["a workflow step whose binding grants no scoped tool", { kind: "workflow-agent", briefScope: { briefId: "fly.implement" }, workflowAttemptId: "step-1" }, new Set<string>()]];
  it.each(sessionKinds)("materializes both message tools with an object root in %s", async (_name, purpose, selected) => {
    const planned = await plan({ capabilities: ALL_CAPABILITIES, sessions: sessionMessaging, purpose }, [], { selected });
    const surface = await (await createRequestToolSurface(() => plannedRequest(planned), testCapabilityModules, testRuntimeConfigCapture)).resolve();
    const { definitions } = await surface.prepareStablePrompt(() => stableSystemPrompt("prompt"), DEFAULT_MODEL_INTERACTION_PROFILE);
    for (const name of ["message_session", "list_sessions"]) expect(definitions.find((definition) => definition.name === name)?.input_schema).toMatchObject({ type: "object" });
  });

  // An unattended chat is a root that no person reads (PI-AGENT-121): it coordinates with no peer chat, so it can
  // reach only the children that it starts.
  it("gives an unattended chat message_session only while it can start a child, and never list_sessions", async () => {
    const purpose = { kind: "unattended-chat" } as const;
    const alone = await plan({ capabilities: ALL_CAPABILITIES, sessions: sessionMessaging, purpose });
    expect(alone.tools.has("message_session")).toBe(false);
    expect(alone.tools.has("list_sessions")).toBe(false);
    expect(alone.omitted).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "list_sessions", reason: "this unattended run omits peer-session discovery" }),
      expect.objectContaining({ name: "message_session", reason: "this unattended run omits peer-session discovery, and no planned tool starts a child session" }),
    ]));

    const withChildren = await plan({ capabilities: ALL_CAPABILITIES, sessions: sessionMessaging, purpose }, [["subagents", subagentsRuntime()]]);
    expect(withChildren.tools.has("subagent")).toBe(true);
    expect(withChildren.tools.has("message_session")).toBe(true);
    expect(withChildren.tools.has("list_sessions")).toBe(false);

    // The workflow tool starts child sessions too, although it renders as ui_meta.
    const withWorkflows = await plan({ capabilities: ALL_CAPABILITIES, sessions: sessionMessaging, purpose }, [["workflows", workflowsRuntime("on")]]);
    expect(withWorkflows.tools.has("subagent")).toBe(false);
    expect(withWorkflows.tools.has("workflow")).toBe(true);
    expect(withWorkflows.tools.has("message_session")).toBe(true);
  });
});
