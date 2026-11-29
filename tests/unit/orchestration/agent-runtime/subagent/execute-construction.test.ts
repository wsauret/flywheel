import { describe, expect, it } from "bun:test";

import * as os from "node:os";
import * as path from "node:path";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";

import { createSubagentDispatch } from "../../../../../src/orchestration/modules/subagents/execution/tool.js";
import { buildSubagentTask } from "../../../../../src/orchestration/modules/subagents/execution/prompts.js";
import { createRuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-factory.js";
import type { RuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-types.js";
import { prepareSubagentTools } from "../../../../../src/orchestration/modules/subagents/execution/dispatch/dispatch-preparation.js";
import { planToolExposure } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.js";
import { composeModuleRuntimes } from "../../../../../src/infra/definitions/modules/module-runtime.js";
import { testCapabilityModules, testDefinitionAvailability, testKernelToolDeps, testRuntimeConfigCapture } from "../../../../helpers/request-tool-surface.js";
import { repoDefinitions } from "../../../../helpers/project-definitions.js";
import { makeContext as toolContext } from "../tools/_fixtures.js";
import { createBackgroundExecutionOwner } from "../../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner.js";
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js";
import { buildRegistry, createNotificationCapture, makeContext, makeDeps, makeMockRunnerFactory, runnerEffort, TEST_RATIONALE, childTask } from "./_fixtures.js";
import { Effect, Exit, Scope } from "effect";
import { openRequestInputs } from "../../../../../src/orchestration/agent-runtime/request/request-inputs.js";
import { resolveRuntimeConversation } from "../../../../../src/orchestration/agent-runtime/request/runtime-conversation.js";
import type { RunnableAgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js";
import { FUNCTION_TOOL_PRESENTATION } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import { subagentsRuntime } from "../../../../../src/orchestration/modules/subagents/execution/control/runtime-binding.js";
import { definitionAvailabilityOf } from "../../../../../src/orchestration/config/policy/definition-availability.js";
import { composeFirstPartyModules } from "../../../../../src/orchestration/module-contract/module-composition.js";
import { asModelClient } from "../_model-client.js";
import { makeOptions } from "../_runner-options.js";
import type { EnvCaptureResolver } from "../../../../../src/infra/environment/env-detection.js";

/** The check of a child whose plan lets it call exactly `tools`. */
const holding = (tools: readonly string[]) => (term: string): boolean => tools.includes(term);

/** The first plan of a child of a chat tree: the tools it is advertised
 *  and the ones its grant lets it call. */
function planChildTools(grant: readonly string[], withheld: readonly string[] = []) {
  return planToolExposure({
    kernel: testKernelToolDeps({
      treeHosted: true,
      // A tree with an agent type to dispatch plans the dispatch tool (PI-CAP-023).
      definitionAvailability: testDefinitionAvailability(repoDefinitions().captureRevision(), testCapabilityModules().enabledModuleIds),
      capabilities: { available: () => true },
      backgroundTasks: createBackgroundExecutionOwner(createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} })).tasks,
    }),
    modules: composeModuleRuntimes([["subagents", { toolDeps: () => makeDeps() }]]),
    granted: { tools: new Set(grant), ambient: grant.length > 0, withheld: new Set(withheld) },
  });
}

