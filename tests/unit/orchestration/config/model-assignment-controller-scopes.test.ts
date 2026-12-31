import { afterEach, describe, expect, it } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createModelAssignmentController, createSessionModelAssignmentController } from "../../../../src/orchestration/config/models/model-assignment-controller.js"
import { ConfigStaleWriteError } from "../../../../src/orchestration/config/writer.js"
import type { ModelPickerConfigDeps } from "../../../../src/orchestration/config/models/model-assignment-types.js"
import { createSessionManager, type SessionManager } from "../../../../src/orchestration/session/manager.js"
import { composeFirstPartyModules } from "../../../../src/orchestration/module-contract/module-composition.js"
import { installedConfigSchema, type FlywheelConfig } from "../../../../src/orchestration/config/schema/schema.js"
import { parseSchema } from "../../../helpers/schema-assertions.js"
import { roleSlot, type AgentPersonaRoles } from "../../../../src/orchestration/config/models/role-selection.js"
import { cleanupTmpRoot, makeDepsWithStore, makeTmpDir, publishTestSubagent, publishTestWorkflow, startTestWorkflowMember } from "../session/_session-manager-fixtures.js"
import { createRoleAssignmentReader } from "../../../../src/orchestration/app-service/auth/models/role-assignment-projection.js"
import type { AgentPersonas } from "../../../../src/orchestration/session/metadata/frontend-attempts.js"
import { sessionServingSelection } from "../../../../src/protocol/auth/role-protocol-types.js"
import { roleCapture } from "../../../helpers/role-capture.js"
import { modelInfo, makeModelsClient } from "../../../helpers/model-tier-fixtures.js"
import { testAuthContext } from "../../../helpers/auth-context.js"
import type { LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types.js"
import { workflowRunReader } from "../../../../src/orchestration/module-contract/module-catalog.js"
import { asAsyncEventReadSurface } from "../../../../src/infra/substrate/store/event-store-types.js"
import type { RoleAssignmentSnapshot } from "../../../../src/orchestration/session/metadata/schemas.js"

const models = ["gpt-6.3-astra", "gpt-6.1-sol", "gpt-6-astra", "gpt-6-luna", "claude-opus-5.5"]
const metadata = makeModelsClient(Object.fromEntries(models.map((model) => [model, modelInfo(model.startsWith("claude") ? "anthropic" : "openai", model, "fixture", 2, 8, "2026-10-01")])))
const ABSENT = { kind: "absent" } as const
const stores: LocalSqliteEventStore[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close(); cleanupTmpRoot() })

function setup() {
  const root = makeTmpDir()
  const { deps, store } = makeDepsWithStore(root)
  stores.push(store)
  const configPath = join(root, "flywheel.toml")
  writeFileSync(configPath, "")
  return { manager: createSessionManager(deps), store, configPath, root }
}

async function publishMember(manager: SessionManager, store: LocalSqliteEventStore, opts: Parameters<typeof publishTestWorkflow>[1]) {
  const workflowId = await publishTestWorkflow(manager, opts)
  const id = await startTestWorkflowMember(manager, store, workflowId)
  const run = await workflowRunReader(asAsyncEventReadSurface(store)).read(workflowId)
  if (!run) throw new Error("Expected workflow run")
  return { id, inheritedRoles: run.roleAssignments }
}

function controller(manager: SessionManager, sessionId: string | undefined, configPath: string, profileRoles: FlywheelConfig["profiles"][string]["roles"] = {}, available = models, catalog: Pick<ModelPickerConfigDeps, "modelInfos" | "selectedModelRoutes"> = {}, inheritedRoles?: RoleAssignmentSnapshot, personas: AgentPersonaRoles = new Map()) {
  let config = parseSchema(installedConfigSchema(), { profiles: { default: { roles: profileRoles } } })
  const configDeps: ModelPickerConfigDeps & { authProfileId: () => string } = {
    configPath, userDataRoot: makeTmpDir(), authDirectory: () => "/scratch/auth", authProfileId: () => "default",
    resolveKey: async () => undefined, moduleSelection: () => composeFirstPartyModules(),
    auth: testAuthContext({ apiKeys: { openai_api: "key", anthropic_api: "key" } }),
    get config() { return config },
    availableModels: new Map([["openai", new Set(available.filter((model) => !model.startsWith("claude")))], ["anthropic", new Set(available.filter((model) => model.startsWith("claude")))]]), modelInfos: metadata.modelInfos, modelsClient: metadata,
    providerModelEligibility: () => new Map(available.map((model) => [model, { explicitlyEnabled: true, transport: model.startsWith("claude") ? "anthropic-messages" as const : "openai-responses" as const }])),
    ...catalog,
  }
  const deps = {
    configDeps,
    afterGlobalConfigWrite: async () => {
      config = parseSchema(installedConfigSchema(), Bun.TOML.parse(readFileSync(configPath, "utf8")))
      return config
    },
  }
  const session = () => createSessionModelAssignmentController({
    ...deps, scope: inheritedRoles ? { kind: "workflow-agent", sessionId: sessionId ?? "", roleCaptureStore: manager, inheritedRoles, personas } : { kind: "session", sessionId: sessionId ?? "", roleCaptureStore: manager },
  })
  return {
    ...sessionId === undefined ? createModelAssignmentController({ ...deps, scope: { kind: "defaults" } }) : session(),
    toggleSpeed: (seat: ReturnType<typeof roleSlot>) => session().toggleSpeed(seat),
  }
}

