import { describe, expect, it, spyOn } from "bun:test";
import { realpathSync, writeFileSync } from "node:fs";
import { Redacted } from "effect";
import { join } from "node:path";
import { temporaryDirectories } from "../../helpers/directories.js";
import {
  createBenchmarkRuntime,
  type BenchmarkRuntimeComposition,
  type PreparedBenchmarkRuntime,
} from "../../../bench/shared/runtime.js";
import { createBackgroundExecutionOwner } from "../../../src/orchestration/agent-runtime/background-execution/background-execution-owner.js";
import { createBackgroundWorkRegistry } from "../../../src/orchestration/session/control/background-work/background-work.js";
import {
  createForegroundBashHoldController,
  type ForegroundBashHoldController,
} from "../../../src/orchestration/session/control/background-work/foreground-bash-hold.js";
import type { UsageAuthorityGeneration } from "../../../src/orchestration/session/history/usage-settlement.js";
import { createInstalledDefinitionRegistry } from "../../../src/orchestration/app-service/definitions/definition-catalog.js";
import { refusingLauncher } from "../../helpers/launcher-fake.js";
import { makeWorkflowDeps } from "../orchestration/app-service/headless/_headless-run-fixtures.js";
import type { ComposedModuleServices } from "../../../src/orchestration/app-service/executor/execution/module-service-host.js";
import { privateStage } from "../orchestration/app-service/auth/headless/_auth-snapshot-fixtures.js";
import { getSharedModelsClient } from "../../../src/orchestration/config/models/llm-clients.js";
import { testProviderRegistry, testProviderSessionLifetime } from "../../helpers/provider-authority.js";
import { fakeAvailability } from "../orchestration/agent-runtime/llm/_provider-chain-harness.js";
import type { AccessProviderBuild } from "../../../src/orchestration/agent-runtime/llm/routing/client-factory.js";
import { COST_INFO, collectStreamEvents, installChatGptAdapterModuleMocks, state } from "../orchestration/agent-runtime/llm/adapters/openai/_openai-chatgpt-adapter-fixtures.js";

installChatGptAdapterModuleMocks();

const deps = makeWorkflowDeps();
const launcher = refusingLauncher;
const background = createBackgroundExecutionOwner(createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }));
const shell = background.shell;
const foregroundBashHold = createForegroundBashHoldController(() => {});
const usageAuthority: UsageAuthorityGeneration = { profileId: "fixture", authorityIncarnation: "fixture-generation" };

/** Module services that record their start, settled startup, and disposal. */
function moduleServices(order: string[]): ComposedModuleServices {
  return {
    services: { get: () => undefined },
    instances: [],
    reconcile: () => {},
    start: () => { order.push("module-services-started"); },
    settleStartup: async () => { order.push("module-services-settled"); return []; },
    closeAdmission: () => {},
    dispose: async () => { order.push("module-services-disposed"); },
  };
}

function preparedRuntime(dispose: () => Promise<void>, order: string[] = []): PreparedBenchmarkRuntime {
  return {
    deps,
    profileId: usageAuthority.profileId,
    usageAuthority,
    background,
    foregroundBashHold,
    launcher,
    shell,
    moduleServices: moduleServices(order),
    assertUsageAuthority: (expected) => {
      expect(expected).toEqual(usageAuthority);
    },
    dispose,
  };
}

function composition(
  order: string[],
  prepare: BenchmarkRuntimeComposition["prepare"],
): BenchmarkRuntimeComposition {
  return {
    acquireAvailability: () => { order.push("availability-acquired"); },
    prepare,
    disposeAvailability: async () => { order.push("availability-disposed"); },
  };
}

