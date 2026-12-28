import { describe, expect, test } from "bun:test"
import { repoModules } from "../../../../../helpers/project-definitions.js"
import { Redacted } from "effect"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { asAsyncEventReadSurface } from "../../../../../../src/infra/substrate/store/event-store-types.js"
import { authDir } from "../../../../../../src/infra/platform/files/paths.js"
import { createRuntimeModelAssignmentService } from "../../../../../../src/orchestration/app-service/auth/models/model-assignment-service.js"
import { createAdmittedModelAssignmentService } from "../../../../../../src/orchestration/app-service/auth/models/model-assignment-admission.js"
import { loadConfig } from "../../../../../../src/orchestration/config/loader.js"
import { createRuntimeConfigOwner } from "../../../../../../src/orchestration/config/runtime-config-owner.js"
import { testDirectories, projectFolders } from "../../../../../helpers/directories.js"
import { modelInfo } from "../../../../../helpers/model-tier-fixtures.js"
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js"
import { CONFIG_DEFAULTS } from "../../../../../../src/orchestration/config/schema/schema.js"
import { fakeListingClient } from "../../../../../helpers/fake-listing-client.js"

import { defaultRoleSlots, roleSlot } from "../../../../../../src/orchestration/config/models/role-selection.js"
import { AVAILABLE_MODELS, availabilityOwner, EXPLORER, managerDouble, pickerEligibility, providerModelCatalogs } from "../../model-assignment-service-fixtures.js"
import type { AgentDefinition } from "../../../../../../src/infra/definitions/agent-definition.js"
import { testSessionAuthAdmission } from "../../../../../fixtures/runtime-supervisor-fixtures.js"

import { ABSENT, AUTH, ASSIGNMENT_MODELS_CLIENT, DEFAULT_ROLES, FULL_AVAILABILITY, MODULES, SEEDED_CHAT, UNUSED_EVENT_READER, UNUSED_EVENT_WRITER, modelAssignmentHarness, transientChatStore } from "./_model-assignment-service-harness.js"

const { temporaryDirectory, compoundService } = modelAssignmentHarness()


test("waits for provider-model eligibility before loading assignments", async () => {
  const gate = Promise.withResolvers<void>()
  let entered = false
  let settled = false
  const { service } = await compoundService(managerDouble(), async () => {
    entered = true
    await gate.promise
  })

  const pending = service.loadAssignments({ scope: { kind: "defaults" }, slots: [roleSlot("chat")] }).then((rows) => {
    settled = true
    return rows
  })
  await Promise.resolve()

  expect(entered).toBe(true)
  expect(settled).toBe(false)
  gate.resolve()
  expect(await pending).not.toHaveLength(0)
})

test("waits for provider-model eligibility before listing model options", async () => {
  const gate = Promise.withResolvers<void>()
  let entered = false
  let settled = false
  const { service } = await compoundService(managerDouble(), async () => {
    entered = true
    await gate.promise
  })

  const pending = service.listModelOptions({ scope: { kind: "defaults" }, slot: roleSlot("chat") }).then((rows) => {
    settled = true
    return rows
  })
  await Promise.resolve()

  expect(entered).toBe(true)
  expect(settled).toBe(false)
  gate.resolve()
  expect(await pending).not.toHaveLength(0)
})