describe("session assignment settings", () => {
  it("keeps authored Adaptive across route changes and offers it only for the verified wire pair", async () => {
    const { manager, configPath } = setup()
    const model = "gpt-6.3-astra"
    const route = { providerId: "chatgpt", wireModelId: model, providerHint: "openai", dataUse: "standard" as const, providers: [] }
    const selectedModelRoutes = new Map([[model, route]])
    const api = controller(manager, undefined, configPath, {}, [model], { selectedModelRoutes })
    const seat = roleSlot("workflow-agent")
    expect((await api.listEffortOptions(seat, model)).at(-1)).toMatchObject({ effort: "adaptive", label: "adaptive", current: false })
    await api.saveEffort(seat, model, "adaptive", ABSENT)
    const expected = { kind: "value", value: { model, effort: "adaptive" } }
    expect((await api.loadAssignments([seat]))[0]).toMatchObject({ effort: "adaptive", configured: expected })
    for (const fallback of [{ providerId: "openai_api" }, { wireModelId: `${model}-unverified` }]) {
      selectedModelRoutes.set(model, { ...route, ...fallback })
      expect((await api.listModelOptions(seat))[0]).toMatchObject({ effort: "high", efforts: ["low", "medium", "high"] })
      expect((await api.loadAssignments([seat]))[0]).toMatchObject({ effort: "high", configured: expected })
    }
    selectedModelRoutes.set(model, route)
    const brief = roleSlot("brief.plan")
    expect(await api.listModelOptions(brief)).toContainEqual(expect.objectContaining({ inherit: true, effort: "adaptive" }))
    expect(await api.listEffortOptions(brief, null)).toContainEqual(expect.objectContaining({ effort: "adaptive", current: true }))
  })

  it("keeps the saved effort through a model that takes none, names none for it, and uses it again on the next model", async () => {
    const { manager, configPath } = setup()
    const info = (id: string, overrides: Parameters<typeof modelInfo>[6]) => modelInfo("openai", id, "fixture", 2, 8, "2026-10-01", overrides)
    const infos = new Map([["plain", info("plain", { reasoning: false })], ["thinker", info("thinker", { reasoningEfforts: ["low", "high", "xhigh"] })]])
    const api = controller(manager, undefined, configPath, { chat: { model: "thinker", effort: "xhigh" } }, [...infos.keys()], {
      modelInfos: infos,
      selectedModelRoutes: new Map([...infos].map(([id, described]) => [id, { wireModelId: id, providerHint: "openai", dataUse: "standard" as const, providers: [], metadata: described }])),
    })
    const seat = roleSlot("chat")
    writeFileSync(configPath, '[profiles.default.roles.chat]\nmodel = "thinker"\neffort = "xhigh"\n')
    const option = async (model: string) => (await api.listModelOptions(seat)).find((row) => row.model === model)

    const plain = await option("plain")
    expect(plain).toMatchObject({ selectable: true, efforts: [], effort: "xhigh" })
    expect(await api.listEffortOptions(seat, "plain")).toEqual([])
    await api.saveEffort(seat, "plain", plain!.effort, { kind: "value", value: { model: "thinker", effort: "xhigh" } })

    const [row] = await api.loadAssignments([seat])
    expect(row).toMatchObject({ model: "plain", configured: { kind: "value", value: { model: "plain", effort: "xhigh" } } })
    expect(row).not.toHaveProperty("effort")
    expect(await option("thinker")).toMatchObject({ efforts: ["low", "high", "xhigh"], effort: "xhigh" })
    expect((await api.listEffortOptions(seat, "thinker")).find(({ current }) => current)?.effort).toBe("xhigh")
  })

  it("refuses per-brief defaults without changing the profile", async () => {
    const { manager, configPath } = setup()
    const api = controller(manager, undefined, configPath)
    for (const roleId of ["brief.plan", "brief.plan.at.worker"]) {
      await expect(api.saveEffort(roleSlot(roleId), "gpt-6-luna", "low", ABSENT)).rejects.toThrow("Per-brief defaults are retired. Set the Workflow Agent default, or set this agent's model in its workflow.")
    }
    expect(readFileSync(configPath, "utf8")).toBe("")
  })

  it("saves one explicit pair without copying defaults or changing another session", async () => {
    const { manager, store, configPath } = setup()
    const first = await manager.createChat({ name: "first" })
    const second = await manager.createChat({ name: "second", initialRoles: { chat: { model: "gpt-6.1-sol", effort: "medium" } } })
    const before = (await manager.read(second))?.roleAssignments
    await controller(manager, first, configPath).saveEffort(roleSlot("chat"), "gpt-6-luna", "low", ABSENT)
    expect((await manager.read(first))?.roleAssignments).toEqual({ defaults: {}, overrides: { chat: { model: "gpt-6-luna", effort: "low" } } })
    expect((await manager.read(second))?.roleAssignments).toEqual(before)
    expect(store.read({ aggregateId: `session:${first}`, types: ["session.roles.updated"] })).toHaveLength(1)
    expect(readFileSync(configPath, "utf8")).toBe("")
  })

  it("keeps picker effort suggestions owned by each role when another role changes", async () => {
    const { manager, configPath } = setup()
    const id = await manager.createChat({ name: "efforts" })
    const api = controller(manager, id, configPath)
    await api.saveEffort(roleSlot("explorer"), "gpt-6-luna", "medium", ABSENT)
    expect((await api.loadAssignments([roleSlot("explorer")]))[0]?.effort).toBe("medium")
    expect((await api.listModelOptions(roleSlot("title-generation"))).find((row) => row.model === "gpt-6-luna")?.effort).toBe("low")
    expect((await api.listModelOptions(roleSlot("chat"))).find((row) => row.model === "gpt-6-luna")?.effort).toBe("medium")
    expect(readFileSync(configPath, "utf8")).toBe("")
  })

  it("projects current profile policy without writing generated defaults", async () => {
    const { manager, configPath } = setup()
    const id = await manager.createChat({ name: "live" })
    expect((await controller(manager, id, configPath, { chat: { model: "gpt-6-astra", effort: "high" } }).loadAssignments([roleSlot("chat")]))[0]).toMatchObject({ model: "gpt-6-astra", effort: "high" })
    expect((await controller(manager, id, configPath, { chat: { model: "gpt-6-luna", effort: "low" } }).loadAssignments([roleSlot("chat")]))[0]).toMatchObject({ model: "gpt-6-luna", effort: "low" })
    expect((await manager.read(id))?.roleAssignments).toEqual({ defaults: {}, overrides: {} })
    const previous = process.env.FLYWHEEL_CHAT_MODEL
    process.env.FLYWHEEL_CHAT_MODEL = "gpt-6-luna"
    try {
      const api = controller(manager, id, configPath, { chat: { model: "gpt-6-astra", effort: "high" } })
      expect((await api.loadAssignments([roleSlot("chat")]))[0]).toMatchObject({ model: "gpt-6-luna", effort: "high" })
      await api.saveEffort(roleSlot("chat"), "gpt-6-astra", "medium", ABSENT)
      expect((await api.loadAssignments([roleSlot("chat")]))[0]).toMatchObject({ model: "gpt-6-astra", effort: "medium" })
    } finally {
      if (previous === undefined) delete process.env.FLYWHEEL_CHAT_MODEL
      else process.env.FLYWHEEL_CHAT_MODEL = previous
    }
  })

  it("keeps provider options for an effort edit and gives no warning when a seat changes model family", async () => {
    const { manager, configPath } = setup()
    const id = await manager.createChat({ name: "options", initialRoles: { chat: {
      model: "gpt-6.1-sol", effort: "medium", providerOptions: { openai: { text_verbosity: "low" } },
    } } })
    const api = controller(manager, id, configPath)
    expect(await api.saveEffort(roleSlot("chat"), "gpt-6.1-sol", "high", ABSENT)).toEqual({ label: "Main agent" })
    expect((await manager.read(id))?.roleAssignments?.overrides.chat?.providerOptions).toEqual({ openai: { text_verbosity: "low" } })
    expect(await api.saveEffort(roleSlot("chat"), "claude-opus-5.5", "high", ABSENT)).toEqual({ label: "Main agent" })
    expect((await manager.read(id))?.roleAssignments?.overrides.chat?.providerOptions).toBeUndefined()
    expect(await api.saveEffort(roleSlot("workflow-agent"), "claude-opus-5.5", "high", ABSENT)).toEqual({ label: "Workflow" })
    await expect(api.saveEffort(roleSlot("chat"), null, null, ABSENT)).rejects.toThrow("cannot inherit")
  })

  it("clears a session pair on reset and follows profile policy without changing TOML", async () => {
    const { manager, configPath } = setup()
    const id = await manager.createChat({ name: "reset", initialRoles: { chat: { model: "gpt-6-luna", effort: "low" } } })
    const before = readFileSync(configPath)
    const rows = await controller(manager, id, configPath, { chat: { model: "gpt-6-astra", effort: "high" } }).resetDefaults([roleSlot("chat")], () => true, {})
    expect(rows[0]).toMatchObject({ model: "gpt-6-astra", effort: "high" })
    expect((await manager.read(id))?.roleAssignments).toEqual({ defaults: {}, overrides: {} })
    expect(readFileSync(configPath).equals(before)).toBe(true)
  })

  // A default model that cannot serve stays the seat, so its agent waits for it (PI-MODEL-087).
  it("restores the default effort over an unreachable workflow model after reset", async () => {
    const model = "lost-model"
    const { manager, store, configPath } = setup()
    const authored = { "brief.plan.at.worker.effort": { effort: "low" } }
    const { id, inheritedRoles } = await publishMember(manager, store, { name: "default-effort", workflowDefinitionId: "plan", initialRoles: authored })
    const seat = roleSlot("brief.plan.at.worker")
    const api = controller(manager, id, configPath, { "workflow-agent": { model, effort: "high" } }, models, {}, inheritedRoles)
    expect((await api.loadAssignments([seat]))[0]).toMatchObject({ model, effort: "low" })
    expect((await api.listModelOptions(seat)).find((row) => row.current)).toBeUndefined()
    await api.saveEffort(seat, "gpt-6-luna", "high", ABSENT)
    expect(readFileSync(configPath, "utf8")).toBe("")
    expect((await manager.read(id))?.roleAssignments).toEqual({ defaults: {}, overrides: { "brief.plan.at.worker": { model: "gpt-6-luna", effort: "high" } } })
    expect((await api.loadAssignments([seat]))[0]).toMatchObject({ model: "gpt-6-luna", effort: "high" })
    await api.resetDefaults([seat], () => true, {})
    expect((await api.loadAssignments([seat]))[0]).toMatchObject({ model, effort: "low" })
    expect((await manager.read(id))?.roleAssignments).toEqual({ defaults: {}, overrides: {} })
  })

  it("keeps a running record's setting local to that record and session", async () => {
    const { manager, store, configPath } = setup()
    const { id, inheritedRoles } = await publishMember(manager, store, { name: "dynamic", workflowDefinitionId: "plan" })
    const seat = roleSlot("brief.plan.at.worker")
    const other = roleSlot("brief.plan.at.other")
    const api = controller(manager, id, configPath, { "brief.plan": { model: "gpt-6-astra", effort: "high" } }, models, {}, inheritedRoles)
    expect((await api.loadAssignments([seat]))[0]).toMatchObject({ model: "gpt-6.3-astra", effort: "medium" })
    await api.saveEffort(seat, "gpt-6-luna", "low", ABSENT)
    expect(await api.loadAssignments([seat, other])).toMatchObject([
      { model: "gpt-6-luna", effort: "low" },
      { model: "gpt-6.3-astra", effort: "medium" },
    ])
    expect((await manager.read(id))?.roleAssignments).toEqual({ defaults: {}, overrides: { "brief.plan.at.worker": { model: "gpt-6-luna", effort: "low" } } })
    expect(readFileSync(configPath, "utf8")).toBe("")
    await api.saveEffort(seat, null, null, ABSENT)
    expect((await api.loadAssignments([seat]))[0]).toMatchObject({ model: "gpt-6.3-astra", effort: "medium" })
  })

  it("offers a model that cannot take the workflow's default effort at an effort it supports", async () => {
    const { manager, store, configPath } = setup()
    const authored = { "brief.plan.at.worker.effort": { effort: "high" } }
    const { id, inheritedRoles } = await publishMember(manager, store, { name: "default-effort", workflowDefinitionId: "plan", initialRoles: authored })
    const low = modelInfo("openai", "custom-low", "fixture", 2, 8, "2026-10-01", { reasoningEfforts: ["low"] })
    const api = controller(manager, id, configPath, {}, [...models, "custom-low"], {
      modelInfos: new Map([...metadata.modelInfos, ["custom-low", low]]),
      selectedModelRoutes: new Map([["custom-low", { wireModelId: "custom-low", providerHint: "openai", dataUse: "standard", providers: [], metadata: low }]]),
    }, inheritedRoles)
    const seat = roleSlot("brief.plan.at.worker")
    const options = await api.listModelOptions(seat)
    expect(options.find((row) => row.current)?.effort).toBe("high")
    const offered = options.find((row) => row.model === "custom-low")
    expect(offered).toMatchObject({ selectable: true, effort: "low", efforts: ["low"] })
    expect(await api.listEffortOptions(seat, "custom-low")).toContainEqual(expect.objectContaining({ selectable: true, effort: "low" }))
    await api.saveEffort(seat, "custom-low", "low", ABSENT)
    expect((await manager.read(id))?.roleAssignments).toEqual({ defaults: {}, overrides: { "brief.plan.at.worker": { model: "custom-low", effort: "low" } } })
    expect((await api.loadAssignments([seat]))[0]).toMatchObject({ model: "custom-low", effort: "low" })
    // The person's pair now serves whole, so its effort is the suggestion.
    expect((await api.listModelOptions(seat)).find((row) => row.model === "gpt-6.1-sol")).toMatchObject({ selectable: true, effort: "low" })
    await api.saveEffort(seat, "gpt-6.1-sol", "high", ABSENT)
    expect((await api.loadAssignments([seat]))[0]).toMatchObject({ model: "gpt-6.1-sol", effort: "high" })
    expect(readFileSync(configPath, "utf8")).toBe("")
  })

  it("uses an explicit reviewer subtype until that setting is removed", async () => {
    const { manager, configPath } = setup()
    const id = await manager.createChat({ name: "review", initialRoles: { reviewer: { model: "gpt-6-astra", effort: "high" } } })
    const api = controller(manager, id, configPath)
    const seats = [roleSlot("reviewer"), roleSlot("reviewer-design"), roleSlot("reviewer-security")]
    await api.saveEffort(roleSlot("reviewer-design"), "gpt-6-luna", "low", ABSENT)
    expect(await api.loadAssignments(seats)).toMatchObject([
      { model: "gpt-6-astra", matchesInheritedPair: false },
      { model: "gpt-6-luna", effort: "low", matchesInheritedPair: false },
      { model: "gpt-6-astra", matchesInheritedPair: true },
    ])
    await api.saveEffort(roleSlot("reviewer-design"), null, null, ABSENT)
    expect((await api.loadAssignments([roleSlot("reviewer-design")]))[0]).toMatchObject({ model: "gpt-6-astra", effort: "high", matchesInheritedPair: true })
  })

  it.each([
    ["model", "gpt-6-astra"], ["both", "lost-model"],
  ] as const)("offers every model and effort over a workflow's default %s of %s, and an inherit returns to the default", async (fields, model) => {
    const { manager, store, configPath } = setup()
    const authored = { [fields === "both" ? "brief.plan.at.worker" : "brief.plan.at.worker.model"]: {
      model, ...(fields === "both" ? { effort: "high" } : {}),
    } }
    const { id, inheritedRoles } = await publishMember(manager, store, { name: "default-model", workflowDefinitionId: "plan", initialRoles: authored })
    const seat = roleSlot("brief.plan.at.worker")
    const api = controller(manager, id, configPath, {}, models, {}, inheritedRoles)
    const reading = createRoleAssignmentReader({
      readSession: (sessionId) => manager.read(sessionId),
      inheritedRoles: async () => inheritedRoles,
      capture: async () => roleCapture(models, {}),
      personas: async () => new Map(),
      childRole: async () => undefined,
      workflowSeat: async () => ({ briefId: "plan", definitionId: "worker" }),
      userDataRoot: "/scratch",
    })
    const serving = async () => sessionServingSelection(await reading(id) ?? undefined)
    // A default pair whose model is unreachable stays the seat, and no offered row is current (PI-MODEL-087).
    const authoredPair = { model, effort: fields === "both" ? "high" : "medium" }
    const options = await api.listModelOptions(seat)
    expect(options.filter((row) => row.model !== null).map((row) => row.model).toSorted()).toEqual(models.toSorted())
    expect(options.every((row) => row.selectable && row.reason === undefined)).toBe(true)
    if (model === "lost-model") expect(options.find((row) => row.current)).toBeUndefined()
    else expect(options.find((row) => row.current)).toMatchObject(authoredPair)
    const efforts = await api.listEffortOptions(seat, "gpt-6-luna")
    expect(efforts).toContainEqual(expect.objectContaining({ effort: "low", selectable: true }))
    expect(efforts.every((row) => row.selectable)).toBe(true)
    expect(await serving()).toEqual(authoredPair)
    await api.saveEffort(seat, "gpt-6-luna", "low", ABSENT)
    expect((await manager.read(id))?.roleAssignments).toEqual({ defaults: {}, overrides: { "brief.plan.at.worker": { model: "gpt-6-luna", effort: "low" } } })
    expect(await serving()).toEqual({ model: "gpt-6-luna", effort: "low" })
    expect((await api.listModelOptions(seat)).find((row) => row.current)).toMatchObject({ model: "gpt-6-luna", effort: "low" })
    await api.saveEffort(seat, null, null, ABSENT)
    expect((await manager.read(id))?.roleAssignments).toEqual({ defaults: {}, overrides: {} })
    expect(await serving()).toEqual(authoredPair)
    expect((await api.loadAssignments([seat]))[0]).toMatchObject(authoredPair)
    expect(readFileSync(configPath, "utf8")).toBe("")
  })

  it.each(["persona child", "persona workflow agent"] as const)("a %s's picker marks the serving selection that its viewer shows, before and after a viewer edit", async (kind) => {
    const { manager, store, configPath, root } = setup()
    const profile = { chat: { model: "gpt-6-astra", effort: "high" }, "workflow-agent": { model: "gpt-6-astra", effort: "high" }, explorer: { model: "gpt-6-luna", effort: "low" } } as const
    const personas: AgentPersonas = new Map([["worker", { id: "explorer", roles: ["explorer"] }]])
    const member = kind === "persona workflow agent" ? await publishMember(manager, store, { name: "personas", workflowDefinitionId: "plan" }) : undefined
    const id = member?.id ?? await publishTestSubagent(manager, root, "child", await manager.createChat({ name: "parent" }))
    const reading = createRoleAssignmentReader({
      readSession: (sessionId) => manager.read(sessionId),
      inheritedRoles: async () => member?.inheritedRoles ?? { defaults: {}, overrides: {} },
      capture: async () => roleCapture(models, profile),
      personas: async () => personas,
      childRole: async () => ({ roleId: "explorer" }),
      workflowSeat: async () => ({ briefId: "plan", definitionId: "worker" }),
      userDataRoot: "/scratch",
    })
    const api = controller(manager, id, configPath, profile, models, {}, member?.inheritedRoles, personas)
    const picked = async () => {
      const view = await reading(id)
      const slot = view?.serving?.slot
      if (slot === undefined) throw new Error("Expected a serving seat")
      const option = (await api.listModelOptions(slot)).find((row) => row.current)
      const model = option?.inheritModel ?? option?.model ?? undefined
      return {
        slot, serving: sessionServingSelection(view ?? undefined),
        row: await api.loadAssignments([slot]).then(([row]) => row && { model: row.model, effort: row.effort }),
        option: { model, effort: option?.effort },
        effort: model === undefined ? undefined : (await api.listEffortOptions(slot, model)).find((row) => row.current && row.effort !== null)?.effort,
      }
    }
    const before = await picked()
    expect(before.slot.roleId).toBe(kind === "persona child" ? "explorer" : "brief.plan.at.worker")
    expect(before.serving).toEqual({ model: "gpt-6-luna", effort: "low" })
    expect(before).toMatchObject({ row: before.serving, option: before.serving, effort: "low" })
    await api.saveEffort(before.slot, "gpt-6.1-sol", "medium", ABSENT)
    const after = await picked()
    expect(after.slot).toEqual(before.slot)
    expect(after.serving).toEqual({ model: "gpt-6.1-sol", effort: "medium" })
    expect(after).toMatchObject({ row: after.serving, option: after.serving, effort: "medium" })
  })

  it("keeps empty availability as no selection while saving a pair for later recovery", async () => {
    const { manager, configPath } = setup()
    const id = await manager.createChat({ name: "empty", initialRoles: { chat: { model: "lost", effort: "low" } } })
    const api = controller(manager, id, configPath, {}, [])
    expect(await api.loadAssignments([roleSlot("chat")])).toEqual([])
    expect((await manager.read(id))?.roleAssignments?.overrides.chat).toEqual({ model: "lost", effort: "low" })
    await api.saveEffort(roleSlot("chat"), "gpt-6-luna", "high", ABSENT)
    expect((await manager.read(id))?.roleAssignments?.overrides.chat).toEqual({ model: "gpt-6-luna", effort: "high" })
    expect(await api.loadAssignments([roleSlot("chat")])).toEqual([])
    expect((await controller(manager, id, configPath).loadAssignments([roleSlot("chat")]))[0]).toMatchObject({ model: "gpt-6-luna", effort: "high" })
    expect(readFileSync(configPath, "utf8")).toBe("")
  })
})

