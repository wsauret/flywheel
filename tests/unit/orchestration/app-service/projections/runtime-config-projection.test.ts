import { describe, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Schema } from "effect"
import { CONFIG_DEFAULTS, type FlywheelConfig } from "../../../../../src/orchestration/config/schema/schema.js"
import { projectSettings } from "../../../../../src/orchestration/config/schema/setting-definitions.js"
import { CONFIG_VALUE_ABSENT, createRuntimeConfigOwner, type ConfigMutationResult, type RuntimeConfigOwner, type RuntimeConfigSnapshot } from "../../../../../src/orchestration/config/runtime-config-owner.js"
import { ConfigWriteError } from "../../../../../src/orchestration/config/writer.js"
import { createRuntimeConfigProjection } from "../../../../../src/orchestration/app-service/projections/runtime-config-projection.js"
import { runtimeQueryResultSchema } from "../../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { RuntimeConfigMutationSchema, RuntimeConfigSnapshotResultSchema } from "../../../../../src/protocol/settings/runtime-config-protocol-schemas.js"
import type { RuntimeConfigMutation } from "../../../../../src/protocol/settings/runtime-config-protocol-types.js"
import { changePromptSections, type PromptSectionChange } from "../../../../../src/protocol/settings/prompt-sections.js"
import { decodeRuntimeUiPatch } from "../../../../helpers/runtime-ui-patch.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { runtimeConfigView } from "../../../../helpers/runtime-config-view.js"

const PROJECT = "/scratch/project"
const projectRuntimeConfig = (source: RuntimeConfigSnapshot) => runtimeConfigView(source, PROJECT)
const temporaryDirectory = temporaryDirectories()
type ProjectWrite = Extract<RuntimeConfigMutation, { readonly target: { readonly kind: "project" } }>
/** A header write as a client sends it, through the schema that the runtime decodes it with. */
const headerWrite = (setting: Extract<ProjectWrite["setting"], { readonly id: "header" | "headerTabs" }>) =>
  Schema.decodeUnknownSync(RuntimeConfigMutationSchema)({ type: "config.mutate", target: { kind: "project" }, setting })

const snapshot = (overrides: Partial<RuntimeConfigSnapshot> = {}): RuntimeConfigSnapshot => ({
  revision: 4,
  config: CONFIG_DEFAULTS,
  warnings: [],
  diagnostics: [],
  sourceIdentity: "secret-source-identity",
  status: { kind: "valid" },
  ...overrides,
})

type RuntimeConfigOwnerInput = Omit<RuntimeConfigOwner, "revalidateUseTime" | "useTimeObserver" | "mutateProfileBoolean" | "mutateProjectSetting" | "mutateProfileProviderSetting" | "mutateModuleSetting" | "mutateSection" | "resetSettings" | "mutateProviderTables" | "retireAccountAutoDelete">
  & Partial<Pick<RuntimeConfigOwner, "mutateProfileBoolean" | "mutateProjectSetting" | "mutateProfileProviderSetting" | "mutateModuleSetting">>

const completeOwner = (owner: RuntimeConfigOwnerInput): RuntimeConfigOwner => ({
  resetSettings: async () => { throw new Error("unused") },
  mutateModuleSetting: async () => { throw new Error("unused") },
  mutateSection: async () => { throw new Error("unused") },
  mutateProfileBoolean: async () => { throw new Error("unused") },
  mutateProjectSetting: async () => { throw new Error("unused") },
  mutateProfileProviderSetting: async () => { throw new Error("unused") },
  mutateProviderTables: async () => { throw new Error("unused") },
  retireAccountAutoDelete: async () => { throw new Error("unused") },
  ...owner,
  revalidateUseTime: async () => { throw new Error("unused") },
  useTimeObserver: () => async () => { throw new Error("unused") },
})