describe("active profile model overlays", () => {
  test("reads the active profile accessor for each write and later materialization", async () => {
    const manager = managerDouble()
    const dir = temporaryDirectory("flywheel-model-profile-accessor-")
    const directories = testDirectories(dir)
    const configPath = join(dir, "flywheel.toml")
    writeFileSync(configPath, '[profiles.profile-a.roles.chat]\nmodel = "powerful"\neffort = "medium"\n')
    let profileId = "profile-a"
    let directory = authDir(directories.userDataRoot, profileId)
    const activeProfileId = () => profileId
    const activeAuthDirectory = () => directory
    const resolveKey = async (value: string) => Redacted.make(value)
    const configDeps = {
      userDataRoot: directories.userDataRoot,
      authDirectory: activeAuthDirectory,
      authProfileId: activeProfileId,
      resolveKey,
      moduleSelection: () => composeFirstPartyModules(),
      configPath,
      auth: AUTH,
      availableModels: AVAILABLE_MODELS,
      modelsClient: ASSIGNMENT_MODELS_CLIENT,
      config: CONFIG_DEFAULTS,
      providerModelEligibility: () => pickerEligibility(),
      providerModelCatalogs,
      listingClient: fakeListingClient(AVAILABLE_MODELS),
      modelInfos: ASSIGNMENT_MODELS_CLIENT.modelInfos,
    }
    const service = createRuntimeModelAssignmentService({
      roleCaptureStore: manager,
      sessionStore: transientChatStore(),
      ...projectFolders(dir),
      eventStore: asAsyncEventReadSurface(UNUSED_EVENT_READER),
      eventWriter: UNUSED_EVENT_WRITER,
      availability: FULL_AVAILABILITY,
      moduleSelection: () => composeFirstPartyModules(),
      config: () => loadConfig(configPath).config,
      refreshConfig: async () => loadConfig(configPath).config,
      configDepsForScope: () => configDeps,
    })

    expect((await service.globalDefaultRoles()).chat).toMatchObject({ model: "gpt-5.5", effort: "medium" })
    await service.saveEffort({ scope: { kind: "defaults" }, slot: roleSlot("chat"), model: "gpt-5-mini", effort: "low", expected: { kind: "value", value: { model: "powerful", effort: "medium" } } })
    profileId = "profile-b"
    directory = authDir(directories.userDataRoot, profileId)
    await service.saveEffort({ scope: { kind: "defaults" }, slot: roleSlot("chat"), model: "gpt-5.5", effort: "high", expected: ABSENT })

    expect(Bun.TOML.parse(readFileSync(configPath, "utf8"))).toEqual({
      profiles: {
        "profile-a": { roles: { chat: { model: "gpt-5-mini", effort: "low" } } },
        "profile-b": { roles: { chat: { model: "gpt-5.5", effort: "high" } } },
      },
    })
    expect((await service.globalDefaultRoles()).chat).toMatchObject({ model: "gpt-5.5", effort: "high" })
  })
})

describe("held global default roles", () => {
  test("resolves once for unchanged inputs and again when the configured roles or the enabled models change", async () => {
    const dir = temporaryDirectory("flywheel-held-defaults-")
    const directories = testDirectories(dir)
    let reads = 0
    class CountingInfos extends Map<string, ReturnType<typeof modelInfo>> {
      override get(key: string) { reads += 1; return super.get(key) }
    }
    const modelInfos = new CountingInfos(ASSIGNMENT_MODELS_CLIENT.modelInfos)
    let config = CONFIG_DEFAULTS
    let availableModels = AVAILABLE_MODELS
    let eligibilityRevision = 1
    const service = createRuntimeModelAssignmentService({
      roleCaptureStore: managerDouble(),
      sessionStore: transientChatStore(),
      ...projectFolders(dir),
      eventStore: asAsyncEventReadSurface(UNUSED_EVENT_READER),
      eventWriter: UNUSED_EVENT_WRITER,
      availability: FULL_AVAILABILITY,
      moduleSelection: () => composeFirstPartyModules(),
      config: () => config,
      refreshConfig: async () => config,
      configDepsForScope: () => ({
        userDataRoot: directories.userDataRoot,
        authDirectory: () => authDir(directories.userDataRoot, "default"),
        authProfileId: () => "default",
        resolveKey: async () => undefined,
        moduleSelection: () => composeFirstPartyModules(),
        config,
        auth: AUTH,
        // A fresh map per read, as the admitted picker is per eligibility revision.
        get availableModels() { return new Map(availableModels) },
        providerModelEligibility: () => pickerEligibility(),
        modelsClient: ASSIGNMENT_MODELS_CLIENT,
        modelInfos,
        eligibilityRevision,
      }),
    })

    const first = await service.globalDefaultRoles()
    const afterFirst = reads
    expect(afterFirst).toBeGreaterThan(0)
    expect(await service.globalDefaultRoles()).toEqual(first)
    expect(reads).toBe(afterFirst)

    // A fresh snapshot with the same roles is the same input.
    config = { ...CONFIG_DEFAULTS }
    await service.globalDefaultRoles()
    expect(reads).toBe(afterFirst)

    modelInfos.set("gpt-5.5", modelInfo("openai", "gpt-5.5", "gpt", 0.5, 2, "2026-04-01"))
    eligibilityRevision += 1
    expect((await service.globalDefaultRoles()).chat?.model).toBe("gpt-5-mini")
    expect(reads).toBeGreaterThan(afterFirst)

    config = { ...CONFIG_DEFAULTS, profiles: { default: { roles: { chat: { model: "gpt-5.5", effort: "high", speed: "fast" } }, git_ai_attribution: false, allow_training_routes: false, providers: {} } } }
    expect((await service.globalDefaultRoles()).chat).toEqual({ model: "gpt-5.5", effort: "high", speed: "fast" })
    // The default of a model that takes no effort names none.
    modelInfos.set("gpt-5.5", modelInfo("openai", "gpt-5.5", "gpt", 0.5, 2, "2026-04-01", { reasoning: false }))
    eligibilityRevision += 1
    expect((await service.globalDefaultRoles()).chat).toEqual({ model: "gpt-5.5", speed: "fast" })
    const afterConfigChange = reads
    expect(afterConfigChange).toBeGreaterThan(afterFirst)

    availableModels = new Map([["openai", new Set(["gpt-5-mini"])]])
    await service.globalDefaultRoles()
    expect(reads).toBeGreaterThan(afterConfigChange)
  })
})

