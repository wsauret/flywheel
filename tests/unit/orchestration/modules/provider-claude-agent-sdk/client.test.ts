import { describe, expect, setSystemTime, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Exit, Redacted, Scope } from "effect";
import { answers, init, launchFakeQuery, rateLimitReport, settle, turnDone, until, type FakeQuery } from "./_bridge-harness.js";
import { localDateZone } from "../../../../../src/infra/environment/env-detection.js";
import type { LauncherScope } from "../../../../../src/infra/process-supervisor.js";
import { providerModelInfo } from "../../../../../src/infra/providers/llm/catalog/provider-model-info.js";
import { environmentFacts, createClaudeReminders } from "../../../../../src/orchestration/agent-runtime/llm/history/runtime-reminders.js";
import type { AccessProviderBuild } from "../../../../../src/orchestration/agent-runtime/llm/routing/client-factory.js";
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js";
import { processUsageReadings } from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/account-usage.js";
import { createClaudeAgentSdkClient } from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/client.js";
import type { ClaudeAgentSdkSeams } from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/cli-launch.js";
import { enginePath } from "../../../../../src/infra/providers/claude-engine.js";
import { LOGIN_ACCOUNTS_DIRECTORY } from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/names.js";
import type { QueryLaunch, QueryLauncherConfig } from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/engine/query-launcher.js";
import { fakeAvailability } from "../../agent-runtime/llm/_provider-chain-harness.js";
import { temporaryDirectories, projectFolders } from "../../../../helpers/directories.js";
import { SHELL_CAPABILITIES } from "../../../../helpers/prompt-capabilities.js";

const temporaryDirectory = temporaryDirectories();

const MODEL = "claude-sonnet-5-5";

const noLaunch: LauncherScope = {
  spawnOwned: () => Promise.reject(new Error("no launch in a unit test")),
  adoptOwned: () => Promise.reject(new Error("no adoption in a unit test")),
  open: () => noLaunch,
  close: async () => ({ settled: true }),
};

/** A build whose login lives in `configDir`. A request takes a session lock there, so a test that sends one gives a real
 *  directory. Without `lifetime` the client's scope never closes, so a test that starts a bridge passes its own. */
/** The adapter that `adapterBuild` builds, staged for a request on the build's own attribution. */
async function stageClaudeClient(adapterBuild: AccessProviderBuild, seams?: ClaudeAgentSdkSeams) {
  return (await createClaudeAgentSdkClient(adapterBuild, seams)).stage({ attribution: adapterBuild.attribution, accountOfferings: [] });
}

function build(options: { readonly launcher?: LauncherScope; readonly lifetime?: Scope.Scope; readonly spendMode?: "included" | "automatic"; readonly configDir?: string } = {}): AccessProviderBuild {
  const candidate = { kind: "subscription", providerId: "claude_agent_sdk", instanceId: "login", spendMode: options.spendMode ?? "included" } as const;
  const credential = { type: "external", configDir: options.configDir ?? "/scratch/claude-config" } as const;
  const metadata = providerModelInfo({ provider: "anthropic", id: MODEL, contextLimit: 1_000_000, outputLimit: 64_000, reasoning: true });
  return {
    notify: () => {},
    candidate, providerIdentity: { name: "Anthropic Sub", credential: "oauth" },
    model: metadata.id, wireModelId: metadata.id, family: "anthropic",
    modelsClient: { async refresh() {}, getProviderCatalog: () => [], getTokenizerIdentity: () => undefined },
    connection: {
      id: "connection", profileId: "default", authDir: "/scratch/auth", oauthPersistence: "memory-only",
      auth: { providers: new Map(), credentialLineages: {}, droppedCredentials: [] },
      subscriptionCredentials: new Map([[candidate.providerId, [{ instanceId: candidate.instanceId, identity: "person@example.com", lineageId: candidate.instanceId, credential }]]]),
    },
    classifySlot: () => "subscription", availability: fakeAvailability({}).availability, ...projectFolders("/scratch/project"),
    attribution: { candidate, wireModelId: metadata.id, dataUse: "standard", resolvedModelMetadata: metadata },
    recordModelRefusal: () => {},
    ...(options.launcher === undefined ? {} : { launcher: options.launcher }),
    providerSessionLifetime: { providerSessionKey: "conversation", scope: options.lifetime ?? Scope.makeUnsafe() },
  };
}

