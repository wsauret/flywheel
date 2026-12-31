import { captureModuleRequestSections } from "../../../../../src/orchestration/config/request-config.js";
import { describe, it, expect } from "bun:test";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Redacted } from "effect";
import { bindWorkflowDepsToSession, prepareWorkflowDeps } from "../../../../../src/orchestration/agent-runtime/runner/workflow-deps";
import { CONFIG_DEFAULTS, type FlywheelConfig } from "../../../../../src/orchestration/config/schema/schema";
import type { AgentFactory, AgentOptions } from "../../../../../src/orchestration/agent-runtime/types";
import type { PrepareWorkflowDepsInput } from "../../../../../src/orchestration/agent-runtime/runner/workflow-deps";
import { breadcrumbPassOf } from "../../../../helpers/breadcrumb-pass.js";
import { fixtureDefinitions, fixtureWorkflowProject, repoDefinitions } from "../../../../helpers/project-definitions.js";
import type { AccountDirectories } from "../../../../../src/infra/platform/files/directory-authorities.js";
import { testDirectories, projectFolders } from "../../../../helpers/directories.js";
import { captureProviderConnection } from "../../../../../src/infra/providers/auth/auth-context.js";
import { testCapabilityModules } from "../../../../helpers/provider-authority.js";
import { authProviders } from "../../../../helpers/auth-context.js";
import { asModelClient } from "../_model-client.js";
import type { ProviderStreamEvent, StreamOptions } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import { createBackgroundExecutionOwner } from "../../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner.js";
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js";
import { createForegroundBashHoldController } from "../../../../../src/orchestration/session/control/background-work/foreground-bash-hold.js";

type WorkflowDepsOverrides = NonNullable<PrepareWorkflowDepsInput["overrides"]>;

/** Account authorities of the isolated test account home. A case that reads the
 *  global config publishes its own instead. */
const ACCOUNT: AccountDirectories = testDirectories(process.cwd());
const NO_AUTH = {
  providers: authProviders(),
  credentialLineages: {}, droppedCredentials: [],
};

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makeConfig(overrides: Partial<FlywheelConfig> = {}): FlywheelConfig {
  return {
    ...CONFIG_DEFAULTS,
    ...overrides,
  };
}

function makeFakeRunnerFactory(): AgentFactory {
  return () => ({
    send: () => {},
    abort: () => {},
    done: Promise.resolve({ servedRequests: 0, durationMs: 0, terminal: { kind: "completed" } }),
  });
}

function makeOverrides(): WorkflowDepsOverrides {
  return {
    createAgent: makeFakeRunnerFactory(),
    availableModels: new Map(),
    connection: captureProviderConnection({
      profileId: "default",
      authDir: join(ACCOUNT.userDataRoot, "auth"),
      auth: { ...NO_AUTH },
      oauthPersistence: "memory-only",
    }),
  };
}

function depsInput(overrides: WorkflowDepsOverrides, account: AccountDirectories = ACCOUNT, config = makeConfig()): PrepareWorkflowDepsInput {
  return {
    onNotification: () => {},
    accountHome: account.accountHome,
    userDataRoot: account.userDataRoot,
    definitions: repoDefinitions(),
    moduleSelection: testCapabilityModules(),
    resolveKey: async () => undefined,
    awaitModelAccessSettled: async () => {},
    captureRuntimeConfig: () => ({
      revision: 1,
      profileId: "work",
      foregroundBashHoldSeconds: config.foreground_bash_hold_seconds,
      webSearchProvider: config.web_search.provider,
      proactiveCompactionThreshold: config.proactive_compaction_threshold,
      idleCompaction: config.idle_compaction,
      cacheRetentionPolicies: config.cache_retention,
      providerSettings: {},
      allowTrainingRoutes: false,
      allowPersistentProcesses: config.allow_persistent_processes,
      shellWriteGuard: config.shell_write_guard,
      disabledPromptSections: config.disabled_prompt_sections,
      profileRoles: config.profiles.work?.roles ?? {},
      gitAiAttribution: config.profiles.work?.git_ai_attribution ?? false,
      budget: config.budget,
      workflow: config.workflow,
      moduleSections: captureModuleRequestSections(config),
    }),
    overrides,
  };
}

// ---------------------------------------------------------------------------
// prepareWorkflowDeps
// ---------------------------------------------------------------------------