describe("admitted global default role projection", () => {

  async function admittedService(source: string, activeProfileId: () => string, admitDefaults = testSessionAuthAdmission().admitDefaults) {
    const dir = temporaryDirectory("flywheel-model-label-")
    const directories = testDirectories(dir)
    const configPath = join(dir, "flywheel.toml")
    writeFileSync(configPath, source)
    const runtimeConfig = await createRuntimeConfigOwner({ userDataRoot: directories.userDataRoot, configPath, watch: false })
    let eligibilityPreparations = 0
    const baseAdmission = testSessionAuthAdmission()
    const service = createAdmittedModelAssignmentService({
      capacityWaits: { recheck: () => {} },
      userDataRoot: directories.userDataRoot,
      ...projectFolders(dir),
      manager: managerDouble(),
      sessionStore: transientChatStore(),
      eventReader: asAsyncEventReadSurface(UNUSED_EVENT_READER),
      eventWriter: UNUSED_EVENT_WRITER,
      availability: FULL_AVAILABILITY,
      runtimeConfig,
      resolveKey: async () => undefined,
      moduleSelection: () => composeFirstPartyModules(),
      sessionAuthAdmission: { ...baseAdmission, admitDefaults },
      activeProfileId,
      prepareEligibility: async () => { eligibilityPreparations += 1 },
      eligibilityState: () => { throw new Error("explicit model label must not read eligibility") },
      readAdmission: async () => {
        await admitDefaults()
        throw new Error("unexpected successful read admission")
      },
    })
    return { service, config: () => runtimeConfig.snapshot().config, eligibilityPreparations: () => eligibilityPreparations }
  }

  test("publishes role metadata without admission but waits before projecting an explicit saved model", async () => {
    let admissions = 0
    const held = Promise.withResolvers<Awaited<ReturnType<ReturnType<typeof testSessionAuthAdmission>["admitDefaults"]>>>()
    const { service, eligibilityPreparations } = await admittedService(`
[profiles.other.roles.chat]
model = "other-model"
effort = "low"
[profiles.work.roles.chat]
model = "profile-model"
effort = "high"
`, () => "work", () => {
      admissions += 1
      return held.promise
    })

    expect((await service.modelRoles()).roles.some(({ id }) => id === "chat")).toBe(true)
    expect(admissions).toBe(0)
    const pending = service.globalDefaultRoles()
    expect(admissions).toBe(1)
    const unavailable = new Error("read admission unavailable")
    held.reject(unavailable)
    await expect(pending).rejects.toBe(unavailable)
    expect(eligibilityPreparations()).toBe(0)
  })

  test.each([
    ["tier", '[profiles.default.roles.chat]\nmodel = "powerful"\neffort = "medium"\n'],
    ["automatic", ""],
  ] as const)("keeps %s defaults on the admitted path", async (_kind, source) => {
    let admissions = 0
    const expected = new Error("admitted path")
    const { service, eligibilityPreparations } = await admittedService(source, () => "default", async () => {
      admissions += 1
      throw expected
    })

    expect(service.globalDefaultRoles()).rejects.toBe(expected)
    expect(admissions).toBe(1)
    expect(eligibilityPreparations()).toBe(0)
  })

  test.each(["save", "reset"] as const)("refuses a stale Both %s before preparing either write", async (action) => {
    const { service, eligibilityPreparations } = await admittedService("", () => "work")
    const scope = { kind: "defaults-and-session", sessionId: "chat-new" } as const
    const slot = roleSlot("chat")
    const write = action === "save"
      ? service.saveEffort({ scope, slot, model: "gpt-5-mini", effort: "low", expected: ABSENT })
      : service.resetDefaults({ scope, slots: [slot], expected: { chat: ABSENT } })
    await expect(write).rejects.toThrow("This session and new sessions use different profiles")
    expect(eligibilityPreparations()).toBe(0)
  })
})