// Speed is one value of a seat beside its model and effort, so an edit of one never changes the others (PI-MODEL-106).
describe("a seat's speed", () => {
  const chat = roleSlot("chat")
  const FAST = "fast" as const

  it("stays through a model or effort save in a session, changes when the save names it, and alone when it is switched", async () => {
    const { manager, configPath } = setup()
    const options = { openai: { text_verbosity: "low" } } as const
    const id = await manager.createChat({ name: "chat", initialRoles: { chat: { model: "gpt-6-luna", effort: "low", speed: "fast", providerOptions: options } } })
    const api = controller(manager, id, configPath)
    const saved = async () => (await manager.read(id))?.roleAssignments?.overrides.chat
    await api.saveEffort(chat, "gpt-6-luna", "high", ABSENT)
    expect(await saved()).toEqual({ model: "gpt-6-luna", effort: "high", speed: "fast", providerOptions: options })
    expect(await api.toggleSpeed(chat)).toBe("standard")
    expect(await saved()).toEqual({ model: "gpt-6-luna", effort: "high", providerOptions: options })
    await api.saveEffort(chat, "gpt-6-luna", "high", ABSENT, "fast")
    await api.saveEffort(chat, "claude-opus-5.5", "high", ABSENT)
    expect(await saved()).toEqual({ model: "claude-opus-5.5", effort: "high", speed: "fast" })
    expect((await api.loadAssignments([chat]))[0]).toMatchObject({ model: "claude-opus-5.5", effort: "high", speed: "fast" })
    expect((await api.listModelOptions(chat)).filter((row) => row.speed !== "fast")).toEqual([])
    await api.saveEffort(chat, "claude-opus-5.5", "high", ABSENT, "standard")
    expect(await saved()).toEqual({ model: "claude-opus-5.5", effort: "high" })
  })

  it.each(["/fast", "a speed save"] as const)("changed by %s leaves a chat on the default model, also when the default changes later, and leaves no entry when it is off again", async (route) => {
    const { manager, configPath } = setup()
    const id = await manager.createChat({ name: "floating" })
    const overrides = async () => (await manager.read(id))?.roleAssignments?.overrides
    const options = { openai: { text_verbosity: "low" } } as const
    const luna = controller(manager, id, configPath, { chat: { model: "gpt-6-luna", effort: "low", provider_options: options } })
    const sol = controller(manager, id, configPath, { chat: { model: "gpt-6.1-sol", effort: "high" } })
    const change = (speed: "fast" | "standard") => route === "/fast" ? luna.toggleSpeed(chat) : luna.saveSpeed(chat, speed, ABSENT)
    await change("fast")
    expect(await overrides()).toEqual({ chat: { speed: "fast" } })
    expect((await luna.loadAssignments([chat]))[0]).toMatchObject({ model: "gpt-6-luna", effort: "low", speed: "fast" })
    expect((await sol.loadAssignments([chat]))[0]).toMatchObject({ model: "gpt-6.1-sol", effort: "high", speed: "fast" })
    await luna.saveEffort(chat, "gpt-6-luna", "high", ABSENT)
    expect(await overrides()).toEqual({ chat: { model: "gpt-6-luna", effort: "high", speed: "fast", providerOptions: options } })
    await manager.updateRoleAssignment(id, "chat", { speed: "fast" })
    await change("standard")
    expect(await overrides()).toEqual({})
  })

  it("hides a profile's Fast from a chat that switches it off, which still follows the profile's model", async () => {
    const { manager, configPath } = setup()
    const id = await manager.createChat({ name: "from profile" })
    const api = controller(manager, id, configPath, { chat: { model: "gpt-6-astra", effort: "low", speed: "fast" } })
    expect((await api.loadAssignments([chat]))[0]).toMatchObject({ model: "gpt-6-astra", effort: "low", speed: "fast" })
    expect(await api.toggleSpeed(chat)).toBe("standard")
    expect((await manager.read(id))?.roleAssignments?.overrides).toEqual({ chat: {} })
    const [masked] = await controller(manager, id, configPath, { chat: { model: "gpt-6-luna", effort: "high", speed: "fast" } }).loadAssignments([chat])
    expect(masked).toMatchObject({ model: "gpt-6-luna", effort: "high" })
    expect(masked?.speed).toBeUndefined()
    // A profile that states Fast alone still loses to the chat's own standard speed.
    const alone = await manager.createChat({ name: "speed alone" })
    const other = controller(manager, alone, configPath, { chat: { speed: "fast" } })
    expect(await other.toggleSpeed(chat)).toBe("standard")
    expect((await other.loadAssignments([chat]))[0]?.speed).toBeUndefined()
    expect(await other.toggleSpeed(chat)).toBe("fast")
    expect(readFileSync(configPath, "utf8")).toBe("")
  })

  it("keeps an inherited Fast when a workflow agent gets a model of its own, and returns to it on inherit", async () => {
    const { manager, store, configPath } = setup()
    const { id, inheritedRoles } = await publishMember(manager, store, { name: "speed", workflowDefinitionId: "plan", initialRoles: { "brief.plan.at.worker": { model: "gpt-6-astra", effort: "high", speed: "fast" } } })
    const seat = roleSlot("brief.plan.at.worker")
    const api = controller(manager, id, configPath, {}, models, {}, inheritedRoles)
    const overrides = async () => (await manager.read(id))?.roleAssignments?.overrides
    await api.saveEffort(seat, "gpt-6-luna", "low", ABSENT)
    expect(await overrides()).toEqual({ [seat.roleId]: { model: "gpt-6-luna", effort: "low", speed: "fast" } })
    await api.saveEffort(seat, null, null, ABSENT)
    expect((await api.loadAssignments([seat]))[0]).toMatchObject({ model: "gpt-6-astra", effort: "high", speed: "fast" })
    expect(await api.toggleSpeed(seat)).toBe("standard")
    expect((await api.loadAssignments([seat]))[0]).toMatchObject({ model: "gpt-6-astra", effort: "high", matchesInheritedPair: true })
    expect((await api.loadAssignments([seat]))[0]?.speed).toBeUndefined()
  })

  it("switches for one agent alone, which keeps the model that its run chose", async () => {
    const { manager, store, configPath } = setup()
    const { id } = await publishMember(manager, store, { name: "run choice", workflowDefinitionId: "plan" })
    const seat = roleSlot("brief.plan.at.worker")
    const chosen = (model: string) => controller(manager, id, configPath, {}, models, {}, { defaults: {}, overrides: { [seat.roleId]: { model, effort: "low" } } })
    expect(await chosen("gpt-6-luna").toggleSpeed(seat)).toBe("fast")
    expect((await manager.read(id))?.roleAssignments?.overrides).toEqual({ [seat.roleId]: { speed: "fast" } })
    expect((await chosen("gpt-6-luna").loadAssignments([seat]))[0]).toMatchObject({ model: "gpt-6-luna", effort: "low", speed: "fast" })
    expect((await chosen("gpt-6-astra").loadAssignments([seat]))[0]).toMatchObject({ model: "gpt-6-astra", effort: "low", speed: "fast" })
  })

  it("switches for an agent that runs as a persona without moving it to the Workflow Agent's model", async () => {
    const { manager, store, configPath } = setup()
    const { id, inheritedRoles } = await publishMember(manager, store, { name: "persona", workflowDefinitionId: "plan" })
    const seat = roleSlot("brief.plan.at.worker")
    const profile = { "workflow-agent": { model: "gpt-6-astra", effort: "high" }, explorer: { model: "gpt-6-luna", effort: "low" } } as const
    const api = controller(manager, id, configPath, profile, models, {}, inheritedRoles, new Map([["worker", { roles: ["explorer"] }]]))
    expect(await api.toggleSpeed(seat)).toBe("fast")
    expect((await api.loadAssignments([seat]))[0]).toMatchObject({ model: "gpt-6-luna", effort: "low", speed: "fast" })
  })

  it("switches off an inherited Fast on an agent whose workflow sets only an effort, and keeps that effort", async () => {
    const { manager, store, configPath } = setup()
    const { id, inheritedRoles } = await publishMember(manager, store, { name: "effort only", workflowDefinitionId: "plan", initialRoles: { "brief.plan.at.worker.effort": { effort: "high" } } })
    const seat = roleSlot("brief.plan.at.worker")
    const low = modelInfo("openai", "custom-low", "fixture", 2, 8, "2026-10-01", { reasoningEfforts: ["low"] })
    const api = controller(manager, id, configPath, { "workflow-agent": { model: "custom-low", speed: FAST } }, [...models, "custom-low"], {
      modelInfos: new Map([...metadata.modelInfos, ["custom-low", low]]),
    }, inheritedRoles)
    // The workflow's effort stays the one that every other model is offered at, although this model cannot take it.
    const offered = async () => (await api.listModelOptions(seat)).find((row) => row.model === "gpt-6-luna")?.effort
    expect(await offered()).toBe("high")
    for (const speed of ["standard", "fast", "standard"] as const) {
      expect(await api.toggleSpeed(seat)).toBe(speed)
      const [row] = await api.loadAssignments([seat])
      expect(row).toMatchObject({ model: "custom-low", effort: "low" })
      expect(row?.speed).toBe(speed === "fast" ? speed : undefined)
      expect(await offered()).toBe("high")
    }
    // An effort that the person saved states standard speed too.
    await manager.updateRoleAssignment(id, seat.roleId, { effort: "low" })
    expect((await api.loadAssignments([seat]))[0]?.speed).toBeUndefined()
  })

  it("saved alone in the profile keeps the tier of the entry, and refuses a stale entry", async () => {
    const { manager, configPath } = setup()
    const tier = '[profiles.default.roles.chat]\nmodel = "powerful"\n'
    writeFileSync(configPath, tier)
    const api = controller(manager, undefined, configPath, { chat: { model: "powerful" } })
    const configured = async () => (await api.loadAssignments([chat]))[0]!.configured
    const shown = await configured()
    await api.saveSpeed(chat, "fast", shown)
    expect(Bun.TOML.parse(readFileSync(configPath, "utf8"))).toEqual({ profiles: { default: { roles: { chat: { model: "powerful", speed: "fast" } } } } })
    await expect(api.saveSpeed(chat, "standard", shown)).rejects.toBeInstanceOf(ConfigStaleWriteError)
    await api.saveSpeed(chat, "standard", await configured())
    expect(readFileSync(configPath, "utf8")).toBe(tier)
    await expect(api.saveSpeed(roleSlot("brief.plan"), "fast", ABSENT)).rejects.toThrow("Per-brief defaults are retired")
  })

  it.each([
    ["the fast price of an inherited Fast", FAST, { input: 4, output: 16 }, { input: 4, output: 16 }],
    ["no price when no catalog states the fast one", FAST, undefined, undefined],
    ["the standard price at standard speed", undefined, { input: 4, output: 16 }, { input: 2, output: 8 }],
    ["the standard price on a route without Fast", FAST, "no offer", { input: 2, output: 8 }],
  ] as const)("shows on an Inherit row %s", async (_name, speed, rates, cost) => {
    const { manager, configPath } = setup()
    const model = "gpt-6-astra"
    const route = {
      wireModelId: model, providerHint: "openai", dataUse: "standard" as const, metadata: metadata.modelInfos.get(model)!,
      providers: [{ name: "Subscription", shortName: "Sub", serving: true }, { name: "API", shortName: "API", serving: false }],
      ...(rates === "no offer" ? {} : { fastProviders: [{ name: "API", shortName: "API", serving: true }] }),
      ...(rates === "no offer" ? {} : { fast: rates === undefined ? {} : { pricing: { status: "available" as const, rateCard: rates, provenance: { source: "provider-docs" as const, provider: "openai", model } } } }),
    }
    const api = controller(manager, undefined, configPath, { reviewer: { model, effort: "high", ...(speed === undefined ? {} : { speed }) } }, [model], { selectedModelRoutes: new Map([[model, route]]) })
    const inherit = (await api.listModelOptions(roleSlot("reviewer-design"))).find((row) => row.inherit)
    expect(inherit).toMatchObject({ current: true, inheritModel: model })
    expect(inherit?.cost).toEqual(cost)
    expect(inherit?.providers.filter(({ serving }) => serving).map(({ name }) => name)).toEqual([speed && rates !== "no offer" ? "API" : "Subscription"])
  })

  it("stays through a profile save, follows a child role out of its parent, and leaves with a reset", async () => {
    const { manager, configPath } = setup()
    writeFileSync(configPath, '[profiles.default.roles.reviewer]\nmodel = "gpt-6-astra"\neffort = "high"\nspeed = "fast"\n')
    const roles = { reviewer: { model: "gpt-6-astra", effort: "high", speed: FAST } } as const
    const api = controller(manager, undefined, configPath, roles)
    const reviewer = roleSlot("reviewer")
    const design = roleSlot("reviewer-design")
    const text = () => Bun.TOML.parse(readFileSync(configPath, "utf8"))
    const [row] = await api.loadAssignments([reviewer])
    expect(row?.configured).toEqual({ kind: "value", value: { model: "gpt-6-astra", effort: "high", speed: "fast" } })
    await expect(api.saveEffort(reviewer, "gpt-6-luna", "low", { kind: "value", value: { model: "gpt-6-astra", effort: "high" } })).rejects.toBeInstanceOf(ConfigStaleWriteError)
    await api.saveEffort(reviewer, "gpt-6-luna", "low", row!.configured)
    expect(text()).toEqual({ profiles: { default: { roles: { reviewer: { model: "gpt-6-luna", effort: "low", speed: "fast" } } } } })
    await api.saveEffort(design, "gpt-6-astra", "high", ABSENT)
    expect(text()).toMatchObject({ profiles: { default: { roles: { "reviewer-design": { model: "gpt-6-astra", effort: "high", speed: "fast" } } } } })
    const [own] = await api.loadAssignments([design])
    await api.saveEffort(design, null, null, own!.configured)
    expect(text()).toEqual({ profiles: { default: { roles: { reviewer: { model: "gpt-6-luna", effort: "low", speed: "fast" } } } } })
    const [current] = await api.loadAssignments([reviewer])
    await api.resetDefaults([reviewer], () => true, { reviewer: current!.configured })
    expect(readFileSync(configPath, "utf8")).not.toContain("reviewer")
  })
})