describe("prepareWorkflowDeps", () => {

  it("pins the injected auth and model catalog without inferring additional families", async () => {
    const auth = { ...NO_AUTH };
    const connection = captureProviderConnection({
      profileId: "default",
      authDir: join(ACCOUNT.userDataRoot, "auth"),
      auth,
      oauthPersistence: "memory-only",
    });
    const deps = await prepareWorkflowDeps(depsInput({
      ...makeOverrides(),
      connection,
      availableModels: new Map([["anthropic", new Set(["claude-sonnet-4-6"])]]),
    }));

    expect(deps.availableModels).toEqual(new Map([["anthropic", new Set(["claude-sonnet-4-6"])]]));
    expect(deps.auth).toBe(auth);
  });

  it("does not consult live profile providers for an access-only snapshot", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = Object.assign(async () => { calls += 1; throw new Error("live profile provider must not be reached"); }, { preconnect: () => {} });
    const auth = { ...NO_AUTH, providers: authProviders({ base: NO_AUTH.providers, oauth: ["chatgpt"] }),};
    const connection = captureProviderConnection({
      profileId: "default",
      authDir: join(ACCOUNT.userDataRoot, "auth"),
      auth,
      subscriptionCredentials: new Map([["chatgpt", [{ instanceId: "snapshot", credential: { type: "oauth", access: Redacted.make("snapshot-access"), refresh: Redacted.make("snapshot-refresh"), expires: 1, accountId: "snapshot" } }]]]),
      oauthPersistence: "access-only",
    });
    try {
      const deps = await prepareWorkflowDeps(depsInput({ connection }));
      expect(deps.availableModels.size).toBe(0);
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("pins the auth profile once while request settings follow profile changes", async () => {
    let profileId = "work"
    let profileReads = 0
    let directoryReads = 0
    const config = makeConfig({
      profiles: {
        work: { roles: {}, git_ai_attribution: false, allow_training_routes: false, providers: { github_copilot: { monthly_credit_cap: 1200 } } },
        personal: { roles: {}, git_ai_attribution: false, allow_training_routes: false, providers: { github_copilot: { monthly_credit_cap: 0 } } },
      },
    })
    const input = depsInput(makeOverrides(), ACCOUNT, config)
    const captureBase = input.captureRuntimeConfig
    const deps = await prepareWorkflowDeps({
      ...input,
      authDirectory: () => {
        directoryReads += 1
        return join(ACCOUNT.userDataRoot, "auth", profileId)
      },
      activeProfileId: () => {
        profileReads += 1
        return profileId
      },
      captureRuntimeConfig: () => ({
        ...captureBase(),
        profileId,
        providerSettings: config.profiles[profileId]?.providers ?? {},
      }),
    })

    expect(deps.captureRuntimeConfig()).toMatchObject({ profileId: "work", providerSettings: { github_copilot: { monthly_credit_cap: 1200 } } })
    profileId = "personal"
    expect(deps.activeProfileId).toBe("work")
    expect(profileReads).toBe(1)
    expect(directoryReads).toBe(1)
    expect(deps.captureRuntimeConfig()).toMatchObject({ profileId: "personal", providerSettings: { github_copilot: { monthly_credit_cap: 0 } } })
  })

  it("gives a headless runtime's agents a Bash tool with no mutating declaration, and an interactive runtime's agents the declaration", async () => {
    const bashOf = async (headless: boolean) => {
      const { createAgent: _fake, ...overrides } = makeOverrides()
      // A temporary project: a runner's completion sweeps its project's breadcrumbs.
      const definitions = fixtureDefinitions()
      const deps = await prepareWorkflowDeps({ ...depsInput(overrides), definitions, ...(headless ? { headless: true } : {}) })
      const sent: StreamOptions[] = []
      const client = asModelClient({
        accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
        priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" } as const),
        async *streamWithTools(options): AsyncGenerator<ProviderStreamEvent> {
          sent.push(options)
          yield { kind: "done", stopReason: "end_turn" }
        },
      })
      const agent = deps.createAgent({
        ...testDirectories(definitions.projectRoot), model: "test", purpose: { kind: "interactive-chat" }, agentsMd: "", onEvent: () => {},
        conversation: { kind: "stateless" }, lifecycle: { kind: "one-shot" },
        captureModelRuntime: async () => ({ generation: {}, createLLMClient: async () => client }),
        runtimeSurfaces: { background: createBackgroundExecutionOwner(createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} })), foregroundBashHold: createForegroundBashHoldController(() => {}) },
      })
      agent.send("work")
      await agent.done
      const bash = sent[0]?.tools.find((tool) => tool.name === "bash")
      if (bash === undefined) throw new Error("the first request advertised no bash tool")
      return bash
    }

    const headless = await bashOf(true)
    expect(headless.input_schema).not.toHaveProperty("properties.mutates")
    expect(headless.description).not.toMatch(/mutat/)
    const interactive = await bashOf(false)
    expect(interactive.input_schema).toHaveProperty("properties.mutates")
  })

  it("asks the project runtime's breadcrumb owner when a run ends, and sweeps on the calling thread only without one", async () => {
    const endRun = async (owned: boolean) => {
      const { createAgent: _fake, ...overrides } = makeOverrides()
      // A run of an earlier case can still sweep the project that the cases share.
      const definitions = { ...fixtureDefinitions(), ...projectFolders(fixtureWorkflowProject()) }
      const aged = join(definitions.projectRoot, ".flywheel", "agent-outputs", "session-aged", "search_2026-01-01T00-00-00-000Z_abc123.txt")
      mkdirSync(join(aged, ".."), { recursive: true })
      writeFileSync(aged, "full output")
      utimesSync(aged, 0, 0)
      let asked = 0
      const deps = await prepareWorkflowDeps({ ...depsInput(overrides), definitions, ...(owned ? { breadcrumbMaintenance: { request: () => { asked += 1 }, stop: () => {} } } : {}) })
      const client = asModelClient({
        accessProvider: "anthropic_api", modelFamily: "anthropic", model: "test", contextLimit: 100_000, outputLimit: 8_000, supportsReasoning: false,
        priceFor: () => ({ status: "unavailable", reason: "missing-rate-card" } as const),
        async *streamWithTools(): AsyncGenerator<ProviderStreamEvent> {
          yield { kind: "done", stopReason: "end_turn" }
        },
      })
      const agent = deps.createAgent({
        ...testDirectories(definitions.projectRoot), model: "test", purpose: { kind: "interactive-chat" }, agentsMd: "", onEvent: () => {},
        conversation: { kind: "stateless" }, lifecycle: { kind: "one-shot" },
        captureModelRuntime: async () => ({ generation: {}, createLLMClient: async () => client }),
      })
      const run = async () => {
        agent.send("work")
        await agent.done
      }
      await (owned ? run() : breadcrumbPassOf(run))
      return { asked, agedRemains: existsSync(aged) }
    }

    expect(await endRun(true)).toEqual({ asked: 1, agedRemains: true })
    expect(await endRun(false)).toEqual({ asked: 0, agedRemains: false })
  })

  it("captures the latest complete session runtime for each provider request", async () => {
    let admittedOptions: AgentOptions | undefined
    const createAgent: AgentFactory = (options) => {
      admittedOptions = options
      return makeFakeRunnerFactory()(options)
    }
    const first = await prepareWorkflowDeps(depsInput({ ...makeOverrides(), createAgent }))
    const second = await prepareWorkflowDeps(depsInput({ ...makeOverrides(), createAgent }))
    let current = first
    let captures = 0
    const live = bindWorkflowDepsToSession(first, {
      capture: async () => {
        captures += 1
        return current
      },
      current: () => current,
    })

    live.createAgent({
      model: "gpt-6.1-sol",
      purpose: { kind: "interactive-chat" },
      ...ACCOUNT,
      ...projectFolders(process.cwd()),
      executionCwd: process.cwd(),
      onEvent: () => {},
      conversation: { kind: "stateless" },
      lifecycle: { kind: "one-shot" },
    })
    const captureModelRuntime = admittedOptions?.captureModelRuntime
    if (!captureModelRuntime) throw new Error("session-bound agent requires request-time model admission")

    const firstCapture = await captureModelRuntime()
    current = second
    const secondCapture = await captureModelRuntime()
    await live.captureProviderConnection()

    expect(firstCapture.generation).toBe(first)
    expect(secondCapture.generation).toBe(second)
    expect(captures).toBe(3)
  })
});
