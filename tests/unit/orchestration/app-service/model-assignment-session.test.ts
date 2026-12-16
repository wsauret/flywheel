import { describe, expect, test } from "bun:test"
import { asAsyncEventReadSurface } from "../../../../src/infra/substrate/store/event-store-types.js"
import { authDir } from "../../../../src/infra/platform/files/paths.js"
import { createRuntimeModelAssignmentService } from "../../../../src/orchestration/app-service/auth/models/model-assignment-service.js"
import { CONFIG_DEFAULTS, installedConfigSchema } from "../../../../src/orchestration/config/schema/schema.js"
import { parseSchema } from "../../../helpers/schema-assertions.js"
import { roleSlot } from "../../../../src/orchestration/config/models/role-selection.js"
import type { RoleAssignments } from "../../../../src/orchestration/session/metadata/schemas.js"
import { composeFirstPartyModules } from "../../../../src/orchestration/module-contract/module-composition.js"
import { inMemoryEventReader } from "../../../helpers/in-memory-event-reader.js"
import { refusingEventWriter } from "../../../helpers/event-writer-doubles.js"
import { testDirectories } from "../../../helpers/directories.js"
import { chatEntry } from "./app-service-doubles.js"
import { availabilityOwner, managerDouble, type ManagerDouble } from "./model-assignment-service-fixtures.js"
import { fakeModelsClient } from "../../../helpers/model-tier-fixtures.js"

const DEFAULT_ROLES = {
  chat: { model: "gpt-5.5", effort: "medium", provider: "openai_api" },
  "workflow-agent": { model: "gpt-5.5", effort: "high", provider: "openai_api" },
} satisfies RoleAssignments

const FULL_AVAILABILITY = await availabilityOwner(["workflows", "skills", "subagents", "learning", "background-commands"])
const EVENT_WRITER = refusingEventWriter()

function modelAssignmentService(manager: ManagerDouble, defaults: RoleAssignments = DEFAULT_ROLES, availability = FULL_AVAILABILITY) {
  return createRuntimeModelAssignmentService({
    roleCaptureStore: manager,
    sessionStore: { get: (id: string) => id === "chat-new" ? chatEntry({ conversationId: "conv-new", description: "New Chat", outputBlocks: () => [] }) : undefined },
    projectRoot: "/scratch/flywheel-models-test",
    eventStore: asAsyncEventReadSurface(inMemoryEventReader([])),
    eventWriter: EVENT_WRITER,
    availability,
    moduleSelection: () => composeFirstPartyModules(),
    config: () => parseSchema(installedConfigSchema(), { profiles: { default: { roles: Object.fromEntries(Object.entries(defaults).map(([role, value]) => [role, { model: value.model, effort: value.effort }])) } } }),
    refreshConfig: async () => CONFIG_DEFAULTS,
    materializeDefaults: async () => defaults,
    configDepsForScope: () => ({
      userDataRoot: testDirectories("/scratch/flywheel-models-test").userDataRoot,
      authDirectory: () => authDir(testDirectories("/scratch/flywheel-models-test").userDataRoot, "default"),
      resolveKey: async () => undefined,
      moduleSelection: () => composeFirstPartyModules(),
      authProfileId: () => "default",
      availableModels: new Map([["openai", new Set(["gpt-5.5", "gpt-5-mini"])]]),
      modelInfos: fakeModelsClient.modelInfos,
      config: CONFIG_DEFAULTS,
      providerModelEligibility: () => new Map(),
    }),
  })
}

describe("RuntimeModelAssignmentService", () => {
  test("re-reads an equivalent durable chat after a duplicate materialization race", async () => {
    const manager = managerDouble()
    manager.failNextCreateAfterWrite()
    const rows = await modelAssignmentService(manager).loadAssignments({ scope: { kind: "session", sessionId: "chat-new" }, slots: [roleSlot("chat")] })
    expect(manager.created()).toHaveLength(1)
    expect(rows[0]).toMatchObject({ model: "gpt-5.5", effort: "medium" })
  })

  test("session-scoped save on a transient chat writes the materialized snapshot", async () => {
    const manager = managerDouble()
    const result = await modelAssignmentService(manager).saveEffort({ scope: { kind: "session", sessionId: "chat-new" }, slot: roleSlot("chat"), model: "gpt-5-mini", effort: "low", expected: { kind: "absent" } })
    expect(result).toEqual({ label: "Chat" })
    expect((await manager.read("chat-new"))?.roleAssignments?.overrides.chat).toEqual({ model: "gpt-5-mini", effort: "low" })
  })

  test("reads an existing chat and file brief snapshot and updates the chat override in place", async () => {
    const manager = managerDouble()
    manager.seed("chat-new", { ...DEFAULT_ROLES, chat: { model: "gpt-5-mini", effort: "low" }, "brief.myflow.review": { model: "gpt-5-mini", effort: "high" } })
    const service = modelAssignmentService(manager)
    const scope = { kind: "session", sessionId: "chat-new" } as const
    const rows = await service.loadAssignments({ scope, slots: [roleSlot("chat"), roleSlot("explorer"), roleSlot("brief.myflow.review")] })
    expect(rows.map((row) => row.slot.roleId)).toEqual(["chat", "explorer", "brief.myflow.review"])
    expect(manager.created()).toHaveLength(0)
    expect(rows[0]).toMatchObject({ model: "gpt-5-mini", effort: "low" })
    expect(rows[2]).toMatchObject({ model: "gpt-5-mini", effort: "high" })

    await service.saveEffort({ scope, slot: roleSlot("chat"), model: "gpt-5.5", effort: "high", expected: { kind: "absent" } })
    expect((await manager.read("chat-new"))?.roleAssignments?.overrides.chat).toEqual({ model: "gpt-5.5", effort: "high" })
  })

  test("materializes a transient chat and lists its file brief seats but not disabled persona roles", async () => {
    const manager = managerDouble()
    const service = modelAssignmentService(manager, DEFAULT_ROLES, await availabilityOwner(["skills"]))
    const rows = await service.loadAssignments({ scope: { kind: "session", sessionId: "chat-new" }, slots: [roleSlot("chat"), roleSlot("explorer"), roleSlot("brief.plan-flow.plan"), roleSlot("brief.plan-flow.plan.persona.explorer")] })
    expect(manager.created()).toEqual([{ id: "chat-new", conversationId: "conv-new", name: "New Chat", initialState: "active", initialRoles: {} }])
    expect(rows.map((row) => row.slot.roleId)).toEqual(["chat", "brief.plan-flow.plan"])
    expect(rows[0]).toMatchObject({ label: "Chat", model: "gpt-5.5", effort: "medium" })
  })

  test("a reset answers only for the slots the selection still assigns", async () => {
    const service = modelAssignmentService(managerDouble(), DEFAULT_ROLES, await availabilityOwner(["skills"]))
    const result = await service.resetDefaults({ scope: { kind: "session", sessionId: "chat-new" }, slots: [roleSlot("chat"), roleSlot("explorer")], expected: {} })
    expect(result.rows.map((row) => row.slot.roleId)).toEqual(["chat"])
  })
})