describe("runtime config projection", () => {
  test("publishes only catalog ui-safe values", () => {
    const config: FlywheelConfig = {
      ...structuredClone(CONFIG_DEFAULTS),
      theme: "midnight",
      auth: { project_profiles: { "/secret/project": "private-profile" } },
      custom_providers: { private: { base_url: "https://secret.example", models: ["private-model"] } },
      profiles: {
        work: { roles: { reviewer: { model: "safe-model", effort: "high", provider_options: { openai: { service_tier: "nested-role-secret" } } }, chat: { model: "profile-model", provider_options: { openai: { service_tier: "nested-profile-secret" } } } }, git_ai_attribution: true, allow_training_routes: true, providers: { github_copilot: { monthly_credit_cap: 1_200 } } },
        personal: { roles: {}, git_ai_attribution: false, allow_training_routes: false, providers: {} },
      },
    }

    const view = projectRuntimeConfig(snapshot({ config }))

    expect(view.revision).toBe(4)
    expect(view.values.theme).toBe("midnight")
    const serialized = JSON.stringify(view)
    for (const sentinel of ["secret-source-identity", "/secret/project", "private-profile", "https://secret.example", "private-model", "nested-role-secret", "nested-profile-secret"]) {
      expect(serialized).not.toContain(sentinel)
    }
    expect(view.values).not.toHaveProperty("mcp")
    expect(view.values).not.toHaveProperty("auth")
    expect(view.values).not.toHaveProperty("custom_providers")
    expect(view.values).not.toHaveProperty("modelEfforts")
    expect(view.values).not.toHaveProperty("roles")
    expect(view.values).not.toHaveProperty("copilotMonthlyCreditCap")
    expect(view.values.profiles).toEqual({
      work: { roles: { reviewer: { model: "safe-model", effort: "high" }, chat: { model: "profile-model" } }, gitAiAttribution: true, allowTrainingRoutes: true, providers: { github_copilot: { monthly_credit_cap: 1_200 } } },
      // An unauthored key is projected with its declared default.
      personal: { roles: {}, gitAiAttribution: false, allowTrainingRoutes: false, providers: { github_copilot: { monthly_credit_cap: 3_900 } } },
    })
  })

  test("projects only the represented setting identity and reason", () => {
    const malformed = projectRuntimeConfig(snapshot({
      status: { kind: "malformed", fallback: "defaults", message: "raw" },
      diagnostics: [{ kind: "setting", settingId: "allowPersistentProcesses", path: ["allow_persistent_processes"], reason: "normalized-value" }],
    }))

    expect(malformed.status).toEqual({ kind: "malformed", fallback: "defaults", message: "The configuration is malformed. Default values are active." })
    expect(malformed.diagnostics).toEqual([{ kind: "setting", settingId: "allowPersistentProcesses", reason: "normalized-value" }])
  })

  test("wire schema rejects recursive sentinels and excess fields", () => {
    const config = projectRuntimeConfig(snapshot())
    const patch = { cursor: { scope: "workspace", domain: "config" }, position: 2, prevPosition: 1, payload: { kind: "config.changed", config } }
    // The query result decodes with the codec its discriminant selects.
    const queryResult = Schema.decodeUnknownSync(runtimeQueryResultSchema("configSnapshot"), { onExcessProperty: "error" })({ snapshotPosition: 2, config })
    const decodedPatch = decodeRuntimeUiPatch(patch, { onExcessProperty: "error" })
    if (decodedPatch.payload.kind !== "config.changed") throw new Error("config protocol patch did not narrow")
    expect(queryResult).toEqual({ snapshotPosition: 2, config: decodedPatch.payload.config })
    expect(decodedPatch.payload.config.values).not.toHaveProperty("modelEfforts")

    const retiredEfforts = structuredClone(patch)
    Object.assign(retiredEfforts.payload.config.values, { modelEfforts: {} })
    expect(() => decodeRuntimeUiPatch(retiredEfforts, { onExcessProperty: "error" })).toThrow()

    const nestedSentinel = structuredClone(patch)
    Object.assign(nestedSentinel.payload.config.values, { mcp: { env: { TOKEN: "sentinel" } } })
    expect(() => decodeRuntimeUiPatch(nestedSentinel, { onExcessProperty: "error" })).toThrow()

    const nestedRoleSentinel = structuredClone(patch)
    Object.assign(nestedRoleSentinel.payload.config.values, { roles: {} })
    expect(() => decodeRuntimeUiPatch(nestedRoleSentinel, { onExcessProperty: "error" })).toThrow()

    const nestedProfileSentinel = structuredClone(patch)
    Object.assign(nestedProfileSentinel.payload.config.values.profiles, { work: { roles: { chat: { provider_options: { TOKEN: "sentinel" } } } } })
    expect(() => decodeRuntimeUiPatch(nestedProfileSentinel, { onExcessProperty: "error" })).toThrow()

    const excess = structuredClone(patch)
    Object.assign(excess.payload.config, { sourceIdentity: "sentinel" })
    expect(() => decodeRuntimeUiPatch(excess, { onExcessProperty: "error" })).toThrow()
  })

  test("wire schema rejects unknown ids, paths, prose, and document diagnostics", () => {
    const decode = (patch: unknown) => decodeRuntimeUiPatch(patch, { onExcessProperty: "error" })
    const config = projectRuntimeConfig(snapshot({ diagnostics: [{ kind: "setting", settingId: "showThinking", path: ["show_thinking"], reason: "invalid-value" }] }))
    const patch = { cursor: { scope: "workspace", domain: "config" }, position: 2, prevPosition: 1, payload: { kind: "config.changed", config } }
    const diagnostic = patch.payload.config.diagnostics[0]
    if (diagnostic === undefined) throw new Error("Expected diagnostic")
    for (const invalid of [
      { ...diagnostic, settingId: "arbitrary" },
      { ...diagnostic, path: ["show_thinking"] },
      { ...diagnostic, message: "This setting was normalized for safety." },
      { kind: "document", reason: "unreadable" },
    ]) {
      const candidate = structuredClone({ ...patch, payload: { ...patch.payload, config: { ...patch.payload.config, diagnostics: [invalid] } } })
      expect(() => decode(candidate)).toThrow()
    }
  })

  test("mutation acknowledgement follows one matching publication and subscriber settlement", async () => {
    let current = snapshot()
    let subscriber: ((next: RuntimeConfigSnapshot) => void | Promise<void>) | undefined
    let releaseSubscriber: (() => void) | undefined
    const subscriberSettled = new Promise<void>((resolve) => { releaseSubscriber = resolve })
    const owner = completeOwner({
      snapshot: () => current,
      refresh: async () => current,
      subscribe: (_id, nextSubscriber) => { subscriber = nextSubscriber; return async () => {} },
      subscribeAll: () => async () => {},
      mutate: async (_id, expected, value): Promise<ConfigMutationResult> => {
        expect(expected).toBe(CONFIG_VALUE_ABSENT)
        expect(value).toBe("exa")
        const config = { ...structuredClone(CONFIG_DEFAULTS), web_search: { ...CONFIG_DEFAULTS.web_search, provider: "exa" as const } }
        current = snapshot({ revision: 5, config })
        await subscriber?.(current)
        await subscriberSettled
        return { ok: true, snapshot: current, subscriberOutcome: { kind: "settled" } }
      },
      dispose: async () => {},
    })
    const patches: unknown[] = []
    const projection = createRuntimeConfigProjection({ owner, projectRoot: PROJECT, publish: (patch) => { patches.push(patch) } })
    let acknowledged = false
    const pending = projection.mutate({ type: "config.mutate", setting: { id: "webSearchProvider", expected: { kind: "absent" }, desired: "exa" } }).then((result) => { acknowledged = true; return result })
    await Promise.resolve()
    expect(acknowledged).toBe(false)
    releaseSubscriber?.()
    expect(await pending).toEqual({ kind: "committed", revision: 5 })
    expect(patches).toHaveLength(1)
    expect(patches[0]).toMatchObject({ payload: { kind: "config.changed", config: { revision: 5, values: { webSearchProvider: "exa" } } } })
  })

  test("requires a declared provider setting within bounds and publishes only committed decoded revisions", async () => {
    let current = snapshot()
    const calls: unknown[] = []
    const owner = completeOwner({
      snapshot: () => current,
      refresh: async () => current,
      subscribe: () => async () => {},
      subscribeAll: () => async () => {},
      mutate: async (...args): Promise<ConfigMutationResult> => { calls.push(args); throw new Error("workspace mutation must not run") },
      mutateModuleSetting: async (section, key, expected, desired): Promise<ConfigMutationResult> => {
        calls.push([section.key, key, expected, desired])
        current = snapshot({ revision: current.revision + 1, config: current.config })
        return { ok: true, snapshot: current, subscriberOutcome: { kind: "settled" } }
      },
      mutateProfileProviderSetting: async (profileId, providerId, key, expected, desired, defaultValue): Promise<ConfigMutationResult> => {
        calls.push([profileId, providerId, key, expected, desired, defaultValue])
        if (expected !== 3_900) return { ok: false, kind: "stale", error: new ConfigWriteError("stale") }
        current = snapshot({
          revision: 5,
          config: { ...structuredClone(CONFIG_DEFAULTS), profiles: { work: { roles: {}, git_ai_attribution: false, allow_training_routes: false, providers: { github_copilot: { monthly_credit_cap: desired } } } } },
        })
        return { ok: true, snapshot: current, subscriberOutcome: { kind: "settled" } }
      },
      dispose: async () => {},
    })
    const patches: unknown[] = []
    const projection = createRuntimeConfigProjection({ owner, projectRoot: PROJECT, publish: (patch) => { patches.push(patch) } })
    const setting = { id: "provider", providerId: "github_copilot", key: "monthly_credit_cap" } as const
    const stale = await projection.mutate({ type: "config.mutate", target: { kind: "profile", profileId: "work" }, setting: { ...setting, expected: { kind: "value", value: 1_000 }, desired: 0 } })
    expect(stale.kind).toBe("stale")
    expect(patches).toEqual([])
    // A key no module declares, and a value outside the declared bounds, are malformed requests.
    expect((await projection.mutate({ type: "config.mutate", target: { kind: "profile", profileId: "work" }, setting: { ...setting, key: "unknown_key", expected: { kind: "absent" }, desired: 1 } })).kind).toBe("parse-or-decode-failed")
    expect((await projection.mutate({ type: "config.mutate", target: { kind: "profile", profileId: "work" }, setting: { ...setting, expected: { kind: "absent" }, desired: -1 } })).kind).toBe("parse-or-decode-failed")
    const committed = await projection.mutate({ type: "config.mutate", target: { kind: "profile", profileId: "work" }, setting: { ...setting, expected: { kind: "absent" }, desired: 0 } })
    expect(committed).toEqual({ kind: "committed", revision: 5 })
    expect(calls).toEqual([["work", "github_copilot", "monthly_credit_cap", 1_000, 0, 3_900], ["work", "github_copilot", "monthly_credit_cap", 3_900, 0, 3_900]])
    expect(patches).toHaveLength(1)
    expect(patches[0]).toMatchObject({ payload: { config: { values: { profiles: { work: { providers: { github_copilot: { monthly_credit_cap: 0 } } } } } } } })
  })

  test("routes registered profile booleans through the typed profile mutation", async () => {
    let current = snapshot()
    const calls: unknown[] = []
    const owner = completeOwner({
      snapshot: () => current,
      refresh: async () => current,
      subscribe: () => async () => {},
      subscribeAll: () => async () => {},
      mutate: async () => { throw new Error("workspace mutation must not run") },
      mutateProfileBoolean: async (...args): Promise<ConfigMutationResult> => {
        calls.push(args)
        current = snapshot({ revision: 5 })
        return { ok: true, snapshot: current, subscriberOutcome: { kind: "settled" } }
      },
      dispose: async () => {},
    })
    const projection = createRuntimeConfigProjection({ owner, projectRoot: PROJECT, publish: () => {} })
    const result = await projection.mutate({ type: "config.mutate", target: { kind: "profile", profileId: "work" }, setting: { id: "allowTrainingRoutes", expected: { kind: "absent" }, desired: true } })
    expect(result).toEqual({ kind: "committed", revision: 5 })
    expect(calls).toEqual([["allowTrainingRoutes", "work", false, true]])
  })

  test("resolves project settings for the attached project only and mutates only that project", async () => {
    const other = { ...projectSettings(CONFIG_DEFAULTS, PROJECT), auto_delete_session_days: 7 }
    let current = snapshot({ config: { ...structuredClone(CONFIG_DEFAULTS), projects: { "/scratch/other": other } } })
    const calls: unknown[] = []
    const owner = completeOwner({
      snapshot: () => current,
      refresh: async () => current,
      subscribe: () => async () => {},
      subscribeAll: () => async () => {},
      mutate: async () => { throw new Error("workspace mutation must not run") },
      mutateProjectSetting: async (...args): Promise<ConfigMutationResult> => {
        calls.push(args)
        const [, projectRoot, , desired] = args
        current = snapshot({ revision: current.revision + 1, config: { ...current.config, projects: { ...current.config.projects, [projectRoot]: { ...other, auto_delete_session_days: Number(desired) } } } })
        return { ok: true, snapshot: current, subscriberOutcome: { kind: "settled" } }
      },
      dispose: async () => {},
    })
    const patches: unknown[] = []
    const projection = createRuntimeConfigProjection({ owner, projectRoot: PROJECT, publish: (patch) => { patches.push(patch) } })
    expect(projection.view().values).toMatchObject({ autoDeleteSessionDays: 0 })
    const days = await projection.mutate({ type: "config.mutate", target: { kind: "project" }, setting: { id: "autoDeleteSessionDays", expected: { kind: "absent" }, desired: 14 } })
    expect(days).toEqual({ kind: "committed", revision: 5 })
    expect(calls).toEqual([["autoDeleteSessionDays", PROJECT, 0, 14]])
    expect(patches).toHaveLength(1)
    expect(patches[0]).toMatchObject({ payload: { kind: "config.changed", config: { revision: 5, values: { autoDeleteSessionDays: 14 } } } })
    expect(JSON.stringify(patches)).not.toContain("/scratch/other")
  })

  test("reports an invalid project value on that project's row only, while its last valid value stays in force", async () => {
    const configPath = join(temporaryDirectory("config-project-diagnostic-"), "flywheel.toml")
    const table = (days: number) => `[projects.${JSON.stringify(PROJECT)}]\nauto_delete_session_days = ${days}\n`
    writeFileSync(configPath, table(1))
    const owner = await createRuntimeConfigOwner({ configPath, watch: false, env: {} })
    const noop = () => {}
    const attached = createRuntimeConfigProjection({ owner, projectRoot: PROJECT, publish: noop })
    const other = createRuntimeConfigProjection({ owner, projectRoot: "/scratch/other", publish: noop })
    try {
      writeFileSync(configPath, table(-1))
      const view = await attached.refresh()
      expect(view.values.autoDeleteSessionDays).toBe(1)
      expect(view.diagnostics).toEqual([{ kind: "setting", settingId: "autoDeleteSessionDays", reason: "invalid-value" }])
      expect(other.view().diagnostics).toEqual([])
    } finally {
      await attached.dispose()
      await other.dispose()
      await owner.dispose()
    }
  })

  test("each project has its own header: the default until it is set, and an edit in one project leaves the other's bytes and view", async () => {
    const configPath = join(temporaryDirectory("config-header-"), "flywheel.toml")
    const other = '[projects."/scratch/other"] # work\nheader = ["ci", "pull-request"] # both\n'
    writeFileSync(configPath, other)
    const owner = await createRuntimeConfigOwner({ configPath, watch: false, env: {} })
    const attached = createRuntimeConfigProjection({ owner, projectRoot: PROJECT, publish: () => {} })
    const neighbour = createRuntimeConfigProjection({ owner, projectRoot: "/scratch/other", publish: () => {} })
    const headerOf = ({ view }: typeof attached) => { const { header, headerTabs } = view().values; return { header, headerTabs } }
    try {
      const defaults = ["project", "context", "money-spent", "subscription-value", "time", "token-speed"]
      expect(headerOf(attached)).toEqual({ header: defaults, headerTabs: 1 })
      expect(headerOf(neighbour)).toEqual({ header: ["ci", "pull-request"], headerTabs: 1 })

      expect((await attached.mutate(headerWrite({ id: "headerTabs", expected: { kind: "value", value: 1 }, desired: 3 }))).kind).toBe("committed")
      expect(readFileSync(configPath, "utf8")).toBe(`projects.${JSON.stringify(PROJECT)}.header_tabs = 3\n${other}`)
      expect(headerOf(attached)).toEqual({ header: defaults, headerTabs: 3 })
      expect((await attached.mutate(headerWrite({ id: "header", expected: { kind: "value", value: defaults }, desired: [] }))).kind).toBe("committed")
      expect(readFileSync(configPath, "utf8")).toEndWith(`\n${other}`)
      expect(headerOf(attached)).toEqual({ header: [], headerTabs: 3 })
      await neighbour.refresh()
      expect(headerOf(neighbour)).toEqual({ header: ["ci", "pull-request"], headerTabs: 1 })

      const stale = await attached.mutate(headerWrite({ id: "header", expected: { kind: "value", value: defaults }, desired: ["time"] }))
      expect(stale.kind).toBe("stale")
      expect(headerOf(attached)).toEqual({ header: [], headerTabs: 3 })
    } finally {
      await attached.dispose()
      await neighbour.dispose()
      await owner.dispose()
    }
  })

  test("an unknown reading stays in its project's list through edits, warns once in that project only, and Reset to defaults leaves the header", async () => {
    const configPath = join(temporaryDirectory("config-header-unknown-"), "flywheel.toml")
    const table = (header: string) => `[projects.${JSON.stringify(PROJECT)}]\nheader = ${header} # mine\n`
    writeFileSync(configPath, "")
    const owner = await createRuntimeConfigOwner({ configPath, watch: false, env: {} })
    const notifications: unknown[] = []
    const elsewhere: unknown[] = []
    const attached = createRuntimeConfigProjection({ owner, projectRoot: PROJECT, publish: () => {}, notify: (operation) => { notifications.push(operation) } })
    const neighbour = createRuntimeConfigProjection({ owner, projectRoot: "/scratch/other", publish: () => {}, notify: (operation) => { elsewhere.push(operation) } })
    try {
      writeFileSync(configPath, table('["time", "from-a-newer-build", "branch"]'))
      const view = await attached.refresh()
      expect(view.values.header).toEqual(["time", "from-a-newer-build", "branch"])
      expect(view.diagnostics).toEqual([{ kind: "setting", settingId: "header", reason: "unknown-entry" }])
      expect(owner.snapshot().warnings).toEqual([expect.stringContaining(`"projects.${JSON.stringify(PROJECT)}.header": from-a-newer-build.`)])
      expect(Schema.decodeUnknownSync(RuntimeConfigSnapshotResultSchema, { onExcessProperty: "error" })({ snapshotPosition: 1, config: view }).config).toEqual(view)
      const desired = ["time", "from-a-newer-build"]
      expect((await attached.mutate(headerWrite({ id: "header", expected: { kind: "value", value: view.values.header }, desired }))).kind).toBe("committed")
      expect(readFileSync(configPath, "utf8")).toBe(table('["time", "from-a-newer-build"]'))
      expect(notifications).toMatchObject([{ type: "raise" }])
      expect((await neighbour.refresh()).diagnostics).toEqual([])
      expect(elsewhere).toEqual([])

      expect((await attached.mutate({ type: "config.reset", profileId: "work" })).kind).toBe("committed")
      expect(attached.view().values.header).toEqual(desired)
    } finally {
      await attached.dispose()
      await neighbour.dispose()
      await owner.dispose()
    }
  })

  test("a header write that does not name the project is refused, and an account-wide header is an unknown key", async () => {
    const setting = { id: "header", expected: { kind: "absent" }, desired: ["time"] }
    const tabs = { id: "headerTabs", expected: { kind: "absent" }, desired: 0 }
    const accepts = Schema.is(RuntimeConfigMutationSchema)
    for (const target of [{}, { target: { kind: "workspace" } }, { target: { kind: "profile", profileId: "work" } }]) {
      expect([setting, tabs].map((candidate) => accepts({ type: "config.mutate", ...target, setting: candidate }))).toEqual([false, false])
    }
    expect([setting, tabs, { ...tabs, desired: -1 }].map((candidate) => accepts({ type: "config.mutate", target: { kind: "project" }, setting: candidate }))).toEqual([true, true, false])

    const configPath = join(temporaryDirectory("config-header-account-"), "flywheel.toml")
    writeFileSync(configPath, 'header = ["time"]\n')
    const owner = await createRuntimeConfigOwner({ configPath, watch: false, env: {} })
    try {
      expect(owner.snapshot().warnings).toEqual([expect.stringContaining('Unrecognized config key "header"')])
      expect(owner.snapshot().diagnostics).toEqual([{ kind: "document", reason: "unmapped-setting" }])
    } finally {
      await owner.dispose()
    }
  })

  test("the list of instruction sections that are off is empty until a person sets it, and keeps an unknown id through edits and a reset", async () => {
    const configPath = join(temporaryDirectory("config-sections-"), "flywheel.toml")
    writeFileSync(configPath, "")
    const owner = await createRuntimeConfigOwner({ configPath, watch: false, env: {} })
    const projection = createRuntimeConfigProjection({ owner, projectRoot: PROJECT, publish: () => {} })
    const write = (change: PromptSectionChange) => {
      const { disabledPromptSections } = projection.view().values
      return projection.mutate(Schema.decodeUnknownSync(RuntimeConfigMutationSchema)({ type: "config.mutate", setting: {
        id: "disabledPromptSections", expected: { kind: "value", value: disabledPromptSections }, desired: changePromptSections(disabledPromptSections, change),
      } }))
    }
    try {
      expect(projection.view().values.disabledPromptSections).toEqual([])
      expect((await write({ kind: "turn", id: "design", on: false })).kind).toBe("committed")
      expect(readFileSync(configPath, "utf8")).toBe('disabled_prompt_sections = ["design"]\n')

      writeFileSync(configPath, 'disabled_prompt_sections = ["design", "from-a-newer-build", "logging"] # mine\n')
      const view = await projection.refresh()
      expect(view.diagnostics).toEqual([{ kind: "setting", settingId: "disabledPromptSections", reason: "unknown-entry" }])
      expect(Schema.decodeUnknownSync(RuntimeConfigSnapshotResultSchema, { onExcessProperty: "error" })({ snapshotPosition: 1, config: view }).config).toEqual(view)
      expect((await write({ kind: "turn", id: "design", on: true })).kind).toBe("committed")
      expect(readFileSync(configPath, "utf8")).toBe('disabled_prompt_sections = ["from-a-newer-build", "logging"] # mine\n')

      expect((await projection.mutate({ type: "config.reset", profileId: "work" })).kind).toBe("committed")
      expect(projection.view().values.disabledPromptSections).toEqual(["from-a-newer-build"])
    } finally {
      await projection.dispose()
      await owner.dispose()
    }
  })
  test.each(["header_tabs = -1", 'header = ["time", 3]'])("%s warns on its project's Header row, which edits both settings", async (line) => {
    const configPath = join(temporaryDirectory("config-header-invalid-"), "flywheel.toml")
    writeFileSync(configPath, "")
    const owner = await createRuntimeConfigOwner({ configPath, watch: false, env: {} })
    const notifications: unknown[] = []
    const projection = createRuntimeConfigProjection({ owner, projectRoot: PROJECT, publish: () => {}, notify: (operation) => { notifications.push(operation) } })
    const other = createRuntimeConfigProjection({ owner, projectRoot: "/scratch/other", publish: () => {} })
    try {
      writeFileSync(configPath, `[projects.${JSON.stringify(PROJECT)}]\n${line}\n`)
      expect((await projection.refresh()).diagnostics).toEqual([{ kind: "setting", settingId: "header", reason: "invalid-value" }])
      expect(other.view().diagnostics).toEqual([])
      expect(notifications).toMatchObject([{ type: "raise" }])
      writeFileSync(configPath, "")
      expect((await projection.refresh()).diagnostics).toEqual([])
      expect(notifications).toMatchObject([{ type: "raise" }, { type: "resolve" }])
    } finally {
      await projection.dispose()
      await other.dispose()
      await owner.dispose()
    }
  })

  test("module edits require the declared scope and project a module-only profile with effective defaults", async () => {
    const configPath = join(temporaryDirectory("config-module-profile-"), "flywheel.toml")
    writeFileSync(configPath, "[notifications]\ndesktop = false\n")
    const owner = await createRuntimeConfigOwner({ configPath, watch: false, env: {} })
    const projection = createRuntimeConfigProjection({ owner, projectRoot: PROJECT, publish: () => {} })
    const setting = { id: "module", section: "subscription_usage", key: "alert_thresholds", expected: { kind: "absent" }, desired: [] } as const
    const target = { kind: "profile", profileId: "work" } as const
    try {
      expect((await projection.mutate({ type: "config.mutate", setting })).kind).toBe("parse-or-decode-failed")
      expect((await projection.mutate({ type: "config.mutate", target, setting: { id: "module", section: "remote", key: "keep_awake", expected: { kind: "absent" }, desired: false } })).kind).toBe("parse-or-decode-failed")
      const command = Schema.decodeUnknownSync(RuntimeConfigMutationSchema)({ type: "config.mutate", target, setting })
      expect((await projection.mutate(command)).kind).toBe("committed")
      const { config } = Schema.decodeUnknownSync(RuntimeConfigSnapshotResultSchema, { onExcessProperty: "error" })({ snapshotPosition: 1, config: projection.view() })
      expect(config.values.moduleSections).not.toHaveProperty("subscription_usage")
      expect(config.values.moduleSections.terminal_notifications?.desktop_only).toBe(false)
      const desktopOnly = { id: "module", section: "terminal_notifications", key: "desktop_only", expected: { kind: "value", value: false }, desired: true } as const
      expect((await projection.mutate({ type: "config.mutate", setting: desktopOnly })).kind).toBe("committed")
      expect(Bun.TOML.parse(readFileSync(configPath, "utf8"))).toMatchObject({ notifications: { desktop: false }, terminal_notifications: { desktop_only: true } })
      expect(config.values.profiles.work).toEqual({
        gitAiAttribution: false, allowTrainingRoutes: false, roles: {},
        providers: { github_copilot: { monthly_credit_cap: 3_900 } },
        moduleSections: { subscription_usage: { alert_thresholds: [] } },
      })
      expect((await projection.mutate(command)).kind).toBe("stale")
    } finally {
      await projection.dispose()
      await owner.dispose()
    }
  })

  test("config.reset persists common defaults in one publication and preserves unrelated settings", async () => {
    const configPath = join(temporaryDirectory("config-reset-"), "flywheel.toml")
    writeFileSync(configPath, `# retained
theme = "aura"
show_thinking = true
write_syntax_theme = "vesper"
diff_colors = "standard"
compatible_rendering = "on"
proactive_compaction_threshold = 400000
disabled_modules = ["remote"]
allow_persistent_processes = true
require_workflow_confirmation = false
[updates]
auto_install = false
[notifications]
desktop = false
[web_search]
provider = "exa"
[remote]
keep_awake = false
[subscription_usage.profiles.work]
alert_thresholds = [80, 95]
[subscription_usage.profiles.personal]
alert_thresholds = []
[profiles.other.roles.chat]
model = "test-model"
[auth.project_profiles]
"/scratch/project" = "work"
[profiles.work]
git_ai_attribution = true
allow_training_routes = true
[profiles.work.roles.chat]
model = "profile-model"
[profiles.work.providers.github_copilot]
monthly_credit_cap = 100
[profiles.personal.providers.github_copilot]
monthly_credit_cap = 200
`)
    const owner = await createRuntimeConfigOwner({ configPath, watch: false, env: {} })
    const patches: unknown[] = []
    const projection = createRuntimeConfigProjection({ owner, projectRoot: PROJECT, publish: (patch) => { patches.push(patch) } })
    const attached = createRuntimeConfigProjection({ owner, projectRoot: PROJECT, publish: () => {} })
    const before = owner.snapshot()
    try {
      const result = await projection.mutate({ type: "config.reset", profileId: "work" })
      expect(result).toEqual({ kind: "committed", revision: before.revision + 1 })
      expect(patches).toHaveLength(1)
      expect(attached.view().values).toEqual(projection.view().values)
      const text = readFileSync(configPath, "utf8")
      expect(text).toContain("# retained")
      expect(Bun.TOML.parse(text)).toMatchObject({
        theme: "flywheel", show_thinking: false, write_syntax_theme: "nord", diff_colors: "theme",
        compatible_rendering: "auto", proactive_compaction_threshold: 500_000,
        notifications: { desktop: true }, web_search: { provider: "chatgpt" },
        subscription_usage: { profiles: { work: { alert_thresholds: [70, 90, 100] }, personal: { alert_thresholds: [] } } },
        disabled_modules: ["remote"], remote: { keep_awake: false },
        allow_persistent_processes: true, require_workflow_confirmation: false, updates: { auto_install: false },
        auth: { project_profiles: { [PROJECT]: "work" } },
        profiles: {
          other: { roles: { chat: { model: "test-model" } } },
          work: { git_ai_attribution: true, allow_training_routes: true, roles: { chat: { model: "profile-model" } }, providers: { github_copilot: { monthly_credit_cap: 3_900 } } },
          personal: { providers: { github_copilot: { monthly_credit_cap: 200 } } },
        },
      })
      const fresh = await createRuntimeConfigOwner({ configPath, watch: false, env: {} })
      try {
        expect(projectRuntimeConfig(fresh.snapshot()).values).toEqual(projection.view().values)
        expect(fresh.snapshot().config.theme).toBe("flywheel")
        expect(fresh.snapshot().config.notifications.desktop).toBe(true)
      } finally { await fresh.dispose() }
    } finally {
      await attached.dispose()
      await projection.dispose()
      await owner.dispose()
    }
  })

  test("failed mutations expose only closed public messages", async () => {
    const failureKinds = ["stale", "disposed", "lock-failed", "parse-or-decode-failed", "write-not-applied", "write-outcome-unknown"] as const
    let currentFailure: (typeof failureKinds)[number] = failureKinds[0]
    const sentinel = "/private/path secret-token raw = \"toml\""
    const owner = completeOwner({
      snapshot: () => snapshot(),
      refresh: async () => snapshot(),
      subscribe: () => async () => {},
      subscribeAll: () => async () => {},
      mutate: async (): Promise<ConfigMutationResult> => ({ ok: false, kind: currentFailure, error: new ConfigWriteError(sentinel) }),
      dispose: async () => {},
    })
    const projection = createRuntimeConfigProjection({ owner, projectRoot: PROJECT, publish: () => {} })
    for (const kind of failureKinds) {
      currentFailure = kind
      const serialized = JSON.stringify(await projection.mutate({ type: "config.mutate", setting: { id: "showThinking", expected: { kind: "value", value: false }, desired: true } }))
      expect(JSON.parse(serialized).kind).toBe(kind)
      expect(serialized).not.toContain(sentinel)
      expect(serialized).not.toContain("secret-token")
      expect(serialized).not.toContain("/private/path")
    }
  })

  test("config.reset waits for live application and reports a committed subscriber failure", async () => {
    const configPath = join(temporaryDirectory("config-reset-settlement-"), "flywheel.toml")
    writeFileSync(configPath, 'theme = "aura"\n[notifications]\ndesktop = false\n')
    const owner = await createRuntimeConfigOwner({ configPath, watch: false, env: {} })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    owner.subscribe("notificationsDesktop", async () => {
      entered.resolve()
      await release.promise
      throw new Error("private application failure")
    })
    const projection = createRuntimeConfigProjection({ owner, projectRoot: PROJECT, publish: () => {} })
    let acknowledged = false
    const pending = projection.mutate({ type: "config.reset", profileId: "work" }).then((result) => { acknowledged = true; return result })
    try {
      await entered.promise
      expect(acknowledged).toBe(false)
      expect(Bun.TOML.parse(readFileSync(configPath, "utf8"))).toMatchObject({ theme: "flywheel", notifications: { desktop: true } })
      release.resolve()
      expect(await pending).toEqual({
        kind: "committed-with-degraded-application",
        revision: 1,
        errors: ["A runtime component could not apply the configuration change."],
      })
    } finally {
      release.resolve()
      await pending
      await projection.dispose()
      await owner.dispose()
    }
  })

  test("publishes sanitized config revisions and notifies only for represented setting diagnostics", async () => {
    let current = snapshot()
    let subscriber: ((next: RuntimeConfigSnapshot) => void | Promise<void>) | undefined
    const owner = completeOwner({
      snapshot: () => current,
      refresh: async () => current,
      subscribe: () => async () => {},
      subscribeAll: (nextSubscriber) => { subscriber = nextSubscriber; return async () => {} },
      mutate: async (): Promise<ConfigMutationResult> => { throw new Error("unused") },
      dispose: async () => {},
    })
    const patches: unknown[] = []
    const notifications: unknown[] = []
    const projection = createRuntimeConfigProjection({
      owner, projectRoot: PROJECT,
      publish: (patch) => { patches.push(patch) },
      notify: (operation) => { notifications.push(operation) },
    })
    const values = projection.view().values
    current = snapshot({ revision: 5, warnings: ["raw TOML sentinel"], diagnostics: [{ kind: "document", reason: "unmapped-setting" }], status: { kind: "malformed", fallback: "last-valid", message: "raw TOML sentinel" } })
    await subscriber?.(current)
    current = snapshot({ revision: 6, diagnostics: [{ kind: "setting", settingId: "moduleSelection", path: ["disabled_modules"], reason: "normalized-value" }], status: { kind: "valid" } })
    await subscriber?.(current)
    expect(patches).toHaveLength(2)
    expect(patches).toMatchObject([
      { payload: { kind: "config.changed", config: {
        revision: 5, values,
        status: { kind: "malformed", fallback: "last-valid", message: "The configuration is malformed. The last valid values remain active." },
        warnings: [{ code: "config-normalized", message: "Some configuration values were ignored or normalized." }],
      } } },
      { payload: { kind: "config.changed", config: { revision: 6, status: { kind: "valid" }, warnings: [] } } },
    ])
    expect(JSON.stringify(patches)).not.toContain("raw TOML sentinel")
    expect(notifications).toEqual([])

    current = snapshot({ revision: 7, diagnostics: [{ kind: "setting", settingId: "showThinking", path: ["show_thinking"], reason: "invalid-value" }] })
    await subscriber?.(current)
    current = snapshot({ revision: 8, diagnostics: [{ kind: "document", reason: "unmapped-setting" }] })
    await subscriber?.(current)
    current = snapshot({ revision: 9, diagnostics: [{ kind: "setting", settingId: "moduleSelection", path: ["disabled_modules"], reason: "normalized-value" }] })
    await subscriber?.(current)
    // A rejected file drops its valid edits too, so the notice says so.
    current = snapshot({ revision: 10, diagnostics: [{ kind: "setting", settingId: "diffColors", path: ["diff_colors"], reason: "invalid-value" }], status: { kind: "malformed", fallback: "last-valid", message: "raw config error" } })
    await subscriber?.(current)

    expect(notifications).toEqual([
      { type: "raise", occurrence: { sourceId: "runtime:config-warning", title: "Configuration needs attention", message: "Open Settings to review highlighted configuration values.", severity: "warning", action: { kind: "open-settings" } } },
      { type: "resolve", sourceId: "runtime:config-warning" },
      { type: "raise", occurrence: { sourceId: "runtime:config-warning", title: "Configuration needs attention", message: "The configuration is malformed. The last valid values remain active. Open Settings to review highlighted configuration values.", severity: "warning", action: { kind: "open-settings" } } },
    ])
    expect(JSON.stringify(notifications)).not.toContain("raw")
    await projection.dispose()
  })
})