describe("subagent tool — execute runner construction", () => {
    it("constructs runner with correct options", async () => {
      const { factory, calls } = makeMockRunnerFactory({ finalText: "Found the answer." });
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);
      const deps = makeDeps({ sessionDir, createRunner: factory });
      const tool = createSubagentDispatch(deps);
      const ctx = makeContext({ executionCwd: "/test/cwd", toolUseId: "tc_123" });

      await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find the config" }, ctx);

      expect(calls.length).toBe(1);
      const opts = calls[0]!.options;
      expect(opts.executionCwd).toBe("/test/cwd");
      // The refactor gap this guards: a child without the parent's module
      // selection dies at its first model request with "requires a capability
      // module snapshot".
      expect(opts.moduleSelection).toBe(deps.moduleSelection);
      expect(opts.maxLLMCalls).toBe(30);
      expect(opts.purpose.kind === "subagent" ? opts.purpose.parentToolUseId : undefined).toBe("tc_123");
      expect(childTask(opts)).toContain("You are a focused codebase investigator.");
      expect(childTask(opts)).toContain("# Delegated Subtask");
      expect(childTask(opts)).toContain("handoff");
      // A same-directory child loads its own chain at its start (PI-AGENT-037).
      expect(opts.agentsMd).toBeUndefined();
      expect(opts.toolGrant).toEqual(["read", "search", "list", "bash", "code", "web", "handoff", "checkpoint_read", "checkpoint_replace", "checkpoint_decide"]);
      expect(opts.purpose.kind).toBe("subagent");
      if (opts.conversation.kind !== "durable-tree") throw new Error("Expected durable child conversation");
      expect(opts.conversation.sessionId).not.toBe(deps.sessionId);
      expect(opts.conversation.providerSessionKey).not.toBe(deps.providerSessionKey);
      if (opts.purpose.kind !== "subagent") throw new Error("Expected subagent purpose");
      expect(opts.purpose.renderAs).toBe("subagent");
      expect(opts.toolGrant).not.toContain("write");
      expect(opts.runtimeSurfaces?.handoff?.onContent).toBeFunction();
      expect(opts.runtimeSurfaces?.handoff?.schema).toBeDefined();

      rmSync(sessionDir, { recursive: true, force: true });
    });

    // The dispatch's own max_llm_calls replaces the persona's turn budget,
    // and "none" runs the child with no budget and no stated limit (PI-AGENT-139).
    it.each([[12, 12], ["none", undefined]] as const)("runs a child with the dispatch's max_llm_calls %p", async (maxLlmCalls, expected) => {
      const { factory, calls } = makeMockRunnerFactory({ finalText: "Found the answer." });
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);
      const tool = createSubagentDispatch(makeDeps({ sessionDir, createRunner: factory }));
      try {
        await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find the config", max_llm_calls: maxLlmCalls }, makeContext({ executionCwd: "/test/cwd" }));
        const opts = calls[0]!.options;
        expect(opts.maxLLMCalls).toBe(expected);
        expect(childTask(opts).includes("This run stops after at most")).toBe(expected !== undefined);
        if (expected !== undefined) expect(childTask(opts)).toContain(`at most ${expected} turns`);
      } finally {
        rmSync(sessionDir, { recursive: true, force: true });
      }
    });

    it.each([0, 2.5, "unlimited"])("refuses a max_llm_calls of %p before it starts a child", async (maxLlmCalls) => {
      const { factory, calls } = makeMockRunnerFactory({ finalText: "Found the answer." });
      const result = await createSubagentDispatch(makeDeps({ createRunner: factory })).execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find the config", max_llm_calls: maxLlmCalls }, makeContext());
      expect(result).toMatchObject({ outcome: "error", content: expect.stringContaining("max_llm_calls must be an integer of at least 1") });
      expect(calls).toHaveLength(0);
    });

    // Every child that a dispatch started rendered no <env> block, and only a later resume through the session host
    // added one, which rewrote the child's whole system prompt and its prompt cache.
    it("gives a dispatched child the environment resolver of the agent that dispatches it", async () => {
      const resolveEnvSnapshot: EnvCaptureResolver = async ({ executionCwd }) => ({ envBlock: `<env>\nWorking directory: ${executionCwd}\n</env>` });
      const modules = composeFirstPartyModules();
      const client = async () => asModelClient({
        accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test", toolPresentation: FUNCTION_TOOL_PRESENTATION,
        contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
        priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" }),
        async *streamWithTools() { yield { kind: "done", stopReason: "end_turn" } },
      });
      const parent: RunnableAgentOptions = {
        ...makeOptions({ purpose: { kind: "interactive-chat" }, agentRegistry: new Map(), agentsMd: "" }),
        conversation: {
          kind: "durable-tree", sessionId: "parent", conversationId: "parent-conversation", priorMessages: [], append: () => {},
          reserveMessageId: async () => crypto.randomUUID(), captureCommittedForkMessages: async () => [], resolveLeafId: async () => null,
          committedTree: async () => ({ leafId: null, entriesById: {} }),
        },
        subagentSessions: makeDeps().subagentSessions,
        toolGrant: ["read", "subagent"],
        runtimeSurfaces: { background: createBackgroundExecutionOwner(createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} })) },
        moduleSelection: () => modules, captureRuntimeConfig: testRuntimeConfigCapture, awaitModelAccessSettled: async () => {},
        resolveEnvSnapshot,
      };
      const definitions = repoDefinitions();
      const scope = Scope.makeUnsafe("sequential");
      try {
        const opened = await openRequestInputs({
          options: parent, definitions, personas: definitions.personas(),
          conversation: resolveRuntimeConversation(parent.conversation, { providerSessionKey: "agent", artifactScopeId: "artifact", retrievalSessionId: "retrieval" }),
          captureModelRuntime: async () => ({ generation: client, createLLMClient: client }),
          createRunner: () => { throw new Error("the dispatch below takes its own runner") },
          providerSessionLifetime: { providerSessionKey: "agent", scope },
        }, { kind: "prestart", signal: new AbortController().signal });
        const subagents = (await opened.build()).moduleRuntimes.get(subagentsRuntime);
        if (!subagents) throw new Error("the parent's request planned no subagent dispatch");
        const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
        const dispatch = createSubagentDispatch({
          ...subagents.toolDeps({ model: "test", modelFamily: "anthropic" }, definitionAvailabilityOf(definitions.captureRevision(), modules.enabledModuleIds, [])),
          createRunner: factory,
        });

        await dispatch.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find config" }, makeContext({ executionCwd: "/child/cwd" }));

        const child = calls[0]?.options;
        if (!child) throw new Error("the dispatch started no child");
        expect((await child.resolveEnvSnapshot?.({ projectRoot: child.projectRoot, executionCwd: child.executionCwd }))?.envBlock)
          .toBe("<env>\nWorking directory: /child/cwd\n</env>");
      } finally {
        Effect.runSync(Scope.close(scope, Exit.void));
      }
    });

    it("resolves an explicit cwd against the parent execution directory, where the child loads its own instructions", async () => {
      const parentCwd = mkdtempSync(path.join(os.tmpdir(), "subagent-parent-"));
      const childCwd = mkdtempSync(path.join(parentCwd, "child-"));
      const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
      const tool = createSubagentDispatch(makeDeps({ createRunner: factory }));

      await tool.execute(
        { persona: "explorer", rationale: TEST_RATIONALE, prompt: "find config", cwd: path.basename(childCwd) },
        makeContext({ executionCwd: parentCwd }),
      );

      expect(calls[0]?.options.executionCwd).toBe(realpathSync(childCwd));
      expect(calls[0]?.options.agentsMd).toBeUndefined();
      rmSync(parentCwd, { recursive: true, force: true });
    });

    it("rejects an invalid cwd before runner creation", async () => {
      const parentCwd = mkdtempSync(path.join(os.tmpdir(), "subagent-parent-"));
      const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
      const tool = createSubagentDispatch(makeDeps({ createRunner: factory }));

      const result = await tool.execute(
        { persona: "explorer", rationale: TEST_RATIONALE, prompt: "find config", cwd: "missing" },
        makeContext({ executionCwd: parentCwd }),
      );

      expect(result.outcome).toBe("error");
      expect(result.content).toContain("does not exist");
      expect(calls).toEqual([]);
      rmSync(parentCwd, { recursive: true, force: true });
    });

    it("runs a subagent in an explicit linked-worktree cwd without any skill loaded first", async () => {
      const parentCwd = mkdtempSync(path.join(os.tmpdir(), "subagent-worktree-parent-"));
      const childCwd = path.join(parentCwd, "linked");
      const gitDir = path.join(parentCwd, "git", "worktrees", "linked");
      mkdirSync(childCwd, { recursive: true });
      mkdirSync(gitDir, { recursive: true });
      writeFileSync(path.join(childCwd, ".git"), `gitdir: ${gitDir}\n`);
      writeFileSync(path.join(gitDir, "commondir"), "../..\n");
      const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
      const tool = createSubagentDispatch(makeDeps({ createRunner: factory }));
      const input = { persona: "explorer", rationale: TEST_RATIONALE, prompt: "find config", cwd: "linked" };

      const result = await tool.execute(input, makeContext({ executionCwd: parentCwd }));
      expect(result.outcome).not.toBe("error");
      expect(calls[0]?.options.executionCwd).toBe(realpathSync(childCwd));
      rmSync(parentCwd, { recursive: true, force: true });
    });

    it("does not pass a parent notice sink to the child runner", async () => {
      const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
      const deps = { ...makeDeps({ createRunner: factory }), onNotice: () => {} };
      const tool = createSubagentDispatch(deps);

      await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find the config" }, makeContext());

      expect(calls[0]?.options.onNotice).toBeUndefined();
    });

    it("advertises a general child and a persona child of one parent the same tools, and narrows only their grants", async () => {
      const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
      const agentRegistry = buildRegistry();
      agentRegistry.set("general", { kind: "general", name: "general", description: "Clone of the dispatching agent.", maxTurns: 100 });
      const tool = createSubagentDispatch(makeDeps({ agentRegistry, createRunner: factory }));
      const ctx = makeContext({ availableTools: new Set(["read", "search", "list", "bash", "edit", "write", "handoff"]) });
      await tool.execute({ persona: "general", rationale: TEST_RATIONALE, prompt: "do the task" }, ctx);
      await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find config" }, ctx);

      const plans = await Promise.all(calls.map(({ options }) => {
        expect(options.toolNames).toBeUndefined();
        return planChildTools(options.toolGrant ?? []);
      }));
      const [general, persona] = plans.map((plan) => ({ advertised: [...plan.tools.keys()], usable: plan.usable }));
      expect(general?.advertised).toEqual(persona?.advertised);
      expect(general?.advertised).toEqual(expect.arrayContaining(["edit", "subagent", "process"]));
      expect(general?.usable.has("edit")).toBe(true);
      expect(persona?.usable.has("edit")).toBe(false);
    });

    it("advertises the dispatch and process tools to the deepest child and refuses their calls", async () => {
      const agentRegistry = buildRegistry();
      const worker = { kind: "persona", name: "worker", description: "Worker.", role: "implementer", tools: ["read"], maxTurns: 5, systemPrompt: "Work.", subagentRoles: ["explorer"] } as const;
      agentRegistry.set("worker", worker);
      const deps = makeDeps({ agentRegistry });
      const prepared = await prepareSubagentTools({ agent: worker, context: makeContext(), deps, childDepth: 3 });
      if (!prepared.ok) throw new Error(prepared.error.content);

      const plan = await planChildTools(prepared.toolNames, prepared.withheldTools);
      for (const name of ["subagent", "process"]) {
        expect([plan.tools.has(name), plan.usable.has(name)], name).toEqual([true, false]);
        const refusal = await plan.tools.get(name)!.execute({}, toolContext());
        expect(refusal).toMatchObject({ outcome: "error" });
        expect(refusal.content).toContain(`Do not call ${name} again`);
      }
      // A child that can still dispatch keeps process callable.
      const shallow = await prepareSubagentTools({ agent: worker, context: makeContext(), deps, childDepth: 2 });
      if (!shallow.ok) throw new Error(shallow.error.content);
      expect((await planChildTools(shallow.toolNames, shallow.withheldTools)).usable.has("process")).toBe(true);
    });

    it("discloses the dispatched agent's turn budget", () => {
      const instructions = buildSubagentTask("You are a worker.", holding(["read", "handoff"]), 42);
      expect(instructions).toContain("at most 42 turns");
    });

    it("keeps report handoffs complete and implementation handoffs concise", () => {
      const instructions = buildSubagentTask("You are a worker.", holding(["read", "handoff"]), 30);
      expect(instructions).toContain("For exploration, analysis, and review assignments, the report is the deliverable");
      expect(instructions).toContain("For implementation assignments, submit a concise completion record");
      expect(instructions).toContain("Do not paste command output or replay the work log");
      expect(instructions).not.toContain("a rich one produces a long handoff");
    });

    // Session identity, which names the parent, is the one home of the rule to message the parent (ARCH-CONTEXT-035).
    it("tells the child not to give up on uncertainty, leaves the message-your-parent rule to session identity, and names no question tool", () => {
      const instructions = buildSubagentTask("You are a worker.", holding(["read", "handoff", "message_session"]), 30);
      expect(instructions).toContain("Do not give up due to uncertainty or missing information obtainable via your tools.");
      expect(instructions).not.toContain("message your parent");
      expect(instructions).not.toContain("ask_user");
      expect(instructions).not.toContain("If truly blocked");
    });

    it("states the shell rules of closure and turn economy only to a child that has bash", () => {
      const shelled = buildSubagentTask("You are a worker.", holding(["read", "bash", "handoff"]), 30);
      const unshelled = buildSubagentTask("You are a worker.", holding(["read", "handoff"]), 30);
      for (const rule of ["run the narrowest check that proves each change", "Run a suite-level or project-wide gate at most once"]) {
        expect(shelled).toContain(rule);
        expect(unshelled).not.toContain(rule);
      }
      expect(unshelled).toContain("Your parent verifies your work after collecting your result.\n\nBefore submitting:");
      expect(unshelled).toContain("fixes are batched before one narrow re-verification.");
    });

    it("includes git discipline for every file-mutating capability with bash, adjacent to turn economy, and omits it for read-only or shell-less sets", () => {
      for (const mutatingTool of ["write", "edit"]) {
        expect(buildSubagentTask("You are a worker.", holding(["read", mutatingTool, "handoff"]), 30)).not.toContain("## Git Discipline");
        const mutating = buildSubagentTask("You are a worker.", holding(["read", mutatingTool, "bash", "handoff"]), 30);
        expect(mutating).toContain("## Git Discipline");
        expect(mutating).toContain("track the files you touch yourself");
        expect(mutating.indexOf("## Git Discipline")).toBeGreaterThan(mutating.indexOf("## Turn Economy"));
        expect(mutating.indexOf("## Git Discipline")).toBeLessThan(mutating.indexOf("## Handoff"));
      }

      const readOnly = buildSubagentTask("You are a reviewer.", holding(["read", "search", "list", "bash", "handoff"]), 30);
      expect(readOnly).not.toContain("## Git Discipline");
    });

    it("sends the prompt verbatim to the runner", async () => {
      const { factory } = makeMockRunnerFactory({ finalText: "done" });
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);

      const sentPrompt = Promise.withResolvers<string>();
      const wrappedFactory: typeof factory = (opts) => {
        const runner = factory(opts);
        const origSend = runner.send.bind(runner);
        return {
          ...runner,
          send: (text: string) => {
            sentPrompt.resolve(text);
            origSend(text);
          },
        };
      };

      const deps = makeDeps({ sessionDir, createRunner: wrappedFactory });
      const tool = createSubagentDispatch(deps);
      const ctx = makeContext();

      await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find the config" }, ctx);
      expect(await sentPrompt.promise).toBe("find the config");

      rmSync(sessionDir, { recursive: true, force: true });
    });

    it("delivers a captured child handoff to the parent notification without a file", async () => {
      const handoff = { summary: "done", files_modified: ["src/app.ts"] };
      const { factory } = makeMockRunnerFactory({ capturedHandoff: handoff });
      const notification = createNotificationCapture();
      const deps = makeDeps({
        backgroundTasks: notification.backgroundTasks,
        createRunner: factory,
      });
      const tool = createSubagentDispatch(deps);

      await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find config" }, makeContext());
      await notification.next;

      expect(notification.read()).toContain(JSON.stringify(handoff, null, 2));
      expect(notification.read()).toContain("<status>completed</status>");
    });

    it("notification sent with fallback message when no text output", async () => {
      const { factory } = makeMockRunnerFactory();
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);
      const notification = createNotificationCapture();
      const deps = makeDeps({
        sessionDir,
        backgroundTasks: notification.backgroundTasks,
        createRunner: factory,
      });
      const tool = createSubagentDispatch(deps);
      const ctx = makeContext();

      await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find config" }, ctx);
      await notification.next;

      expect(notification.read()).toContain("<status>failed</status>");
      expect(notification.read()).toContain("completed without producing text output");

      rmSync(sessionDir, { recursive: true, force: true });
    });

    it("carries an unlisted persona role into request-time resolution without a preview", async () => {
      const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);
      const agentRegistry = new Map(buildRegistry());
      agentRegistry.set("adhoc", {
        kind: "persona",
        name: "adhoc",
        description: "Temporary custom agent.",
        role: "adhoc",
        tools: ["read"],
        maxTurns: 10,
        systemPrompt: "You are a temporary custom agent.",
      });
      const deps = makeDeps({
        agentRegistry,
        resolveRoles: async () => new Map(),
        sessionDir,
        createRunner: factory,
      });
      const tool = createSubagentDispatch(deps);
      const ctx = makeContext();

      const result = await tool.execute({ persona: "adhoc", rationale: TEST_RATIONALE, prompt: "find stuff", tier: "cheap" }, ctx);

      expect(result.outcome).toBe("ok");
      expect(calls).toHaveLength(1);
      expect(calls[0]?.options.model).toBeUndefined();
      expect(await calls[0]?.options.requestSelection?.(new Map())).toEqual({ roleId: "adhoc" });

      rmSync(sessionDir, { recursive: true, force: true });
    });

    it("role override for the agent's role is used", async () => {
      const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);
      const roles = new Map([
        ["explorer", { roleId: "explorer", model: "claude-sonnet-4-6", effort: "high" }],
      ]);
      const deps = makeDeps({
        sessionDir,
        resolveRoles: async () => roles,
        createRunner: factory,
      });
      const tool = createSubagentDispatch(deps);
      const ctx = makeContext();

      await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find stuff" }, ctx);

      expect(calls[0]?.options.model).toBe("claude-sonnet-4-6");
      expect(await runnerEffort(calls[0]?.options)).toBe("high");

      rmSync(sessionDir, { recursive: true, force: true });
    });

    it("onRenderEvent receives assistant events with parent_tool_use_id at the top level", async () => {
      const renderedEvents: RuntimeEvent[] = [];
      const { factory } = makeMockRunnerFactory({ finalText: "answer" });
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);
      const notification = createNotificationCapture();
      const deps = makeDeps({
        sessionDir,
        backgroundTasks: notification.backgroundTasks,
        onRenderEvent: (event) => renderedEvents.push(event),
        createRunner: factory,
      });
      const tool = createSubagentDispatch(deps);
      const ctx = makeContext({ toolUseId: "tc_parent_456" });

      await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, ctx);
      await notification.next;

      const assistantEvents = renderedEvents.filter(e => e.type === "model.assistant_message.recorded");
      expect(assistantEvents.length).toBeGreaterThan(0);
      for (const evt of assistantEvents) {
        expect(evt.data.parent_tool_use_id).toBe("tc_parent_456");
      }

      rmSync(sessionDir, { recursive: true, force: true });
    });

    it("onRenderEvent never receives result events", async () => {
      const renderedEvents: RuntimeEvent[] = [];
      const { factory } = makeMockRunnerFactory({ finalText: "answer" });
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);
      const deps = makeDeps({
        sessionDir,
        onRenderEvent: (event) => renderedEvents.push(event),
        createRunner: factory,
      });
      const tool = createSubagentDispatch(deps);
      const ctx = makeContext();

      await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, ctx);

      const resultEvents = renderedEvents.filter(e => e.type === "model.turn.completed");
      expect(resultEvents.length).toBe(0);

      rmSync(sessionDir, { recursive: true, force: true });
    });

    it("onRenderEvent never receives content_block_delta events", async () => {
      const renderedEvents: RuntimeEvent[] = [];
      const { factory } = makeMockRunnerFactory({ finalText: "answer" });
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);

      // Wrap factory to inject a content_block_delta event alongside the expected ones.
      const wrappedFactory: typeof factory = (opts) => {
        const runner = factory(opts);
        const origSend = runner.send.bind(runner);
        return {
          ...runner,
          send: (text: string) => {
            opts.onEvent(createRuntimeEvent("model.content.delta", {
              type: "model.content.delta",
              delta: { type: "text_delta", text: "delta" },
              ...(opts.purpose.kind === "subagent" ? { parent_tool_use_id: opts.purpose.parentToolUseId } : {}),
            }));
            origSend(text);
          },
        };
      };

      const deps = makeDeps({
        sessionDir,
        onRenderEvent: (event) => renderedEvents.push(event),
        createRunner: wrappedFactory,
      });
      const tool = createSubagentDispatch(deps);
      const ctx = makeContext();

      await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, ctx);

      const deltaEvents = renderedEvents.filter(e => e.type === "model.content.delta");
      expect(deltaEvents.length).toBe(0);

      rmSync(sessionDir, { recursive: true, force: true });
    });

    it("leaf personas with Bash get a background owner and an empty dispatch roster, so their tools match a step's", async () => {
      const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);
      const deps = makeDeps({ sessionDir, createRunner: factory });
      const tool = createSubagentDispatch(deps);

      await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find config" }, makeContext());

      const opts = calls[0]!.options;
      expect(opts.agentRegistry).toBe(deps.agentRegistry);
      expect([...(opts.allowedSubagentTypes ?? ["unscoped"])]).toEqual([]);
      expect(opts.toolGrant).not.toContain("subagent");
      expect(opts.toolNames).toBeUndefined();
      expect(opts.childSlots).toBe(deps.childSlots);
      expect(opts.runtimeSurfaces?.background?.tasks.kind).toBe("workflow");

      rmSync(sessionDir, { recursive: true, force: true });
    });

    it("a persona with subagentRoles gets the registry scoped to those roles plus subagent/background tools", async () => {
      const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);
      const agentRegistry = new Map(buildRegistry());
      agentRegistry.set("worker", {
        kind: "persona",
        name: "worker",
        description: "Implementation worker with scout access.",
        role: "implementer",
        tools: ["read", "edit"],
        maxTurns: 50,
        systemPrompt: "You are a worker.",
        subagentRoles: ["explorer"],
      });
      const deps = makeDeps({ agentRegistry, sessionDir, createRunner: factory });
      const tool = createSubagentDispatch(deps);

      await tool.execute({ persona: "worker", rationale: TEST_RATIONALE, prompt: "build it" }, makeContext());

      const opts = calls[0]!.options;
      expect(opts.agentRegistry).toBe(agentRegistry);
      expect([...(opts.allowedSubagentTypes ?? [])]).toEqual(["explorer"]);
      expect(opts.toolGrant).toContain("subagent");
      expect(opts.toolGrant).toContain("process");
      expect(opts.runtimeSurfaces?.background?.tasks.kind).toBe("workflow");
      expect(opts.childSlots).toBe(deps.childSlots);

      rmSync(sessionDir, { recursive: true, force: true });
    });

    it("a self-grant never includes the dispatched persona itself", async () => {
      const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);
      const agentRegistry = new Map(buildRegistry());
      agentRegistry.set("worker", {
        kind: "persona",
        name: "worker",
        description: "Worker granting its own role.",
        role: "implementer",
        tools: ["read", "edit"],
        maxTurns: 50,
        systemPrompt: "You are a worker.",
        subagentRoles: ["implementer"],
      });
      const deps = makeDeps({ agentRegistry, sessionDir, createRunner: factory });
      const tool = createSubagentDispatch(deps);

      await tool.execute({ persona: "worker", rationale: TEST_RATIONALE, prompt: "build it" }, makeContext());

      // The fixture registry's "implementer" shares the granted role and is
      // included; the dispatched "worker" itself is excluded.
      expect([...(calls[0]!.options.allowedSubagentTypes ?? [])]).toEqual(["implementer"]);

      rmSync(sessionDir, { recursive: true, force: true });
    });

    it("the general agent's grant resolves reviewer roles from the live registry", async () => {
      const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);
      const agentRegistry = new Map(buildRegistry());
      agentRegistry.set("reviewer-code-quality", {
        kind: "persona",
        name: "reviewer-code-quality",
        description: "Reviews code quality.",
        role: "reviewer",
        tools: ["read", "search", "list"],
        maxTurns: 30,
        systemPrompt: "You are a reviewer.",
      });
      agentRegistry.set("general", {
        kind: "general",
        name: "general",
        description: "Clone of the dispatching agent.",
        maxTurns: 100,
        subagentRoles: ["explorer", "reviewer"],
      });
      const deps = makeDeps({ agentRegistry, sessionDir, createRunner: factory });
      const tool = createSubagentDispatch(deps);
      const ctx = makeContext({ availableTools: new Set(["read", "search", "subagent", "process", "handoff"]) });

      await tool.execute({ persona: "general", rationale: TEST_RATIONALE, prompt: "do the task" }, ctx);

      const opts = calls[0]!.options;
      expect(new Set(opts.allowedSubagentTypes)).toEqual(new Set(["explorer", "reviewer-code-quality"]));
      expect(opts.toolGrant).toContain("subagent");
      expect(opts.toolGrant).not.toContain("general");

      rmSync(sessionDir, { recursive: true, force: true });
    });

});