// A defaults write states the profile entry its client showed, so a client
// that read the file before another client's write changes nothing
// (ARCH-RUNTIME-060).
describe("defaults assignment writes compare and swap", () => {
  const chat = roleSlot("chat")
  const shown = { chat: { model: "gpt-6-astra", effort: "high" } } as const

  it("rejects stale saves and resets after another client changes the displayed pair", async () => {
    const { manager, configPath } = setup()
    writeFileSync(configPath, '[profiles.default.roles.chat]\nmodel = "gpt-6-astra"\neffort = "high"\n')
    const first = controller(manager, undefined, configPath, shown)
    const second = controller(manager, undefined, configPath, shown)
    const [firstRow] = await first.loadAssignments([chat])
    const [secondRow] = await second.loadAssignments([chat])
    expect([firstRow?.configured, secondRow?.configured]).toEqual([
      { kind: "value", value: { model: "gpt-6-astra", effort: "high" } },
      { kind: "value", value: { model: "gpt-6-astra", effort: "high" } },
    ])
    await first.saveEffort(chat, "gpt-6-luna", "low", firstRow!.configured)
    await expect(second.saveEffort(chat, "gpt-6.1-sol", "medium", secondRow!.configured)).rejects.toBeInstanceOf(ConfigStaleWriteError)
    await expect(second.resetDefaults([chat], () => true, { chat: secondRow!.configured })).rejects.toBeInstanceOf(ConfigStaleWriteError)
    expect(readFileSync(configPath, "utf8")).toBe('[profiles.default.roles.chat]\nmodel = "gpt-6-luna"\neffort = "low"\n')
  })

  // The web client lists no parent role such as reviewer, so its reset names
  // only the roles it shows and leaves the parent's saved value.
  it("requires the saved pair for the named role and leaves the unnamed reviewer unchanged", async () => {
    const { manager, configPath } = setup()
    const before = '[profiles.default.roles.chat]\nmodel = "gpt-6-astra"\neffort = "high"\n\n[profiles.default.roles.reviewer]\nmodel = "gpt-6-luna"\neffort = "low"\n'
    writeFileSync(configPath, before)
    const api = controller(manager, undefined, configPath, { ...shown, reviewer: { model: "gpt-6-luna", effort: "low" } })
    await expect(api.resetDefaults([chat], () => true, {})).rejects.toBeInstanceOf(ConfigStaleWriteError)
    expect(readFileSync(configPath, "utf8")).toBe(before)
    const [row] = await api.loadAssignments([chat])
    await api.resetDefaults([chat], () => true, { chat: row!.configured })
    expect(Bun.TOML.parse(readFileSync(configPath, "utf8"))).toEqual({ profiles: { default: { roles: { reviewer: { model: "gpt-6-luna", effort: "low" } } } } })
  })
})
