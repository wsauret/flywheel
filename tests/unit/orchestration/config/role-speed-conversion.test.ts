import { afterEach, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js";
import { asAsyncEventReadSurface } from "../../../../src/infra/substrate/store/event-store-types.js";
import { roleSlot } from "../../../../src/orchestration/config/models/role-selection.js";
import { createRuntimeConfigOwner } from "../../../../src/orchestration/config/runtime-config-owner.js";
import { ConfigStaleWriteError, configuredRoleAssignment, updateModelAssignments } from "../../../../src/orchestration/config/writer.js";
import { workflowRunReader, workflowRunWriter } from "../../../../src/orchestration/module-contract/module-catalog.js";
import { workflowsModule } from "../../../../src/orchestration/modules/workflows.js";
import { createSessionManager } from "../../../../src/orchestration/session/manager.js";
import { sessionHistoryMigrations } from "../../../../src/orchestration/workspace-state/migrations/session-history.js";
import { temporaryDirectories, testDirectories } from "../../../helpers/directories.js";
import { cleanupTmpRoot, makeDepsWithStore, makeTmpDir, publishTestWorkflow } from "../session/_session-manager-fixtures.js";
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js";

const temporaryDirectory = temporaryDirectories();
afterEach(cleanupTmpRoot);

/** The provider options in which v0.1.7 saved the speed, in both families and beside other options. */
const RELEASED_CONFIG = `[profiles.work.roles.chat]
model = "gpt-5.5" # kept
effort = "high"

[profiles.work.roles.chat.provider_options.openai]
speed = "fast"
text_verbosity = "low"

[profiles.work.roles.advisor]
model = "claude-opus-4.6"
provider_options = { anthropic = { speed = "fast" } }

[profiles.work.roles.reviewer]
model = "gpt-5.5"

[profiles.work.roles.reviewer.provider_options.openai]
service_tier = "priority"
`;

function releasedConfig(): string {
  const configPath = join(temporaryDirectory("config-role-speed-"), "flywheel.toml");
  writeFileSync(configPath, RELEASED_CONFIG);
  return configPath;
}

async function rolesOf(configPath: string) {
  const owner = await createRuntimeConfigOwner({ configPath, watch: false });
  try {
    return owner.snapshot().config.profiles.work?.roles;
  } finally {
    await owner.dispose();
  }
}

it("reads a speed that a release saved among the provider options as the role's own, and keeps every other option", async () => {
  const configPath = releasedConfig();
  const converted = {
    chat: { model: "gpt-5.5", effort: "high", speed: "fast", provider_options: { openai: { text_verbosity: "low" } } },
    advisor: { model: "claude-opus-4.6", speed: "fast" },
    // An explicit tier is a strict choice of its own, not a speed.
    reviewer: { model: "gpt-5.5", provider_options: { openai: { service_tier: "priority" } } },
  };
  const roles = await rolesOf(configPath);
  expect(roles).toMatchObject(converted);
  expect(roles?.reviewer?.speed).toBeUndefined();
  const text = readFileSync(configPath, "utf8");
  expect(text).toContain('model = "gpt-5.5" # kept');
  expect(Bun.TOML.parse(text)).toMatchObject({ profiles: { work: { roles: { chat: converted.chat } } } });
  expect(await rolesOf(configPath)).toMatchObject(converted);
});

it("an explicit standard speed written before any conversion ran wins and stays after a reload", async () => {
  const configPath = releasedConfig();
  const write = (speed: "fast" | null, expectedSpeed: "fast" | undefined) => {
    updateModelAssignments({ mutations: [{
      slot: roleSlot("chat"), patch: { speed },
      expected: { kind: "value", value: { model: "gpt-5.5", effort: "high", ...(expectedSpeed === undefined ? {} : { speed: expectedSpeed }) } },
    }] }, { configPath, authProfileId: () => "work" });
  };
  // A client that read the entry without its speed is stale.
  expect(() => write(null, undefined)).toThrow(ConfigStaleWriteError);
  write(null, "fast");
  for (const roles of [await rolesOf(configPath), await rolesOf(configPath)]) {
    expect(roles?.chat).toMatchObject({ model: "gpt-5.5", effort: "high", provider_options: { openai: { text_verbosity: "low" } } });
    expect(roles?.chat?.speed).toBeUndefined();
    expect(roles?.advisor?.speed).toBe("fast");
  }
  write("fast", undefined);
  expect((await rolesOf(configPath))?.chat).toMatchObject({ model: "gpt-5.5", effort: "high", speed: "fast" });
});

it("a role that states a speed alone keeps its entry, and clearing it removes the entry", async () => {
  const configPath = join(temporaryDirectory("config-role-speed-"), "flywheel.toml");
  writeFileSync(configPath, "");
  const write = (speed: "fast" | null, expected: ReturnType<typeof configuredRoleAssignment>) => {
    updateModelAssignments({ mutations: [{ slot: roleSlot("chat"), patch: { speed }, expected }] }, { configPath, authProfileId: () => "work" });
  };
  write("fast", { kind: "absent" });
  expect((await rolesOf(configPath))?.chat).toEqual({ speed: "fast" });
  write(null, { kind: "value", value: { model: null, effort: null, speed: "fast" } });
  expect(readFileSync(configPath, "utf8")).not.toContain("roles.chat");
});

it("converts the speed of every stored session and workflow role once, and leaves other roles as they are", async () => {
  const root = makeTmpDir();
  // A stand-in option marks where v0.1.7 wrote `speed`, so the real writers produce each record's envelope.
  const released = { model: "gpt-6-luna", effort: "low", providerOptions: { openai: { text_verbosity: "low", reasoning_summary: "auto" } } } as const;
  const plain = { model: "gpt-6-luna", effort: "high" } as const;
  const { deps, store } = makeDepsWithStore(root);
  const manager = createSessionManager(deps);
  const created = await manager.createChat({ name: "created", initialRoles: { chat: released, reviewer: plain } });
  const updated = await manager.createChat({ name: "updated", initialRoles: {} });
  await manager.updateRoleAssignment(updated, "chat", released);
  const snapshotted = await manager.createChat({ name: "snapshotted" });
  await manager.replaceRoleSnapshot(snapshotted, { chat: released }, { reviewer: released });
  const workflow = await publishTestWorkflow(manager, { initialRoles: { "workflow-agent": released, reviewer: plain } });
  const updatedWorkflow = await publishTestWorkflow(manager, { initialRoles: { reviewer: plain } });
  expect(await workflowRunWriter(deps.projectionReader, manager.commitWorkflow).update(updatedWorkflow, (run) => ({
    ...run, roleAssignments: { ...run.roleAssignments, overrides: { "workflow-agent": released } },
  }))).toBe(true);
  store.close();
  const dbFile = resolveEventStoreDbFile(projectStateDir(root));
  const db = new Database(dbFile);
  const rewritten = db.run(`update event set payload = replace(payload, '"text_verbosity":"low"', '"speed":"fast"') where payload like '%"text_verbosity":"low"%'`);
  expect(rewritten.changes).toBe(5);
  db.close();

  for (const pass of [...sessionHistoryMigrations, ...workflowsModule.workspaceMigrations]) await pass.run({ dbFile, directories: testDirectories(root) });

  const reopened = makeDepsWithStore(root);
  const reader = createSessionManager(reopened.deps);
  const converted = { model: "gpt-6-luna", effort: "low", speed: "fast", providerOptions: { openai: { reasoning_summary: "auto" } } } as const;
  const rolesOfSession = async (id: string) => (await reader.read(id))?.roleAssignments;
  expect((await rolesOfSession(created))).toEqual({ defaults: {}, overrides: { chat: converted, reviewer: plain } });
  expect((await rolesOfSession(updated))?.overrides).toEqual({ chat: converted });
  expect(await rolesOfSession(snapshotted)).toEqual({ defaults: { chat: converted }, overrides: { reviewer: converted } });
  const runs = workflowRunReader(asAsyncEventReadSurface(reopened.store));
  expect((await runs.read(workflow))?.roleAssignments).toMatchObject({ defaults: { "workflow-agent": converted, reviewer: plain } });
  expect((await runs.read(updatedWorkflow))?.roleAssignments).toEqual({ defaults: { reviewer: plain }, overrides: { "workflow-agent": converted } });
  reopened.store.close();
});