describe("benchmark process runtime", () => {
  const directory = temporaryDirectories();

  it("keeps code mode available while restricting the provider registry and sharing one benchmark transport budget", async () => {
    const root = realpathSync(directory("benchmark-guard-"));
    const modelsClient = getSharedModelsClient(join(root, ".flywheel"));
    using _refresh = spyOn(modelsClient, "refresh").mockResolvedValue(undefined);
    const authSnapshot = join(privateStage(root), "auth.json");
    writeFileSync(authSnapshot, JSON.stringify({ profile: "fixture", credentials: {} }), { mode: 0o600 });
    const includedChatGPT = { models: [COST_INFO.id], maxRequests: 1 };
    await using runtime = await createBenchmarkRuntime(root, { accountHome: root, authProfile: "fixture", authSnapshot, includedChatGPT });
    const has = await runtime.deps.planCapabilities({
      purpose: { kind: "persona-benchmark" },
      conversation: { kind: "stateless" },
      lifecycle: { kind: "one-shot" },
      executionCwd: root,
      projectRoot: root,
      accountHome: runtime.deps.accountHome,
      userDataRoot: runtime.deps.userDataRoot,
      toolNames: ["read", "code"],
      onEvent: () => {},
    });
    expect(has("read")).toBe(true);
    expect(has("code")).toBe(true);
    const { providers, connection } = await runtime.deps.captureProviderConnection();
    expect([...providers.factories.keys()]).toEqual(["chatgpt"]);
    expect(providers.selection.definitions[0]).toMatchObject({ billing: "subscription", paidModes: [] });
    expect(testProviderRegistry().factories.has("openai_api")).toBe(true);
    expect(runtime.deps.includedChatGPT).toEqual(includedChatGPT);
    const create = providers.factories.get("chatgpt")!;
    const candidate = { kind: "subscription", providerId: "chatgpt", instanceId: "test", spendMode: "included" } as const;
    const build: AccessProviderBuild = {
      candidate, model: COST_INFO.id, wireModelId: COST_INFO.id, family: "openai",
      attribution: { candidate, wireModelId: COST_INFO.id, dataUse: "standard", resolvedModelMetadata: COST_INFO },
      providerIdentity: { name: "ChatGPT", credential: "oauth" },
      providerSessionLifetime: testProviderSessionLifetime(),
      connection: { ...connection, subscriptionCredentials: new Map([["chatgpt", [{
        instanceId: "test", credential: { type: "oauth", access: Redacted.make("fixture"), expires: Date.now() + 3_600_000 },
      }]]]) },
      projectRoot: root, availability: fakeAvailability({}).availability,
      modelsClient,
      classifySlot: () => "subscription", notify: () => {}, recordModelRefusal: () => {},
    };
    for (const spendMode of ["direct_api", "automatic", "prepaid"] as const) {
      await expect(create({ ...build, candidate: { ...candidate, spendMode } })).rejects.toThrow("included");
    }
    await expect(create({ ...build, model: "other" })).rejects.toThrow("model");
    await expect(create({ ...build, wireModelId: "other" })).rejects.toThrow("model");
    await expect(create({ ...build, connection: { ...connection, profileId: "other" } })).rejects.toThrow("profile");
    const connect = async () => {
      const adapter = await create(build);
      const staged = await adapter.stage({ attribution: build.attribution, accountOfferings: [] });
      return staged.connect();
    };
    const reviewer = await connect();
    const judge = await connect();
    await expect(collectStreamEvents(reviewer, { model: "other" })).rejects.toThrow("model");
    state.webSocketStreamEvents = null;
    const exhausted = { message: expect.stringContaining("request budget"), recovery: { kind: "none" } };
    await expect(collectStreamEvents(reviewer)).rejects.toMatchObject(exhausted);
    await expect(collectStreamEvents(reviewer)).rejects.toMatchObject(exhausted);
    await expect(collectStreamEvents(judge)).rejects.toMatchObject(exhausted);
    expect(state.invocationOrder).toEqual(["websocket"]);
  });

  it("keeps explicit account authority separate from the process HOME", async () => {
    const accountHome = realpathSync(directory("benchmark-account-"));
    const cellHome = directory("benchmark-cell-");
    const previousHome = process.env.HOME;
    process.env.HOME = cellHome;
    try {
      await using _runtime = await createBenchmarkRuntime(process.cwd(), {
        accountHome,
        composition: composition([], async (selected) => {
          expect(selected.accountHome).toBe(accountHome);
          expect(selected.userDataRoot).toBe(join(accountHome, ".flywheel"));
          expect(process.env.HOME).toBe(cellHome);
          return preparedRuntime(async () => {});
        }),
      });
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  it("acquires provider availability before dependency preparation, starts the module services before the first cell, and releases availability last", async () => {
    const order: string[] = [];
    const root = directory("benchmark-definitions-");
    const definitions = createInstalledDefinitionRegistry({
      projectRoot: root,
      accountHome: root,
      userDataRoot: join(root, ".flywheel"),
    });
    const runtime = await createBenchmarkRuntime(process.cwd(), { definitions, composition: composition(
      order,
      async (_directories, { definitions: selectedDefinitions }) => {
        expect(selectedDefinitions).toBe(definitions);
        order.push("deps-prepared");
        return preparedRuntime(async () => { order.push("generation-disposed"); }, order);
      },
    ) });

    expect(order).toEqual(["availability-acquired", "deps-prepared", "module-services-started", "module-services-settled"]);
    expect(runtime.profileId).toBe("fixture");
    expect(runtime.foregroundBashHold).toBe(foregroundBashHold);
    runtime.assertUsageAuthority(runtime.usageAuthority);
    await runtime[Symbol.asyncDispose]();
    await runtime[Symbol.asyncDispose]();
    expect(order).toEqual([
      "availability-acquired",
      "deps-prepared",
      "module-services-started",
      "module-services-settled",
      "module-services-disposed",
      "generation-disposed",
      "availability-disposed",
    ]);
  });

  it("creates foreground Bash ownership after generation validation", async () => {
    const source = await Bun.file(new URL("../../../bench/shared/runtime.ts", import.meta.url)).text();
    const registrations = [
      "await launcher.dispose()",
      "await configOwner.dispose()",
      "usagePool.closeAdmission()",
      "await residentUsage.release()",
      "await usageOwner.settled()",
      "await profileRuntime.dispose()",
      "const deps = await profileRuntime.prepare()",
      "if (stored) profileRuntime.assertGeneration(stored)",
      "const background = createBackgroundExecutionOwner",
      "const foregroundBashHold = createForegroundBashHoldController",
      "const generationResources = resources.move()",
    ];
    let previous = -1;
    for (const registration of registrations) {
      const index = source.indexOf(registration);
      expect(index, registration).toBeGreaterThan(previous);
      previous = index;
    }
  });
});

describe("benchmark process runtime disposal", () => {
  it("closes background execution, then foreground Bash, then the module services, before the generation", async () => {
    const order: string[] = [];
    const hold: ForegroundBashHoldController = {
      register: () => { throw new Error("not used"); },
      release: () => false,
      transferForReplacement: async () => {},
      awaitSettlement: async () => { order.push("foreground-settled"); },
      dispose: () => { order.push("foreground-disposed"); },
    };
    const runtime = await createBenchmarkRuntime(process.cwd(), { composition: composition(order,
      async () => ({
        ...preparedRuntime(async () => { order.push("generation-disposed"); }, order),
        background: {
          ...background,
          close: async () => { order.push("background-closed"); },
        },
        foregroundBashHold: hold,
      }),
    ) });

    await runtime[Symbol.asyncDispose]();

    expect(order).toEqual([
      "availability-acquired",
      "module-services-started",
      "module-services-settled",
      "background-closed",
      "foreground-settled",
      "foreground-disposed",
      "module-services-disposed",
      "generation-disposed",
      "availability-disposed",
    ]);
  });

  it("releases provider availability even when the prepared generation's disposal rejects", async () => {
    const order: string[] = [];
    const runtime = await createBenchmarkRuntime(process.cwd(), { composition: composition(order,
      async () => preparedRuntime(async () => {
        order.push("launcher-disposal-failed");
        throw new Error("launcher disposal failed");
      }),
    ) });

    await expect(runtime[Symbol.asyncDispose]()).rejects.toThrow("launcher disposal failed");
    // A leaked availability lease outlives the process that took it, so it is
    // released before the failure is reported.
    expect(order).toEqual(["availability-acquired", "launcher-disposal-failed", "availability-disposed"]);
  });
});