describe("defaults-and-session write scope", () => {
  test("save writes the default and mirrors it into the session snapshot", async () => {
    const manager = managerDouble()
    const { service, configPath } = await compoundService(manager)
    const before = readFileSync(configPath, "utf-8")

    const result = await service.saveEffort({
      scope: { kind: "defaults-and-session", sessionId: "chat-new" },
      slot: roleSlot("chat"),
      model: "gpt-5-mini",
      effort: "low", expected: SEEDED_CHAT,
    })

    expect(result).toMatchObject({ label: "Main agent", mirrored: true })
    expect(readFileSync(configPath, "utf-8")).not.toBe(before)
    expect((await manager.read("chat-new"))?.roleAssignments?.overrides.chat).toMatchObject({ model: "gpt-5-mini", effort: "low" })
  })

  test("saving defaults immediately updates assignments and picker effort", async () => {
    const manager = managerDouble()
    const { service, configPath } = await compoundService(manager)
    writeFileSync(configPath, '[profiles.default.roles.chat]\nmodel = "gpt-5.5"\neffort = "medium"\n')

    await service.saveEffort({
      scope: { kind: "defaults" },
      slot: roleSlot("chat"),
      model: "gpt-5-mini",
      effort: "low", expected: SEEDED_CHAT,
    })

    const saved = readFileSync(configPath, "utf-8")
    expect(Bun.TOML.parse(saved)).toEqual({
      profiles: { default: { roles: { chat: { model: "gpt-5-mini", effort: "low" } } } },
    })

    const rows = await service.loadAssignments({ scope: { kind: "defaults" }, slots: [roleSlot("chat")] })

    expect(rows[0]).toMatchObject({ model: "gpt-5-mini", effort: "low" })
    await service.saveEffort({ scope: { kind: "defaults" }, slot: roleSlot("explorer"), model: "gpt-5-mini", effort: "high", expected: ABSENT })
    const roleEfforts = await service.loadAssignments({ scope: { kind: "defaults" }, slots: [roleSlot("explorer"), roleSlot("title-generation"), roleSlot("chat")] })
    expect(roleEfforts.map(({ effort }) => effort)).toEqual(["high", "low", "low"])
    expect((await service.listModelOptions({ scope: { kind: "defaults" }, slot: roleSlot("chat") })).find((row) => row.model === "gpt-5-mini")?.effort).toBe("low")
  })

  test.each([true, false])("role effort supplies every picker option when eligible is %s", async (eligible) => {
    const manager = managerDouble()
    manager.seed("chat-new", { ...DEFAULT_ROLES, chat: { model: "gpt-5.5", effort: "low" } })
    const eligibility = pickerEligibility()
    if (!eligible) eligibility.delete("gpt-5.5")
    const { service } = await compoundService(manager, undefined, FULL_AVAILABILITY, eligibility)

    for (const [scope, effort] of [
      [{ kind: "defaults" }, "medium"],
      [{ kind: "session", sessionId: "chat-new" }, "low"],
    ] as const) {
      const rows = await service.listModelOptions({ scope, slot: roleSlot("chat") })
      if (eligible) expect(rows.find((row) => row.model === "gpt-5.5")).toMatchObject({ current: true, selectable: true, effort })
      else expect(rows.find((row) => row.model === "gpt-5.5")).toBeUndefined()
      // A saved model that cannot serve stays the seat, so every other model takes its effort (PI-MODEL-087).
      expect(rows.find((row) => row.model === "gpt-5-mini")?.effort).toBe(effort)
    }
  })

  test("a compound save with a speed writes it to the default and the open session, and a later save without one keeps both", async () => {
    const manager = managerDouble()
    manager.seed("chat-new", DEFAULT_ROLES)
    const { service, configPath } = await compoundService(manager)
    const scope = { kind: "defaults-and-session", sessionId: "chat-new" } as const
    const slot = roleSlot("chat")
    const configured = async () => (await service.loadAssignments({ scope: { kind: "defaults" }, slots: [slot] }))[0]!.configured
    const saved = async () => [Bun.TOML.parse(readFileSync(configPath, "utf8")), (await manager.read("chat-new"))?.roleAssignments?.overrides.chat]
    await service.saveEffort({ scope, slot, model: "gpt-5-mini", effort: "low", speed: "fast", expected: await configured() })
    await service.saveEffort({ scope, slot, model: "gpt-5.5", effort: "high", expected: await configured() })
    const kept = { model: "gpt-5.5", effort: "high", speed: "fast" }
    expect(await saved()).toMatchObject([{ profiles: { default: { roles: { chat: kept } } } }, kept])
    // A save of the speed alone changes nothing else in either place.
    expect(await service.saveEffort({ scope, slot, speed: "standard", expected: await configured() })).toEqual({ label: "Main agent", mirrored: true })
    const [config, override] = await saved()
    expect(config).toMatchObject({ profiles: { default: { roles: { chat: { model: "gpt-5.5", effort: "high" } } } } })
    expect(JSON.stringify(config)).not.toContain("speed")
    expect(override).toEqual({ model: "gpt-5.5", effort: "high" })
  })

  test("refuses a save that names neither a model nor a speed, or an effort without its model", async () => {
    const manager = managerDouble()
    manager.seed("chat-new", DEFAULT_ROLES)
    const { service } = await compoundService(manager)
    const seat = { scope: { kind: "session", sessionId: "chat-new" }, slot: roleSlot("chat"), expected: ABSENT } as const
    for (const named of [{}, { effort: "low" }, { effort: "low", speed: "fast" }] as const) {
      await expect(service.saveEffort({ ...seat, ...named })).rejects.toThrow("A model save names a model with its effort, a speed, or both.")
    }
  })

  test("a session save changes only that session's role effort", async () => {
    const manager = managerDouble()
    manager.seed("chat-new", DEFAULT_ROLES)
    const { service, configPath } = await compoundService(manager)
    const before = readFileSync(configPath, "utf8")

    await service.saveEffort({
      scope: { kind: "session", sessionId: "chat-new" },
      slot: roleSlot("chat"),
      model: "gpt-5-mini",
      effort: "high", expected: ABSENT,
    })

    const rows = await service.listModelOptions({ scope: { kind: "defaults" }, slot: roleSlot("chat") })
    expect(rows.find((row) => row.model === "gpt-5-mini")?.effort).toBe("medium")
    expect((await manager.read("chat-new"))?.roleAssignments?.overrides.chat).toEqual({ model: "gpt-5-mini", effort: "high" })
    expect(readFileSync(configPath, "utf8")).toBe(before)
  })

  test("an effort-only record save retains the inherited model's provider options", async () => {
    const manager = managerDouble()
    const providerOptions = { openai: { service_tier: "priority" } }
    manager.seed("chat-new", { "brief.demo.build": { model: "gpt-5.5", effort: "medium", providerOptions } })
    const { service } = await compoundService(manager)
    await service.saveEffort({
      scope: { kind: "session", sessionId: "chat-new" },
      slot: roleSlot("brief.demo.build.at.build"),
      model: "gpt-5.5",
      effort: "high", expected: ABSENT,
    })
    expect((await manager.read("chat-new"))?.roleAssignments?.overrides["brief.demo.build.at.build"]).toEqual({
      model: "gpt-5.5", effort: "high", providerOptions,
    })
  })

  test("a broken saved model stays the seat outside choices and a reachable replacement overwrites it", async () => {
    const { service, configPath, configOwner } = await compoundService(managerDouble())
    writeFileSync(configPath, '[profiles.default.roles.chat]\nmodel = "lost-model"\neffort = "high"\n')
    await configOwner.refresh()
    const query = { scope: { kind: "defaults" as const }, slot: roleSlot("chat") }
    const [assignment] = await service.loadAssignments({ scope: query.scope, slots: [query.slot] })
    expect(assignment).toMatchObject({ model: "lost-model", effort: "high" })
    expect(assignment?.savedModel).toBeUndefined()
    const options = await service.listModelOptions(query)
    expect(options.map((row) => row.model)).not.toContain("lost-model")
    expect(options.every((row) => row.selectable)).toBe(true)
    await service.saveEffort({ ...query, model: "gpt-5-mini", effort: "low", expected: assignment!.configured })
    expect(loadConfig(configPath, {}).config.profiles.default?.roles.chat).toEqual({ model: "gpt-5-mini", effort: "low" })
  })

  test.each(["defaults", "session", "defaults-and-session"] as const)("%s Workflow Agent saves write the profile without a session mirror", async (kind) => {
    const manager = managerDouble()
    manager.seed("chat-new", {})
    manager.failRoleWrites()
    const { service, configPath } = await compoundService(manager)
    const scope = kind === "defaults" ? { kind } : { kind, sessionId: "chat-new" }
    const result = await service.saveEffort({ scope, slot: roleSlot("workflow-agent"), model: "gpt-5-mini", effort: "low", expected: ABSENT })
    expect(result.warning).toBeUndefined()
    expect(result.mirrored).toBeUndefined()
    expect(loadConfig(configPath, {}).config.profiles.default?.roles["workflow-agent"]).toEqual({ model: "gpt-5-mini", effort: "low" })
    expect((await manager.read("chat-new"))?.roleAssignments).toEqual({ defaults: {}, overrides: {} })
  })

  test.each([
    ["defaults", "brief.fly.spec-create"],
    ["session", "brief.fly.spec-create.persona.explorer"],
    ["defaults-and-session", "brief.fly.spec-create.at.worker"],
  ] as const)("%s save for %s never writes the profile", async (kind, roleId) => {
    const manager = managerDouble()
    manager.seed("chat-new", {})
    const { service, configPath } = await compoundService(manager)
    const before = readFileSync(configPath, "utf8")
    const scope = kind === "defaults" ? { kind } : { kind, sessionId: "chat-new" }
    const saved = service.saveEffort({ scope, slot: roleSlot(roleId), model: "gpt-5-mini", effort: "low", expected: ABSENT })
    if (kind === "session") {
      await saved
      expect((await manager.read("chat-new"))?.roleAssignments?.overrides[roleId]).toEqual({ model: "gpt-5-mini", effort: "low" })
    } else {
      await expect(saved).rejects.toThrow("Per-brief defaults are retired")
    }
    expect(readFileSync(configPath, "utf8")).toBe(before)
  })

  test("a save keeps brief defaults of an earlier release, and the next listing removes them", async () => {
    const { service, configPath, configOwner } = await compoundService(managerDouble())
    writeFileSync(configPath, ["brief.fly.spec-create", "brief.fly.spec-review"].map((id) =>
      `[profiles.default.roles."${id}"]\nmodel = "gpt-5-mini"\neffort = "medium"\n`).join("\n"))
    await configOwner.refresh()
    await service.saveEffort({ scope: { kind: "defaults" }, slot: roleSlot("chat"), model: "gpt-5.5", effort: "medium", expected: ABSENT })
    expect(readFileSync(configPath, "utf8")).toContain("brief.fly.spec-create")
    await service.loadAssignments({ scope: { kind: "defaults" }, slots: [roleSlot("chat")] })
    expect(Bun.TOML.parse(readFileSync(configPath, "utf8"))).toEqual({ profiles: { default: { roles: { chat: { model: "gpt-5.5", effort: "medium" } } } } })
  })

  test("hides disabled or absent module roles without pruning their saved assignments", async () => {
    let composition = composeFirstPartyModules(repoModules)
    const { service, configPath } = await compoundService(managerDouble(), undefined, FULL_AVAILABILITY, pickerEligibility(), () => composition)
    const slot = roleSlot("benchmark-judge")
    await service.saveEffort({ scope: { kind: "defaults" }, slot, model: "gpt-5-mini", effort: "medium", expected: ABSENT })
    const saved = readFileSync(configPath, "utf8")
    const query = { scope: { kind: "defaults" }, slots: [roleSlot("chat"), roleSlot("explorer"), slot] } as const
    expect((await service.loadAssignments(query)).map((row) => row.slot.roleId)).toEqual(["chat", "explorer", slot.roleId])
    for (const next of [composeFirstPartyModules(repoModules, ["development"]), composeFirstPartyModules()]) {
      composition = next
      expect((await service.modelRoles()).roles.some(({ id }) => id === slot.roleId)).toBe(false)
      expect((await service.loadAssignments(query)).map((row) => row.slot.roleId)).toEqual(["chat", "explorer"])
      expect(readFileSync(configPath, "utf8")).toBe(saved)
      expect(loadConfig(configPath, {}).config.profiles.default?.roles[slot.roleId]).toEqual({ model: "gpt-5-mini", effort: "medium" })
    }
    composition = composeFirstPartyModules(repoModules)
    expect((await service.loadAssignments(query)).find((row) => row.slot.roleId === slot.roleId)).toMatchObject({ model: "gpt-5-mini", effort: "medium" })
  })

  test("leaves out and refuses every seat of an agent type that is off, and keeps its saved model for when it is on", async () => {
    let off: readonly string[] = []
    // The prune keeps every core role whatever is installed, so the custom role is the one whose section it would
    // delete if it read the available personas instead of the installed ones.
    const persona = (name: string, role: string): AgentDefinition => ({ ...EXPLORER, name, role })
    const availability = await availabilityOwner(MODULES, () => off, [EXPLORER, persona("triager", "triage"), persona("advisor", "advisor"), persona("reviewer-code-security", "reviewer-security")])
    const { service, configPath } = await compoundService(managerDouble(), undefined, availability)
    for (const roleId of ["explorer", "triage", "advisor"]) await service.saveEffort({ scope: { kind: "defaults" }, slot: roleSlot(roleId), model: "gpt-5-mini", effort: "high", expected: ABSENT })
    const saved = readFileSync(configPath, "utf8")
    const typed = ["explorer", "triage", "advisor", "reviewer", "reviewer-security", "brief.plan-flow.plan.persona.explorer"]
    // The terminal's rows, a custom role, and a brief seat of a persona role.
    const query = { scope: { kind: "defaults" }, slots: [...defaultRoleSlots(), roleSlot("triage"), roleSlot("brief.plan-flow.plan.persona.explorer")] } as const
    const shown = async () => ({ rows: (await service.loadAssignments(query)).map((row) => row.slot.roleId), published: (await service.modelRoles()).roles.map(({ id }) => id) })
    const on = await shown()
    expect(on.rows).toEqual(expect.arrayContaining(typed))
    expect(on.published).toEqual(expect.arrayContaining(["explorer", "advisor", "reviewer-security"]))
    off = ["explorer", "triage", "advisor", "reviewer"]
    await availability.refresh()
    const hidden = await shown()
    for (const ids of [hidden.rows, hidden.published]) expect(ids.filter((id) => typed.includes(id) || id.startsWith("reviewer"))).toEqual([])
    expect(hidden.rows).toContain("chat")
    for (const roleId of ["explorer", "reviewer"]) {
      const slot = roleSlot(roleId)
      const refusal = `agent type ${roleId} is turned off. Remove it from subagents.disabled_types in flywheel.toml to turn it on`
      expect(service.listModelOptions({ scope: { kind: "defaults" }, slot })).rejects.toThrow(refusal)
      expect(service.listEffortOptions({ scope: { kind: "defaults" }, slot, model: "gpt-5-mini" })).rejects.toThrow(refusal)
      expect(service.saveEffort({ scope: { kind: "defaults" }, slot, model: "gpt-5.5", effort: "low", expected: ABSENT })).rejects.toThrow(refusal)
    }
    expect(readFileSync(configPath, "utf8")).toBe(saved)
    off = []
    await availability.refresh()
    expect(await shown()).toEqual(on)
    const rows = await service.loadAssignments(query)
    for (const roleId of ["explorer", "advisor"]) expect(rows.find((row) => row.slot.roleId === roleId)).toMatchObject({ model: "gpt-5-mini", effort: "high" })
  })

  test("a reset while an agent type is off resets the other roles and keeps the off role's saved model in the profile and the session", async () => {
    let off: readonly string[] = []
    // The custom role triage is one whose section the prune would delete if it read the reset's roles instead of the
    // installed ones.
    const availability = await availabilityOwner(MODULES, () => off, [EXPLORER, { ...EXPLORER, name: "advisor", role: "advisor" }, { ...EXPLORER, name: "triager", role: "triage" }])
    const manager = managerDouble()
    const { service, configPath } = await compoundService(manager, undefined, availability)
    for (const roleId of ["chat", "advisor", "triage"]) await service.saveEffort({ scope: { kind: "defaults" }, slot: roleSlot(roleId), model: "gpt-5-mini", effort: "high", expected: roleId === "chat" ? SEEDED_CHAT : ABSENT })
    manager.seed("chat-new", { chat: { model: "gpt-5-mini", effort: "low" }, advisor: { model: "gpt-5-mini", effort: "low" } })
    off = ["advisor", "triage"]
    await availability.refresh()
    expect(await service.resetDefaults({ scope: { kind: "defaults-and-session", sessionId: "chat-new" }, slots: defaultRoleSlots(), expected: { chat: { kind: "value", value: { model: "gpt-5-mini", effort: "high" } } } })).toMatchObject({ mirrored: true })
    const roles = loadConfig(configPath, {}).config.profiles.default?.roles
    expect([roles?.chat, roles?.advisor]).toEqual([undefined, { model: "gpt-5-mini", effort: "high" }])
    expect(readFileSync(configPath, "utf8")).toContain('[profiles.default.roles.triage]\nmodel = "gpt-5-mini"\neffort = "high"')
    expect((await manager.read("chat-new"))?.roleAssignments).toEqual({ defaults: {}, overrides: { advisor: { model: "gpt-5-mini", effort: "low" } } })
    off = []
    await availability.refresh()
    for (const [scope, effort] of [[{ kind: "defaults" }, "high"], [{ kind: "session", sessionId: "chat-new" }, "low"]] as const) {
      expect((await service.loadAssignments({ scope, slots: [roleSlot("advisor")] }))[0]).toMatchObject({ model: "gpt-5-mini", effort })
    }
  })

  test("refuses profile brief saves when workflow modules are disabled", async () => {
    const availability = await availabilityOwner([])
    const { service, configPath } = await compoundService(managerDouble(), undefined, availability)
    await expect(service.saveEffort({
      scope: { kind: "defaults" },
      slot: roleSlot("brief.fly.spec-create"),
      model: "gpt-5-mini",
      effort: "medium", expected: ABSENT,
    })).rejects.toThrow("Per-brief defaults are retired")
    await service.loadAssignments({ scope: { kind: "defaults" }, slots: [roleSlot("chat")] })
    expect(loadConfig(configPath, {}).config.profiles.default?.roles["brief.fly.spec-create"]).toBeUndefined()
  })

  test("save skips the session mirror for effort-inherit on a concrete model", async () => {
    const manager = managerDouble()
    const { service } = await compoundService(manager)

    const result = await service.saveEffort({
      scope: { kind: "defaults-and-session", sessionId: "chat-new" },
      slot: roleSlot("chat"),
      model: "gpt-5-mini",
      effort: null, expected: SEEDED_CHAT,
    })

    expect(result.mirrored).toBeFalsy()
    // The session was never touched: no snapshot materialized, no write.
    expect(manager.created()).toHaveLength(0)
  })

  test("reset resets the defaults and the session snapshot", async () => {
    const manager = managerDouble()
    const { service } = await compoundService(manager)
    await service.saveEffort({
      scope: { kind: "defaults" },
      slot: roleSlot("chat"),
      model: "gpt-5-mini",
      effort: "low", expected: SEEDED_CHAT,
    })
    manager.seed("chat-new", { ...DEFAULT_ROLES, chat: { model: "gpt-5-mini", effort: "low" } })

    const result = await service.resetDefaults({
      scope: { kind: "defaults-and-session", sessionId: "chat-new" },
      slots: [roleSlot("chat")],
      expected: { chat: { kind: "value", value: { model: "gpt-5-mini", effort: "low" } } },
    })

    expect(result.warning).toBeUndefined()
    expect(result.mirrored).toBe(true)
    expect(result.rows.length).toBeGreaterThan(0)
    expect(result.rows[0]).toMatchObject({ model: "gpt-5.5", effort: "medium" })
    expect((await manager.read("chat-new"))?.roleAssignments).toEqual({ defaults: {}, overrides: {} })
    expect((await service.listModelOptions({
      scope: { kind: "defaults" },
      slot: roleSlot("chat"),
    })).find((row) => row.model === "gpt-5-mini")?.effort).toBe("medium")
  })

  test("reset degrades to a warning when the session mirror fails", async () => {
    const manager = managerDouble()
    const { service } = await compoundService(manager)
    manager.seed("chat-new", DEFAULT_ROLES)
    manager.failRoleWrites()

    const result = await service.resetDefaults({
      scope: { kind: "defaults-and-session", sessionId: "chat-new" },
      slots: [roleSlot("chat")],
      expected: { chat: SEEDED_CHAT },
    })

    expect(result.rows.length).toBeGreaterThan(0)
    expect(result.mirrored).toBe(false)
    expect(result.warning).toContain("this tab was not updated")
  })
})