/** Records every launcher the client builds and every query it starts, and fails the start, so no request
 *  needs a CLI. */
function recordingLaunches() {
  const configs: QueryLauncherConfig[] = [];
  const launches: QueryLaunch[] = [];
  return {
    configs, launches,
    seams: {
      enginePath: "/scratch/bin/claude",
      cliEnvironment: { ANTHROPIC_BASE_URL: "http://127.0.0.1:1" },
      createLauncher: (config: QueryLauncherConfig) => {
        configs.push(config);
        return (launch: QueryLaunch): never => {
          launches.push(launch);
          throw new Error("no CLI in a unit test");
        };
      },
    },
  };
}

/** Reads a stream to its end and returns the error that ended it, if any. */
async function streamFailure(stream: AsyncIterable<unknown>): Promise<Error | undefined> {
  try {
    for await (const _event of stream) { /* drained */ }
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

describe("the Agent SDK bridge client", () => {
  test("connecting without the generation's launcher fails with a typed error and builds no launcher", async () => {
    const recorded = recordingLaunches();
    const staged = await stageClaudeClient(build(), recorded.seams);

    await expect(staged.connect()).rejects.toMatchObject({ _tag: "ApiError", message: expect.stringContaining("launch authority") });
    expect(recorded.configs).toEqual([]);
  });

  test("connecting runs the engine that ships with Flywheel, never a claude on the PATH, and the engine inherits this process's PATH", async () => {
    const pathBin = temporaryDirectory("claude-sdk-path-");
    writeFileSync(join(pathBin, "claude"), "#!/bin/sh\n");
    chmodSync(join(pathBin, "claude"), 0o755);
    const { enginePath: _named, ...seams } = recordingLaunches().seams;
    const configs: QueryLauncherConfig[] = [];
    const previous = process.env.PATH;
    const lifetime = Effect.runSync(Scope.make());
    process.env.PATH = `${pathBin}:${previous ?? ""}`;
    try {
      const staged = await stageClaudeClient(build({ launcher: noLaunch, lifetime }), {
        ...seams,
        createLauncher: (config) => { configs.push(config); return () => { throw new Error("no CLI in a unit test"); }; },
      });
      await staged.connect();
    } finally {
      process.env.PATH = previous;
      await Effect.runPromise(Scope.close(lifetime, Exit.void));
    }
    expect(configs.map((config) => config.enginePath)).toEqual([enginePath()]);
    // The engine reads this process's environment, PATH included, when it starts.
    expect(configs[0]?.hostEnvironment).toBe(process.env);
    // The engine's dates use the zone of Flywheel's own dates.
    expect(configs[0]?.timeZone).toBe(localDateZone());
  });

  test("connecting as an OS user that the account database does not name hands the request on, and names the cause", async () => {
    const recorded = recordingLaunches();
    const staged = await stageClaudeClient(build({ launcher: noLaunch }), {
      ...recorded.seams,
      account: () => { throw new Error("The account database has no entry for user id 1234"); },
    });

    await expect(staged.connect()).rejects.toMatchObject({ failure: { _tag: "RouteUnavailableFailure", message: expect.stringContaining("no entry for user id 1234") } });
    expect(recorded.configs).toEqual([]);
  });

  test("canonical history carries the shared reminders, and a request starts the engine on the config directory of the account's login", async () => {
    const lifetime = Effect.runSync(Scope.make());
    const recorded = recordingLaunches();
    const configDir = temporaryDirectory("claude-config-");
    const staged = await stageClaudeClient(build({ launcher: noLaunch, lifetime, configDir }), recorded.seams);
    const history: ConversationMessage[] = [{ kind: "user", origin: "human", content: "Read a." }];
    // Both sides read the local date, so a fixed clock keeps them on one day.
    setSystemTime(new Date("2026-10-07T12:00:00"));
    try {
      expect(staged.attempt.messagesToAppend?.(history, environmentFacts("/scratch/project"), SHELL_CAPABILITIES)).toEqual(createClaudeReminders(MODEL, 1_000_000)(history, environmentFacts("/scratch/project"), SHELL_CAPABILITIES));
    } finally {
      setSystemTime();
    }

    const client = await staged.connect();
    const failure = await streamFailure(client.streamWithTools({
      messages: history,
      tools: [{ name: "read", description: "Reads a file.", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
      systemPrompt: { stable: "Stable prompt.", session: "Session tail.", conversation: "" },
      reasoningEffort: "medium",
    }));
    await Effect.runPromise(Scope.close(lifetime, Exit.void));

    expect(failure?.message).toContain("no CLI in a unit test");
    expect(recorded.configs).toMatchObject([{ enginePath: "/scratch/bin/claude", configDir, launcher: noLaunch, cliEnvironment: { ANTHROPIC_BASE_URL: "http://127.0.0.1:1" } }]);
    // The CLI adds its own system prefix and tool prefix, so the query holds the canonical prompt tiers and
    // Flywheel's tool names.
    expect(recorded.launches).toMatchObject([{ systemPrompt: ["Stable prompt.", "Session tail."], tools: [{ name: "read", description: "Reads a file." }], cwd: "/scratch/project", wireModelId: MODEL, contextLimit: 1_000_000 }]);
  });

  test("a client that lives on starts each engine with the setup token that its login holds then, keeps each engine's usage under its token, and starts none after the login is gone", async () => {
    const lifetime = Effect.runSync(Scope.make());
    const home = temporaryDirectory("claude-token-home-");
    const authDir = join(home, ".flywheel", "auth", "profiles", "default");
    const configDir = join(authDir, LOGIN_ACCOUNTS_DIRECTORY, "login");
    mkdirSync(configDir, { recursive: true });
    const hold = (token: string) => { writeFileSync(join(configDir, "setup-token.json"), JSON.stringify({ version: 1, token })); };
    hold("sk-ant-oat01-made-up-1111");
    const base = build({ launcher: noLaunch, lifetime, configDir });
    const credential = { type: "external", configDir, token: Redacted.make("sk-ant-oat01-made-up-1111") } as const;
    const queries: FakeQuery[] = [];
    const tokens: (string | undefined)[] = [];
    const staged = await stageClaudeClient({
      ...base, projectRoot: temporaryDirectory("claude-token-project-"), connection: { ...base.connection, authDir, subscriptionCredentials: new Map([["claude_agent_sdk", [{ instanceId: "login", identity: "token login", lineageId: "login", credential }]]]) },
    }, {
      ...recordingLaunches().seams, account: () => ({ home, user: "tester" }), inPlaceGate: () => ({ status: () => Effect.succeed("unlisted") }),
      createLauncher: ({ engineToken }) => (launch) => {
        const { query, launched } = launchFakeQuery(launch, [], "auto");
        queries.push(query);
        tokens.push(engineToken === undefined ? undefined : Redacted.value(engineToken));
        return launched;
      },
    });
    const client = await staged.connect();
    const messages: ConversationMessage[] = [];
    const send = (text: string) => {
      messages.push({ kind: "user", origin: "human", content: text });
      return streamFailure(client.streamWithTools({ messages: [...messages], tools: [], systemPrompt: { stable: "Stable prompt.", session: "", conversation: "" } }));
    };
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const usageOf = (token: string) => processUsageReadings.latest({ configDir, accountId: "login", token: Redacted.make(token) }, Date.now())?.windows.fiveHour?.usedFraction;
    const ask = async (text: string, engines: number, beforeAnswer = () => {}) => {
      const reply = send(text);
      await until(() => queries.length === engines);
      beforeAnswer();
      queries.at(-1)?.emit(init, ...answers("Done."), rateLimitReport({ status: "allowed", resetsAt, rateLimitType: "five_hour", overageStatus: "allowed", isUsingOverage: false, unifiedWindows: { five_hour: { utilization: engines / 10, resetsAt } } }), turnDone);
      expect(await reply).toBeUndefined();
      messages.push({ kind: "assistant", content: [{ type: "text", text: "Done." }], accessProvider: "claude_agent_sdk" });
      await settle();
    };
    try {
      // The person renews the token while the first engine still answers: its report states the first token's usage.
      await ask("One.", 1, () => { hold("sk-ant-oat01-made-up-2222"); });
      expect([usageOf("sk-ant-oat01-made-up-1111"), usageOf("sk-ant-oat01-made-up-2222")]).toEqual([0.1, undefined]);
      await ask("Two.", 2);
      expect([usageOf("sk-ant-oat01-made-up-1111"), usageOf("sk-ant-oat01-made-up-2222")]).toEqual([0.1, 0.2]);
      // Disconnect deletes the token, so the request goes to the next route and never to an engine on that token.
      rmSync(join(configDir, "setup-token.json"));
      expect(await send("Three.")).toMatchObject({ failure: { _tag: "RouteUnavailableFailure", message: "The Claude login of this account was disconnected" } });
    } finally {
      await Effect.runPromise(Scope.close(lifetime, Exit.void));
    }

    expect(tokens).toEqual(["sk-ant-oat01-made-up-1111", "sk-ant-oat01-made-up-2222"]);
  });

  test("a headless run's own token, which no profile holds, starts the engine", async () => {
    const lifetime = Effect.runSync(Scope.make());
    const recorded = recordingLaunches();
    const configDir = temporaryDirectory("claude-headless-token-");
    const base = build({ launcher: noLaunch, lifetime, configDir });
    const credential = { type: "external", configDir, token: Redacted.make("sk-ant-oat01-made-up-1111") } as const;
    const staged = await stageClaudeClient({
      ...base, connection: { ...base.connection, authDir: temporaryDirectory("claude-headless-profile-"), subscriptionCredentials: new Map([["claude_agent_sdk", [{ instanceId: "login", identity: "token login", lineageId: "login", credential }]]]) },
    }, recorded.seams);
    const client = await staged.connect();
    const failure = await streamFailure(client.streamWithTools({ messages: [{ kind: "user", origin: "human", content: "One." }], tools: [], systemPrompt: { stable: "Stable prompt.", session: "", conversation: "" } }));
    await Effect.runPromise(Scope.close(lifetime, Exit.void));

    expect(failure?.message).toContain("no CLI in a unit test");
    expect(recorded.configs.map(({ engineToken }) => engineToken === undefined ? undefined : Redacted.value(engineToken))).toEqual(["sk-ant-oat01-made-up-1111"]);
  });

  test("each request on one adapter limits itself and starts its engine on the window of its own admission", async () => {
    const lifetime = Effect.runSync(Scope.make());
    const recorded = recordingLaunches();
    const adapterBuild = build({ launcher: noLaunch, lifetime, configDir: temporaryDirectory("claude-config-") });
    const adapter = await createClaudeAgentSdkClient(adapterBuild, recorded.seams);
    const extended = adapterBuild.attribution;
    const extendedMetadata = extended.resolvedModelMetadata;
    if (extendedMetadata === undefined) throw new Error("the build states the model's metadata");
    // A later publication narrows the window: the adapter that the extended admission built serves the next request.
    const standard = { ...extended, resolvedModelMetadata: { ...extendedMetadata, contextLimit: 200_000 } };
    const served: number[] = [];
    for (const attribution of [standard, extended]) {
      const staged = await adapter.stage({ attribution, accountOfferings: [] });
      served.push(staged.attempt.contextLimit);
      const client = await staged.connect();
      await streamFailure(client.streamWithTools({ messages: [{ kind: "user", origin: "human", content: "Read a." }], tools: [], systemPrompt: { stable: "Stable prompt.", session: "", conversation: "" } }));
    }
    await Effect.runPromise(Scope.close(lifetime, Exit.void));

    expect(served).toEqual([200_000, 1_000_000]);
    expect(recorded.launches.map(({ contextLimit }) => contextLimit)).toEqual([200_000, 1_000_000]);
  });

  test.each([
    ["a token login, whose config names no account, keeps serving after its first included response", true, []],
    ["a login whose config names no account stops at its first response, because nothing confirms included usage", false, ["raise"]],
  ])("%s", async (_name, tokenLogin, notices) => {
    const lifetime = Effect.runSync(Scope.make());
    const configDir = temporaryDirectory("claude-token-config-");
    const raised: string[] = [];
    const queries: FakeQuery[] = [];
    const base = build({ launcher: noLaunch, lifetime, configDir });
    const credential = { type: "external", configDir, ...(tokenLogin ? { token: Redacted.make("token-login") } : {}) } as const;
    const staged = await stageClaudeClient({
      ...base, notify: (notice) => { raised.push(notice.type); },
      connection: { ...base.connection, subscriptionCredentials: new Map([["claude_agent_sdk", [{ instanceId: "login", identity: "token login", lineageId: "login", credential }]]]) },
    }, {
      ...recordingLaunches().seams, inPlaceGate: () => ({ status: () => Effect.succeed("unlisted") }),
      createLauncher: () => (launch) => { const { query, launched } = launchFakeQuery(launch, [], "auto"); queries.push(query); return launched; },
    });
    const client = await staged.connect();
    const reply = (async () => { for await (const _event of client.streamWithTools({ messages: [{ kind: "user", origin: "human", content: "Read a." }], tools: [], systemPrompt: { stable: "Stable prompt.", session: "", conversation: "" } })) { /* drained */ } })();
    await until(() => queries.length === 1);
    queries[0]?.emit(init, ...answers("Done."), turnDone);
    await reply;
    await settle();
    await Effect.runPromise(Scope.close(lifetime, Exit.void));

    expect(raised).toEqual(notices);
  });

  test("a tool name the model invents under the MCP prefix returns to Flywheel's name space", async () => {
    const { toolPresentation } = (await stageClaudeClient(build(), recordingLaunches().seams)).attempt;
    expect(toolPresentation.canonicalName?.(toolPresentation.wireName?.("note_append") ?? "")).toBe("note_append");
    expect(toolPresentation.canonicalName?.("mcp__runtime__note_edit_placeholder")).toBe("note_edit_placeholder");
    expect(toolPresentation.canonicalName?.("mcp__runtime__mcp__runtime__ask_user")).toBe("ask_user");
  });

  test("rebuilt and paid clients of one conversation have distinct CLI sessions and the original client reuses its session", async () => {
    // A rebuilt client and a learning review share the conversation's key. Their CLIs run side by side, so a
    // shared session id would let one rotation transcript overwrite or delete the other's.
    const lifetime = Effect.runSync(Scope.make());
    const recorded = recordingLaunches();
    const configDir = temporaryDirectory("claude-config-");
    const first = await (await stageClaudeClient(build({ launcher: noLaunch, lifetime, configDir }), recorded.seams)).connect();
    const second = await (await stageClaudeClient(build({ launcher: noLaunch, lifetime, configDir }), recorded.seams)).connect();
    const paid = await (await stageClaudeClient(build({ launcher: noLaunch, lifetime, spendMode: "automatic", configDir }), recorded.seams)).connect();
    const request = { messages: [{ kind: "user", origin: "human", content: "Read a." }] satisfies ConversationMessage[], tools: [], systemPrompt: { stable: "Stable prompt.", session: "", conversation: "" } };

    const failures = [await streamFailure(first.streamWithTools(request)), await streamFailure(second.streamWithTools(request)), await streamFailure(paid.streamWithTools(request)), await streamFailure(first.streamWithTools(request))];
    await Effect.runPromise(Scope.close(lifetime, Exit.void));

    expect(failures.map((failure) => failure?.message)).toEqual(Array.from({ length: 4 }, () => expect.stringContaining("no CLI in a unit test")));
    const [firstId, secondId, paidId, firstAgain] = recorded.launches.map(({ session }) => session.id);
    expect(recorded.launches).toHaveLength(4);
    expect(new Set([firstId, secondId, paidId]).size).toBe(3);
    expect(firstAgain).toBe(firstId);
  });
});
